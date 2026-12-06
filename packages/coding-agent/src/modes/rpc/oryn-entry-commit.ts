/**
 * Oryn：在途消息落盘后报 `oryn_entry_committed{messageId, entryId}`。
 *
 * 帧（`message_*`）与会话文件条目经两条通道到达 Oryn 的宿主（控制面、Web、CLI），宿主要知道
 * 「在途消息 M 已被哪条条目接替」。Core 在消息落盘后明确报一帧，宿主据此按 id 精确交接，
 * 不再按 `(role, timestamp)` 猜。帧不进生成的 wire schema。
 *
 * 线上约定：
 * 1. 对每条发过 `message_end` 帧、并写进主会话文件成为条目（`message` 或 `custom_message`）的消息
 *    至多发一次。`messageId` 是该消息 `message_*` 帧上的那个，`entryId` 是条目的 `id`。
 * 2. 条目进了会话文件之后发；不晚于其后下一个会话事件帧之前，没有后续事件时在下一个事件循环 tick。
 *    因此先于该回合的 `agent_end` 帧。新会话的文件到首个持久输出（assistant 消息等）才创建：此前记下的
 *    条目（首条 user）等文件建好、随首个持久输出一起补报。
 * 3. 没进文件的消息（被拒绝的回合、空的错误回合、只活一轮的上下文注入、回合内始终没建文件、写盘失败）
 *    没有提交帧。`agent_end` 时仍没有提交帧的消息不再报。
 * 4. 不受 `set_event_filter` 影响；`message_end` 帧被过滤掉的消息不发。
 * 5. 接收方规则：在途消息 M 被覆盖 ⇔ 已收到 `commit{M, E}` 且条目 E 已入库。提交帧与条目
 *    先后不定，两种顺序都要处理；只认主会话文件的条目。
 *
 * 「进了文件」的判定只用 SessionManager 的公开状态：会话文件已确认存在（`isSessionConfirmedOnDisk`）、
 * 条目仍在会话里（`getEntry`，排除回滚），且本进程从未收到写盘错误（`onPersistenceError`；之后不再发
 * 提交帧，接收方退回「等下一个 message_start / 重置」）。追加写由后台写入器完成，发帧之后才暴露的写盘
 * 错误无法撤回，这是唯一的残留风险。
 *
 * 落盘时机：`AgentSession` 在处理 `message_end` 时把落盘排进微任务链（`#queueMessageEndPersistence`），
 * 写出 `message_end` 帧时可能还没记下。所以写出时还不能报的消息先记为待报，在下一个事件循环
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
	sessionManager: Pick<
		AgentSession["sessionManager"],
		"getBranch" | "getEntry" | "isSessionConfirmedOnDisk" | "onPersistenceError"
	>;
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
	/** 收到过写盘错误：此后无法确认任何条目进了文件，不再发提交帧。 */
	#diskFailed = false;

	constructor(
		session: CommitSession,
		output: (frame: object) => void,
		defer: (fn: () => void) => void = fn => void setImmediate(fn),
	) {
		this.#session = session;
		this.#output = output;
		this.#defer = defer;
		// sessionManager 在 AgentSession 的生命周期内不变：订阅一次即可（已锁存的错误会立即回放）
		session.sessionManager.onPersistenceError(() => {
			this.#diskFailed = true;
		});
	}

	/** 条目 id 已确认写进会话文件时返回它，否则 undefined。 */
	#landed(entryId: string | undefined): string | undefined {
		if (entryId === undefined || this.#diskFailed) return undefined;
		const manager = this.#session.sessionManager;
		if (!manager.isSessionConfirmedOnDisk() || manager.getEntry(entryId) === undefined) return undefined;
		return entryId;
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
				const entryId = this.#landed(entry?.id);
				if (entryId !== undefined) this.#emit(p.messageId, entryId);
			}
		}
		// 约定第 3 条：agent_end 时仍不能确认进了文件的消息不再报。
		this.#pending = [];
	}

	/** RpcSessionEventForwarder 的输出口：照常写出帧，并认领 message_end。 */
	forward(frame: RpcProjectedSessionEventFrame): void {
		this.#output(frame);
		if (frame.type !== "message_end" || this.#source === undefined) return;
		const message = this.#source;
		this.#source = undefined;
		// 早先待报的消息（如新会话首条 user，文件刚随本条建好）先报，提交帧保持消息顺序
		this.#drain();
		const entryId = this.#landed(this.#session.getPersistedMessageEntryId(message));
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
			const entryId = this.#landed(this.#session.getPersistedMessageEntryId(p.message));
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
