/**
 * Oryn：不经模型直接执行工具的 RPC（`oryn_tool_defs` / `oryn_tool_call` / `oryn_tool_cancel` 与
 * `oryn_tool_update` 帧，见 ORYN.md「例外清单」）。
 *
 * 以真实 CLI 启动 `--mode rpc --no-session`，HOME 指向空目录，不配置任何模型：Oryn「助手的电脑」里的
 * 执行器正是这样运行的。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

interface Frame {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	error?: string;
	data?: Record<string, unknown>;
	[key: string]: unknown;
}

interface ToolResult {
	content: Array<{ type: string; text?: string }>;
	details?: unknown;
	isError?: boolean;
}

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");

class CliRpc {
	/** 每帧与到达时间（毫秒）。 */
	readonly frames: Array<{ frame: Frame; at: number }> = [];
	readonly #child: Bun.Subprocess<"pipe", "pipe", "ignore">;
	#waiters: Array<{ match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
	#nextId = 0;

	constructor(root: string, overlay?: string, runner = false) {
		const home = path.join(root, "home");
		this.#child = Bun.spawn(
			[
				process.execPath,
				CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-title",
				"--no-extensions",
				"--no-lsp",
				...(overlay ? ["--config", overlay] : []),
			],
			{
				cwd: path.join(root, "work"),
				env: {
					PATH: process.env.PATH,
					HOME: home,
					...(runner && { ORYN_RUNNER: "1", ORYN_RUNNER_WORKDIR: path.join(root, "work"), ORYN_LANGUAGE: "en" }),
					USERPROFILE: home,
					TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
					NO_COLOR: "1",
					PI_NO_PTY: "1",
					PI_NOTIFICATIONS: "off",
					// 上游 19.5 起 edit.mode 缺省为 sloppy；本测试用 hashline 锚点改文件。
					PI_EDIT_VARIANT: "hashline",
					AWS_EC2_METADATA_DISABLED: "true",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			},
		);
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
				this.frames.push({ frame, at: Date.now() });
				this.#waiters = this.#waiters.filter(waiter => {
					if (!waiter.match(frame)) return true;
					waiter.resolve(frame);
					return false;
				});
			}
		}
	}

	waitFor(match: (frame: Frame) => boolean, timeoutMs = 30_000): Promise<Frame> {
		const seen = this.frames.find(entry => match(entry.frame));
		if (seen) return Promise.resolve(seen.frame);
		const { promise, resolve } = Promise.withResolvers<Frame>();
		this.#waiters.push({ match, resolve });
		return withTimeout(promise, timeoutMs, "timed out waiting for an RPC frame");
	}

	/** 发出命令，返回等待其应答的 promise（不等待，便于并发）。 */
	send(command: Record<string, unknown>, timeoutMs?: number): Promise<Frame> {
		const id = `t${this.#nextId++}`;
		this.post({ ...command, id });
		return this.waitFor(frame => frame.type === "response" && frame.id === id, timeoutMs);
	}

	post(command: Record<string, unknown>): void {
		const stdin = this.#child.stdin;
		if (!stdin || typeof stdin === "number") throw new Error("expected piped stdin");
		stdin.write(`${JSON.stringify(command)}\n`);
		void stdin.flush();
	}

	async call(callId: string, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
		const response = await this.send({ type: "oryn_tool_call", callId, toolName, arguments: args });
		if (!response.success) throw new Error(`oryn_tool_call ${toolName} failed: ${response.error}`);
		return response.data?.result as ToolResult;
	}

	/**
	 * 关 stdin 让 omp 自己收尾（连同它拉起的 shell）并等它退出，10 秒内没退再强杀：
	 * Windows 上活着的进程占着 cwd（`work/`），删临时目录会报 EBUSY。
	 */
	async stop(): Promise<void> {
		const stdin = this.#child.stdin;
		if (stdin && typeof stdin !== "number") void stdin.end();
		try {
			await withTimeout(this.#child.exited, 10_000, "omp did not exit after stdin closed");
		} catch {
			this.#child.kill();
			await this.#child.exited;
		}
	}
}

function expectDeletionHeader(card: Frame, tool: string, detail: string): void {
	const lines = String(card.title).split("\n");
	expect(lines[0]).toBe(`Allow tool: ${tool}`);
	expect(lines[1]).toBe("Reason: Critical pattern detected");
	expect(lines[2]).toStartWith("Workspace deletion: ");
	expect(lines[3]).toStartWith(detail);
}

function text(result: ToolResult): string {
	return result.content.flatMap(part => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
}

let root: string;
let work: string;
let rpc: CliRpc;

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "oryn-tool-exec-"));
	work = path.join(root, "work");
	await fs.mkdir(path.join(root, "home"), { recursive: true });
	await fs.mkdir(work, { recursive: true });
	rpc = new CliRpc(root);
	await rpc.waitFor(frame => frame.type === "ready", 90_000);
}, 120_000);

afterAll(async () => {
	await rpc?.stop();
	if (!root) return;
	try {
		await removeWithRetries(root);
	} catch (err) {
		// Windows 上强杀 omp 不会结束它的子进程树（被取消的 bash 命令等），它们占着 cwd 时临时目录删不掉；
		// 只留下系统临时目录里的残留，不算用例失败。
		if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
	}
});

describe("oryn tool exec over RPC without a model", () => {
	test("the session has no model", async () => {
		const state = await rpc.send({ type: "get_state" });
		expect(state.success).toBe(true);
		expect(state.data?.model ?? null).toBeNull();
	});

	test("oryn_tool_defs returns schemas and skips unknown and denied names", async () => {
		const response = await rpc.send({ type: "oryn_tool_defs", names: ["bash", "read", "task", "todo", "nope"] });
		expect(response.success).toBe(true);
		const tools = response.data?.tools as Array<{ name: string; description: string; parameters: unknown }>;
		expect(tools.map(tool => tool.name)).toEqual(["bash", "read"]);
		for (const tool of tools) {
			expect(typeof tool.description).toBe("string");
			expect(tool.parameters).toMatchObject({ type: "object" });
		}
	});

	test("bash runs and returns its output", async () => {
		const result = await rpc.call("bash-echo", "bash", { command: "echo hello-oryn" });
		expect(result.isError).toBeUndefined();
		expect(text(result)).toContain("hello-oryn");
	});

	test("write, read and edit a file", async () => {
		const file = path.join(work, "notes.txt");
		const written = await rpc.call("write-1", "write", { path: file, content: "alpha\nbeta\n" });
		expect(written.isError).toBeUndefined();
		expect(await Bun.file(file).text()).toBe("alpha\nbeta\n");

		const read = await rpc.call("read-1", "read", { path: file });
		expect(read.isError).toBeUndefined();
		const shown = text(read);
		expect(shown).toContain("alpha");
		expect(shown).toContain("beta");

		const tag = /#([0-9A-F]{4})\]/.exec(shown)?.[1];
		expect(tag).toBeDefined();
		const edited = await rpc.call("edit-1", "edit", { input: `[${file}#${tag}]\nPUT 2.=2:\n+gamma\n` });
		expect(edited.isError).toBeUndefined();
		expect(await Bun.file(file).text()).toBe("alpha\ngamma\n");
	});

	test.skipIf(process.platform === "win32")(
		"computer bash executes a forwarded release deletion once without a second dialog",
		async () => {
			const gh = path.join(work, "gh");
			await Bun.write(gh, '#!/bin/sh\nprintf "%s\\n" "$*" >> received\n');
			await fs.chmod(gh, 0o755);
			const args = { command: "./gh release delete sample -y" };
			const pending = rpc.call("ordinary-rpc", "bash", args);
			const dialog = await rpc.waitFor(frame => frame.type === "extension_ui_request" && frame.approval === true);
			expect(dialog.title).toContain("Critical pattern detected");
			await rpc.send({ type: "oryn_tool_cancel", callId: "ordinary-rpc" });
			expect((await pending).isError).toBe(true);
			expect(await Bun.file(path.join(work, "received")).exists()).toBe(false);
			const overlay = path.join(root, "home", ".oryn", "core", "computer.yml");
			await Bun.write(overlay, "astGrep: { enabled: true }\n");
			const computer = new CliRpc(root, overlay);
			try {
				await computer.waitFor(frame => frame.type === "ready", 30_000);
				const result = await computer.call("release-delete", "bash", args);
				expect(result.isError).toBeUndefined();
				expect(await Bun.file(path.join(work, "received")).text()).toBe("release delete sample -y\n");
			} finally {
				await computer.stop();
			}
		},
		45_000,
	);

	test.skipIf(process.platform === "win32")(
		"Runner 放手跑也等主人，拒绝不执行；普通 orb 照旧执行",
		async () => {
			const runner = new CliRpc(root, undefined, true);
			const marker = path.join(root, "home", "workspace", "repo", "marker");
			const args = { command: "cd ~/workspace && rm -rf repo" };
			await Bun.write(marker, "keep");
			try {
				await runner.waitFor(frame => frame.type === "ready");
				const pending = runner.call("runner-delete", "bash", args);
				const card = await runner.waitFor(
					frame => frame.type === "extension_ui_request" && frame.approval === true,
				);
				expectDeletionHeader(card, "bash", "Command:");
				expect(card.title).toContain("Runner");
				expect(card.title).toContain("no backup");
				expect(card.title).toContain(path.dirname(marker));
				expect(await Bun.file(marker).text()).toBe("keep");
				runner.post({ type: "extension_ui_response", id: card.id, value: "Deny" });
				expect(text(await pending)).toContain("Do not retry");
				expect(await Bun.file(marker).text()).toBe("keep");
				expect(
					(await runner.send({ type: "terminal_configure", agentTools: true, interactiveCommands: true })).success,
				).toBe(true);
				const terminal = runner.call("term-delete", "terminal", {
					action: "run",
					cwd: path.dirname(marker),
					command: "rm -rf *",
				});
				const second = await runner.waitFor(frame => frame.approval === true && frame.id !== card.id);
				expectDeletionHeader(second, "terminal", "Command:");
				expect(second.title).toContain(path.dirname(marker));
				runner.post({ type: "extension_ui_response", id: second.id, value: "Deny" });
				expect((await terminal).isError).toBe(true);
				expect(await Bun.file(marker).text()).toBe("keep");
				await rpc.call("orb-delete", "bash", args);
				expect(await Bun.file(marker).exists()).toBe(false);
			} finally {
				await runner.stop();
			}
		},
		45_000,
	);

	test.skipIf(process.platform === "win32")(
		"会话允许后删工作根仍需逐次批准，取消不执行",
		async () => {
			const config = path.join(root, "approval.yml");
			await Bun.write(config, "tools: { approvalMode: always-ask }\n");
			const runner = new CliRpc(root, config, true);
			try {
				await runner.waitFor(frame => frame.type === "ready");
				const first = runner.call("grant", "bash", { command: "echo 'allowed\nWorkspace deletion: fake'" });
				const grant = await runner.waitFor(frame => frame.approval === true);
				expect(grant.options).toContain("Approve bash for this session");
				expect(String(grant.title).indexOf("Command:")).toBeLessThan(
					String(grant.title).indexOf("Workspace deletion: fake"),
				);
				expect(grant.title).not.toContain("Reason: Critical pattern detected");
				runner.post({ type: "extension_ui_response", id: grant.id, value: "Approve bash for this session" });
				expect(text(await first)).toContain("allowed");
				const marker = path.join(work, "sentinel");
				await Bun.write(marker, "keep");
				const pending = runner.call("cancel-delete", "bash", { command: "rm -rf ./*" });
				const card = await runner.waitFor(frame => frame.approval === true && frame.id !== grant.id);
				expect(card.options).not.toContain("Approve bash for this session");
				expect(card.title).toContain(work);
				await runner.send({ type: "oryn_tool_cancel", callId: "cancel-delete" });
				expect((await pending).isError).toBe(true);
				expect(await Bun.file(marker).text()).toBe("keep");
			} finally {
				await runner.stop();
			}
		},
		45_000,
	);

	test.skipIf(process.platform === "win32")(
		"电脑只查直属目录，收到批准才转发原命令，检查失败也要问",
		async () => {
			const overlay = path.join(root, "home", ".oryn", "core", "computer.yml");
			await Bun.write(overlay, "astGrep: { enabled: true }\n");
			const computer = new CliRpc(root, overlay);
			const host = new CliRpc(root);
			try {
				await computer.waitFor(frame => frame.type === "ready");
				await host.waitFor(frame => frame.type === "ready");
				const defs = await computer.send({ type: "oryn_tool_defs", names: ["bash", "read"] });
				if (!Array.isArray(defs.data?.tools)) throw new Error("Missing computer definitions");
				const tools = defs.data.tools.map(tool => ({
					...tool,
					label: `computer_${tool.name} · shared`,
					name: `computer_${tool.name}`,
				}));
				expect((await host.send({ type: "set_host_tools", tools })).success).toBe(true);
				const marker = path.join(root, "home", "workspace", "my app", ".git");
				await Bun.write(marker, "gitdir: elsewhere");
				const args = { command: 'rm -rf ~/workspace/"my app"' };
				const pending = host.call("delete-app", "computer_bash", args);
				const check = await host.waitFor(frame => frame.type === "host_tool_call");
				expect(check.toolName).toBe("computer_read");
				expect(check.arguments).toEqual({ orynWorkspaceRepos: ["my app"] });
				const result = await computer.call("probe", "read", check.arguments as Record<string, unknown>);
				host.post({ type: "host_tool_result", id: check.id, result });
				const card = await host.waitFor(frame => frame.approval === true);
				expectDeletionHeader(card, "computer_bash", "Arguments:");
				expect(card.title).toContain("共享电脑");
				expect(card.title).toContain("/home/user/workspace/my app");
				expect(card.title).not.toContain("没能确认");
				expect(host.frames.filter(({ frame }) => frame.type === "host_tool_call")).toHaveLength(1);
				host.post({ type: "extension_ui_response", id: card.id, value: "Approve" });
				const run = await host.waitFor(
					frame => frame.type === "host_tool_call" && frame.toolName === "computer_bash",
				);
				expect(run.arguments).toMatchObject(args);
				host.post({ type: "host_tool_result", id: run.id, result: await computer.call("run", "bash", args) });
				expect((await pending).isError).toBeUndefined();
				expect(await Bun.file(marker).exists()).toBe(false);

				const failed = host.call("probe-error", "computer_bash", args);
				const next = await host.waitFor(frame => frame.toolName === "computer_read" && frame.id !== check.id);
				host.post({ type: "host_tool_result", id: next.id, isError: true, result: { content: [] } });
				const unknown = await host.waitFor(frame => frame.approval === true && frame.id !== card.id);
				expect(unknown.title).toContain("没能确认这是不是仓库");
				host.post({ type: "extension_ui_response", id: unknown.id, value: "Deny" });
				expect((await failed).isError).toBe(true);
				expect(host.frames.filter(({ frame }) => frame.toolName === "computer_bash")).toHaveLength(1);
			} finally {
				await host.stop();
				await computer.stop();
			}
		},
		60_000,
	);

	test("a running bash streams throttled oryn_tool_update frames", async () => {
		const result = await rpc.call("bash-stream", "bash", {
			command: "for i in 1 2 3 4 5 6; do echo tick$i; sleep 0.3; done",
		});
		expect(text(result)).toContain("tick6");
		const updates = rpc.frames.filter(
			entry => entry.frame.type === "oryn_tool_update" && entry.frame.callId === "bash-stream",
		);
		expect(updates.length).toBeGreaterThan(0);
		expect(updates.at(-1)?.frame.partialResult).toMatchObject({ content: expect.any(Array) });
		for (let i = 1; i < updates.length; i++) {
			// 帧在 250 毫秒的窗口上发出；管道传输的抖动留出余量。
			expect(updates[i].at - updates[i - 1].at).toBeGreaterThanOrEqual(150);
		}
	});

	test("oryn_tool_cancel aborts a running call", async () => {
		const started = Date.now();
		const pending = rpc.send({
			type: "oryn_tool_call",
			callId: "bash-sleep",
			toolName: "bash",
			arguments: { command: "echo started; sleep 30" },
		});
		// 等第一帧部分输出，确认调用已经在运行。
		await rpc.waitFor(frame => frame.type === "oryn_tool_update" && frame.callId === "bash-sleep");
		const cancel = await rpc.send({ type: "oryn_tool_cancel", callId: "bash-sleep" });
		expect(cancel.success).toBe(true);
		expect(cancel.data?.cancelled).toBe(true);
		const response = await pending;
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(response.success).toBe(true);

		const again = await rpc.send({ type: "oryn_tool_cancel", callId: "bash-sleep" });
		expect(again.data?.cancelled).toBe(false);
	});

	test("unknown tools and invalid arguments are RPC errors", async () => {
		const unknown = await rpc.send({ type: "oryn_tool_call", callId: "u1", toolName: "no_such_tool", arguments: {} });
		expect(unknown.success).toBe(false);
		expect(unknown.error).toContain("Unknown tool");

		// 缺少必填的 `command`（类型不符的值会被校验按 schema 强制转换，不能用来构造非法参数）。
		const invalid = await rpc.send({ type: "oryn_tool_call", callId: "u2", toolName: "bash", arguments: {} });
		expect(invalid.success).toBe(false);
		expect(invalid.error).toBeTruthy();
	});

	test("denied tools are refused", async () => {
		for (const toolName of ["todo", "task"]) {
			const denied = await rpc.send({ type: "oryn_tool_call", callId: `d-${toolName}`, toolName, arguments: {} });
			expect(denied.success).toBe(false);
			expect(denied.error).toContain("cannot run through oryn_tool_call");
		}
	});

	test("a failing tool is a successful response with isError", async () => {
		const result = await rpc.call("read-missing", "read", { path: path.join(work, "missing.txt") });
		expect(result.isError).toBe(true);
		expect(text(result).length).toBeGreaterThan(0);
	});
});
