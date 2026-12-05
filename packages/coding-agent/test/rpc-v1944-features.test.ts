import { describe, expect, it, mock } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { collectWireReferences } from "../src/atoms/session-refs";
import { Settings } from "../src/config/settings";
import { buildRpcUsageResult } from "../src/modes/rpc/rpc-extensions";
import { rpcMcpInputToServerConfig } from "../src/modes/rpc/rpc-mcp-extra";
import type { AgentSession } from "../src/session/agent-session";

describe("v19.4.4 RPC features", () => {
	it("collectWireReferences produces value-free metadata for IMG/ATT/MDL/SEC refs", () => {
		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "Check image" }],
				richText: [
					{ type: "image", n: 1, ref: 1, link: "/tmp/diagram.png", dims: { w: 800, h: 600 } },
					{ type: "paste", n: 1, ref: 2, wrapped: true, content: "line1\nline2\nline3" },
				],
				timestamp: Date.now(),
			},
		];
		const refs = collectWireReferences(
			messages,
			[{ agent: "m1", selector: "anthropic/claude-opus-4-6", name: "Claude Opus" }],
			[{ id: "stripe-key", ephemeral: true, n: 1 }],
		);

		expect(refs.IMG1).toEqual({
			kind: "IMG",
			n: 1,
			label: "diagram.png",
			sourcePath: "/tmp/diagram.png",
			dims: { w: 800, h: 600 },
		});
		expect(refs.ATT2).toEqual({
			kind: "ATT",
			n: 2,
			label: "Attachment #2",
			detail: "3 lines",
		});
		expect(refs.MDL1).toEqual({
			kind: "MDL",
			n: 1,
			label: "Claude Opus",
			selector: "anthropic/claude-opus-4-6",
		});
		expect(refs.SEC1).toEqual({
			kind: "SEC",
			n: 1,
			label: "Secret #1",
			secretId: "stripe-key",
			ephemeral: true,
		});
	});

	it("buildRpcUsageResult invalidates cached usage when force=true or usage.refreshInterval is off", async () => {
		const invalidate = mock(async () => {});
		const fetchUsageReports = mock(async () => []);
		const makeSession = (interval: "5m" | "off") => {
			const settings = Settings.isolated({ "usage.refreshInterval": interval });
			return {
				settings,
				fetchUsageReports,
				modelRegistry: { authStorage: { usage: { invalidate }, oauth: { identity: () => undefined } } },
				sessionManager: {
					getUsageStatistics: () => ({
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						orchestrationInput: 0,
						orchestrationOutput: 0,
						orchestrationCacheRead: 0,
						premiumRequests: 0,
						cost: 0,
					}),
				},
			} as unknown as AgentSession;
		};

		await buildRpcUsageResult(makeSession("5m"), false);
		expect(invalidate).toHaveBeenCalledTimes(0);

		await buildRpcUsageResult(makeSession("5m"), true);
		expect(invalidate).toHaveBeenCalledTimes(1);

		await buildRpcUsageResult(makeSession("off"), false);
		expect(invalidate).toHaveBeenCalledTimes(2);
	});

	it("rpcMcpInputToServerConfig forwards non-empty platforms list", () => {
		const cfg = rpcMcpInputToServerConfig({
			transport: "stdio",
			command: "npx",
			args: ["-y", "example-mcp"],
			platforms: ["darwin", "linux"],
		});
		expect(cfg.platforms).toEqual(["darwin", "linux"]);

		const noPlatforms = rpcMcpInputToServerConfig({
			transport: "http",
			url: "https://example.com/mcp",
		});
		expect(noPlatforms.platforms).toBeUndefined();
	});
});
