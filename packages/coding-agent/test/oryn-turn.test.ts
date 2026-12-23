/** Oryn 回合标识（modes/rpc/oryn-turn.ts）：哪些输入换回合、哪些并入，以及中止命令的核对。 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type OrynTurnFrame,
	OrynTurns,
	type ScheduledContinuation,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-turn";
import { RpcUserInputGate } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";

class FakeSession {
	isStreaming = false;
	isRunActive = false;
	sessionId = "s1";
	readonly sessionManager = { getSessionId: () => this.sessionId };
	#agent = new Set<(event: AgentEvent) => void>();
	#run = new Set<(state: "running" | "idle") => void>();
	readonly agent = {
		subscribe: (fn: (event: AgentEvent) => void) => {
			this.#agent.add(fn);
			return () => this.#agent.delete(fn);
		},
	};
	subscribeRunState(fn: (state: "running" | "idle") => void) {
		this.#run.add(fn);
		return () => this.#run.delete(fn);
	}
	run(on: boolean): void {
		this.isStreaming = this.isRunActive = on;
		for (const fn of this.#run) fn(on ? "running" : "idle");
	}
	input(message: Record<string, unknown>): void {
		const full = { content: "x", timestamp: 1, ...message } as unknown as AgentMessage;
		for (const fn of this.#agent) fn({ type: "message_start", message: full });
	}
}

describe("OrynTurns", () => {
	let session: FakeSession;
	let frames: OrynTurnFrame[];
	let turns: OrynTurns;
	beforeEach(() => {
		session = new FakeSession();
		frames = [];
		turns = new OrynTurns(session, frame => frames.push(frame));
	});
	const begin = () => {
		turns.admitted();
		session.run(true);
		session.input({ role: "user" });
		return turns.current as string;
	};

	test("受理、开始 run、写入输入是同一个回合，只报一次", () => {
		turns.admitted();
		const admitted = turns.current;
		session.run(true);
		session.input({ role: "user" });
		expect(turns.current).toBe(admitted);
		expect(frames).toEqual([{ type: "oryn_turn", turn: admitted as string }]);
	});

	test.each([
		["插话", { role: "user", steering: true }],
		["系统注入", { role: "user", synthetic: true }],
		["后台任务结果", { role: "custom", customType: "async-result", attribution: "agent" }],
		["工具结果", { role: "toolResult" }],
		["排在插话里的技能", { role: "custom", attribution: "user", steering: true }],
	])("%s 并入当前回合", (_name, message) => {
		const turn = begin();
		session.input(message);
		expect(turns.current).toBe(turn);
		expect(turns.refuse(turn)).toBeUndefined();
	});

	test.each([
		["后续消息", { role: "user" }],
		["后续技能", { role: "custom", attribution: "user" }],
	])("同一次 run 里接着执行的%s是新回合，时间戳相同也认得出", (_name, message) => {
		const first = begin();
		session.input(message);
		const second = turns.current as string;
		session.input(message);
		expect(new Set([first, second, turns.current]).size).toBe(3);
		expect(turns.refuse(second)?.code).toBe("turn_changed");
	});

	test("run 结束后没有回合；忙时受理的输入不换回合", () => {
		const turn = begin();
		turns.admitted();
		expect(turns.current).toBe(turn);
		session.run(false);
		expect(turns.current).toBeNull();
		expect(frames.at(-1)).toEqual({ type: "oryn_turn", turn: null });
		turns.yielded();
		expect(turns.refuse(turn)?.code).toBe("turn_ended");
	});

	test("准备阶段就换了标识，这时迟到的中止停不到它；没有执行起来就收回", () => {
		const old = begin();
		session.run(false);
		turns.admitted();
		expect(turns.refuse(old)?.code).toBe("turn_changed");
		turns.settle();
		expect(turns.current).toBeNull();
	});

	test("自己开始的 run（后台任务结束后）也有标识，之后用户的第一条输入不换", () => {
		session.run(true);
		const turn = turns.current;
		expect(turn).not.toBeNull();
		session.input({ role: "custom", attribution: "agent" });
		expect(turns.current).toBe(turn);
	});

	test("不带标识时不核对", () => {
		expect(turns.refuse(undefined)).toBeUndefined();
	});

	describe("排好、还没开始的自动续跑", () => {
		let scheduled: ScheduledContinuation | undefined;
		beforeEach(() => {
			scheduled = undefined;
			turns = new OrynTurns(
				session,
				frame => frames.push(frame),
				() => scheduled,
			);
		});
		/** 一个回合结束，它的 agent_end 处理完时排好了下一轮。 */
		const endInto = (key: string): string => {
			const turn = begin();
			session.run(false);
			scheduled = { kind: "loop", key };
			turns.yielded();
			return turn;
		};

		test("报出下一轮；带它的标识、或带它接着的那个回合的中止都受理", () => {
			const turn = endInto("a");
			const next = turns.next;
			expect(next).toMatchObject({ kind: "loop", after: turn });
			expect(frames.at(-1)).toEqual({ type: "oryn_turn", turn: null, next });
			expect(turns.refuse(next?.id)).toBeUndefined();
			expect(turns.refuse(turn)).toBeUndefined();
			expect(turns.refuse("older")?.code).toBe("turn_changed");

			scheduled = undefined;
			turns.refresh();
			expect(frames.at(-1)).toEqual({ type: "oryn_turn", turn: null });
			expect(turns.refuse(turn)?.code).toBe("turn_ended");
		});

		test("回合刚结束、还没决定要不要续跑时，针对它的中止也受理", () => {
			const turn = begin();
			session.run(false);
			expect(turns.refuse(turn)).toBeUndefined();
			turns.yielded();
			expect(turns.refuse(turn)?.code).toBe("turn_ended");
		});

		test("下一轮开始后，针对上一个回合或排队时标识的中止都不受理", () => {
			const turn = endInto("a");
			const next = turns.next?.id;
			scheduled = undefined;
			begin();
			expect(turns.next).toBeUndefined();
			expect(turns.refuse(turn)?.code).toBe("turn_changed");
			expect(turns.refuse(next)?.code).toBe("turn_changed");
		});

		test("排好的下一轮带进了另一个会话：旧会话迟到的中止取消不了它", () => {
			const turn = endInto("a");
			const before = turns.next?.id;
			session.sessionId = "s2";
			turns.refresh();
			for (const stale of [turn, before]) expect(turns.refuse(stale)?.code).toBe("turn_changed");
			expect(turns.next?.after).toBeUndefined();
			expect(turns.refuse(turns.next?.id)).toBeUndefined();
		});

		test("回合刚结束就换了会话：针对它的中止不作用到新会话", () => {
			const turn = begin();
			session.run(false);
			session.sessionId = "s2";
			scheduled = { kind: "loop", key: "a" };
			expect(turns.refuse(turn)).toBeDefined();
			turns.yielded();
			expect(turns.next?.after).toBeUndefined();
		});

		test("用户重新排上的续跑：迟到的中止取消不了，要带新的标识", () => {
			const turn = endInto("a");
			const before = turns.next?.id;
			scheduled = { kind: "goal", key: "b" };
			for (const stale of [turn, before]) expect(turns.refuse(stale)?.code).toBe("turn_changed");
			expect(turns.next?.after).toBeUndefined();
			expect(turns.refuse(turns.next?.id)).toBeUndefined();
		});
	});

	test("只作废当前回合自己那条还在准备的输入；换了回合就不再指向它", () => {
		const cancelled: string[] = [];
		turns.admitted(() => cancelled.push("first"));
		turns.cancelInput();
		expect(cancelled).toEqual(["first"]);
		turns.settle();
		turns.cancelInput();
		session.run(true);
		turns.admitted(() => cancelled.push("queued"));
		turns.cancelInput();
		expect(cancelled).toEqual(["first"]);
	});
});

test("带回合标识的中止读到时不作废更早的输入，受理后只作废指定的那条", () => {
	const gate = new RpcUserInputGate();
	const first = { type: "prompt", message: "first" } as const;
	const second = { type: "prompt", message: "second" } as const;
	gate.accept(first);
	gate.accept(second);
	gate.accept({ type: "abort", orynTurn: "t1" });
	expect([gate.isCurrent(first), gate.isCurrent(second)]).toEqual([true, true]);
	gate.cancel(first);
	expect([gate.isCurrent(first), gate.isCurrent(second)]).toEqual([false, true]);
});
