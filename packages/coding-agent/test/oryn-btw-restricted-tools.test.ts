import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MARKER = "marker-only-in-the-file";
const roots: TempDir[] = [];
const sessions: AgentSession[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const root of roots.splice(0)) root.removeSync();
});

/** 模型在旁路提问里硬要调用 `tool` 找标记；返回标记有没有进它收到的上下文。 */
async function btwSeesMarker(
	tool: "read" | "grep",
	tools: { toolNames?: string[]; restrictToolNames?: boolean },
): Promise<boolean> {
	const root = TempDir.createSync("@omp-btw-restricted-");
	roots.push(root);
	const file = path.join(root.path(), "note.txt");
	await Bun.write(file, `needle ${MARKER}\n`);
	registerMockApi();
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const args = tool === "read" ? { path: file } : { pattern: "needle", path: file };
	const mock = createMockModel({
		responses: [{ content: [{ type: "toolCall", name: tool, arguments: args }] }, { content: ["answer"] }],
	});
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry: new ModelRegistry(auth),
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({ "retry.enabled": false }),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		...tools,
	});
	sessions.push(session);
	await runBtwTurn(session, {
		question: "What does the note say?",
		conversationKey: "btw:test:0",
		onTextDelta: () => {},
		signal: new AbortController().signal,
	});
	expect(mock.calls.length).toBeGreaterThan(0);
	return JSON.stringify(mock.calls.map(call => call.context.messages)).includes(MARKER);
}

describe("/btw in a session limited to named tools", () => {
	it("reads no file when the session has no file tools", async () => {
		expect(await btwSeesMarker("read", { toolNames: ["todo"], restrictToolNames: true })).toBe(false);
		expect(await btwSeesMarker("read", { toolNames: [], restrictToolNames: true })).toBe(false);
	});

	it("keeps the reading tools the session was given, and only those", async () => {
		expect(await btwSeesMarker("read", { toolNames: ["read"], restrictToolNames: true })).toBe(true);
		expect(await btwSeesMarker("grep", { toolNames: ["read"], restrictToolNames: true })).toBe(false);
	});

	it("only executes tools declared by the main session, even without a restriction", async () => {
		expect(await btwSeesMarker("read", { toolNames: ["todo"] })).toBe(false);
		expect(await btwSeesMarker("read", { toolNames: ["read"] })).toBe(true);
	});
});
