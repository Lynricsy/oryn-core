import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveOrDefaultProjectRegistryPath } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { getInstalledPluginsRegistryPath } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { applyRpcMcpTest } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mcp-extra";
import { applyRpcSetPluginSetting, buildRpcPluginDetail } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plugins";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getMCPConfigPath, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

function fakeSession(cwd: string, enableProjectMcp = true): AgentSession {
	return {
		sessionManager: { getCwd: () => cwd },
		modelRegistry: { authStorage: {} },
		settings: Settings.isolated({ "mcp.enableProjectConfig": enableProjectMcp }),
	} as unknown as AgentSession;
}

describe("RPC MCP test & plugin detail regressions", () => {
	let tmp: TempDir;
	let agentDir: string;
	let projectDir: string;
	let prevAgentDir: string | undefined;

	beforeEach(async () => {
		tmp = TempDir.createSync("omp-rpc-mcp-plugins-");
		agentDir = path.join(tmp.path(), "agent");
		projectDir = path.join(tmp.path(), "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(projectDir, { recursive: true });
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		setAgentDir(agentDir);
	});

	afterEach(() => {
		if (prevAgentDir !== undefined) {
			process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			setAgentDir(prevAgentDir);
		} else {
			delete process.env.PI_CODING_AGENT_DIR;
		}
		tmp.removeSync();
	});

	it("applyRpcMcpTest locates disabled user-scope and standalone mcp.json servers instead of failing with not found", async () => {
		const userMcpPath = getMCPConfigPath("user", projectDir);
		await fs.mkdir(path.dirname(userMcpPath), { recursive: true });
		await Bun.write(
			userMcpPath,
			JSON.stringify({
				mcpServers: {
					"disabled-srv": {
						type: "http",
						url: "http://127.0.0.1:1/unreachable",
						enabled: false,
					},
				},
			}),
		);
		await Bun.write(
			path.join(projectDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"standalone-srv": {
						type: "http",
						url: "http://127.0.0.1:1/unreachable",
					},
				},
			}),
		);

		const session = fakeSession(projectDir);
		const disabledResult = await applyRpcMcpTest(session, "disabled-srv", undefined);
		expect(disabledResult.ok).toBe(false);
		expect(disabledResult.error).not.toContain("not found");

		const standaloneResult = await applyRpcMcpTest(session, "standalone-srv", undefined);
		expect(standaloneResult.ok).toBe(false);
		expect(standaloneResult.error).not.toContain("not found");

		// When mcp.enableProjectConfig is false, standalone project mcp.json must NOT be probed.
		const restrictedSession = fakeSession(projectDir, false);
		const blockedStandalone = await applyRpcMcpTest(restrictedSession, "standalone-srv", undefined);
		expect(blockedStandalone.ok).toBe(false);
		expect(blockedStandalone.error).toContain("not found");
	});

	it("buildRpcPluginDetail disambiguates dual-scope marketplace plugins when scope is passed", async () => {
		const userInstallPath = path.join(tmp.path(), "cache", "demo-user");
		const projectInstallPath = path.join(tmp.path(), "cache", "demo-project");
		await fs.mkdir(userInstallPath, { recursive: true });
		await fs.mkdir(projectInstallPath, { recursive: true });
		await Bun.write(
			path.join(userInstallPath, "package.json"),
			JSON.stringify({
				name: "demo-plugin",
				version: "1.0.0",
				omp: {
					version: "1.0.0",
					features: {
						userOnly: { description: "User scope feature", default: true },
					},
					settings: {
						userKey: { type: "string" },
					},
				},
			}),
		);
		await Bun.write(
			path.join(projectInstallPath, "package.json"),
			JSON.stringify({
				name: "demo-plugin",
				version: "2.0.0",
				omp: {
					version: "2.0.0",
					features: {
						projectOnly: { description: "Project scope feature", default: true },
					},
					settings: {
						projectKey: { type: "string" },
					},
				},
			}),
		);

		const userRegPath = getInstalledPluginsRegistryPath();
		const projectRegPath = await resolveOrDefaultProjectRegistryPath(projectDir);
		if (!projectRegPath) throw new Error("Expected project registry path");
		await fs.mkdir(path.dirname(userRegPath), { recursive: true });
		await fs.mkdir(path.dirname(projectRegPath), { recursive: true });
		const now = new Date().toISOString();
		await Bun.write(
			userRegPath,
			JSON.stringify({
				version: 2,
				plugins: {
					"demo-plugin@mkt": [
						{
							scope: "user",
							installPath: userInstallPath,
							version: "1.0.0",
							installedAt: now,
							lastUpdated: now,
							enabled: false,
						},
					],
				},
			}),
		);
		await Bun.write(
			projectRegPath,
			JSON.stringify({
				version: 2,
				plugins: {
					"demo-plugin@mkt": [
						{
							scope: "project",
							projectPath: projectDir,
							installPath: projectInstallPath,
							version: "2.0.0",
							installedAt: now,
							lastUpdated: now,
							enabled: true,
						},
					],
				},
			}),
		);

		const session = fakeSession(projectDir);
		const userDetail = await buildRpcPluginDetail(session, "demo-plugin@mkt", "user");
		expect(userDetail.enabled).toBe(false);
		expect(userDetail.features.map(f => f.id)).toEqual(["userOnly"]);

		const projectDetail = await buildRpcPluginDetail(session, "demo-plugin@mkt", "project");
		expect(projectDetail.enabled).toBe(true);
		expect(projectDetail.features.map(f => f.id)).toEqual(["projectOnly"]);

		// Scoped setting mutation must validate against the requested scope's manifest (not the shadowing scope).
		const userSettingRes = await applyRpcSetPluginSetting(session, "demo-plugin@mkt", "userKey", "hello", "user");
		expect(userSettingRes.ok).toBe(true);
		const wrongScopeRes = await applyRpcSetPluginSetting(session, "demo-plugin@mkt", "userKey", "hello", "project");
		expect(wrongScopeRes.ok).toBe(false);
		expect(wrongScopeRes.error).toContain("Unknown setting");
	});
});
