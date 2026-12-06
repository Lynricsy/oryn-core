import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { OrynEntryCommit } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-entry-commit";
import type { RpcProjectedSessionEventFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function message(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function assistant(text: string): AgentMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake",
		provider: "fake",
		model: "fake",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as AgentMessage;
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
		// 假的会话文件：条目都在、全部已写进文件
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => ({ id }) as unknown as SessionEntry,
			isSessionFileCurrent: () => true,
		},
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

/** 真实 SessionManager：照 AgentSession.#appendSessionMessage 记下条目并登记 id（不管是否写进了文件）。 */
function realHarness(manager: SessionManager) {
	const ids = new Map<object, string>();
	const out: object[] = [];
	const deferred: (() => void)[] = [];
	const commit = new OrynEntryCommit(
		{ getPersistedMessageEntryId: (m: AgentMessage) => ids.get(m), sessionManager: manager },
		frame => out.push(frame),
		fn => void deferred.push(fn),
	);
	const h = { ids, branch: [], deferred, out, commit, runDeferred: () => {} } as Harness;
	const record = (m: AgentMessage) => {
		ids.set(m, manager.appendMessage(m as Parameters<SessionManager["appendMessage"]>[0]));
	};
	return { h, record, out, deferred };
}

function commits(out: object[]): object[] {
	return out.filter(f => "type" in f && f.type === "oryn_entry_committed");
}

describe("OrynEntryCommit + SessionManager", () => {
	it("新会话首条 user 在文件建好前不报，随首个 assistant 写进文件后补报", async () => {
		using dir = TempDir.createSync("@pi-oryn-entry-commit-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			const { h, record, out, deferred } = realHarness(manager);
			const u = message("hi");
			record(u);
			deliver(h, messageEnd(u), "msg-1");
			for (const fn of deferred.splice(0)) fn();
			expect(manager.isSessionOnDisk()).toBe(false);
			expect(commits(out)).toEqual([]);

			const a = assistant("ok");
			record(a);
			deliver(h, messageEnd(a), "msg-2");
			for (const fn of deferred.splice(0)) fn();
			deliver(h, agentEnd);
			const userId = h.ids.get(u);
			const replyId = h.ids.get(a);
			expect(commits(out)).toEqual([
				{ type: "oryn_entry_committed", messageId: "msg-1", entryId: userId },
				{ type: "oryn_entry_committed", messageId: "msg-2", entryId: replyId },
			]);
			expect(types(out).at(-1)).toBe("agent_end");
			await manager.flush();
			const file = await Bun.file(manager.getSessionFile()!).text();
			expect(file).toContain(`"id":"${userId}"`);
			expect(file).toContain(`"id":"${replyId}"`);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("回合内始终没有持久输出（文件没建）：不报", async () => {
		using dir = TempDir.createSync("@pi-oryn-entry-commit-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			const { h, record, out, deferred } = realHarness(manager);
			const u = message("hi");
			record(u);
			deliver(h, messageEnd(u), "msg-1");
			for (const fn of deferred.splice(0)) fn();
			deliver(h, agentEnd);
			expect(types(out)).toEqual(["message_end", "agent_end"]);
			expect(manager.isSessionOnDisk()).toBe(false);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("写盘失败：不报", async () => {
		using dir = TempDir.createSync("@pi-oryn-entry-commit-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const restoreWrites = failWrites();
		try {
			const { h, record, out, deferred } = realHarness(manager);
			const u = message("hi");
			record(u);
			deliver(h, messageEnd(u), "msg-1");
			const a = assistant("ok");
			record(a);
			deliver(h, messageEnd(a), "msg-2");
			for (const fn of deferred.splice(0)) fn();
			deliver(h, agentEnd);
			expect(commits(out)).toEqual([]);
		} finally {
			restoreWrites();
			await manager.close().catch(() => undefined);
		}
	});

	it("已有文件 → 追加失败不报 → 下一次重写恢复后补报，此后照常发", async () => {
		using dir = TempDir.createSync("@pi-oryn-entry-commit-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			const { h, record, out, deferred } = realHarness(manager);
			const u = message("hi");
			record(u);
			deliver(h, messageEnd(u), "msg-1");
			const a1 = assistant("one");
			record(a1);
			deliver(h, messageEnd(a1), "msg-2");
			expect(commits(out)).toHaveLength(2);

			const restoreWrites = failWrites();
			const a2 = assistant("two");
			try {
				record(a2);
				expect(manager.isSessionFileCurrent()).toBe(false);
				deliver(h, messageEnd(a2), "msg-3");
				for (const fn of deferred.splice(0)) fn();
				expect(commits(out)).toHaveLength(2);
			} finally {
				restoreWrites();
			}

			// 下一条记下时整份重写，失败期间的 a2 一并进文件
			const a3 = assistant("three");
			record(a3);
			expect(manager.isSessionFileCurrent()).toBe(true);
			deliver(h, messageEnd(a3), "msg-4");
			expect(commits(out).slice(2)).toEqual([
				{ type: "oryn_entry_committed", messageId: "msg-3", entryId: h.ids.get(a2) },
				{ type: "oryn_entry_committed", messageId: "msg-4", entryId: h.ids.get(a3) },
			]);
			const file = await Bun.file(manager.getSessionFile()!).text();
			expect(file).toContain(`"id":"${h.ids.get(a2)}"`);
			expect(file).toContain(`"id":"${h.ids.get(a3)}"`);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});
});

/** 让会话文件的同步 / 异步写入全部以 ENOSPC 失败；返回恢复函数。 */
function failWrites(): () => void {
	const failure = (): never => {
		throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
	};
	const spies = [
		spyOn(fs, "writeSync").mockImplementation(failure),
		spyOn(fs, "writeFileSync").mockImplementation(failure),
		spyOn(fs, "appendFileSync").mockImplementation(failure),
		spyOn(fs.promises, "writeFile").mockImplementation(failure as never),
	];
	return () => {
		for (const spy of spies) spy.mockRestore();
	};
}
