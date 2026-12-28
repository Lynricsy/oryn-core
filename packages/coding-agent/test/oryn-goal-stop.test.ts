/**
 * Oryn：回合绑定的中止与目标的自动续跑（modes/rpc/oryn-turn.ts、rpc-goal.ts）。
 * 停止之后不能又自己续跑；拒绝停止时要说得出现在在跑、或即将开始的是哪一轮。
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

const FIXTURE = path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts");

class Client {
	readonly #child;
	readonly frames: Frame[] = [];
	readonly #watchers = new Set<(frame: Frame) => void>();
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
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of this.#child.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("{")) continue;
				const frame = JSON.parse(line) as Frame;
				this.frames.push(frame);
				for (const watch of [...this.#watchers]) watch(frame);
			}
		}
	}

	/** 从现在起第一个符合的帧。 */
	next(match: (frame: Frame) => boolean): Promise<Frame> {
		const { promise, resolve } = Promise.withResolvers<Frame>();
		const watch = (frame: Frame): void => {
			if (!match(frame)) return;
			this.#watchers.delete(watch);
			resolve(frame);
		};
		this.#watchers.add(watch);
		return withTimeout(promise, 15_000, "timed out waiting for an RPC frame");
	}

	/** 每收到一帧就在同一个同步段里看一眼，符合时立即写出命令：尽量落在续跑排好、还没开始的那一刻。 */
	sendWhen(match: (frame: Frame) => Frame | undefined): Promise<Frame> {
		const id = `t${this.#nextId++}`;
		const response = this.next(frame => frame.type === "response" && frame.id === id);
		const watch = (frame: Frame): void => {
			const command = match(frame);
			if (!command) return;
			this.#watchers.delete(watch);
			this.#write({ ...command, id });
		};
		this.#watchers.add(watch);
		return response;
	}

	async send(command: Frame): Promise<Frame> {
		const id = `t${this.#nextId++}`;
		const response = this.next(frame => frame.type === "response" && frame.id === id);
		this.#write({ ...command, id });
		return await response;
	}

	#write(command: Frame): void {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		void this.#child.stdin.flush();
	}

	runs(): number {
		return this.frames.filter(frame => frame.type === "agent_start").length;
	}

	async goal(): Promise<unknown> {
		return (await this.send({ type: "get_goal" })).data;
	}

	async tools(): Promise<string[]> {
		const { data } = await this.send({ type: "get_state", includeDump: true });
		const tools = isRecord(data) && Array.isArray(data.dumpTools) ? data.dumpTools : [];
		return tools.map((tool: { name: string }) => tool.name);
	}

	async userTexts(): Promise<string[]> {
		const { data } = await this.send({ type: "get_messages" });
		const { messages } = data as { messages: AgentMessage[] };
		return messages.flatMap(message => {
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

let client: Client | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

async function start(script: "complete" | "idle" | "slow", continuation: boolean): Promise<Client> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "oryn-goal-stop-"));
	client = new Client(directory, script, continuation);
	await client.send({ type: "get_state" });
	return client;
}

const ENTRIES = [
	["set_goal", { type: "set_goal", objective: "ship it" }],
	["goal create", { type: "goal", op: "create", objective: "ship it" }],
	["/goal", { type: "prompt", message: "/goal ship it" }],
] as const;

describe.each(ENTRIES)("%s 开的目标", (_name, command) => {
	for (const continuation of [true, false]) {
		test(`回合中途停止：目标暂停、不再续跑，放弃后收回 goal 工具（${continuation ? "含" : "不含"} rpc 续跑）`, async () => {
			const rpc = await start("slow", continuation);
			const before = await rpc.tools();
			await rpc.send(command);
			// `goal create` 只建目标；不含 rpc 续跑时没有人开始第一轮
			if (command.type === "goal" && !continuation) {
				expect(rpc.runs()).toBe(0);
				expect(await rpc.send({ type: "abort", orynTurn: "none" })).toMatchObject({ code: "turn_ended" });
				return;
			}
			await rpc.send({ type: "prompt", message: "/goaltest-await-stall" });
			const { data } = await rpc.send({ type: "get_state" });
			const turn = isRecord(data) ? data.orynTurn : undefined;
			expect(turn).toBeString();
			expect(await rpc.send({ type: "abort", orynTurn: turn })).toMatchObject({ success: true });
			await Bun.sleep(1_200);
			expect(rpc.runs()).toBe(1);
			expect(await rpc.goal()).toMatchObject({ enabled: false, status: "paused" });
			// 目标只是暂停，工具留着；放弃目标时收回
			await rpc.send({ type: "goal", op: "drop" });
			expect(await rpc.goal()).toMatchObject({ enabled: false });
			expect(await rpc.tools()).toEqual(before);
		}, 30_000);
	}

	test("停在续跑交接处：停住就不再续跑；没停住就如实说换了回合，且不停下一轮", async () => {
		const rpc = await start("idle", true);
		const ended: { turn?: unknown } = {};
		const answer = rpc.sendWhen(frame => {
			if (frame.type === "oryn_turn" && typeof frame.turn === "string") ended.turn ??= frame.turn;
			return frame.type === "agent_end" ? { type: "abort", orynTurn: ended.turn } : undefined;
		});
		void rpc.send(command);
		const response = await answer;
		const settled = rpc.runs();
		await Bun.sleep(1_200);
		if (response.success) {
			expect(rpc.runs()).toBe(settled);
		} else {
			expect(["turn_changed", "turn_ended"]).toContain(String(response.code));
			// 被拒绝的停止不影响已经开始的那一轮：它自己跑完，没有被中止
			const aborted = rpc.frames.filter(
				frame => frame.type === "message_end" && isRecord(frame.message) && frame.message.stopReason === "aborted",
			);
			expect(aborted).toEqual([]);
			if (response.code === "turn_ended") expect(rpc.runs()).toBe(settled);
		}
	}, 30_000);
});
