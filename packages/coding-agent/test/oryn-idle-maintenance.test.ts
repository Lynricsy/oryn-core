/**
 * Oryn：rpc-ui 只接入空闲压缩（不做回顾），并把压缩计划报给宿主（oryn-idle-maintenance.ts、idle-maintenance.ts 的计划通知）；
 * session_settled 先等计划判定完再发出，计划与静止同帧（rpc-session-settle.ts）。
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	IdleMaintenance,
	type IdleMaintenancePlan,
	type IdleMaintenanceSession,
} from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";

const IDLE_TIMEOUT_MS = 60_000;
const HOUR_MS = 3_600_000;

const generatedMessages: AgentMessage[] = [
	{
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	},
];
const generatedEnd: AgentSessionEvent = { type: "agent_end", messages: generatedMessages };

/** Let the idle stretch's off-stack settling check run and arm its timers. */
async function flush(): Promise<void> {
	for (let hop = 0; hop < 4; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

function fakeSession(promptCacheEntry?: { touchedAt: number; tier: "short" | "long"; ttlMs: number }) {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const compaction = Promise.withResolvers<void>();
	const state = {
		settings: Settings.isolated({
			"compaction.idleEnabled": true,
			// 上游 19.5 起缺省的空闲方法（spotlight、shake）不需热前缀、改在冷恢复时跑；用 handoff 才会排空闲定时器。
			"compaction.idleMethodOrder": ["handoff"],
			"compaction.idleThresholdTokens": 1,
			"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			"recap.enabled": true,
			"recap.idleSeconds": 1,
		}),
		isRunActive: false,
		isStreaming: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		isCompacting: false,
		isSessionTransitioning: false,
		model: undefined,
		messages: generatedMessages,
		promptCacheEntry,
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		waitForRunEnd: async () => {},
		waitForAdmittedSubmissions: async () => {},
		getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 50 }),
		getGoalModeState: () => undefined,
		getTodoPhases: () => [],
		runIdleCompaction: vi.fn(() => compaction.promise),
		runEphemeralTurn: vi.fn(async () => ({ replyText: "recap" })),
		isSpotlightCompactionAvailable: () => true,
	};
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	return { state, session: state as unknown as IdleMaintenanceSession, emit, compaction };
}

describe("Oryn idle maintenance plan", () => {
	afterEach(() => vi.useRealTimers());

	it("arms compaction without a recap and reports each plan change", async () => {
		const { state, session, emit, compaction } = fakeSession();
		const plans: IdleMaintenancePlan[] = [];
		const maintenance = new IdleMaintenance(session, { recap: false, onPlan: plan => plans.push(plan) });
		vi.useFakeTimers();

		const before = Date.now();
		emit(generatedEnd);
		await maintenance.whenDecided();
		const after = Date.now();
		const armed = maintenance.plan;
		expect(armed.compacting).toBe(false);
		expect(armed.compactionAt).toBeGreaterThanOrEqual(before + IDLE_TIMEOUT_MS);
		expect(armed.compactionAt).toBeLessThanOrEqual(after + IDLE_TIMEOUT_MS);
		expect(plans.at(-1)).toEqual(armed);

		vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
		expect(state.runIdleCompaction).toHaveBeenCalledTimes(1);
		expect(plans.at(-1)).toEqual({ compacting: true });

		compaction.resolve();
		await flush();
		expect(plans.at(-1)).toEqual({ compacting: false });
		// The recap setting is on, but this owner never recaps.
		expect(state.runEphemeralTurn).not.toHaveBeenCalled();
		maintenance.dispose();
	});

	it("schedules a long-tier stretch just before the warmer's refresh point", async () => {
		// 实现先后两次读当前时间（算延迟、再换算成时刻）；冻结时钟，免得中间跨过 1 毫秒。
		vi.useFakeTimers();
		const touchedAt = Date.now();
		const { session, emit } = fakeSession({ touchedAt, tier: "long", ttlMs: HOUR_MS });
		const maintenance = new IdleMaintenance(session, { recap: false, onPlan: () => {} });

		emit(generatedEnd);
		await maintenance.whenDecided();

		// 0.9 × 1h = 54 min, minus the 5 s compaction lead.
		expect(maintenance.plan.compactionAt).toBe(touchedAt + 3_240_000 - 5_000);
		maintenance.dispose();
	});

	it("drops the plan when new activity starts", async () => {
		const { session, emit } = fakeSession();
		const plans: IdleMaintenancePlan[] = [];
		const maintenance = new IdleMaintenance(session, { recap: false, onPlan: plan => plans.push(plan) });

		emit(generatedEnd);
		await maintenance.whenDecided();
		expect(maintenance.plan.compactionAt).toBeDefined();

		emit({ type: "agent_start" });
		expect(maintenance.plan).toEqual({ compacting: false });
		expect(plans.at(-1)).toEqual({ compacting: false });
		maintenance.dispose();
	});

	it("reports no plan while the owner blocks autonomous work", async () => {
		const { session, emit } = fakeSession();
		const maintenance = new IdleMaintenance(session, { recap: false, isBlocked: () => true, onPlan: () => {} });

		emit(generatedEnd);
		await maintenance.whenDecided();

		expect(maintenance.plan).toEqual({ compacting: false });
		maintenance.dispose();
	});

	describe("warmOnly (1h entries)", () => {
		/** An entry whose 54-minute compaction point is `dueInMs` away. */
		const entryDueIn = (dueInMs: number) => ({
			touchedAt: Date.now() - 3_240_000 + 5_000 + dueInMs,
			tier: "long" as const,
			ttlMs: HOUR_MS,
		});
		afterEach(() => vi.restoreAllMocks());

		/** Arm a warmOnly stretch whose compaction is due in 20 ms, under fake timers. */
		async function armDueSoon(plans: IdleMaintenancePlan[] = []) {
			const harness = fakeSession(entryDueIn(20));
			const maintenance = new IdleMaintenance(harness.session, {
				recap: false,
				warmOnly: true,
				onPlan: plan => plans.push(plan),
			});
			vi.useFakeTimers();
			harness.emit(generatedEnd);
			await maintenance.whenDecided();
			expect(maintenance.plan.compactionAt).toBeDefined();
			return { ...harness, maintenance, plans };
		}

		it("compacts while the entry is still warm", async () => {
			const { state, maintenance } = await armDueSoon();

			vi.advanceTimersByTime(20);

			expect(state.runIdleCompaction).toHaveBeenCalledTimes(1);
			maintenance.dispose();
		});

		it("drops a compaction that fires after the entry expired (process suspended past it)", async () => {
			const { state, maintenance, plans } = await armDueSoon();

			// The machine was frozen for two hours: the wall clock jumps, the overdue timer fires on thaw.
			const frozenAt = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(frozenAt + 2 * HOUR_MS);
			vi.advanceTimersByTime(20);

			expect(state.runIdleCompaction).not.toHaveBeenCalled();
			expect(maintenance.plan).toEqual({ compacting: false });
			expect(plans.at(-1)).toEqual({ compacting: false });
			maintenance.dispose();
		});

		it("re-times against a replaced entry instead of compacting", async () => {
			const { state, maintenance } = await armDueSoon();

			const touchedAt = Date.now();
			state.promptCacheEntry = { touchedAt, tier: "long", ttlMs: HOUR_MS };
			vi.advanceTimersByTime(20);
			await maintenance.whenDecided();

			expect(state.runIdleCompaction).not.toHaveBeenCalled();
			expect(maintenance.plan.compactionAt).toBe(touchedAt + 3_240_000 - 5_000);
			maintenance.dispose();
		});

		it("does not arm against an entry that already expired", async () => {
			const { session, emit } = fakeSession({ touchedAt: Date.now() - 2 * HOUR_MS, tier: "long", ttlMs: HOUR_MS });
			const maintenance = new IdleMaintenance(session, { recap: false, warmOnly: true, onPlan: () => {} });

			emit(generatedEnd);
			await maintenance.whenDecided();

			expect(maintenance.plan).toEqual({ compacting: false });
			maintenance.dispose();
		});
	});
});

describe("RpcSessionSettleWatcher details", () => {
	function harness(details: () => Promise<{ idleMaintenance?: IdleMaintenancePlan }>) {
		const pending = () => new Promise<void>(() => {});
		const session = {
			isRunActive: false,
			isStreaming: false,
			hasAdmittedSubmission: false,
			queuedMessageCount: 0,
			isDisposed: false,
			isSessionTransitioning: false,
			waitForAdmittedSubmissions: pending,
			waitForStreamEnd: pending,
			waitForRunEnd: pending,
			waitForQueueDrain: pending,
			waitForSessionTransition: pending,
		};
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame), undefined, details);
		return { session, frames, watcher };
	}

	it("carries the plan in the settle frame itself", async () => {
		const { frames, watcher } = harness(async () => ({ idleMaintenance: { compactionAt: 42, compacting: false } }));

		watcher.observe({ type: "agent_start" });
		watcher.observe({ type: "agent_end", messages: [] });
		await flush();

		expect(frames).toEqual([{ type: "session_settled", idleMaintenance: { compactionAt: 42, compacting: false } }]);
	});

	it("does not report settled when activity resumed while the plan was being decided", async () => {
		const decided = Promise.withResolvers<{ idleMaintenance?: IdleMaintenancePlan }>();
		const { session, frames, watcher } = harness(() => decided.promise);

		watcher.observe({ type: "agent_start" });
		watcher.observe({ type: "agent_end", messages: [] });
		await flush();
		session.isRunActive = true;
		decided.resolve({ idleMaintenance: { compacting: false } });
		await flush();
		expect(frames).toEqual([]);

		session.isRunActive = false;
		watcher.observe({ type: "agent_end", messages: [] });
		await flush();
		expect(frames).toEqual([{ type: "session_settled", idleMaintenance: { compacting: false } }]);
	});
});
