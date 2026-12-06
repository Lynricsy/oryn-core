/**
 * Oryn：在途消息落盘后报 `oryn_entry_committed{messageId, entryId}`。
 *
 * 帧（`message_*`）与会话文件条目经两条通道到达 Oryn 的宿主（控制面、Web、CLI），宿主要知道
 * 「在途消息 M 已被哪条条目接替」。Core 在消息落盘后明确报一帧，宿主据此按 id 精确交接，
 * 不再按 `(role, timestamp)` 猜。帧不进生成的 wire schema。
 *
 * 线上约定：
 * 1. 对每条发过 `message_end` 帧、并记入主会话条目（`message` 或 `custom_message`）的消息
 *    恰好发一次。`messageId` 是该消息 `message_*` 帧上的那个，`entryId` 是条目的 `id`。
 * 2. 会话管理器记下条目（分配了 id）之后发；不晚于其后下一个会话事件帧之前，没有后续事件时在
 *    下一个事件循环 tick。因此一定先于该回合的 `agent_end` 帧。「记下」不等于写进文件：新会话的
 *    文件到首个持久输出才创建，写盘失败或原子批次回滚的条目永远不进文件，所以提交帧可能早于
 *    文件里的条目，也可能指向一条始终不落地的条目。
 * 3. 没记下的消息（被拒绝的回合、空的错误回合、只活一轮的上下文注入）没有提交帧。
 *    `agent_end` 之后仍没有提交帧的消息不会再记下。
 * 4. 不受 `set_event_filter` 影响；`message_end` 帧被过滤掉的消息不发。
 * 5. 接收方规则：在途消息 M 被覆盖 ⇔ 已收到 `commit{M, E}` 且条目 E 已从会话文件入库；只有提交帧
 *    不算覆盖。提交帧与条目先后不定，两种顺序都要处理；只认主会话文件的条目。条目始终不落地时
 *    M 保持在途，直到下一个 `message_start` 或重置。
 *
 * 落盘时机：`AgentSession` 在处理 `message_end` 时把落盘排进微任务链（`#queueMessageEndPersistence`），
 * 写出 `message_end` 帧时可能还没落盘。所以写出时没有条目 id 的消息先记为待报，在下一个事件循环
 * tick 或下一个会话事件转发之前补报；`agent_end` 时再按对象同一性在当前分支里找一遍，之后丢弃。
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { RpcProjectedSessionEventFrame } from "./rpc-types";

export interface OrynEntryCommittedFrame {
	type: "oryn_entry_committed";
	messageId: string;
	entryId: string;
}

/** 待报项上限：正常情况下下一个事件前就清空，只防止异常路径下无限增长。 */
export const ORYN_ENTRY_COMMIT_PENDING_CAP = 64;

type CommitSession = Pick<AgentSession, "getPersistedMessageEntryId"> & {
	sessionManager: Pick<AgentSession["sessionManager"], "getBranch">;
};

interface PendingCommit {
	message: AgentMessage;
	messageId: string;
}

export class OrynEntryCommit {
	readonly #session: CommitSession;
	readonly #output: (frame: object) => void;
	readonly #defer: (fn: () => void) => void;
	/** `message_end` 帧已写出、还没报提交的消息。 */
	#pending: PendingCommit[] = [];
	/** 正在转发的 `message_end` 事件的消息对象。 */
	#source: AgentMessage | undefined;

	constructor(
		session: CommitSession,
		output: (frame: object) => void,
		defer: (fn: () => void) => void = fn => void setImmediate(fn),
	) {
		this.#session = session;
		this.#output = output;
		this.#defer = defer;
	}

	/** session.subscribe 回调里、转发本事件之前调用。 */
	before(event: AgentSessionEvent): void {
		this.#source = event.type === "message_end" ? event.message : undefined;
		if (event.type !== "agent_end") {
			this.#drain();
			return;
		}
		if (this.#pending.length === 0) return;
		this.#drain();
		if (this.#pending.length > 0) {
			const branch = this.#session.sessionManager.getBranch();
			for (const p of this.#pending) {
				const entry = branch.find(e => e.type === "message" && e.message === p.message);
				if (entry) this.#emit(p.messageId, entry.id);
			}
		}
		// 约定第 3 条：agent_end 之后仍没落盘的消息不再报。
		this.#pending = [];
	}

	/** RpcSessionEventForwarder 的输出口：照常写出帧，并认领 message_end。 */
	forward(frame: RpcProjectedSessionEventFrame): void {
		this.#output(frame);
		if (frame.type !== "message_end" || this.#source === undefined) return;
		const message = this.#source;
		this.#source = undefined;
		const entryId = this.#session.getPersistedMessageEntryId(message);
		if (entryId !== undefined) {
			this.#emit(frame.messageId, entryId);
			return;
		}
		this.#pending.push({ message, messageId: frame.messageId });
		if (this.#pending.length > ORYN_ENTRY_COMMIT_PENDING_CAP) this.#pending.shift();
		this.#defer(() => this.#drain());
	}

	#drain(): void {
		if (this.#pending.length === 0) return;
		const left: PendingCommit[] = [];
		for (const p of this.#pending) {
			const entryId = this.#session.getPersistedMessageEntryId(p.message);
			if (entryId !== undefined) this.#emit(p.messageId, entryId);
			else left.push(p);
		}
		this.#pending = left;
	}

	#emit(messageId: string, entryId: string): void {
		const frame: OrynEntryCommittedFrame = { type: "oryn_entry_committed", messageId, entryId };
		this.#output(frame);
	}
}
