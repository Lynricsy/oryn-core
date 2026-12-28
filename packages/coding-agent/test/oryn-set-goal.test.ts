/**
 * Oryn：`set_goal` 与 `goal` 两条入口共用一个续跑控制器（见 ORYN.md「例外清单」）。
 * 用真实 RPC 进程与会话，只有模型是脚本化的（fixtures/goal-rpc-agent.ts）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { RpcGoalState, RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

interface Frame {
	type: string;
	id?: string;
	success?: boolean;
	error?: string;
	data?: unknown;
}

const FIXTURE = path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts");

/** 直接收发 RPC 帧：`RpcClient` 没有 `set_goal` 方法。 */
class GoalRpc {
	readonly #child;
	readonly #frames: Frame[] = [];
	#waiters: Array<{ match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
	#nextId = 0;

	constructor(cwd: string, script: string, continuation: boolean) {
		this.#child = Bun.spawn([process.execPath, FIXTURE], {
			cwd,
			env: {
				...Bun.env,
				PI_CODING_AGENT_DIR: cwd,
				PI_NO_TITLE: "1",
				GOAL_RPC_CONTINUATION: continuation ? "1" : "0",
				GOAL_RPC_SCRIPT: script,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		void this.#read();
	}

	async #read(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.#child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (!line.startsWith("{")) continue;
				const frame = JSON.parse(line) as Frame;
				this.#frames.push(frame);
				this.#waiters = this.#waiters.filter(waiter => {
					if (!waiter.match(frame)) return true;
					waiter.resolve(frame);
					return false;
				});
			}
		}
	}

	/** 从现在起第一个符合的帧；先调用再触发。 */
	next(match: (frame: Frame) => boolean): Promise<Frame> {
		const { promise, resolve } = Promise.withResolvers<Frame>();
		this.#waiters.push({ match, resolve });
		return withTimeout(promise, 15_000, "timed out waiting for an RPC frame");
	}

	async send(command: Record<string, unknown>): Promise<Frame> {
		const id = `t${this.#nextId++}`;
		const response = this.next(frame => frame.type === "response" && frame.id === id);
		this.#child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		await this.#child.stdin.flush();
		return await response;
	}

	async data<T>(command: Record<string, unknown>): Promise<T> {
		const response = await this.send(command);
		if (!response.success) throw new Error(`${String(command.type)} failed: ${response.error}`);
		return response.data as T;
	}

	/** 发命令并等它引发的活动全部结束。 */
	async settle(command: Record<string, unknown>): Promise<void> {
		const settled = this.next(frame => frame.type === "session_settled");
		await this.data(command);
		await settled;
	}

	async tools(): Promise<string[]> {
		const state = await this.data<RpcSessionState>({ type: "get_state", includeDump: true });
		return state.dumpTools?.map(tool => tool.name) ?? [];
	}

	async messages(): Promise<AgentMessage[]> {
		return (await this.data<{ messages: AgentMessage[] }>({ type: "get_messages" })).messages;
	}

	async continuations(): Promise<number> {
		const messages = await this.messages();
		return messages.filter(message => message.role === "custom" && message.customType === "goal-continuation").length;
	}

	async userTexts(): Promise<string[]> {
		return (await this.messages()).flatMap(message => {
			if (message.role !== "user") return [];
			if (typeof message.content === "string") return [message.content];
			return [message.content.map(block => (block.type === "text" ? block.text : "")).join("")];
		});
	}

	async stop(): Promise<void> {
		this.#child.kill();
		await this.#child.exited;
	}
}

let rpc: GoalRpc | undefined;
let directory: string | undefined;

afterEach(async () => {
	await rpc?.stop();
	rpc = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

async function start(script: "complete" | "idle" | "slow", continuation: boolean): Promise<GoalRpc> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "oryn-set-goal-"));
	rpc = new GoalRpc(directory, script, continuation);
	await rpc.data({ type: "get_state" });
	return rpc;
}

describe("set_goal", () => {
	test.each([
		["set_goal", { type: "set_goal", objective: "ship it" }],
		["goal create", { type: "goal", op: "create", objective: "ship it" }],
	])(
		"a goal from %s stops after one continuation without progress",
		async (_name, command) => {
			const client = await start("idle", true);
			await client.settle(command);
			expect(await client.continuations()).toBe(1);
			// 重复的控制器在回合结束 800ms 后才再次续跑，且不计入安定状态，没有可等的信号；
			// 它在子进程里，假定时器管不到，只能真实等过这段时间。
			await Bun.sleep(1_200);
			expect(await client.continuations()).toBe(1);
			expect(await client.data<RpcGoalState>({ type: "get_goal" })).toMatchObject({ status: "active" });
		},
		30_000,
	);

	test("runs the objective once, continues to completion, and gives back the goal tool", async () => {
		const client = await start("complete", true);
		const before = await client.tools();
		await client.settle({ type: "set_goal", objective: "finish the task" });
		expect(await client.data<RpcGoalState>({ type: "get_goal" })).toEqual({ enabled: false });
		expect(await client.userTexts()).toEqual(["finish the task"]);
		expect(await client.continuations()).toBe(1);
		expect(await client.tools()).toEqual(before);
	}, 30_000);

	test("replace, budget, pause, resume and drop act on the one goal", async () => {
		const client = await start("idle", false);
		const before = await client.tools();
		await client.settle({ type: "set_goal", objective: "first", tokenBudget: 5000 });
		expect(await client.data<RpcGoalState>({ type: "get_goal" })).toMatchObject({ tokenBudget: 5000 });
		await client.settle({ type: "set_goal", objective: "second", tokenBudget: 7000 });
		expect(await client.userTexts()).toEqual(["first", "second"]);
		expect(await client.data<RpcGoalState>({ type: "get_goal" })).toMatchObject({
			objective: "second",
			tokenBudget: 7000,
		});
		expect((await client.data<RpcGoalState>({ type: "set_goal", tokenBudget: null })).tokenBudget).toBeUndefined();
		expect(await client.send({ type: "set_goal", tokenBudget: 0 })).toMatchObject({ success: false });

		expect(await client.data<RpcGoalState>({ type: "set_goal", action: "pause" })).toMatchObject({
			enabled: false,
			status: "paused",
		});
		expect(await client.tools()).toEqual(before);
		expect(await client.send({ type: "set_goal", objective: "third" })).toMatchObject({ success: false });
		// 前端按这几句原文给出中文说明。
		expect(await client.send({ type: "set_goal", action: "pause" })).toMatchObject({
			error: "No active goal to pause.",
		});
		expect(await client.send({ type: "set_goal", tokenBudget: 10 })).toMatchObject({ error: "No active goal." });

		expect(await client.data<RpcGoalState>({ type: "set_goal", action: "resume" })).toMatchObject({
			status: "active",
		});
		expect(await client.tools()).toContain("goal");
		expect(await client.send({ type: "set_goal", action: "resume" })).toMatchObject({
			error: "No paused goal to resume.",
		});
		expect(await client.data<RpcGoalState>({ type: "set_goal", action: "drop" })).toEqual({ enabled: false });
		expect(await client.tools()).toEqual(before);
		expect(await client.send({ type: "set_goal", action: "drop" })).toMatchObject({ error: "No goal to drop." });
	}, 30_000);

	test("a host abort of the first turn pauses the goal and starts no further turn", async () => {
		const client = await start("slow", true);
		const started = client.next(frame => frame.type === "agent_start");
		await client.data({ type: "set_goal", objective: "long task" });
		await started;
		await client.data({ type: "prompt", message: "/goaltest-await-stall" });
		await client.data({ type: "abort" });
		expect(await client.data<RpcGoalState>({ type: "get_goal" })).toMatchObject({ status: "paused" });
		expect(await client.continuations()).toBe(0);
	}, 30_000);

	test("set during a running turn, the goal continues after that turn without a second objective prompt", async () => {
		const client = await start("slow", true);
		const started = client.next(frame => frame.type === "agent_start");
		await client.data({ type: "prompt", message: "first, stalls" });
		await started;
		await client.data({ type: "prompt", message: "/goaltest-await-stall" });
		await client.data({ type: "set_goal", objective: "ship it" });
		await client.settle({ type: "prompt", message: "/goaltest-release" });
		expect(await client.userTexts()).toEqual(["first, stalls"]);
		expect(await client.continuations()).toBe(1);
		expect(await client.data<RpcGoalState>({ type: "get_goal" })).toMatchObject({
			objective: "ship it",
			status: "active",
		});
	}, 30_000);
});
