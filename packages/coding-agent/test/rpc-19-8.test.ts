import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "../src/config/settings";
import { RpcBtwController } from "../src/modes/rpc/rpc-btw";
import { buildRpcProvidersResult, buildRpcUsageResult } from "../src/modes/rpc/rpc-extensions";
import {
	fitAbortAndRestoreQueueResponse,
	fitRemoveQueuedMessageResponse,
	reportDroppedPrompt,
	sanitizeRpcAudios,
} from "../src/modes/rpc/rpc-mode";
import { BtwHistoryStore } from "../src/session/btw-history";
import { BTW_INJECT_MESSAGE_TYPE } from "../src/session/messages";

function makeAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-6",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("RPC 19.8.1 helpers", () => {
	test("buildRpcUsageResult forwards metadata.subscriptionPlan for Stencil omp pass", async () => {
		const report: UsageReport = {
			provider: "stencil",
			fetchedAt: 1_700_000_000_000,
			limits: [],
			metadata: {
				email: "user@example.com",
				subscriptionPlan: "omp pass",
			},
			resetCredits: {
				availableCount: 2,
			},
		};
		const session = {
			model: { provider: "stencil", id: "neon" },
			settings: Settings.isolated(),
			sessionManager: {
				getEntries: () => [],
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					orchestrationTokens: 0,
					premiumRequests: 0,
					cost: 0,
				}),
			},
			modelRegistry: { authStorage: { usage: {} } },
			fetchUsageReports: async () => [report],
		};
		const result = await buildRpcUsageResult(session as never);
		expect(result.reports).toHaveLength(1);
		expect(result.reports[0]?.metadata).toEqual({ subscriptionPlan: "omp pass" });
		expect(result.reports[0]?.resetCreditsAvailable).toBe(2);
	});

	test("RpcBtwController.askWhileWorking auto-steers closed <inject> as btw-inject with images", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-aside-inject-"));
		try {
			const frames: Array<Record<string, unknown>> = [];
			const customMessages: Array<{ customType: string; content: unknown; queueChipText?: string }> = [];
			const turnGate = Promise.withResolvers<void>();

			const session = {
				model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" },
				settings: Settings.isolated(),
				messages: [],
				sessionManager: {
					getSessionId: () => "sess-aside-1",
					getArtifactsDir: () => tmpDir,
					getLeafId: () => "leaf-1",
					ensureOnDisk: async () => {},
				},
				prompt: async () => {},
				promptCustomMessage: async (
					message: { customType: string; content: unknown },
					options?: {
						queueChipText?: string;
						onPromptQueued?: (msgs: readonly unknown[]) => void;
						onPromptAdmitted?: () => void;
					},
				) => {
					customMessages.push({
						customType: message.customType,
						content: message.content,
						queueChipText: options?.queueChipText,
					});
					options?.onPromptQueued?.([message]);
					options?.onPromptAdmitted?.();
				},
				runEphemeralTurn: async (args: { onTextDelta: (delta: string) => void }) => {
					args.onTextDelta("Sure, passing that along.\n<inject>Use bun:sqlite instead</inject>\n");
					await turnGate.promise;
					args.onTextDelta("Done!");
					const full = "Sure, passing that along.\n<inject>Use bun:sqlite instead</inject>\nDone!";
					const assistantMessage = makeAssistantMessage(full);
					return { replyText: full, assistantMessage, messages: [assistantMessage] };
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};

			const controller = new RpcBtwController(session as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			const img = { type: "image" as const, data: "AQID", mimeType: "image/png" };
			const started = await controller.askWhileWorking("Switch DB to sqlite", [img]);
			expect(started.accepted).toBe(true);
			expect(started.asideId).toBeTruthy();

			// Let macrotask + microtasks run so the <inject> block fires mid-stream.
			await Bun.sleep(25);
			expect(customMessages).toHaveLength(1);
			expect(customMessages[0]?.customType).toBe(BTW_INJECT_MESSAGE_TYPE);
			expect(customMessages[0]?.queueChipText).toBe("Use bun:sqlite instead");
			expect(customMessages[0]?.content).toEqual([{ type: "text", text: "Use bun:sqlite instead" }, img]);

			turnGate.resolve();
			await Bun.sleep(25);

			const asideFrames = frames.filter(f => f.type === "btw_aside");
			const lastAside = asideFrames.at(-1)?.aside as Record<string, unknown>;
			expect(lastAside.status).toBe("complete");
			expect(lastAside.delivery).toBe("sent");
			expect(lastAside.injectedText).toBe("Use bun:sqlite instead");
			await controller.close();
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("RpcBtwController.endWorkingSpan hands back unjudged messages to main on finish and composer on stop", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-aside-handback-"));
		try {
			const frames: Array<Record<string, unknown>> = [];
			const verbatimPrompts: string[] = [];

			const makeSession = (sessionId: string) => ({
				model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" },
				settings: Settings.isolated(),
				messages: [],
				sessionManager: {
					getSessionId: () => sessionId,
					getArtifactsDir: () => tmpDir,
					getLeafId: () => "leaf-1",
					ensureOnDisk: async () => {},
				},
				prompt: async (text: string, options?: { onPromptAdmitted?: () => void }) => {
					verbatimPrompts.push(text);
					options?.onPromptAdmitted?.();
				},
				promptCustomMessage: async () => {},
				runEphemeralTurn: async (args: { signal: AbortSignal }) => {
					const blocker = Promise.withResolvers<never>();
					args.signal.addEventListener("abort", () => blocker.reject(new Error("aborted")), { once: true });
					return blocker.promise;
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			});

			// Case 1: finished → sends unjudged messages verbatim to main in order.
			const c1 = new RpcBtwController(makeSession("sess-finish") as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			await c1.askWhileWorking("First aside");
			await c1.askWhileWorking("Second aside");
			await Bun.sleep(15);
			c1.endWorkingSpan("finished");
			await Bun.sleep(25);
			expect(verbatimPrompts).toEqual(["First aside", "Second aside"]);
			await c1.close();

			// Case 2: stopped → restores unjudged messages to composer via btw_aside_restore.
			frames.length = 0;
			const c2 = new RpcBtwController(makeSession("sess-stop") as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			await c2.askWhileWorking("Draft one");
			await c2.askWhileWorking("Draft two");
			await Bun.sleep(15);
			c2.endWorkingSpan("stopped");
			await Bun.sleep(15);
			const restoreFrame = frames.find(f => f.type === "btw_aside_restore");
			expect(restoreFrame).toEqual({
				type: "btw_aside_restore",
				messages: [{ text: "Draft one" }, { text: "Draft two" }],
			});
			await c2.close();
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("RpcBtwController.steer uses promptCustomMessage with BTW_INJECT_MESSAGE_TYPE when available", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-btw-custom-"));
		try {
			const store = await BtwHistoryStore.open(tmpDir);
			await store.upsert({
				id: "btw-custom-1",
				leafId: null,
				question: "Check auth",
				answer: "Use PKCE loopback.",
				status: "complete",
				createdAt: 1000,
				updatedAt: 1001,
			});
			const sentCustom: Array<{ customType: string; content: unknown }> = [];
			const session = {
				model: undefined,
				settings: Settings.isolated(),
				sessionManager: {
					getSessionId: () => "sess-custom-steer",
					getArtifactsDir: () => tmpDir,
				},
				prompt: async () => {
					throw new Error("should use promptCustomMessage");
				},
				promptCustomMessage: async (
					message: { customType: string; content: unknown },
					options?: { onPromptAdmitted?: () => void },
				) => {
					sentCustom.push(message);
					options?.onPromptAdmitted?.();
				},
				runEphemeralTurn: async () => {
					throw new Error("unused");
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};
			const controller = new RpcBtwController(session as never, () => {});
			const res = await controller.steer("btw-custom-1");
			expect(res).toEqual({ sent: true });
			expect(sentCustom).toHaveLength(1);
			expect(sentCustom[0]?.customType).toBe(BTW_INJECT_MESSAGE_TYPE);
			expect(String(sentCustom[0]?.content)).toContain("Use PKCE loopback.");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("declined askWhileWorking emits no orphan btw_aside frame", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-aside-declined-"));
		try {
			const frames: Array<Record<string, unknown>> = [];
			const session = {
				model: undefined, // no model -> declined
				settings: Settings.isolated(),
				sessionManager: {
					getSessionId: () => "sess-no-model",
					getArtifactsDir: () => tmpDir,
					getLeafId: () => "leaf-1",
					ensureOnDisk: async () => {},
				},
				prompt: async () => {},
				runEphemeralTurn: async () => {
					throw new Error("unused");
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};
			const controller = new RpcBtwController(session as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			const res = await controller.askWhileWorking("Will this orphan?");
			expect(res).toEqual({ accepted: false });
			expect(frames.filter(f => f.type === "btw_aside")).toEqual([]);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("endWorkingSpan('stopped') keeps delivery='sent' when injectedMessage is still queued, and close() suppresses restore", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-aside-queued-"));
		try {
			const frames: Array<Record<string, unknown>> = [];
			const steeringQueue: unknown[] = [];
			const turnGate = Promise.withResolvers<void>();
			const session = {
				model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" },
				settings: Settings.isolated(),
				messages: [],
				agent: {
					peekSteeringQueue: () => steeringQueue,
				},
				sessionManager: {
					getSessionId: () => "sess-queued-1",
					getArtifactsDir: () => tmpDir,
					getLeafId: () => "leaf-1",
					ensureOnDisk: async () => {},
				},
				prompt: async () => {},
				promptCustomMessage: async (
					message: { customType: string; content: unknown },
					options?: { onPromptQueued?: (msgs: readonly unknown[]) => void; onPromptAdmitted?: () => void },
				) => {
					steeringQueue.push(message);
					options?.onPromptQueued?.([message]);
					options?.onPromptAdmitted?.();
				},
				runEphemeralTurn: async (args: { onTextDelta: (delta: string) => void; signal: AbortSignal }) => {
					args.onTextDelta("<inject>Check config</inject>");
					await turnGate.promise;
					const assistantMessage = makeAssistantMessage("<inject>Check config</inject>");
					return { replyText: "<inject>Check config</inject>", assistantMessage, messages: [assistantMessage] };
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};
			const controller = new RpcBtwController(session as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			await controller.askWhileWorking("Check config");
			await Bun.sleep(25);
			controller.endWorkingSpan("stopped");
			await Bun.sleep(15);

			const asideFrames = frames.filter(f => f.type === "btw_aside");
			const last = asideFrames.at(-1)?.aside as Record<string, unknown>;
			expect(last.delivery).toBe("sent");
			expect(last.handBack).toBeUndefined();
			const recordFrame = frames.find(f => f.type === "btw_record");
			expect(recordFrame?.branchable).toBe(false);

			// Starting another aside and closing the session must NOT emit btw_aside_restore into the new session.
			frames.length = 0;
			await controller.askWhileWorking("Mid-switch message");
			await Bun.sleep(15);
			await controller.close();
			expect(frames.filter(f => f.type === "btw_aside_restore")).toEqual([]);
			turnGate.resolve();
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("verbatim pre-dispatch failure after idle onPromptAdmitted restores message and reclaims dropped prompts", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-aside-rollback-"));
		try {
			const frames: Array<Record<string, unknown>> = [];
			const session = {
				model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" },
				settings: Settings.isolated(),
				messages: [],
				sessionManager: {
					getSessionId: () => "sess-rollback",
					getArtifactsDir: () => tmpDir,
					getLeafId: () => "leaf-1",
					ensureOnDisk: async () => {},
				},
				prompt: async (_text: string, options?: { onPromptAdmitted?: () => void }) => {
					// Idle preflight pattern: admits before failing model/cap check.
					options?.onPromptAdmitted?.();
					await Bun.sleep(5);
					throw new Error("Cost cap exceeded");
				},
				runEphemeralTurn: async (args: { signal: AbortSignal }) => {
					const blocker = Promise.withResolvers<never>();
					args.signal.addEventListener("abort", () => blocker.reject(new Error("aborted")), { once: true });
					return blocker.promise;
				},
				branchFromBtw: async () => ({ cancelled: true, sessionFile: undefined }),
			};
			const controller = new RpcBtwController(session as never, frame => {
				frames.push(frame as unknown as Record<string, unknown>);
			});
			await controller.askWhileWorking("Save my prompt");
			await Bun.sleep(15);
			controller.endWorkingSpan("finished");
			await Bun.sleep(30);

			const restore = frames.find(f => f.type === "btw_aside_restore");
			expect(restore).toEqual({
				type: "btw_aside_restore",
				messages: [{ text: "Save my prompt" }],
			});
			await controller.close();
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("buildRpcProvidersResult pins Stencil first among unauthenticated login providers", () => {
		const session = {
			sessionId: "sess-providers-order",
			settings: Settings.isolated(),
			getAvailableModels: () => [
				{ provider: "openrouter", id: "m1" },
				{ provider: "openrouter", id: "m2" },
				{ provider: "openrouter", id: "m3" },
				{ provider: "stencil", id: "neon" },
			],
			modelRegistry: {
				getProviderBaseUrl: () => undefined,
				authStorage: {
					credentials: { list: () => [] },
					keys: { source: () => undefined },
					oauth: { identity: () => undefined },
				},
			},
		};
		const { providers } = buildRpcProvidersResult(session as never);
		const stencilIdx = providers.findIndex(p => p.id === "stencil");
		const openrouterIdx = providers.findIndex(p => p.id === "openrouter");
		expect(stencilIdx).toBe(0);
		expect(openrouterIdx).toBeGreaterThan(stencilIdx);
	});

	test("buildRpcProvidersResult reuses precomputedModels without calling getAvailableModels", () => {
		let calls = 0;
		const session = {
			sessionId: "sess-providers-precomputed",
			settings: Settings.isolated(),
			getAvailableModels: () => {
				calls++;
				return [];
			},
			modelRegistry: {
				getProviderBaseUrl: () => undefined,
				authStorage: {
					credentials: { list: () => [] },
					keys: { source: () => undefined },
					oauth: { identity: () => undefined },
				},
			},
		};
		const { providers } = buildRpcProvidersResult(
			session as never,
			[
				{ provider: "openrouter", id: "m1" },
				{ provider: "openrouter", id: "m2" },
			] as never,
		);
		expect(calls).toBe(0);
		expect(providers.find(p => p.id === "openrouter")?.modelCount).toBe(2);
	});

	test("buildRpcProvidersResult attaches earliest expiring or expired OAuth loginExpiry within 3-day window", () => {
		const HOUR = 3_600_000;
		const DAY = 24 * HOUR;
		const now = 1_800_000_000_000;

		const makeSession = (credentials: unknown[]) => ({
			sessionId: "sess-login-expiry",
			settings: Settings.isolated(),
			getAvailableModels: () => [],
			modelRegistry: {
				getProviderBaseUrl: () => undefined,
				authStorage: {
					credentials: { list: () => credentials },
					keys: { source: (p: string) => (p === "anthropic" ? "oauth" : undefined) },
					oauth: { identity: (p: string) => (p === "anthropic" ? { email: "soon@example.test" } : undefined) },
				},
			},
		});

		// Picks soonest within 3-day window, ignores >3-day accounts and non-grant-ttl providers.
		const { providers: warningProviders } = buildRpcProvidersResult(
			makeSession([
				{
					id: 1,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "later@example.test",
						refreshExpires: now + 5 * DAY,
					},
				},
				{
					id: 2,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "two-days@example.test",
						refreshExpires: now + 2 * DAY,
						scope: "user:inference user:profile user:file_upload",
					},
				},
				{
					id: 3,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "year@example.test",
						authorizedAt: now - 364 * DAY,
						expires: now + 5 * HOUR,
						scope: "user:profile user:inference",
					},
				},
				{
					id: 4,
					provider: "openai-codex",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "codex@example.test",
						refreshExpires: now + HOUR,
					},
				},
			]) as never,
			[],
			now,
		);
		const anthropic = warningProviders.find(p => p.id === "anthropic");
		expect(anthropic?.loginExpiry).toEqual({
			endsAtMs: now + 5 * HOUR,
			remainingMs: 5 * HOUR,
			daysLeft: 1,
			tokenBound: true,
			stated: false,
			accountLabel: "year@example.test",
			loginId: "anthropic-long-lived",
		});
		expect(warningProviders.find(p => p.id === "openai-codex")?.loginExpiry).toBeUndefined();

		// Expired login reports negative remainingMs and daysLeft === 0, beating future deadlines.
		const { providers: expiredProviders } = buildRpcProvidersResult(
			makeSession([
				{
					id: 1,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "active@example.test",
						refreshExpires: now + DAY,
					},
				},
				{
					id: 2,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "expired@example.test",
						refreshExpires: now - 2 * HOUR,
					},
				},
			]) as never,
			[],
			now,
		);
		expect(expiredProviders.find(p => p.id === "anthropic")?.loginExpiry).toEqual({
			endsAtMs: now - 2 * HOUR,
			remainingMs: -2 * HOUR,
			daysLeft: 0,
			tokenBound: false,
			stated: true,
			accountLabel: "expired@example.test",
			loginId: "anthropic",
		});

		// Accounts >3 days out omit loginExpiry, and broken/missing credential stores never throw.
		const { providers: quietProviders } = buildRpcProvidersResult(
			makeSession([
				{
					id: 1,
					provider: "anthropic",
					disabledCause: null,
					credential: {
						type: "oauth",
						email: "fresh@example.test",
						refreshExpires: now + 10 * DAY,
					},
				},
			]) as never,
			[],
			now,
		);
		expect(quietProviders.find(p => p.id === "anthropic")?.loginExpiry).toBeUndefined();

		const brokenSession = {
			sessionId: "sess-broken-auth",
			settings: Settings.isolated(),
			getAvailableModels: () => [],
			modelRegistry: {
				getProviderBaseUrl: () => undefined,
				authStorage: {
					credentials: {
						list: () => {
							throw new Error("no credential metadata");
						},
					},
					keys: { source: () => undefined },
					oauth: { identity: () => undefined },
				},
			},
		};
		expect(() => buildRpcProvidersResult(brokenSession as never, [], now)).not.toThrow();
	});

	test("sanitizeRpcAudios validates audio attachments and strips untrusted sourcePath", () => {
		expect(sanitizeRpcAudios(undefined)).toBeUndefined();
		expect(sanitizeRpcAudios([])).toBeUndefined();

		const cleaned = sanitizeRpcAudios([
			{
				type: "audio",
				data: "UklGRg==",
				mimeType: " audio/wav ",
				durationSeconds: 1.5,
				sourcePath: "/etc/passwd",
			},
		]);
		expect(cleaned).toEqual([
			{
				type: "audio",
				data: "UklGRg==",
				mimeType: "audio/wav",
				durationSeconds: 1.5,
			},
		]);

		expect(() => sanitizeRpcAudios("not-an-array")).toThrow("audios must be an array");
		expect(() => sanitizeRpcAudios([null])).toThrow("Invalid audio attachment");
		expect(() => sanitizeRpcAudios([{ type: "text", data: "abc", mimeType: "audio/wav" }])).toThrow(
			"Each audio attachment must include",
		);
		expect(() => sanitizeRpcAudios([{ type: "audio", data: "", mimeType: "audio/wav" }])).toThrow(
			"Each audio attachment must include",
		);
		expect(() =>
			sanitizeRpcAudios(Array.from({ length: 9 }, () => ({ type: "audio", data: "AA==", mimeType: "audio/wav" }))),
		).toThrow("Too many audio attachments");
	});

	test("queue restore helpers and reportDroppedPrompt preserve audio attachments cleanly", () => {
		const audio = { type: "audio" as const, data: "UklGRg==", mimeType: "audio/wav" };
		const fittedRemove = fitRemoveQueuedMessageResponse("rm1", { text: "hi", audios: [audio] }, 1024);
		expect(fittedRemove).toEqual({
			id: "rm1",
			type: "response",
			command: "remove_queued_message",
			success: true,
			data: { removed: true, audios: [audio] },
		});

		const droppedRemove = fitRemoveQueuedMessageResponse(
			"rm2",
			{ text: "hi", audios: [{ ...audio, data: "A".repeat(400) }] },
			200,
		);
		expect(droppedRemove).toEqual({
			id: "rm2",
			type: "response",
			command: "remove_queued_message",
			success: true,
			data: { removed: true, audiosDropped: true },
		});

		const restoredAbort = fitAbortAndRestoreQueueResponse(
			"ab1",
			{
				steering: [{ text: "keep text", audios: [{ ...audio, data: "B".repeat(400) }] }],
				followUp: [],
			},
			260,
		);
		expect(restoredAbort).toEqual({
			id: "ab1",
			type: "response",
			command: "abort_and_restore_queue",
			success: true,
			data: {
				steering: [{ text: "keep text" }],
				followUp: [],
				audiosDropped: true,
			},
		});

		const emitted: Array<Record<string, unknown>> = [];
		reportDroppedPrompt(frame => emitted.push(frame as Record<string, unknown>), {
			text: "voice note",
			audios: [audio],
		});
		expect(emitted[0]?.method).toBe("set_editor_text");
		expect(emitted[0]?.audios).toEqual([audio]);
	});
});
