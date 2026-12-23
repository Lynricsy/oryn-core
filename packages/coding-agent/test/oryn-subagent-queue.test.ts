import { afterEach, beforeEach, expect, spyOn, test, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ORYN_SUBAGENT_CHANGED, OrynSubagentSteers } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-subagent-queue";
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
let steers: OrynSubagentSteers;
let eventBus: EventBus;
let sessionFile: string;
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
	sessionFile = path.join(tmp.path(), "Scout.jsonl");
	eventBus = new EventBus();
	steers = new OrynSubagentSteers();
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

/** 发一条插话，返回它的标识。 */
async function steer(text: string, images?: ImageContent[], messageId: string = crypto.randomUUID()): Promise<string> {
	expect(await resend(text, images, undefined, messageId)).toBeUndefined();
	return messageId;
}

/** 撤回之后补发给 `instance` 这个会话，返回拒绝的原因。 */
const resend = (text: string, images?: ImageContent[], instance?: string, messageId: string = crypto.randomUUID()) =>
	steers.send(messageId, "Scout", onQueued =>
		handleRpcSteerSubagent(registry, "Scout", text, images, onQueued, instance),
	);

/** 撤回成功的结果。 */
async function withdraw(messageId: string) {
	const result = await remove(messageId);
	if (result.status !== "removed") throw new Error(result.status);
	return result;
}

const remove = (messageId: string, subagentId = "Scout") => steers.remove(registry, subagentId, messageId);
const texts = () => steers.list(registry, "Scout").steering.map(entry => entry.text);

/** 同名的子 agent 换成另一个会话（复活、重建），队列 id 从头数。 */
function rebuild(): AgentSession {
	const next = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: session.agent.state.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(tmp.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: session.modelRegistry,
		toolRegistry: new Map(),
	});
	next.agent.steer({ role: "user", content: "innocent", attribution: "user", timestamp: 1 });
	AgentRegistry.global().register({
		id: "Scout",
		displayName: "Scout",
		kind: "sub",
		session: next,
		sessionFile,
		status: "running",
	});
	return next;
}

/** 模型在全部请求里收到过的内容。 */
async function received(): Promise<string> {
	release();
	await running;
	await session.waitForIdle();
	return JSON.stringify(mock.calls.map(call => call.context.messages));
}

test("撤回的插话不会到模型，其余的照常按顺序送到；重复撤回结果相同", async () => {
	await steer("first");
	const id = await steer("look", [SECRET]);
	await steer("last");
	expect(texts()).toEqual(["first", "look", "last"]);
	expect(steers.list(registry, "Scout").steering[1]?.orynMessageId).toBe(id);

	const removed = await remove(id);
	expect(removed).toMatchObject({ status: "removed", text: "look", images: [SECRET] });
	expect(await remove(id)).toEqual(removed);
	expect(texts()).toEqual(["first", "last"]);

	const seen = await received();
	expect(seen).not.toContain(SECRET.data);
	expect(seen).not.toContain("look");
	expect(seen).not.toContain(id);
	expect(seen.indexOf("first")).toBeGreaterThan(-1);
	expect(seen.indexOf("last")).toBeGreaterThan(seen.indexOf("first"));
	expect(await remove(id)).toEqual(removed);
});

test("正文相同的几条只撤点名的那条", async () => {
	const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
	await steer("look", [image("b25l")]);
	const id = await steer("look", [SECRET]);
	await steer("look", [image("dHdv")]);
	expect((await remove(id)).status).toBe("removed");
	const seen = await received();
	expect(seen).not.toContain(SECRET.data);
	expect(seen).toContain("b25l");
	expect(seen).toContain("dHdv");
});

test("已经被取走的如实说取走；不认识的标识、指错子 agent 的找不到", async () => {
	const id = await steer("look", [SECRET]);
	expect(await remove(id, "Other")).toEqual({ status: "unknown" });
	expect(await remove("s0")).toEqual({ status: "unknown" });
	expect(texts()).toEqual(["look"]);
	expect(await received()).toContain(SECRET.data);
	expect(await remove(id)).toEqual({ status: "taken" });
});

test("取走之前的准备做到一半时撤回，准备作废，模型读不到", async () => {
	const id = await steer("look", [SECRET]);
	const preparing = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	session.agent.prepareQueuedMessages = async () => {
		preparing.resolve();
		await finish.promise;
		return undefined;
	};
	release();
	await preparing.promise;
	expect((await remove(id)).status).toBe("removed");
	finish.resolve();
	expect(await received()).not.toContain(SECRET.data);
});

test("还在受理时就撤回：等它进了队列再撤，不会先说找不到、之后又送到", async () => {
	const id = crypto.randomUUID();
	const sent = steer("look", [SECRET], id);
	const removed = remove(id);
	await sent;
	expect((await removed).status).toBe("removed");
	expect(await received()).not.toContain(SECRET.data);
});

test("同一个标识再发一次不重复投递", async () => {
	const id = await steer("look", [SECRET]);
	await steer("look", [SECRET], id);
	expect(texts()).toEqual(["look"]);
	await remove(id);
	await steer("look", [SECRET], id);
	expect(texts()).toEqual([]);
});

// 每一轮在不同的微任务时刻撤回：返回 removed 时模型一定没收到，返回 taken 时一定收到了。
test.each(Array.from({ length: 40 }, (_, i) => i))("撤回与读取同时发生，结果与模型收到的一致（%i）", async ticks => {
	const id = await steer("look", [SECRET]);
	release();
	for (let i = 0; i < ticks * 4; i++) await Promise.resolve();
	const { status } = await remove(id);
	expect(["removed", "taken"]).toContain(status);
	expect((await received()).includes(SECRET.data)).toBe(status === "taken");
});

// 队列里的 s1、s2 每个会话从头数：应答丢失后重试，不能删掉新会话里同号的那条。
test("撤回的应答丢失后同名重建，重试仍说已撤回、不再带回内容，新会话的消息不动也收不到补发", async () => {
	const id = await steer("look", [SECRET]);
	const removed = await withdraw(id);
	expect(removed.currentInstance).toBe(removed.instance);
	const next = rebuild();
	const again = await withdraw(id);
	expect(again).toEqual({ status: "removed", instance: removed.instance, currentInstance: expect.any(String) });
	expect(again.currentInstance).not.toBe(removed.instance);
	expect(await resend("look", undefined, removed.instance)).toBe(ORYN_SUBAGENT_CHANGED);
	expect(texts()).toEqual(["innocent"]);
	await next.dispose();
	expect(await withdraw(id)).not.toHaveProperty("images");
});

test("原来的会话还在：补发只到一次，内容可以再问", async () => {
	const id = await steer("look", [SECRET]);
	const { instance } = await withdraw(id);
	const next = crypto.randomUUID();
	expect(await resend("look again", undefined, instance, next)).toBeUndefined();
	expect(await resend("look again", undefined, instance, next)).toBeUndefined();
	expect(await withdraw(id)).toMatchObject({ text: "look", images: [SECRET] });
	expect(texts()).toEqual(["look again"]);
	expect((await received()).includes(SECRET.data)).toBe(false);
});

test("补发受理途中换了会话：拒收，两个会话都收不到", async () => {
	const { instance } = await withdraw(await steer("look", [SECRET]));
	const lifecycle = AgentLifecycleManager.global();
	const ensureLive = lifecycle.ensureLive.bind(lifecycle);
	let next: AgentSession | undefined;
	const spy = spyOn(lifecycle, "ensureLive").mockImplementation(async id => {
		const live = await ensureLive(id);
		next = rebuild();
		return live;
	});
	expect(await resend("look", undefined, instance)).toBe(ORYN_SUBAGENT_CHANGED);
	spy.mockRestore();
	expect(texts()).toEqual(["innocent"]);
	expect(await received()).not.toContain("look");
	await next?.dispose();
});

test("子 agent 结束、主会话换了会话之后的补发拒收", async () => {
	const { instance } = await withdraw(await steer("look", [SECRET]));
	AgentRegistry.global().setStatus("Scout", "idle");
	expect(await resend("look", undefined, instance)).toBe(ORYN_SUBAGENT_CHANGED);
	AgentRegistry.global().setStatus("Scout", "running");
	registry.clear();
	expect(await resend("look", undefined, instance)).toBe(ORYN_SUBAGENT_CHANGED);
	expect(await received()).not.toContain("look");
});

test("撤回的内容过期、超出条数就不再带回，仍说已撤回", async () => {
	vi.useFakeTimers();
	try {
		const first = await steer("first", [SECRET]);
		await withdraw(first);
		for (let i = 0; i < 32; i++) await withdraw(await steer(`more ${i}`));
		expect(await withdraw(first)).not.toHaveProperty("text");
		const last = await steer("last", [SECRET]);
		expect(await withdraw(last)).toMatchObject({ images: [SECRET] });
		vi.advanceTimersByTime(10 * 60_000);
		expect(await withdraw(last)).not.toHaveProperty("images");
	} finally {
		vi.useRealTimers();
	}
});

test("撤回的请求没送到、子 agent 已经换了会话：找不到，新会话的消息不动", async () => {
	const id = await steer("look", [SECRET]);
	const next = rebuild();
	expect(await remove(id)).toEqual({ status: "unknown" });
	expect(texts()).toEqual(["innocent"]);
	expect(steers.list(registry, "Scout").steering[0]?.orynMessageId).toBeUndefined();
	await next.dispose();
});

test("没有排队、直接开了一轮的插话，换了会话之后也不算那个会话读到的", async () => {
	const id = crypto.randomUUID();
	// deliver 没有报告入队：它自己开了一轮
	expect(await steers.send(id, "Scout", async onStarted => onStarted(session, []) as undefined)).toBeUndefined();
	expect(await remove(id)).toEqual({ status: "taken" });
	const next = rebuild();
	expect(await remove(id)).toEqual({ status: "unknown" });
	await next.dispose();
});

test("子 agent 结束、主会话换了会话：查询报错，撤回说找不到", async () => {
	const id = await steer("look", [SECRET]);
	AgentRegistry.global().setStatus("Scout", "idle");
	expect(() => steers.list(registry, "Scout")).toThrow("Subagent not running");
	expect(await remove(id)).toEqual({ status: "unknown" });
	AgentRegistry.global().setStatus("Scout", "running");
	registry.clear(); // new_session、switch_session、fork 之后
	expect(() => steers.list(registry, "Scout")).toThrow("Subagent not running");
	expect(await remove(id)).toEqual({ status: "unknown" });
});

test("没被受理的插话可以用同一个标识重发", async () => {
	const id = crypto.randomUUID();
	AgentRegistry.global().setStatus("Scout", "idle");
	expect(
		await steers.send(id, "Scout", onQueued =>
			handleRpcSteerSubagent(registry, "Scout", "look", undefined, onQueued),
		),
	).toContain("Subagent not running");
	AgentRegistry.global().setStatus("Scout", "running");
	await steer("look", undefined, id);
	expect(texts()).toEqual(["look"]);
});
