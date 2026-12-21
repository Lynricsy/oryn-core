import { afterEach, beforeEach, expect, test } from "bun:test";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { handleRpcSteerSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

// Oryn：主人在子 agent 页引导时附带的图片要原样交给子 agent 的会话，不能只剩正文。

let registry: RpcSubagentRegistry;
let eventBus: EventBus;
let tmp: TempDir;
let sessionFile: string;
let prompts: Array<{ text: unknown; images: unknown; streamingBehavior: unknown }>;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	prompts = [];
	tmp = TempDir.createSync("omp-oryn-steer-images-");
	sessionFile = path.join(tmp.path(), "SubagentA.jsonl");
	eventBus = new EventBus();
	registry = new RpcSubagentRegistry(eventBus, () => {});
	eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "SubagentA",
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "started",
		sessionFile,
	} satisfies SubagentLifecyclePayload);
	AgentRegistry.global().register({
		id: "SubagentA",
		displayName: "SubagentA",
		kind: "sub",
		session: {
			subscribe: () => () => {},
			prompt: async (text: unknown, options: { images?: unknown; streamingBehavior?: unknown }) => {
				prompts.push({ text, images: options.images, streamingBehavior: options.streamingBehavior });
				return true;
			},
		} as never,
		sessionFile,
		status: "running",
	});
});

afterEach(() => {
	registry.dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	tmp.removeSync();
});

test("steering a subagent with images hands them to its session alongside the text", async () => {
	const images: ImageContent[] = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }];
	await expect(handleRpcSteerSubagent(registry, "SubagentA", "看 [Image #1]", images)).resolves.toBeUndefined();
	expect(prompts).toEqual([{ text: "看 [Image #1]", images, streamingBehavior: "steer" }]);
});
