/**
 * Oryn：回合标识，与四条中止命令的核对。
 *
 * 中止命令不带标识时，核对之后、命令到达之前可能已经换了回合：上一条刚结束、排队的下一条刚开始，停掉的就是下一条。
 * 这里给每个回合一个标识，换回合时报 `oryn_turn{turn}`（没有回合为 null），`get_state.orynTurn` 给出当前值；中止命令带上
 * `orynTurn` 时，与真正的中止在同一个同步段里比对，不一致就拒绝、什么都不动。不带 `orynTurn` 时行为与上游相同。
 * 帧不进生成的 wire schema。
 *
 * 一个回合从开始执行一条输入，到它结束或下一条输入开始执行为止：
 * - 工具循环、自动重试、压缩上下文、等后台任务再继续，都在同一个回合里；
 * - 插话（`steering`）、系统注入（`synthetic`）与 agent 来源的消息（后台任务结果、顾问意见）并入当前回合；
 * - 用户的下一条输入（排队的后续消息，含技能）开始执行时换成新回合，哪怕 Core 在同一次 run 里接着跑；
 * - 输入受理后、写进会话前的准备阶段（扩展钩子、压缩）已经算新回合，这时也停得住。
 *
 * 回合结束后，目标或循环的下一轮可能已经排好、还没开始（`set_loop_mode` 要等 800 毫秒）。这段时间没有回合在跑，但用户要停的
 * 就是它：帧里的 `next` 报出排好的那一轮，中止命令带 `next.id`、或带它紧接着的那个回合（`next.after`）都算核对一致，中止会取消它。
 * `after` 只在这一轮是那个回合结束时自动排上的才有：之后由用户重新排上的（恢复目标、改预算），迟到的停止取消不了。
 *
 * 标识由 Core 发放而不取输入的时间戳：同一毫秒里排进队列的几条消息时间戳相同。
 */
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "../../session/agent-session";

/** 排好、还没开始的自动续跑。 */
export interface OrynNextTurn {
	id: string;
	kind: "goal" | "loop";
	/** 紧接着哪个回合自动排上的；用户重新排上的没有。 */
	after?: string;
}

export interface OrynTurnFrame {
	type: "oryn_turn";
	turn: string | null;
	next?: OrynNextTurn;
}

/** 此刻排好的自动续跑；`key` 换了就是另一次。 */
export interface ScheduledContinuation {
	kind: OrynNextTurn["kind"];
	key: string;
}

/** 核对用到的会话表面。 */
export interface OrynTurnSession {
	readonly isStreaming: boolean;
	readonly isRunActive: boolean;
	readonly agent: { subscribe(listener: (event: AgentEvent) => void): () => void };
	subscribeRunState(listener: (state: "running" | "idle") => void): () => void;
	readonly sessionManager: { getSessionId(): string };
}

export type OrynTurnRefusal = { code: "turn_changed" | "turn_ended"; message: string };

/** 替用户中止回合的一方（Space 协调者）在转录里留下的记录：不进模型上下文，随被中止的回合落盘。 */
export interface OrynStopNotice {
	customType: string;
	content: string;
	details?: Record<string, unknown>;
}

export function recordStopNotice(session: Pick<AgentSession, "sendCustomMessage">, notice: OrynStopNotice): void {
	void session.sendCustomMessage({ ...notice, display: true, excludeFromContext: true });
}

/** 这条消息是不是用户的下一条输入（相对于并入当前回合的消息）。 */
function startsTurn(message: AgentMessage): boolean {
	if (message.role === "user") return !message.steering && !message.synthetic;
	if (message.role !== "custom" || message.attribution !== "user") return false;
	return !(message as { steering?: boolean }).steering;
}

export class OrynTurns {
	readonly #session: OrynTurnSession;
	readonly #output: (frame: OrynTurnFrame) => void;
	readonly #scheduled: () => ScheduledContinuation | undefined;
	readonly #prefix = crypto.randomUUID().slice(0, 8);
	#seq = 0;
	#turn: string | null = null;
	/** 当前回合已经有输入开始执行：再来一条就是下一个回合。 */
	#hasInput = false;
	#cancelInput: (() => void) | undefined;
	/** 刚结束的回合；它的 `agent_end` 还没处理完，不知道接下来会不会自动续跑。 */
	#ending: { turn: string; sessionId: string } | null = null;
	#next: (OrynNextTurn & { key: string }) | null = null;

	constructor(
		session: OrynTurnSession,
		output: (frame: OrynTurnFrame) => void,
		scheduled: () => ScheduledContinuation | undefined = () => undefined,
	) {
		this.#session = session;
		this.#output = output;
		this.#scheduled = scheduled;
		// agent 的事件在循环里同步发出；会话层的转发可能晚到，不能用来判断现在跑的是哪一条
		session.agent.subscribe(event => {
			if (event.type !== "message_start") return;
			const next = startsTurn(event.message);
			if (this.#turn === null || (next && this.#hasInput)) this.#open();
			if (next) this.#hasInput = true;
		});
		session.subscribeRunState(state => {
			if (state === "running") {
				if (this.#turn === null) this.#open();
				return;
			}
			const ended = this.#turn;
			this.settle();
			if (this.#turn === null && ended !== null) this.#ending = { turn: ended, sessionId: this.#sessionId() };
		});
	}

	get current(): string | null {
		return this.#turn;
	}

	/** 排好、还没开始的自动续跑；有回合在跑时没有。 */
	get next(): OrynNextTurn | undefined {
		if (!this.#next) return undefined;
		const { id, kind, after } = this.#next;
		return after === undefined ? { id, kind } : { id, kind, after };
	}

	/**
	 * 一条输入在会话空闲时受理，即将开始执行。忙时受理的只是排队，等它的 message_start。
	 * `cancel` 作废这条输入：它还在准备、没有开始执行时，中止靠它停住。
	 */
	admitted(cancel?: () => void): void {
		if (this.#session.isStreaming) return;
		this.#open();
		this.#cancelInput = cancel;
	}

	/** 核对过的中止命令调用：作废当前回合那条还在准备的输入。 */
	cancelInput(): void {
		this.#cancelInput?.();
	}

	/** 受理的输入没有引起执行（本地命令、被取消、失败），或 run 结束：没有别的在跑就不再有回合。 */
	settle(): void {
		if (this.#turn === null || this.#session.isStreaming || this.#session.isRunActive) return;
		this.#turn = null;
		this.#hasInput = false;
		this.#cancelInput = undefined;
		this.#output({ type: "oryn_turn", turn: null });
	}

	/** 目标与循环都处理过 `agent_end` 之后调用：这时才知道这个回合之后有没有自动续跑。 */
	yielded(): void {
		const after = this.#ending?.sessionId === this.#sessionId() ? this.#ending.turn : undefined;
		this.#ending = null;
		this.#sync(after);
	}

	/** 自动续跑可能排上、取消或换过之后调用。 */
	refresh(): void {
		if (this.#ending === null) this.#sync(undefined);
	}

	/** 中止命令带的标识与当前回合不一致时返回拒绝的原因；调用方须在同一个同步段里接着中止。 */
	refuse(expected: string | undefined): OrynTurnRefusal | undefined {
		if (expected === undefined || expected === this.#turn) return undefined;
		if (this.#turn === null) {
			// 刚结束、还没轮到目标与循环排下一轮：这时的中止会让它们不再排
			if (expected === this.#ending?.turn && this.#ending.sessionId === this.#sessionId()) return undefined;
			this.refresh();
			if (this.#next === null)
				return { code: "turn_ended", message: "The turn to stop has already ended; nothing was stopped." };
			if (expected === this.#next.id || expected === this.#next.after) return undefined;
		}
		return { code: "turn_changed", message: "Another turn is running now; nothing was stopped." };
	}

	#sync(after: string | undefined): void {
		if (this.#turn !== null) return;
		const scheduled = this.#scheduled();
		// 换了会话，循环排好的下一轮就在新会话里执行：换标识、不再接在旧会话的回合之后，旧会话迟到的停止取消不了它
		const key = scheduled && `${this.#sessionId()} ${scheduled.key}`;
		if (key === this.#next?.key) return;
		this.#next = scheduled && key ? { id: this.#id(), kind: scheduled.kind, after, key } : null;
		const next = this.next;
		this.#output({ type: "oryn_turn", turn: null, ...(next ? { next } : {}) });
	}

	#open(): void {
		this.#turn = this.#id();
		this.#cancelInput = undefined;
		this.#hasInput = false;
		this.#ending = null;
		this.#next = null;
		this.#output({ type: "oryn_turn", turn: this.#turn });
	}

	#sessionId(): string {
		return this.#session.sessionManager.getSessionId();
	}

	#id(): string {
		return `${this.#prefix}-${++this.#seq}`;
	}
}
