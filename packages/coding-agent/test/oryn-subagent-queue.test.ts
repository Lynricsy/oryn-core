import { afterEach, beforeEach, expect, test } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { orynGetSubagentQueue, orynSubagentQueueRemove } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-subagent-queue";
import { handleRpcSteerSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

// Oryn：主人插话给子 agent 之后、它读到之前给图片打了码，宿主要能查到并撤回那条消息；撤回和读取只能有一个成立，结果如实返回。
// 用真实的 AgentSession 与模型请求判定：撤回成功的内容不得出现在任何一次请求里。

const SECRET: ImageContent = { type: "image", data: "c2VjcmV0", mimeType: "image/png" };

let registry: RpcSubagentRegistry;
let tmp: TempDir;
let authStorage: AuthStorage;
let session: AgentSession;
let mock: MockModel;
let release: () => void;
let running: Promise<unknown>;

/** 子 agent 的会话，停在第一次模型请求里（第二次起立即应答）。 */
beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	tmp = TempDir.createSync("omp-oryn-subagent-queue-");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	authStorage = await AuthStorage.create(path.join(tmp.path(), "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	release = gate.resolve;
	mock = createMockModel({
		handler: async () => {
			started.resolve();
			await gate.promise;
			return { content: ["done"] };
		},
	});
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(tmp.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage, path.join(tmp.path(), "models.yml")),
		toolRegistry: new Map(),
	});
	const sessionFile = path.join(tmp.path(), "Scout.jsonl");
	const eventBus = new EventBus();
	registry = new RpcSubagentRegistry(eventBus, () => {});
	eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "Scout",
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "started",
		sessionFile,
	} satisfies SubagentLifecyclePayload);
	AgentRegistry.global().register({
		id: "Scout",
		displayName: "Scout",
		kind: "sub",
		session,
		sessionFile,
		status: "running",
	});
	running = session.prompt("start");
	await started.promise;
});

afterEach(async () => {
	release();
	await running;
	registry.dispose();
	await session.dispose();
	authStorage.close();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	tmp.removeSync();
});

async function steer(text: string, images?: ImageContent[], key?: string): Promise<void> {
	expect(await handleRpcSteerSubagent(registry, "Scout", text, images, key)).toBeUndefined();
}

/** 模型在全部请求里收到过的内容。 */
async function received(): Promise<string> {
	release();
	await running;
	await session.waitForIdle();
	return JSON.stringify(mock.calls.map(call => call.context.messages));
}

test("撤回的插话不会到模型，其余的照常按顺序送到", async () => {
	await steer("first");
	await steer("look", [SECRET]);
	await steer("last");
	const { steering, followUp } = orynGetSubagentQueue(registry, "Scout");
	expect(followUp).toEqual([]);
	expect(steering.map(entry => entry.text)).toEqual(["first", "look", "last"]);
	expect(steering[1]?.images).toMatchObject([SECRET]);

	const id = steering[1]!.id;
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "removed" });
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "removed" });
	expect(orynGetSubagentQueue(registry, "Scout").steering.map(entry => entry.text)).toEqual(["first", "last"]);

	const seen = await received();
	expect(seen).not.toContain(SECRET.data);
	expect(seen).not.toContain("look");
	expect(seen.indexOf("first")).toBeGreaterThan(-1);
	expect(seen.indexOf("last")).toBeGreaterThan(seen.indexOf("first"));
	// 模型读完之后再问，撤回过的仍然是撤回
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "removed" });
});

test("正文相同的几条按宿主起的名字分得清，只撤回点名的那条", async () => {
	const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
	await steer("look", [image("b25l")], "k1");
	await steer("look", [SECRET], "k2");
	await steer("look", [image("dHdv")]);
	const { steering } = orynGetSubagentQueue(registry, "Scout");
	expect(steering.map(entry => entry.orynKey)).toEqual(["k1", "k2", undefined]);
	const id = steering.find(entry => entry.orynKey === "k2")!.id;
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "removed" });
	const seen = await received();
	expect(seen).not.toContain(SECRET.data);
	expect(seen).toContain("b25l");
	expect(seen).toContain("dHdv");
	// 宿主的名字不进模型上下文
	expect(seen).not.toContain("k1");
});

test("已经被取走的如实说取走，没列出过的是找不到", async () => {
	await steer("look", [SECRET]);
	const id = orynGetSubagentQueue(registry, "Scout").steering[0]!.id;
	expect(await received()).toContain(SECRET.data);
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "taken" });
	expect(orynSubagentQueueRemove(registry, "Scout", "s999")).toEqual({ status: "unknown" });
});

test("取走之前的准备做到一半时撤回，准备作废，模型读不到", async () => {
	await steer("look", [SECRET]);
	const id = orynGetSubagentQueue(registry, "Scout").steering[0]!.id;
	const preparing = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	session.agent.prepareQueuedMessages = async () => {
		preparing.resolve();
		await finish.promise;
		return undefined;
	};
	release();
	await preparing.promise;
	expect(orynGetSubagentQueue(registry, "Scout").steering.map(entry => entry.id)).toEqual([id]);
	expect(orynSubagentQueueRemove(registry, "Scout", id)).toEqual({ status: "removed" });
	finish.resolve();
	expect(await received()).not.toContain(SECRET.data);
});

// 每一轮在不同的微任务时刻撤回：返回 removed 时模型一定没收到，返回 taken 时一定收到了。
test.each(Array.from({ length: 40 }, (_, i) => i))("撤回与读取同时发生，结果与模型收到的一致（%i）", async ticks => {
	await steer("look", [SECRET]);
	const id = orynGetSubagentQueue(registry, "Scout").steering[0]!.id;
	release();
	for (let i = 0; i < ticks * 4; i++) await Promise.resolve();
	const { status } = orynSubagentQueueRemove(registry, "Scout", id);
	expect(["removed", "taken"]).toContain(status);
	expect((await received()).includes(SECRET.data)).toBe(status === "taken");
});

test("子 agent 不在运行时报错，不当成空队列", async () => {
	await steer("look", [SECRET]);
	AgentRegistry.global().setStatus("Scout", "idle");
	expect(() => orynGetSubagentQueue(registry, "Scout")).toThrow("Subagent not running");
	expect(() => orynSubagentQueueRemove(registry, "Scout", "s0")).toThrow("Subagent not running");
	expect(() => orynGetSubagentQueue(registry, "Other")).toThrow("Subagent not running");
});
