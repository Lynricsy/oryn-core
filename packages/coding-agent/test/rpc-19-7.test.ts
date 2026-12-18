import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { Settings } from "../src/config/settings";
import { RpcBtwController } from "../src/modes/rpc/rpc-btw";
import { buildRpcSettingsSchema } from "../src/modes/rpc/rpc-extensions";
import { BtwHistoryStore } from "../src/session/btw-history";

describe("RPC 19.7.0 helpers", () => {
	test("buildRpcSettingsSchema populates runtime options for live audio devices", () => {
		const settings = Settings.isolated();
		const schema = buildRpcSettingsSchema(settings);
		const input = schema.entries.find(entry => entry.path === "live.inputDevice");
		const output = schema.entries.find(entry => entry.path === "live.outputDevice");
		expect(input?.options?.[0]).toEqual({ value: "", label: "System default" });
		expect(output?.options?.[0]).toEqual({ value: "", label: "System default" });
	});

	test("providerDisplayName returns friendly provider names for catalog ids", () => {
		expect(providerDisplayName("amazon-bedrock")).toBe("Amazon Bedrock");
		expect(providerDisplayName("openai")).toBe("OpenAI");
	});

	test("RpcBtwController.steer allows multi-turn topics with cancelled follow-up and prevents duplicate sends", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-btw-steer-"));
		try {
			const sessionId = "sess-steer-test";
			const store = await BtwHistoryStore.open(tmpDir);
			await store.upsert({
				id: "btw-1",
				leafId: null,
				question: "Which cache strategy?",
				answer: "Use committed-head folding.",
				status: "complete",
				createdAt: 1000,
				updatedAt: 1001,
				followUps: [
					{
						question: "Any caveats?",
						answer: "",
						status: "cancelled",
						createdAt: 2000,
						updatedAt: 2001,
					},
				],
			});

			const prompts: string[] = [];
			const session = {
				model: undefined,
				settings: Settings.isolated(),
				sessionManager: {
					getSessionId: () => sessionId,
					getArtifactsDir: () => tmpDir,
					getSessionFile: () => undefined,
					getCwd: () => tmpDir,
				},
				prompt: async (text: string, options?: { onPromptAdmitted?: () => void }) => {
					prompts.push(text);
					options?.onPromptAdmitted?.();
				},
				runEphemeralTurn: async () => {
					throw new Error("unused");
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};

			const controller = new RpcBtwController(session as never, () => {});
			const first = await controller.steer("btw-1");
			expect(first).toEqual({ sent: true });
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("Use committed-head folding.");

			// Second call on the same turn must not resend or falsely claim sent: true
			const second = await controller.steer("btw-1");
			expect(second.sent).toBe(false);
			expect(prompts).toHaveLength(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
