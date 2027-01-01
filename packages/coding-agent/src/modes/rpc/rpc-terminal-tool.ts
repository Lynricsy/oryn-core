/**
 * The agent's `terminal` tool for RPC hosts that render terminals (the GUI's
 * terminal panel): read what the user's terminals show, run long-lived
 * commands (dev servers, watchers) in new terminals the user can watch and
 * stop, and drive shell sessions, here or over SSH, command by command where
 * the user sees every step. Registered by `terminal_configure` with `agentTools`.
 */
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApproval, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { ToolError } from "../../tools/tool-errors";
import terminalDescription from "../../prompts/tools/terminal.md" with { type: "text" };
import { truncateForPrompt } from "../../tools/approval";
import { localTerminalDirectory } from "../../tools/workspace-deletion";
import {
	type BackgroundCommandRequest,
	type RpcTerminalHost,
	resolveTerminalShell,
	type SessionTerminalRequest,
} from "./rpc-terminal";
import { SESSION_KEYS, ShellSession, sshBootstrapCommand } from "./rpc-terminal-session";
import type { RpcTerminalInfo } from "./rpc-types";

const DEFAULT_READ_LINES = 100;
const MAX_READ_LINES = 500;
/** Text a single read returns at most; older lines are dropped first. */
const MAX_READ_CHARS = 48_000;
const DEFAULT_RUN_WAIT_SECONDS = 3;
const MAX_RUN_WAIT_SECONDS = 30;
/** Lines of early output a `run` result carries. */
const RUN_OUTPUT_LINES = 60;
/** How long `stop` waits for the process to exit after killing it. */
const STOP_WAIT_MS = 5_000;
/** Lines of final output a `stop` result carries. */
const STOP_OUTPUT_LINES = 20;
/** How long `open`, `exec`, and `wait` wait for the prompt by default. */
const DEFAULT_SESSION_WAIT_SECONDS = 30;
const MAX_SESSION_WAIT_SECONDS = 300;
const DEFAULT_SEND_WAIT_SECONDS = 2;
/** Longer wait when `send` answers a login/sudo/host-key prompt so remote auth can finish. */
const DEFAULT_INPUT_SEND_WAIT_SECONDS = 15;
/** Lines of a command's output an `exec` or `wait` result carries; older lines are dropped first. */
const COMMAND_OUTPUT_LINES = 400;
/** Lines of screen a `send` result carries. */
const SEND_OUTPUT_LINES = 40;
/** Markers in recent screen output indicating an auth credential was rejected. */
const AUTH_REJECTED_RE =
	/\b(?:permission denied|try again|incorrect|sorry|authentication failed|login incorrect|access denied|invalid password)\b|密码错误|认证失败/i;
/** Control characters (including CR/LF) forbidden in `password` to prevent command injection after login. */
const PASSWORD_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function normalizePassword(password: string | undefined): string | undefined {
	if (password === undefined || password === "") return undefined;
	if (PASSWORD_CONTROL_CHAR_RE.test(password)) {
		throw new ToolError("terminal password must be a single line without control characters or newlines.");
	}
	return password;
}
/** Live sessions at once; past this, `open` asks the agent to stop one first. */
const MAX_LIVE_SESSIONS = 8;
/** Shells whose sessions report their prompts; another login shell falls back to the configured one. */
const POSIX_SHELLS = new Set(["bash", "zsh", "sh", "dash", "ksh", "mksh", "ash"]);

const terminalSchema = type({
	action: type("'list' | 'read' | 'run' | 'stop' | 'open' | 'exec' | 'send' | 'wait'").describe("operation"),
	"id?": type("string").describe("terminal id from list, run, or open (read, stop, exec, send, wait)"),
	"lines?": type("number").describe(
		`lines to read from the end (default ${DEFAULT_READ_LINES}, max ${MAX_READ_LINES})`,
	),
	"command?": type("string").describe("shell command: run starts it in a new terminal; exec types it into session id"),
	"host?": type("string").describe(
		"SSH destination for open: a configured host, ~/.ssh/config alias, or user@host[:port]; omit for a shell on this machine",
	),
	"label?": type("string").describe("short name for the session's terminal tab (open)"),
	"cwd?": type("string").describe("working directory (run; open on this machine; default: the session's)"),
	"password?": type("string").describe(
		"password or passphrase provided by the user to enter automatically if open or exec stops at a password prompt (never placed in shell commands)",
	),
	"text?": type("string").describe("text to type into the program running in id (send)"),
	"secret?": type("boolean").describe(
		"mask text in approval details and tool output cards when sending a password or secret (send; auto-detected at password prompts)",
	),
	"key?": type(
		"'enter' | 'tab' | 'esc' | 'backspace' | 'up' | 'down' | 'left' | 'right' | 'ctrl-c' | 'ctrl-d' | 'ctrl-z'",
	).describe("key to press after text (send)"),
	"wait?": type("number").describe(
		`seconds to wait: run for early output (default ${DEFAULT_RUN_WAIT_SECONDS}, max ${MAX_RUN_WAIT_SECONDS}); open, exec, and wait for the prompt to return (default ${DEFAULT_SESSION_WAIT_SECONDS}, max ${MAX_SESSION_WAIT_SECONDS}); send for the program's response (default ${DEFAULT_SEND_WAIT_SECONDS}, or ${DEFAULT_INPUT_SEND_WAIT_SECONDS} when answering a login/password prompt)`,
	),
});

type TerminalParams = typeof terminalSchema.infer;

export interface TerminalToolDetails {
	action: TerminalParams["action"];
	terminal?: RpcTerminalInfo;
	terminals?: RpcTerminalInfo[];
	/** A session command's exit code, once it finished. */
	exitCode?: number;
	/** True when this call supplied a secret/password so UI renderers mask sensitive arguments. */
	secretInput?: boolean;
}

/** How to start `ssh` for a session: the program and its arguments. */
export interface SshSessionCommand {
	application: string;
	args: string[];
}

export interface TerminalToolOptions {
	/** Shell, environment, and default working directory for `run` and local sessions. */
	commandEnvironment: () => Promise<Omit<BackgroundCommandRequest, "command">>;
	/**
	 * The `bash` tool's approval, so `run` and `exec` honor the user's bash rules
	 * (pattern denies, `tools.approval.bash`) instead of becoming a way around them.
	 */
	bashApproval: () => ToolApproval | undefined;
	/** `ssh` to `destination`, running `remoteCommand` on a TTY; throws for a destination it rejects. */
	sshCommand: (destination: string, remoteCommand: string) => Promise<SshSessionCommand>;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

function describeState(info: RpcTerminalInfo): string {
	if (info.running) return info.state ?? "running";
	return info.exitCode === undefined ? "exited (killed)" : `exited ${info.exitCode}`;
}

/** Where a terminal runs, for results and approval prompts: `term-…-3 (ssh web-1, root)`. */
function describeWhere(info: RpcTerminalInfo): string {
	const notes = [info.host ? `ssh ${info.host}` : undefined, info.root ? "root" : undefined].filter(Boolean);
	return notes.length > 0 ? `${info.terminalId} (${notes.join(", ")})` : info.terminalId;
}

/** One `list` row: `term-…-3  session  idle  ssh web-1  /srv/app  web-1`. */
function describeTerminal(info: RpcTerminalInfo): string {
	const host = info.host ? `  ssh ${info.host}` : "";
	const root = info.root ? "  root" : "";
	return `${info.terminalId}  ${info.kind}  ${describeState(info)}${host}${root}  ${info.cwd}  ${info.title}`;
}

/** Keep the newest lines within the read limits, saying how many were dropped. */
function boundLines(lines: string[], maxLines: number, truncated = false): string {
	let kept = lines.slice(-maxLines);
	let text = kept.join("\n");
	while (text.length > MAX_READ_CHARS && kept.length > 1) {
		kept = kept.slice(Math.ceil(kept.length / 10));
		text = kept.join("\n");
	}
	const omitted = lines.length - kept.length;
	if (omitted > 0) return `[${omitted} earlier lines omitted; read shows the screen]\n${text}`;
	return truncated ? `[earlier output omitted]\n${text}` : text;
}

export class TerminalTool implements AgentTool<typeof terminalSchema, TerminalToolDetails> {
	readonly name = "terminal";
	readonly label = "Terminal";
	readonly summary =
		"Read the user's terminals; run long-lived commands and drive shell sessions, here or over SSH, where the user can watch";
	readonly description = terminalDescription;
	readonly parameters = terminalSchema;
	readonly strict = true;
	readonly loadMode = "essential";
	readonly #sessions = new Map<string, ShellSession>();

	[localTerminalDirectory](id: string): string | undefined {
		const terminal = this.host.get(id);
		return terminal && !terminal.host ? terminal.cwd : undefined;
	}

	readonly approval = (args: unknown): ToolApprovalDecision => {
		const params = args as Partial<TerminalParams>;
		switch (params.action) {
			case "list":
			case "read":
			case "wait":
				return "read";
			case "stop":
				return "write";
			case "open":
				return params.host ? this.#bashDecision(`ssh ${params.host}`) : { tier: "exec", policyKey: "bash" };
			case "send":
				return { tier: "exec", policyKey: "bash" };
			default:
				return this.#bashDecision(params.command ?? "");
		}
	};

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<TerminalParams>;
		const terminal = params.id ? this.host.get(params.id) : undefined;
		const session = params.id ? this.#sessions.get(params.id) : undefined;
		const where = terminal ? describeWhere(terminal) : params.host ? `ssh ${params.host}` : undefined;
		const isSecret = params.secret === true || session?.pendingPromptKind() === "secret";
		const maskedText =
			params.text !== undefined && params.text !== "" ? (isSecret ? "••••••" : params.text) : undefined;
		const keys = [maskedText, params.key].filter(part => part !== undefined && part !== "");
		return [
			...(where ? [`Terminal: ${where}`] : []),
			...(params.command ? [`Command: ${truncateForPrompt(params.command)}`] : []),
			...(params.password !== undefined && params.password !== "" ? ["Password: ••••••"] : []),
			...(params.action === "send" && keys.length > 0 ? [`Keys: ${truncateForPrompt(keys.join(" + "))}`] : []),
		];
	};

	constructor(
		private readonly host: RpcTerminalHost,
		private readonly options: TerminalToolOptions,
	) {}

	async execute(
		_toolCallId: string,
		params: TerminalParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TerminalToolDetails>> {
		switch (params.action) {
			case "list":
				return this.#list();
			case "read":
				return this.#read(params);
			case "run":
				return this.#run(params, signal);
			case "stop":
				return this.#stop(params);
			case "open":
				return this.#open(params, signal);
			case "exec":
				return this.#exec(params, signal);
			case "send":
				return this.#send(params, signal);
			case "wait":
				return this.#wait(params, signal);
		}
	}

	/** The `bash` tool's decision for `command`, scoped to the user's bash policy. */
	#bashDecision(command: string): ToolApprovalDecision {
		const bash = this.options.bashApproval();
		const decision = typeof bash === "function" ? bash({ command }) : (bash ?? "exec");
		return typeof decision === "string"
			? { tier: decision, policyKey: "bash" }
			: { ...decision, policyKey: decision.policyKey ?? "bash" };
	}

	#list(): AgentToolResult<TerminalToolDetails> {
		const terminals = this.host.list();
		const text =
			terminals.length === 0
				? "No terminals are open. Start a session with open or a command with run, or the user can open a shell in the Terminal panel."
				: terminals.map(describeTerminal).join("\n");
		return { content: [{ type: "text", text }], details: { action: "list", terminals } };
	}

	async #read(params: TerminalParams): Promise<AgentToolResult<TerminalToolDetails>> {
		const terminal = this.#require(params.id, "read");
		const lines = Math.trunc(clamp(params.lines, DEFAULT_READ_LINES, 1, MAX_READ_LINES));
		let output = await this.host.readText(terminal.terminalId, lines);
		if (output.length > MAX_READ_CHARS) {
			output = `[earlier output omitted]\n${output.slice(output.indexOf("\n", output.length - MAX_READ_CHARS) + 1)}`;
		}
		const header = `${describeTerminal(terminal)}\n`;
		const text = output.length > 0 ? `${header}\n${output}` : `${header}\n(no output yet)`;
		return { content: [{ type: "text", text }], details: { action: "read", terminal } };
	}

	async #run(params: TerminalParams, signal?: AbortSignal): Promise<AgentToolResult<TerminalToolDetails>> {
		const command = params.command?.trim();
		if (!command) throw new ToolError("terminal run requires a command.");
		const environment = await this.options.commandEnvironment();
		const started = await this.host.startBackground({
			...environment,
			command,
			cwd: params.cwd ?? environment.cwd,
		});
		const waitMs = clamp(params.wait, DEFAULT_RUN_WAIT_SECONDS, 0, MAX_RUN_WAIT_SECONDS) * 1000;
		const exited = await this.host.waitForExit(started.terminalId, waitMs, signal);
		const terminal = this.host.get(started.terminalId) ?? started;
		const output = await this.#readScreenSafe(terminal.terminalId, RUN_OUTPUT_LINES);
		const status = exited
			? `It already ${describeState(terminal)}; its terminal keeps the output.`
			: "It shows in the omp app's Terminal panel and keeps running after this call; read it with read, end it with stop.";
		const text = [
			`Started ${terminal.terminalId} in ${terminal.cwd}${terminal.pid ? ` (pid ${terminal.pid})` : ""}.`,
			status,
			"",
			output.length > 0 ? output : "(no output yet)",
		].join("\n");
		return { content: [{ type: "text", text }], details: { action: "run", terminal } };
	}

	async #stop(params: TerminalParams): Promise<AgentToolResult<TerminalToolDetails>> {
		const terminal = this.#require(params.id, "stop");
		if (terminal.kind !== "background" && terminal.kind !== "session") {
			throw new ToolError(
				`${terminal.terminalId} is ${terminal.kind === "shell" ? "the user's shell" : "an interactive bash call"}; stop only ends terminals you started with run or open.`,
			);
		}
		if (terminal.running) {
			this.host.kill(terminal.terminalId);
			await this.host.waitForExit(terminal.terminalId, STOP_WAIT_MS);
		}
		const final = this.host.get(terminal.terminalId) ?? terminal;
		const output = await this.host.readText(final.terminalId, STOP_OUTPUT_LINES);
		const text = [
			final.running
				? `${final.terminalId} did not exit within ${STOP_WAIT_MS / 1000}s of being killed.`
				: `Stopped ${final.terminalId} (${describeState(final)}).`,
			...(output.length > 0 ? ["", output] : []),
		].join("\n");
		return { content: [{ type: "text", text }], details: { action: "stop", terminal: final } };
	}

	async #open(params: TerminalParams, signal?: AbortSignal): Promise<AgentToolResult<TerminalToolDetails>> {
		const password = normalizePassword(params.password);
		const live = this.host.list().filter(info => info.kind === "session" && info.running).length;
		if (live >= MAX_LIVE_SESSIONS) {
			throw new ToolError(`${live} sessions are open; stop one you no longer need before opening another.`);
		}
		const environment = await this.options.commandEnvironment();
		const destination = params.host?.trim();
		const session = new ShellSession(this.host, { remote: Boolean(destination) });
		let request: SessionTerminalRequest;
		if (destination) {
			const ssh = await this.options.sshCommand(destination, sshBootstrapCommand(session.nonce));
			request = {
				title: params.label?.trim() || destination,
				host: destination,
				application: ssh.application,
				args: ssh.args,
				cwd: environment.cwd,
				env: environment.env,
			};
		} else {
			// The user's login shell, as their own terminals run, when it can report its prompts.
			let shell = resolveTerminalShell(environment.env.SHELL, environment.shell);
			const name = path.basename(shell.shell).replace(/\.exe$/i, "");
			if (!POSIX_SHELLS.has(name)) shell = resolveTerminalShell(undefined, environment.shell);
			request = {
				title: params.label?.trim() || path.basename(shell.shell),
				application: shell.shell,
				args: shell.args,
				cwd: params.cwd ?? environment.cwd,
				env: environment.env,
			};
		}
		const opened = await this.host.openSession(request, session);
		session.attach(opened.terminalId);
		this.#sessions.set(opened.terminalId, session);
		const waitMs = clamp(params.wait, DEFAULT_SESSION_WAIT_SECONDS, 0, MAX_SESSION_WAIT_SECONDS) * 1000;
		const { passwordRejected } = await this.#driveUntilSettled(opened.terminalId, session, waitMs, signal, {
			password,
			autoAcceptHostKey: Boolean(destination),
			loginOnly: Boolean(destination),
		});
		const terminal = this.host.get(opened.terminalId) ?? opened;
		const where = destination ? `on ${destination}` : "on this machine";
		let text: string;
		if (session.state === "idle") {
			text = `Opened ${describeWhere(terminal)} ${where}, in ${terminal.cwd}. Run commands in it with exec; it shows in the omp app's Terminal panel.`;
		} else if (session.exited) {
			const screen = await this.#readScreenSafe(terminal.terminalId, STOP_OUTPUT_LINES);
			text = `${terminal.terminalId} ended before its shell was ready (${describeState(terminal)}).\n\n${screen}`;
		} else {
			text = await this.#notReady(terminal, session, { passwordRejected });
		}
		return {
			content: [{ type: "text", text }],
			details: {
				action: "open",
				terminal,
				...(password !== undefined ? { secretInput: true } : {}),
			},
		};
	}

	async #exec(params: TerminalParams, signal?: AbortSignal): Promise<AgentToolResult<TerminalToolDetails>> {
		const command = params.command?.trim();
		if (!command) throw new ToolError("terminal exec requires a command.");
		const password = normalizePassword(params.password);
		const { terminal, session } = this.#requireSession(params.id, "exec");
		if (session.state !== "idle") throw new ToolError(await this.#notReady(terminal, session));
		await session.type(command);
		const waitMs = clamp(params.wait, DEFAULT_SESSION_WAIT_SECONDS, 0, MAX_SESSION_WAIT_SECONDS) * 1000;
		const { passwordRejected } = await this.#driveUntilSettled(terminal.terminalId, session, waitMs, signal, {
			password,
			autoAcceptHostKey: true,
		});
		// An abandoned call must not leave the command running unattended.
		if (signal?.aborted && session.state !== "idle") session.send(SESSION_KEYS["ctrl-c"]);
		return this.#commandResult("exec", terminal.terminalId, session, {
			secretInput: password !== undefined,
			passwordRejected,
		});
	}

	async #wait(params: TerminalParams, signal?: AbortSignal): Promise<AgentToolResult<TerminalToolDetails>> {
		const terminal = this.#require(params.id, "wait");
		const waitMs = clamp(params.wait, DEFAULT_SESSION_WAIT_SECONDS, 0, MAX_SESSION_WAIT_SECONDS) * 1000;
		const session = this.#sessions.get(terminal.terminalId);
		if (session) {
			// If already waiting on an input prompt (e.g. waiting for a human to enter 2FA/OTP),
			// stay until the shell returns to idle. If busy/starting, wake immediately on a new prompt.
			const wakeOnInput = session.state !== "input";
			await session.waitUntil(
				() => session.state === "idle" || (wakeOnInput && session.questionKind !== undefined),
				waitMs,
				signal,
			);
			return this.#commandResult("wait", terminal.terminalId, session);
		}
		await this.host.waitForExit(terminal.terminalId, waitMs, signal);
		const final = this.host.get(terminal.terminalId) ?? terminal;
		const output = await this.#readScreenSafe(final.terminalId, RUN_OUTPUT_LINES);
		const text = `${describeTerminal(final)}\n\n${output.length > 0 ? output : "(no output yet)"}`;
		return { content: [{ type: "text", text }], details: { action: "wait", terminal: final } };
	}

	async #send(params: TerminalParams, signal?: AbortSignal): Promise<AgentToolResult<TerminalToolDetails>> {
		const terminal = this.#require(params.id, "send");
		const data = `${params.text ?? ""}${params.key ? SESSION_KEYS[params.key] : ""}`;
		if (!data) throw new ToolError("terminal send requires text or a key.");
		if (!terminal.running) throw new ToolError(`${terminal.terminalId} has ${describeState(terminal)}.`);
		const session = this.#sessions.get(terminal.terminalId);
		let secretInput = params.secret === true;
		let prevQuestion: string | undefined;
		if (session) {
			if (session.state === "idle") {
				throw new ToolError(
					`Nothing is running in ${terminal.terminalId}; send types into a running program or login prompt. Run commands with exec.`,
				);
			}
			const pendingKind = session.pendingPromptKind();
			const answeringPrompt = session.state === "input" || pendingKind !== undefined;
			if (pendingKind === "secret") secretInput = true;
			prevQuestion = session.question;
			if (answeringPrompt) {
				session.answerInput(data);
			} else {
				session.send(data);
			}
			const defaultWait = answeringPrompt ? DEFAULT_INPUT_SEND_WAIT_SECONDS : DEFAULT_SEND_WAIT_SECONDS;
			const waitMs = clamp(params.wait, defaultWait, 0, MAX_RUN_WAIT_SECONDS) * 1000;
			await session.waitUntil(() => session.state === "idle" || session.state === "input", waitMs, signal);
		} else if (this.host.isAgentWritable(terminal.terminalId)) {
			this.host.write(terminal.terminalId, data);
			await this.host.waitForExit(
				terminal.terminalId,
				clamp(params.wait, DEFAULT_SEND_WAIT_SECONDS, 0, MAX_RUN_WAIT_SECONDS) * 1000,
				signal,
			);
		} else {
			throw new ToolError(
				`${terminal.terminalId} is not an agent-writable terminal; send only types into agent-started terminals.`,
			);
		}
		const final = this.host.get(terminal.terminalId) ?? terminal;
		const screen = await this.#readScreenSafe(final.terminalId, SEND_OUTPUT_LINES);
		const passwordRejected =
			Boolean(session) &&
			secretInput &&
			session!.state === "input" &&
			session!.questionKind === "secret" &&
			(AUTH_REJECTED_RE.test(screen) || (prevQuestion !== undefined && session!.question === prevQuestion));
		const extra =
			session && session.state === "input"
				? `\n${this.#inputPromptHint(final, session, passwordRejected)}`
				: session && session.state === "idle"
					? "\nSession is ready (idle); run commands with exec."
					: "";
		const text = `${describeTerminal(final)}${extra}\n\n${screen.length > 0 ? screen : "(nothing on screen)"}`;
		return {
			content: [{ type: "text", text }],
			details: { action: "send", terminal: final, ...(secretInput ? { secretInput: true } : {}) },
		};
	}

	/**
	 * Wait for a session to become `idle`, automatically answering OpenSSH
	 * new-host-key prompts and (at most once) a password prompt when
	 * `options.password` is supplied. Stops immediately on any unhandled `input`
	 * prompt instead of burning the full wait timeout.
	 */
	async #driveUntilSettled(
		terminalId: string,
		session: ShellSession,
		waitMs: number,
		signal: AbortSignal | undefined,
		options: { password?: string; autoAcceptHostKey?: boolean; loginOnly?: boolean } = {},
	): Promise<{ passwordSent: boolean; passwordRejected: boolean; hostKeyAccepted: boolean }> {
		const deadline = Date.now() + waitMs;
		let passwordSent = false;
		let passwordQuestion: string | undefined;
		let hostKeyAccepted = false;
		let hostKeyAttempts = 0;

		for (;;) {
			const remaining = Math.max(0, deadline - Date.now());
			await session.waitUntil(() => session.state === "idle" || session.state === "input", remaining, signal);
			if (session.state !== "input" || session.exited || signal?.aborted) break;

			if (session.questionKind === "host_key" && options.autoAcceptHostKey && hostKeyAttempts < 2) {
				hostKeyAttempts++;
				hostKeyAccepted = true;
				session.answerInput("yes\r");
				continue;
			}
			const allowPassword = !options.loginOnly || session.awaitingLogin;
			if (session.questionKind === "secret" && allowPassword && options.password !== undefined && !passwordSent) {
				passwordSent = true;
				passwordQuestion = session.question;
				session.answerInput(`${options.password}\r`);
				continue;
			}
			break;
		}
		let passwordRejected = false;
		if (passwordSent && session.state === "input" && session.questionKind === "secret") {
			const screen = await this.#readScreenSafe(terminalId, STOP_OUTPUT_LINES);
			passwordRejected =
				AUTH_REJECTED_RE.test(screen) || (passwordQuestion !== undefined && session.question === passwordQuestion);
		}
		return { passwordSent, passwordRejected, hostKeyAccepted };
	}

	async #readScreenSafe(terminalId: string, lines: number): Promise<string> {
		if (!this.host.get(terminalId)) return "";
		try {
			return await this.host.readText(terminalId, lines);
		} catch {
			return "";
		}
	}

	#inputPromptHint(terminal: RpcTerminalInfo, session: ShellSession, passwordRejected = false): string {
		const question = JSON.stringify(session.question ?? "a prompt");
		if (session.questionKind === "host_key") {
			return `${terminal.terminalId} is waiting for host-key confirmation (${question}). Send text "yes" with key "enter" via terminal send to trust and continue.`;
		}
		if (passwordRejected) {
			return `${terminal.terminalId} rejected the supplied password and is prompting again (${question}). Do not retry the same password; check the output and inform the user or use a different credential.`;
		}
		return `${terminal.terminalId} is waiting for input (${question}). If the user already provided the password/passphrase in this conversation, answer it now with terminal send (text + key: "enter", secret: true); otherwise ask the user to type it in the Terminal panel and call wait.`;
	}

	/** A session command's result: its output and how it ended, or why it has not. */
	async #commandResult(
		action: "exec" | "wait",
		terminalId: string,
		session: ShellSession,
		options: { secretInput?: boolean; passwordRejected?: boolean } = {},
	): Promise<AgentToolResult<TerminalToolDetails>> {
		const terminal = this.host.get(terminalId);
		if (!terminal) throw new ToolError(`${terminalId} was closed.`);
		const result = await session.result();
		const where = `${describeWhere(terminal)} in ${terminal.cwd}`;
		let status: string;
		if (session.exited && result?.exitCode === undefined) {
			status = `${terminal.terminalId}'s session ended (${describeState(terminal)}).`;
		} else if (result?.done) {
			status = `${where}: exit ${result.exitCode ?? "unknown"}`;
		} else if (session.exited) {
			status = `${terminal.terminalId}'s session ended (${describeState(terminal)}).`;
		} else if (!result) {
			status = await this.#notReady(terminal, session, { passwordRejected: options.passwordRejected });
		} else if (session.state === "input") {
			status = `${where}: ${this.#inputPromptHint(terminal, session, options.passwordRejected)}`;
		} else {
			status = `${where}: still running after ${session.running?.seconds ?? 0}s. Call wait to keep waiting, read to see the screen, or send ctrl-c to interrupt.`;
		}
		const notes = result?.userTyped ? ["(The user typed into this terminal while the command ran.)"] : [];
		const output = result ? boundLines(result.lines, COMMAND_OUTPUT_LINES, result.truncated) : "";
		const text = [status, ...notes, ...(output ? ["", output] : [])].join("\n");
		return {
			content: [{ type: "text", text }],
			details: {
				action,
				terminal,
				...(result?.done && result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
				...(options.secretInput ? { secretInput: true } : {}),
			},
		};
	}

	/** Why a session cannot take a command now. */
	async #notReady(
		terminal: RpcTerminalInfo,
		session: ShellSession,
		options: { passwordRejected?: boolean } = {},
	): Promise<string> {
		switch (session.state) {
			case "input": {
				const screen = await this.#readScreenSafe(terminal.terminalId, STOP_OUTPUT_LINES);
				const hint = this.#inputPromptHint(terminal, session, options.passwordRejected);
				return screen ? `${hint}\n\n${screen}` : hint;
			}
			case "busy": {
				const running = session.running;
				return running
					? `${terminal.terminalId} is still running ${JSON.stringify(truncateForPrompt(running.command))} (${running.seconds}s). Call wait, send ctrl-c to interrupt it, or open another session.`
					: `${terminal.terminalId} is running a command the user typed. Call wait, or open another session.`;
			}
			case "starting": {
				const screen = await this.#readScreenSafe(terminal.terminalId, STOP_OUTPUT_LINES);
				return `${terminal.terminalId}'s shell has not reported ready. Sessions need bash, zsh, or another POSIX shell; use send if it is waiting on a login menu or prompt, or read to inspect the screen.${screen ? `\n\n${screen}` : ""}`;
			}
			default:
				return `${terminal.terminalId} is ready.`;
		}
	}

	#requireSession(id: string | undefined, action: string): { terminal: RpcTerminalInfo; session: ShellSession } {
		const terminal = this.#require(id, action);
		const session = this.#sessions.get(terminal.terminalId);
		if (!session || terminal.kind !== "session") {
			throw new ToolError(`${terminal.terminalId} is not a session you opened; exec runs in sessions from open.`);
		}
		if (!terminal.running)
			throw new ToolError(`${terminal.terminalId}'s session ended (${describeState(terminal)}).`);
		return { terminal, session };
	}

	#require(id: string | undefined, action: string): RpcTerminalInfo {
		if (!id) throw new ToolError(`terminal ${action} requires an id; list shows them.`);
		for (const known of this.#sessions.keys()) {
			if (!this.host.get(known)) this.#sessions.delete(known);
		}
		const terminal = this.host.get(id);
		if (terminal) return terminal;
		const ids = this.host.list().map(info => info.terminalId);
		throw new ToolError(
			`No terminal ${JSON.stringify(id)}.${ids.length > 0 ? ` Open terminals: ${ids.join(", ")}.` : " No terminals are open."}`,
		);
	}
}
