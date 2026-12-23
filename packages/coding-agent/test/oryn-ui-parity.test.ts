/**
 * Oryn UI-command parity over RPC (see ORYN.md「例外清单」): loop prompt capture on `prompt`,
 * `/omfg` rule preview, `oryn_cancel_job`, `textModeExecutable` on available commands,
 * `set_plan_mode` goal/vibe exclusion, the `mounted` flag on `get_active_tools`, and the
 * `oryn_composer_prediction` frame (pushed after a turn, withdrawn when a command rewrites the context).
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { OrynCancelJobResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-ui-parity";
import { buildRpcActiveTools } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-reports";
import { RPC_OMFG_UI_KEY, runRpcOmfg } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-omfg";
import type {
	RpcActiveToolsResult,
	RpcAvailableSlashCommand,
	RpcJobsResult,
	RpcLoopModeState,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

interface Frame {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	error?: string;
	data?: unknown;
	[key: string]: unknown;
}

const FIXTURE = path.join(import.meta.dir, "fixtures", "oryn-ui-parity-rpc-agent.ts");

/** Line-level driver for the fixture: every stdout frame is kept so tests can assert on pushes, not just responses. */
class FixtureRpc {
	readonly frames: Frame[] = [];
	readonly #child: ReturnType<typeof Bun.spawn>;
	#waiters: Array<{ match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
	#nextId = 0;

	constructor(cwd: string, env: Record<string, string>) {
		this.#child = Bun.spawn([process.execPath, FIXTURE], {
			cwd,
			env: { ...Bun.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", PI_NO_PTY: "1", ...env },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		void this.#read(this.#child.stdout as ReadableStream<Uint8Array>);
	}

	async #read(stdout: ReadableStream<Uint8Array>): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line.startsWith("{")) continue;
				const frame = JSON.parse(line) as Frame;
				this.frames.push(frame);
				this.#waiters = this.#waiters.filter(waiter => {
					if (!waiter.match(frame)) return true;
					waiter.resolve(frame);
					return false;
				});
			}
		}
	}

	waitFor(match: (frame: Frame) => boolean, timeoutMs = 30_000): Promise<Frame> {
		const seen = this.frames.find(match);
		if (seen) return Promise.resolve(seen);
		const { promise, resolve } = Promise.withResolvers<Frame>();
		this.#waiters.push({ match, resolve });
		return withTimeout(promise, timeoutMs, "timed out waiting for an RPC frame");
	}

	async send(command: Record<string, unknown>): Promise<Frame> {
		const id = `t${this.#nextId++}`;
		const stdin = this.#child.stdin;
		if (!stdin || typeof stdin === "number") throw new Error("expected piped stdin");
		stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		await stdin.flush();
		return this.waitFor(frame => frame.type === "response" && frame.id === id);
	}

	async data<T = unknown>(command: Record<string, unknown>): Promise<T> {
		const response = await this.send(command);
		if (!response.success) throw new Error(`${String(command.type)} failed: ${response.error}`);
		return response.data as T;
	}

	stop(): void {
		this.#child.kill();
	}
}

let rpc: FixtureRpc | undefined;
const directories: string[] = [];

async function start(env: Record<string, string> = {}): Promise<FixtureRpc> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "oryn-ui-parity-"));
	directories.push(directory);
	rpc = new FixtureRpc(directory, env);
	return rpc;
}

beforeAll(async () => {
	await initTheme();
});

afterEach(async () => {
	rpc?.stop();
	rpc = undefined;
	for (const directory of directories.splice(0)) await removeWithRetries(directory);
});

function userTexts(messages: AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

/** 发给模型的消息形状：user 取正文，custom 取 customType，其余只记角色。 */
function messageShapes(messages: AgentMessage[]): string[] {
	return messages.map(message => {
		if (message.role === "user") return `user:${userTexts([message]).join("")}`;
		if (message.role === "custom") return `custom:${message.customType}`;
		return message.role;
	});
}

/** 等 loop 关闭（次数耗尽），再取当前会话的消息形状。 */
async function shapesAfterLoopOff(client: FixtureRpc): Promise<string[]> {
	await client.waitFor(
		frame => frame.type === "loop_mode_update" && (frame.state as RpcLoopModeState).state === "off",
	);
	const { messages } = await client.data<{ messages: AgentMessage[] }>({ type: "get_messages" });
	return messageShapes(messages);
}

describe("loop mode over RPC", () => {
	test("the next idle prompt after enabling becomes the loop prompt and re-runs", async () => {
		const client = await start();
		const enabled = await client.data<RpcLoopModeState>({ type: "set_loop_mode", enabled: true, args: "1" });
		expect(enabled.state).toBe("waiting");

		// A local extension command never reaches the model, so it does not arm the loop (TUI parity).
		await client.data({ type: "prompt", message: "/oryntest-noop" });
		expect((await client.data<RpcLoopModeState>({ type: "get_loop_mode" })).state).toBe("waiting");

		await client.data({ type: "prompt", message: "say hi" });
		await client.waitFor(
			frame =>
				frame.type === "loop_mode_update" &&
				(frame.state as RpcLoopModeState).state === "running" &&
				(frame.state as RpcLoopModeState).prompt === "say hi",
		);
		// "1" allows one re-run after the user's turn, then the loop turns itself off.
		await client.waitFor(
			frame => frame.type === "loop_mode_update" && (frame.state as RpcLoopModeState).state === "off",
		);
		const { messages } = await client.data<{ messages: AgentMessage[] }>({ type: "get_messages" });
		expect(userTexts(messages)).toEqual(["say hi", "say hi"]);
	}, 60_000);

	test("a skill command sent in loop mode becomes the loop prompt and every iteration re-runs the skill", async () => {
		const client = await start();
		await client.data({ type: "set_loop_mode", enabled: true, args: "1" });
		await client.data({ type: "prompt", message: "/skill:hello" });
		await client.waitFor(
			frame =>
				frame.type === "loop_mode_update" &&
				(frame.state as RpcLoopModeState).state === "running" &&
				(frame.state as RpcLoopModeState).prompt === "/skill:hello",
		);
		// 第 2 轮必须重新走 skill 派发，而不是把 `/skill:hello` 当普通文本发给模型。
		expect(await shapesAfterLoopOff(client)).toEqual([
			"custom:skill-prompt",
			"assistant",
			"custom:skill-prompt",
			"assistant",
		]);
	}, 60_000);

	test("an inline skill prompt in set_loop_mode args runs the skill on every iteration", async () => {
		const client = await start();
		await client.data({ type: "set_loop_mode", enabled: true, args: "1 /skill:hello" });
		expect(await shapesAfterLoopOff(client)).toEqual([
			"custom:skill-prompt",
			"assistant",
			"custom:skill-prompt",
			"assistant",
		]);
	}, 60_000);

	test("loop.mode=reset re-runs the skill in the fresh session", async () => {
		const client = await start({ ORYN_LOOP_MODE: "reset" });
		await client.data({ type: "set_loop_mode", enabled: true, args: "1" });
		await client.data({ type: "prompt", message: "/skill:hello" });
		// reset 后的新会话里只有这一轮：skill 指令，不是字面 `/skill:hello`。
		expect(await shapesAfterLoopOff(client)).toEqual(["custom:skill-prompt", "assistant"]);
	}, 60_000);

	test("a skill submitted while streaming becomes the loop prompt and the iteration re-runs the skill", async () => {
		const client = await start({ ORYN_RPC_HOLD_FIRST_TURN: "1" });
		await client.data({ type: "set_loop_mode", enabled: true, args: "1" });
		await client.data({ type: "prompt", message: "say hi" });
		// 首个模型回合被夹具挂住，此时提交的 skill 是流式中的引导消息。
		await client.waitFor(frame => frame.type === "agent_start");
		await client.data({ type: "prompt", message: "/skill:hello" });
		expect((await client.data<RpcLoopModeState>({ type: "get_loop_mode" })).prompt).toBe("/skill:hello");
		await client.data({ type: "prompt", message: "/oryntest-release" });
		expect(await shapesAfterLoopOff(client)).toEqual([
			"user:say hi",
			"assistant",
			"custom:skill-prompt",
			"assistant",
			"custom:skill-prompt",
			"assistant",
		]);
	}, 60_000);
});

describe("`/loop` text command beside set_loop_mode", () => {
	const loopState = async (client: FixtureRpc) =>
		(await client.data<{ loop: { state: string } | null }>({ type: "get_state" })).loop?.state ?? "off";
	const hostLoopState = async (client: FixtureRpc) =>
		(await client.data<RpcLoopModeState>({ type: "get_loop_mode" })).state;
	const commandOutput = (client: FixtureRpc, text: string) =>
		client.waitFor(frame => frame.type === "command_output" && String(frame.text).includes(text));

	test("a set_loop_mode loop answers /loop: a prompt is refused and a bare /loop ends it", async () => {
		const client = await start();
		await client.data({ type: "set_loop_mode", enabled: true, args: "3" });

		await client.data({ type: "prompt", message: "/loop 2 say hi" });
		await commandOutput(client, "Loop mode is already on.");
		expect(await loopState(client)).toBe("off");
		expect(await hostLoopState(client)).toBe("waiting");

		await client.data({ type: "prompt", message: "/loop" });
		await commandOutput(client, "Loop mode disabled.");
		expect(await loopState(client)).toBe("off");
		expect(await hostLoopState(client)).toBe("off");
	}, 60_000);

	test("a /loop loop blocks set_loop_mode from turning on, and set_loop_mode off ends it", async () => {
		const client = await start();
		await client.data({ type: "prompt", message: "/loop 3" });
		expect(await loopState(client)).toBe("waiting");

		const refused = await client.send({ type: "set_loop_mode", enabled: true });
		expect(refused.success).toBe(false);
		expect(await hostLoopState(client)).toBe("off");

		await client.data({ type: "set_loop_mode", enabled: false });
		expect(await loopState(client)).toBe("off");
	}, 60_000);
});

describe("precise mode over RPC", () => {
	test("reports support even when off and only journals and announces real changes", async () => {
		const client = await start();
		expect(await client.data({ type: "get_state" })).toMatchObject({ preciseModeEnabled: false });
		const set = (enabled: unknown) => client.send({ type: "set_precise_mode", enabled });
		const updates = () => client.frames.filter(frame => frame.type === "config_update");
		const before = updates().length;
		expect(await set("false")).toMatchObject({ success: false });
		expect(await client.data({ type: "get_precise_mode" })).toEqual({ enabled: false });
		expect(await set(true)).toMatchObject({ success: true, data: { enabled: true } });
		expect(await client.data({ type: "get_state" })).toMatchObject({ preciseModeEnabled: true });
		expect(await set(true)).toMatchObject({ success: true, data: { enabled: true } });
		expect(updates()).toHaveLength(before + 1);
		expect(await set(false)).toMatchObject({ success: true, data: { enabled: false } });
		expect(await client.data({ type: "get_precise_mode" })).toEqual({ enabled: false });
		expect(updates()).toHaveLength(before + 2);
		const { entries } = await client.data<{ entries: { type: string; mode?: string }[] }>({ type: "get_entries" });
		expect(entries.filter(entry => entry.type === "mode_change").map(entry => entry.mode)).toEqual([
			"precise",
			"none",
		]);
	}, 60_000);

	test("blocks plan, vibe, both goal APIs and the guided interview without dropping precise", async () => {
		const client = await start();
		await client.data({ type: "set_precise_mode", enabled: true });
		for (const command of [
			{ type: "set_plan_mode", enabled: true },
			{ type: "set_vibe_mode", enabled: true },
			{ type: "goal", op: "create", objective: "ship it" },
			{ type: "goal", op: "resume" },
			{ type: "set_goal", objective: "ship it" },
			{ type: "guided_goal" },
		]) {
			expect(await client.send(command)).toMatchObject({ success: false, error: "Exit precise mode first." });
		}
		expect(await client.data({ type: "get_state" })).toMatchObject({ preciseModeEnabled: true, goal: null });
		expect(await client.data({ type: "get_messages" })).toMatchObject({ messages: [] });
	}, 60_000);

	test("refuses to enter while plan, vibe or an active or paused goal owns the session", async () => {
		const client = await start();
		const enter = () => client.send({ type: "set_precise_mode", enabled: true });
		for (const mode of ["plan", "vibe"]) {
			const type = `set_${mode}_mode`;
			await client.data({ type, enabled: true });
			expect(await enter()).toMatchObject({ success: false, error: `Exit ${mode} mode first.` });
			await client.data({ type, enabled: false });
		}
		await client.data({ type: "goal", op: "create", objective: "ship it" });
		expect(await enter()).toMatchObject({ success: false, error: "Exit goal mode first." });
		await client.data({ type: "goal", op: "pause" });
		expect(await enter()).toMatchObject({ success: false, error: "Exit goal mode first." });
		await client.data({ type: "goal", op: "drop" });
		expect(await enter()).toMatchObject({ success: true, data: { enabled: true } });
	}, 60_000);

	test("tool-free sessions refuse activation but can still disable precise", async () => {
		const client = await start({ ORYN_NO_TOOLS: "1" });
		expect(await client.send({ type: "set_precise_mode", enabled: true })).toMatchObject({
			success: false,
			code: "mode_unavailable_in_chat",
		});
		expect(await client.data({ type: "set_precise_mode", enabled: false })).toEqual({ enabled: false });
	}, 60_000);
});

describe("set_plan_mode exclusion", () => {
	test("refuses to arm plan mode while vibe mode is on", async () => {
		const client = await start();
		await client.data({ type: "set_vibe_mode", enabled: true });
		const refused = await client.send({ type: "set_plan_mode", enabled: true });
		expect(refused).toMatchObject({ success: false, error: "Exit vibe mode first." });
		expect((await client.data<{ planModeEnabled: boolean }>({ type: "get_state" })).planModeEnabled).toBe(false);
		// Disarming stays legal.
		expect((await client.send({ type: "set_plan_mode", enabled: false })).success).toBe(true);

		await client.data({ type: "set_vibe_mode", enabled: false });
		expect(await client.data({ type: "set_plan_mode", enabled: true })).toMatchObject({ enabled: true });
	}, 60_000);

	test("refuses to arm plan mode while a goal is active or paused", async () => {
		const client = await start();
		await client.data({ type: "set_goal", objective: "ship it" });
		expect(await client.send({ type: "set_plan_mode", enabled: true })).toMatchObject({
			success: false,
			error: "Exit goal mode first.",
		});
		await client.data({ type: "set_goal", action: "pause" });
		expect(await client.send({ type: "set_plan_mode", enabled: true })).toMatchObject({
			success: false,
			error: "Exit goal mode first.",
		});
		await client.data({ type: "set_goal", action: "drop" });
		expect(await client.data({ type: "set_plan_mode", enabled: true })).toMatchObject({ enabled: true });
	}, 60_000);
});

describe("oryn_cancel_job", () => {
	test("cancels only running jobs this session owns; get_jobs marks them cancellable", async () => {
		const client = await start({ ORYN_RPC_JOBS: "1" });
		const before = await client.data<RpcJobsResult>({ type: "get_jobs" });
		const ownRow = before.tree?.find(row => row.job?.id === "own-job");
		expect(ownRow).toMatchObject({ depth: 0, cancellable: true });
		expect(ownRow?.job).toMatchObject({ status: "running", label: "sleep forever" });
		expect(typeof ownRow?.job?.startTime).toBe("number");
		expect(before.tree?.find(row => row.job?.id === "foreign-job")?.cancellable).toBeUndefined();

		expect(await client.send({ type: "oryn_cancel_job", jobId: "" })).toMatchObject({
			success: false,
			error: "oryn_cancel_job requires a non-empty jobId",
		});
		const cancel = (jobId: string) => client.data<OrynCancelJobResult>({ type: "oryn_cancel_job", jobId });
		expect(await cancel("foreign-job")).toEqual({ cancelled: false });
		expect(await cancel("no-such-job")).toEqual({ cancelled: false });
		expect(await cancel("own-job")).toEqual({ cancelled: true });
		expect(await cancel("own-job")).toEqual({ cancelled: false });

		const after = await client.data<RpcJobsResult>({ type: "get_jobs" });
		const cancelledRow = after.tree?.find(row => row.job?.id === "own-job");
		expect(cancelledRow?.job?.status).toBe("cancelled");
		expect(cancelledRow?.cancellable).toBeUndefined();
	}, 60_000);
});

describe("get_available_commands", () => {
	test("declares textModeExecutable: false on TUI-only builtins", async () => {
		const client = await start();
		const { commands } = await client.data<{ commands: RpcAvailableSlashCommand[] }>({
			type: "get_available_commands",
		});
		expect(commands.find(command => command.name === "hotkeys")?.textModeExecutable).toBe(false);
		expect(commands.find(command => command.name === "compact")?.textModeExecutable).toBe(true);
	}, 60_000);
});

describe("get_active_tools", () => {
	test("flags xd:// mounted entries and leaves top-level tools unflagged", () => {
		const session = {
			agent: { state: { tools: [{ name: "read", description: "Read files" }] } },
			hasBuiltInTool: (name: string) => name === "read",
			getToolCommandEntries: () => [{ name: "read", summary: "Read device" }],
		} as unknown as AgentSession;
		const result: RpcActiveToolsResult = buildRpcActiveTools(session);
		expect(result.tools).toStrictEqual([
			{ name: "read", description: "Read files", source: "builtin" },
			{ name: "read", description: "Read device", source: "builtin", mounted: true },
		]);
	});
});

describe("/omfg over RPC", () => {
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const RULE = {
		name: "ts-no-any",
		description: "No any in TS edits",
		condition: ": any",
		scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
		body: "Use `unknown` instead.",
	};

	function assistant(content: AssistantMessage["content"]): AssistantMessage {
		return {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage,
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	interface UiCall {
		method: string;
		args: unknown[];
	}

	async function runOmfg(options: { matching: boolean; confirm: boolean }) {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "oryn-omfg-"));
		directories.push(root);
		const calls: UiCall[] = [];
		const record =
			(method: string, answer?: unknown) =>
			(...args: unknown[]) => {
				calls.push({ method, args });
				return answer;
			};
		const ui = {
			setStatus: record("setStatus"),
			setWidget: record("setWidget"),
			confirm: record("confirm", Promise.resolve(options.confirm)),
			select: record("select", Promise.resolve("This project (.omp/rules)")),
			input: record("input", Promise.resolve(undefined)),
		} as unknown as ExtensionUIContext;
		const messages: AgentMessage[] = options.matching
			? [
					assistant([
						{
							type: "toolCall",
							id: "call-1",
							name: "edit",
							arguments: { path: "src/example.ts", content: "const value: any = input;" },
						},
					]),
				]
			: [];
		const session = {
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			runEphemeralTurn: async () => ({ replyText: JSON.stringify(RULE), assistantMessage: assistant([]) }),
			messages,
			agent: { state: { tools: [] } },
			ruleJudge: () => undefined,
			ttsrManager: { addRule: () => true },
			sessionManager: { getCwd: () => root },
			settings: { getAgentDir: () => path.join(root, "agent") },
		} as unknown as AgentSession;
		const result = await runRpcOmfg(session, ui, "stop using any");
		return { result, calls };
	}

	function widgets(calls: UiCall[]): Array<string[] | undefined> {
		return calls
			.filter(call => call.method === "setWidget" && call.args[0] === RPC_OMFG_UI_KEY)
			.map(call => call.args[1] as string[] | undefined);
	}

	test("previews the validated rule and reports progress before asking where to save", async () => {
		const { result, calls } = await runOmfg({ matching: true, confirm: true });
		expect(result.state).toBe("saved");

		const selectAt = calls.findIndex(call => call.method === "select");
		const shownBeforeSelect = widgets(calls.slice(0, selectAt)).at(-1);
		expect(shownBeforeSelect?.[0]).toBe("TTSR rule — matches this conversation");
		expect(shownBeforeSelect?.join("\n")).toContain("Use `unknown` instead.");
		expect(shownBeforeSelect?.join("\n")).toContain("condition:");

		const statuses = calls
			.filter(call => call.method === "setStatus" && call.args[0] === RPC_OMFG_UI_KEY)
			.map(call => call.args[1]);
		expect(statuses).toContain("/omfg · Attempt 1/3 · generating…");
		// Both host surfaces are cleared once the workflow ends.
		expect(statuses.at(-1)).toBeUndefined();
		expect(widgets(calls).at(-1)).toBeUndefined();
	});

	test("an unconfirmed rule carries its text into the save-anyway confirmation", async () => {
		const { result, calls } = await runOmfg({ matching: false, confirm: false });
		expect(result.state).toBe("rejected");

		const confirm = calls.find(call => call.method === "confirm");
		expect(confirm?.args[0]).toBe("Validation");
		expect(String(confirm?.args[1])).toStartWith("Couldn't confirm this rule matches the conversation. Save anyway?");
		expect(String(confirm?.args[1])).toContain("Use `unknown` instead.");
		const confirmAt = calls.indexOf(confirm as UiCall);
		expect(widgets(calls.slice(0, confirmAt)).at(-1)?.[0]).toBe(
			"TTSR rule — could not confirm a match in this conversation",
		);
	});
});

describe("composer prediction over RPC", () => {
	/** 推送过的预测帧的 choices，按到达顺序。 */
	function predictions(client: FixtureRpc): unknown[] {
		return client.frames.filter(frame => frame.type === "oryn_composer_prediction").map(frame => frame.choices);
	}

	/** 发一条 prompt，等它结束后的预测推送到达（之前的预测帧不算）。 */
	async function promptAndAwaitPrediction(client: FixtureRpc, message: string): Promise<void> {
		const before = client.frames.length;
		await client.data({ type: "prompt", message });
		await client.waitFor(
			frame =>
				client.frames.indexOf(frame) >= before &&
				frame.type === "oryn_composer_prediction" &&
				Array.isArray(frame.choices) &&
				frame.choices.length > 0,
		);
	}

	test("a completed turn pushes the prediction and clear_context withdraws it before responding", async () => {
		const client = await start({ ORYN_COMPOSER_PREDICTIONS: "1" });
		await promptAndAwaitPrediction(client, "hello");
		expect(predictions(client)).toEqual([["ok"]]);

		const response = await client.send({ type: "clear_context" });
		expect(response.success).toBe(true);
		const withdrawn = client.frames.findIndex(
			frame => frame.type === "oryn_composer_prediction" && Array.isArray(frame.choices) && !frame.choices.length,
		);
		expect(withdrawn).toBeGreaterThanOrEqual(0);
		expect(withdrawn).toBeLessThan(client.frames.indexOf(response));
		expect(predictions(client)).toEqual([["ok"], []]);
	}, 60_000);

	test("navigating the tree away from the predicted message withdraws the prediction", async () => {
		const client = await start({ ORYN_COMPOSER_PREDICTIONS: "1" });
		await promptAndAwaitPrediction(client, "first");
		await promptAndAwaitPrediction(client, "second");
		const { messages } = await client.data<{ messages: Array<AgentMessage & { entryId?: string }> }>({
			type: "get_messages",
		});
		const firstReply = messages.find(message => message.role === "assistant")?.entryId;
		if (!firstReply) throw new Error("expected the first assistant reply to carry an entry id");
		const before = predictions(client).length;

		await client.data({ type: "navigate_tree", entryId: firstReply });

		expect(predictions(client).slice(before)).toEqual([[]]);
	}, 60_000);
});

describe("idle compaction plan over rpc-ui", () => {
	test("session_settled carries the armed plan and get_state reports the same plan", async () => {
		const client = await start({ ORYN_RPC_UI: "1", ORYN_IDLE_COMPACTION: "1" });
		const before = Date.now();
		await client.data({ type: "prompt", message: "hello" });
		const settled = await client.waitFor(frame => frame.type === "session_settled");

		const plan = settled.idleMaintenance as { compactionAt?: number; compacting: boolean } | undefined;
		expect(plan?.compacting).toBe(false);
		// No long-tier cache entry: the configured one-hour delay, counted from the quiet stretch.
		expect(plan?.compactionAt).toBeGreaterThanOrEqual(before + 3_600_000);
		const state = await client.data<{ idleMaintenance?: unknown }>({ type: "get_state" });
		expect(state.idleMaintenance).toEqual(plan);
	}, 60_000);

	test("plain rpc mode does not enable idle maintenance", async () => {
		const client = await start({ ORYN_IDLE_COMPACTION: "1" });
		await client.data({ type: "prompt", message: "hello" });
		const settled = await client.waitFor(frame => frame.type === "session_settled");

		expect(settled.idleMaintenance).toBeUndefined();
		const state = await client.data<{ idleMaintenance?: unknown }>({ type: "get_state" });
		expect(state.idleMaintenance).toBeUndefined();
	}, 60_000);
});

describe("回合绑定的中止（orynTurn）", () => {
	const turnOf = (frame: Frame) => (frame as unknown as { turn: string | null }).turn;

	test("别的回合的中止不生效；当前回合的停得住循环模式，并只在真的停了时留下不进上下文的记录", async () => {
		const client = await start({ ORYN_RPC_HOLD_FIRST_TURN: "1" });
		await client.data({ type: "set_loop_mode", enabled: true });
		await client.data({ type: "prompt", message: "first" });
		const turn = turnOf(await client.waitFor(f => f.type === "oryn_turn" && turnOf(f) !== null));
		await client.waitFor(f => f.type === "message_start" && (f.message as AgentMessage).role === "user");
		const notice = { customType: "stop-note", content: "stopped by test" };

		// abort_and_deliver_queue 没有排队的消息时本来就什么也不做
		for (const type of ["abort", "abort_and_restore_queue", "abort_and_prompt"]) {
			const extra =
				type === "abort_and_prompt" ? { message: "never" } : type === "abort" ? { orynNotice: notice } : {};
			const refused = await client.send({ type, orynTurn: "other", ...extra });
			expect(refused).toMatchObject({ success: false, code: "turn_changed" });
		}
		const running = await client.data<{ isStreaming: boolean; orynTurn: string }>({ type: "get_state" });
		expect(running).toMatchObject({ isStreaming: true, orynTurn: turn });

		await client.data({ type: "abort", orynTurn: turn, orynNotice: notice });
		await client.waitFor(f => f.type === "session_settled");
		const state = await client.data<{ orynTurn: string | null; loopMode?: { paused: boolean } }>({
			type: "get_state",
		});
		expect(state.orynTurn).toBeNull();
		const messages = (await client.data<{ messages: AgentMessage[] }>({ type: "get_messages" })).messages;
		expect(userTexts(messages)).toEqual(["first"]);
		const notes = messages.filter(m => m.role === "custom" && m.customType === "stop-note");
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ content: "stopped by test", excludeFromContext: true });
		expect(await client.send({ type: "abort", orynTurn: turn })).toMatchObject({
			success: false,
			code: "turn_ended",
		});
		// 循环已暂停：没有再开始一轮
		await Bun.sleep(1_200);
		expect(client.frames.filter(f => f.type === "agent_start")).toHaveLength(1);
	}, 30_000);

	for (const [name, begin] of [
		["set_loop_mode", { type: "set_loop_mode", enabled: true }],
		["/loop", undefined],
	] as const) {
		for (const by of ["刚结束的回合", "排好的下一轮"] as const) {
			test(`${name} 的下一轮排好、还没开始：带${by}的中止取消它，之后的消息照常执行`, async () => {
				const client = await start();
				if (begin) await client.data(begin);
				const scheduled = client.waitFor(f => f.type === "oryn_turn" && "next" in f);
				await client.data({ type: "prompt", message: begin ? "again" : "/loop again" });
				const { next } = (await scheduled) as unknown as { next: { id: string; kind: string; after: string } };
				expect(next.kind).toBe("loop");
				const answer = await client.send({
					type: "abort",
					orynTurn: by === "刚结束的回合" ? next.after : next.id,
				});
				// `/loop` 不等 800 毫秒，中止到达时下一轮可能已经开始：那就如实说换了回合，再带现在的标识停
				if (answer.success) {
					expect(answer.data).toEqual({ orynCancelled: "loop" });
				} else {
					expect(name).toBe("/loop");
					expect(answer.code).toBe("turn_changed");
					await client.data({ type: "abort" });
				}
				const runs = () => client.frames.filter(f => f.type === "agent_start").length;
				const before = runs();
				await Bun.sleep(1_200);
				expect(runs()).toBe(before);
				expect(await client.data<{ orynTurn: null }>({ type: "get_state" })).toMatchObject({ orynTurn: null });

				await client.data({ type: "prompt", message: "after stop" });
				await client.waitFor(
					f => f.type === "message_end" && userTexts([f.message as AgentMessage]).includes("after stop"),
				);
			}, 30_000);
		}
	}

	test("上一条结束、排队的下一条开始执行时换标识：迟到的中止停不到下一条", async () => {
		const client = await start({ ORYN_RPC_HOLD_FIRST_TURN: "1" });
		await client.data({ type: "prompt", message: "first" });
		const first = turnOf(await client.waitFor(f => f.type === "oryn_turn" && turnOf(f) !== null));
		await client.waitFor(f => f.type === "message_start" && (f.message as AgentMessage).role === "user");
		await client.data({ type: "follow_up", message: "second" });
		await client.data({ type: "prompt", message: "/oryntest-release" });
		await client.waitFor(f => f.type === "oryn_turn" && turnOf(f) !== null && turnOf(f) !== first);
		const late = await client.send({ type: "abort", orynTurn: first });
		expect(late.success).toBe(false);
		await client.waitFor(f => f.type === "session_settled");
		const messages = (await client.data<{ messages: AgentMessage[] }>({ type: "get_messages" })).messages;
		expect(userTexts(messages)).toEqual(["first", "second"]);
		expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	}, 30_000);

	test("上一条刚结束时用户又发了一条：针对上一条的中止被拒绝，新的一条照常执行", async () => {
		const client = await start();
		await client.data({ type: "prompt", message: "first" });
		const first = turnOf(await client.waitFor(f => f.type === "oryn_turn" && turnOf(f) !== null));
		await client.waitFor(f => f.type === "oryn_turn" && turnOf(f) === null);
		const second = client.send({ type: "prompt", message: "second" });
		expect(await client.send({ type: "abort", orynTurn: first })).toMatchObject({ success: false });
		expect(await second).toMatchObject({ success: true });
		await client.waitFor(f => f.type === "message_end" && userTexts([f.message as AgentMessage]).includes("second"));
	}, 30_000);
});
