import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { handleOrynRegisterSecret, handleOrynUnregisterSecret } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-secrets";
import { RpcInputDispatcher, type RpcInputFrameDeps } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { RpcCommand, RpcResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const API_SOURCE = "omp-test/oryn-secrets";
const NAMED_VALUE = "ghp_synthetic-oryn-named-0123456789";
const EPHEMERAL_VALUE = "synthetic-oryn-thread-only-9876";

/** 让出一轮事件循环（不依赖真实时间）。 */
function flushImmediate(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** 会话写进 user 消息的 richText（不含值）。 */
function userRichText(session: AgentSession): unknown[] {
	const user = session.messages.find(message => message.role === "user");
	return (user as { richText?: unknown[] } | undefined)?.richText ?? [];
}

describe("oryn_register_secret / oryn_unregister_secret", () => {
	const sessions = new Set<AgentSession>();
	let dir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			for (const session of sessions) await session.dispose();
		} finally {
			unregisterCustomApis(API_SOURCE);
			vi.restoreAllMocks();
			authStorage?.close();
			await dir?.remove();
			sessions.clear();
			authStorage = undefined;
			dir = undefined;
		}
	});

	async function openSession(model: Model, overrides: Record<string, unknown> = {}): Promise<AgentSession> {
		if (!dir) {
			dir = await TempDir.create("@omp-oryn-secrets-");
			registerMockApi(API_SOURCE);
		}
		const cwd = dir.path();
		authStorage ??= createInMemoryAuthStorage();
		authStorage.keys.setRuntime(model.provider, "mock-api-key");
		const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : undefined,
		);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getAll").mockReturnValue([model]);
		const { session } = await sdk.createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.create(cwd, dir.join("sessions")),
			authStorage,
			modelRegistry: registry,
			settings: Settings.isolated({
				"secrets.enabled": "auto",
				"compaction.enabled": false,
				"retry.enabled": false,
				"async.enabled": false,
				"tools.commands": false,
				...overrides,
			}),
			model,
			toolNames: [],
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
		});
		sessions.add(session);
		return session;
	}

	it("replaces a registered @s:<id> in a plain-text prompt; the model never sees the value", async () => {
		const model = createMockModel({ handler: { content: ["ok"] } });
		const session = await openSession(model);

		expect(await handleOrynRegisterSecret(session, { secretId: "github-token", value: NAMED_VALUE })).toEqual({
			id: "github-token",
		});
		// 控制面每条消息前都会重发：幂等。
		expect(
			await handleOrynRegisterSecret(session, { secretId: "github-token", value: NAMED_VALUE, ephemeral: false }),
		).toEqual({ id: "github-token" });

		await session.prompt("Push with @s:github-token please");
		await session.sessionManager.flush();

		expect(model.calls).toHaveLength(1);
		const request = JSON.stringify(model.calls[0]?.context.messages);
		expect(request).not.toContain(NAMED_VALUE);
		expect(request).not.toContain("@s:github-token");
		expect(request).toContain("Push with $$SEC1$$ please");
		expect(request).toContain('<SEC id=\\"1\\" name=\\"github-token\\"/>');
		expect(userRichText(session)).toMatchObject([
			"Push with ",
			{ type: "secret", id: "github-token", ephemeral: false },
			" please",
		]);
		expect(await Bun.file(session.sessionFile!).text()).not.toContain(NAMED_VALUE);
	});

	it("numbers ephemeral secrets and resolves their @s:e-xxxxxx text mention to the registered atom", async () => {
		const model = createMockModel({ handler: { content: ["ok"] } });
		const session = await openSession(model);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});

		expect(
			await handleOrynRegisterSecret(session, { secretId: "e-abc123", value: EPHEMERAL_VALUE, ephemeral: true }),
		).toEqual({ id: "e-abc123", n: 1 });
		expect(
			await handleOrynRegisterSecret(session, {
				secretId: "e-def456",
				value: `${EPHEMERAL_VALUE}-b`,
				ephemeral: true,
			}),
		).toEqual({ id: "e-def456", n: 2 });
		// 重发沿用原编号。
		expect(
			await handleOrynRegisterSecret(session, { secretId: "e-abc123", value: EPHEMERAL_VALUE, ephemeral: true }),
		).toEqual({ id: "e-abc123", n: 1 });

		await session.prompt("Token: @s:e-abc123");
		await session.sessionManager.flush();

		expect(notices.filter(message => message.includes("Unknown secret"))).toEqual([]);
		expect(userRichText(session)).toEqual(["Token: ", { type: "secret", id: "e-abc123", n: 1, ephemeral: true }]);
		const request = JSON.stringify(model.calls[0]?.context.messages);
		expect(request).not.toContain(EPHEMERAL_VALUE);
		expect(request).not.toContain("@s:e-abc123");
		expect(request).toContain("Token: $$SEC1$$");
		const jsonl = await Bun.file(session.sessionFile!).text();
		expect(jsonl).not.toContain(EPHEMERAL_VALUE);
	});

	it("a prompt frame written right after the register frame resolves the secret", async () => {
		const model = createMockModel({ handler: { content: ["ok"] } });
		const session = await openSession(model);
		const background: Promise<void>[] = [];
		const responses: RpcResponse[] = [];
		// 注册卡在闸门上：串行队列必须等它完成才启动 prompt。
		const gate = Promise.withResolvers<void>();
		let promptStarted = false;
		const deps: RpcInputFrameDeps = {
			async handleCommand(command: RpcCommand) {
				if (command.type === "oryn_register_secret") {
					await gate.promise;
					const data = await handleOrynRegisterSecret(session, command);
					return { id: command.id, type: "response", command: command.type, success: true, data };
				}
				if (command.type === "prompt") {
					promptStarted = true;
					await session.prompt(command.message);
					return { id: command.id, type: "response", command: command.type, success: true };
				}
				throw new Error(`unexpected ${command.type}`);
			},
			output: frame => responses.push(frame as RpcResponse),
			errorResponse: (id, command, message) => ({ id, type: "response", command, success: false, error: message }),
			trackBackgroundTask: task => background.push(task),
			pendingExtensionRequests: new Map(),
			onHostToolResult: () => {},
			onHostToolUpdate: () => {},
			onHostUriResult: () => {},
		};
		const dispatcher = new RpcInputDispatcher({ deps });
		dispatcher.dispatch({ id: "r", type: "oryn_register_secret", secretId: "deploy-key", value: NAMED_VALUE });
		dispatcher.dispatch({ id: "p", type: "prompt", message: "Use @s:deploy-key" });
		for (let i = 0; i < 5; i++) await flushImmediate();
		expect(promptStarted).toBe(false);
		gate.resolve();
		await dispatcher.drain();
		await Promise.all(background);

		expect(responses.map(response => [response.id, response.success])).toEqual([
			["r", true],
			["p", true],
		]);
		expect(userRichText(session)).toMatchObject(["Use ", { type: "secret", id: "deploy-key", ephemeral: false }]);
		expect(JSON.stringify(model.calls[0]?.context.messages)).not.toContain(NAMED_VALUE);
	});

	it.each([
		[{ secretId: "Bad Id", value: "x" }, /secretId/],
		[{ secretId: "-lead", value: "x" }, /secretId/],
		[{ secretId: "a".repeat(65), value: "x" }, /secretId/],
		[{ value: "x" }, /secretId/],
		[{ secretId: "ok", value: "" }, /non-empty/],
		[{ secretId: "ok" }, /non-empty/],
		[{ secretId: "ok", value: "x", ephemeral: "yes" }, /boolean/],
	])("rejects %p before touching the session", async (command, message) => {
		const registerNamedSecret = vi.fn();
		await expect(
			handleOrynRegisterSecret({ registerNamedSecret } as unknown as AgentSession, command),
		).rejects.toThrow(message);
		expect(registerNamedSecret).not.toHaveBeenCalled();
	});

	it("errors when secret protection is off, without echoing the value", async () => {
		const session = await openSession(createMockModel(), { "secrets.enabled": "off" });
		const failure = handleOrynRegisterSecret(session, { secretId: "github-token", value: NAMED_VALUE });
		await expect(failure).rejects.toThrow("Secret protection is disabled");
		await failure.catch(error => expect(String(error)).not.toContain(NAMED_VALUE));
	});

	it.each([
		["github-token", false],
		["e-abc123", true],
	] as const)("unregistering %s stops @s: resolution and placeholder restoration", async (secretId, ephemeral) => {
		const model = createMockModel({ handler: { content: ["ok"] } });
		const session = await openSession(model);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await handleOrynRegisterSecret(session, { secretId, value: NAMED_VALUE, ephemeral });
		const placeholder = session.obfuscator!.placeholderForNamedSecret(secretId)!;
		expect(session.obfuscator!.deobfuscate(placeholder)).toBe(NAMED_VALUE);

		expect(handleOrynUnregisterSecret(session, { secretId })).toEqual({ removed: true });
		expect(handleOrynUnregisterSecret(session, { secretId })).toEqual({ removed: false });
		expect(session.obfuscator!.deobfuscate(placeholder)).toBe(placeholder);

		await session.prompt(`Use @s:${secretId}`);
		// 本地密钥库里没有这个 id：提示 Unknown secret，引用原样留在正文里。
		expect(notices.some(message => message.startsWith(`Unknown secret @s:${secretId}`))).toBe(true);
		expect(userRichText(session).filter(part => typeof part !== "string")).toEqual([]);
		const request = JSON.stringify(model.calls[0]?.context.messages);
		expect(request).toContain(`Use @s:${secretId}`);
		expect(request).not.toContain("$$SEC");
	});

	it("unregister of an unknown id is false; an invalid id is an error", async () => {
		const session = await openSession(createMockModel());
		expect(handleOrynUnregisterSecret(session, { secretId: "never-registered" })).toEqual({ removed: false });
		expect(() => handleOrynUnregisterSecret(session, { secretId: "Bad Id" })).toThrow(
			"oryn_unregister_secret requires a secretId",
		);
	});
});
