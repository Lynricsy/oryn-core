import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { OrynEntryCommit } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-entry-commit";
import type { RpcProjectedSessionEventFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

function message(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

interface Harness {
	ids: Map<object, string>;
	branch: SessionEntry[];
	deferred: (() => void)[];
	out: object[];
	commit: OrynEntryCommit;
	runDeferred: () => void;
}

/** 假 session：条目 id 表、可变的分支数组；`defer` 的回调收进数组由用例手动执行。 */
function harness(): Harness {
	const ids = new Map<object, string>();
	const branch: SessionEntry[] = [];
	const deferred: (() => void)[] = [];
	const out: object[] = [];
	const session = {
		getPersistedMessageEntryId: (m: AgentMessage) => ids.get(m),
		sessionManager: { getBranch: () => branch },
	};
	const commit = new OrynEntryCommit(
		session,
		frame => out.push(frame),
		fn => void deferred.push(fn),
	);
	const runDeferred = () => {
		for (const fn of deferred.splice(0)) fn();
	};
	return { ids, branch, deferred, out, commit, runDeferred };
}

/** 照 rpc-mode 的订阅回调：先 before，再经转发器写出帧（`messageId` 由用例给）。 */
function deliver(h: Harness, event: AgentSessionEvent, messageId?: string): void {
	h.commit.before(event);
	const frame = messageId === undefined ? event : { ...event, messageId };
	h.commit.forward(frame as RpcProjectedSessionEventFrame);
}

function messageEnd(m: AgentMessage): AgentSessionEvent {
	return { type: "message_end", message: m } as AgentSessionEvent;
}

function messageStart(m: AgentMessage): AgentSessionEvent {
	return { type: "message_start", message: m } as AgentSessionEvent;
}

const agentEnd = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;

function types(out: object[]): string[] {
	return out.map(f => ("type" in f && typeof f.type === "string" ? f.type : ""));
}

describe("OrynEntryCommit", () => {
	it("message_end 时还没落盘：defer 的回调里补报", () => {
		const h = harness();
		const m = message("a");
		deliver(h, messageEnd(m), "msg-1");
		expect(types(h.out)).toEqual(["message_end"]);
		expect(h.deferred).toHaveLength(1);
		h.ids.set(m, "e1");
		h.runDeferred();
		expect(h.out).toHaveLength(2);
		expect(h.out[1]).toEqual({ type: "oryn_entry_committed", messageId: "msg-1", entryId: "e1" });
	});

	it("message_end 时已落盘：提交帧紧跟 message_end，不 defer", () => {
		const h = harness();
		const m = message("a");
		h.ids.set(m, "e1");
		deliver(h, messageEnd(m), "msg-1");
		expect(h.out).toEqual([
			{ type: "message_end", message: m, messageId: "msg-1" },
			{ type: "oryn_entry_committed", messageId: "msg-1", entryId: "e1" },
		]);
		expect(h.deferred).toHaveLength(0);
	});

	it("落盘后下一个事件先写出提交帧，再写出该事件的帧", () => {
		const h = harness();
		const a = message("a");
		const b = message("b");
		deliver(h, messageEnd(a), "msg-1");
		h.ids.set(a, "e1");
		deliver(h, messageStart(b), "msg-2");
		expect(types(h.out)).toEqual(["message_end", "oryn_entry_committed", "message_start"]);
		expect(h.out[1]).toEqual({ type: "oryn_entry_committed", messageId: "msg-1", entryId: "e1" });
		// defer 的回调此后什么都不再发。
		h.runDeferred();
		expect(h.out).toHaveLength(3);
	});

	it("一直没落盘：agent_end 之后不发，之后落盘也不发", () => {
		const h = harness();
		const m = message("a");
		deliver(h, messageEnd(m), "msg-1");
		deliver(h, agentEnd);
		expect(types(h.out)).toEqual(["message_end", "agent_end"]);
		h.ids.set(m, "e1");
		h.runDeferred();
		deliver(h, messageStart(message("b")), "msg-2");
		expect(types(h.out)).toEqual(["message_end", "agent_end", "message_start"]);
	});

	it("agent_end 时按对象同一性在分支里找条目，内容相同的另一个对象不算", () => {
		const h = harness();
		const m = message("a");
		deliver(h, messageEnd(m), "msg-1");
		h.branch.push({ type: "message", id: "e1", message: m } as unknown as SessionEntry);
		deliver(h, agentEnd);
		expect(h.out).toContainEqual({ type: "oryn_entry_committed", messageId: "msg-1", entryId: "e1" });
		expect(types(h.out)).toEqual(["message_end", "oryn_entry_committed", "agent_end"]);

		const g = harness();
		const n = message("a");
		deliver(g, messageEnd(n), "msg-1");
		g.branch.push({ type: "message", id: "e1", message: message("a") } as unknown as SessionEntry);
		deliver(g, agentEnd);
		expect(types(g.out)).toEqual(["message_end", "agent_end"]);
	});

	it("message_end 帧被过滤（before 之后没有 forward）：不发", () => {
		const h = harness();
		const m = message("a");
		h.commit.before(messageEnd(m));
		h.ids.set(m, "e1");
		h.runDeferred();
		deliver(h, messageStart(message("b")), "msg-2");
		deliver(h, agentEnd);
		expect(types(h.out)).toEqual(["message_start", "agent_end"]);
		expect(h.deferred).toHaveLength(0);
	});
});
