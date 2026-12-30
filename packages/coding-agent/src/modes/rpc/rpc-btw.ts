/**
 * `/btw` side questions for RPC hosts: the `btw`, `btw_cancel`, `btw_inject` and
 * `get_btw_history` commands plus the `btw_delta` / `btw_record` frames.
 *
 * Mirrors the TUI `BtwController` without its panels: one side question runs
 * at a time against the main session, answers stream as frames, and every
 * turn is checkpointed into the session's BTW history sidecar, so the TUI and
 * RPC hosts read and continue the same topics.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { logger, Snowflake, toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import type { DroppedPrompt } from "../../session/agent-session-types";
import { assistantMessageWithReplyText } from "../controllers/btw-controller";
import {
	BtwHistoryConflictError,
	type BtwHistoryRecord,
	BtwHistoryStore,
	type BtwHistoryTurn,
	formatBtwConversation,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	resolveBtwInject,
} from "../../session/btw-history";
import {
	beginBtwTurn,
	btwHistoryMessages,
	btwPromptMessage,
	patchLatestBtwTurn,
	renderBtwSteerPrompt,
	runBtwTurn,
} from "../../session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE } from "../../session/messages";
import { sideTernExe } from "../../tools/side-tern";
import { cfgBtwInject, cfgBtwTernActions } from "../settings";
import type {
	RpcBtwAsideDeltaFrame,
	RpcBtwAsideFrame,
	RpcBtwAsideRestoreFrame,
	RpcBtwAsideState,
	RpcBtwDeltaFrame,
	RpcBtwHistoryRecord,
	RpcBtwInjectState,
	RpcBtwRecordFrame,
} from "./rpc-types";

export type RpcBtwOutputFrame =
	| RpcBtwDeltaFrame
	| RpcBtwRecordFrame
	| RpcBtwAsideFrame
	| RpcBtwAsideDeltaFrame
	| RpcBtwAsideRestoreFrame
	| { type: "notice"; level: "error"; message: string; source: "btw-history" };

/** Last successfully completed turn, kept so `btw_branch` can promote it. */
interface CompletedBtw {
	question: string;
	assistantMessage: AssistantMessage;
	leafId: string;
	sessionId: string;
	images?: ImageContent[];
}

function sanitizeBtwImages(raw: unknown): ImageContent[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error("btw images must be an array");
	if (raw.length === 0) return undefined;
	const cleaned: ImageContent[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new Error("Invalid image attachment in btw");
		}
		const rec = item as Record<string, unknown>;
		if (
			rec.type !== "image" ||
			typeof rec.data !== "string" ||
			rec.data.length === 0 ||
			typeof rec.mimeType !== "string" ||
			rec.mimeType.trim().length === 0
		) {
			throw new Error("Each btw image must include non-empty type='image', data, and mimeType");
		}
		cleaned.push({ type: "image", data: rec.data, mimeType: rec.mimeType.trim() });
	}
	return cleaned;
}

interface RpcBtwSpanMessage {
	readonly id: string;
	readonly question: string;
	readonly images?: ImageContent[];
	state: RpcBtwAsideState;
	injectedMessage?: AgentMessage;
}

interface RpcBtwSpan {
	readonly sessionId: string;
	record: BtwHistoryRecord | undefined;
	answering: boolean;
	starting: boolean;
	ended?: "finished" | "stopped";
	closeReason?: "run" | "session-close";
	readonly queue: RpcBtwSpanMessage[];
	readonly replay: Message[];
	readonly asides: RpcBtwSpanMessage[];
}

interface RunningBtw {
	record: BtwHistoryRecord;
	store?: BtwHistoryStore;
	abort: AbortController;
	/** The turn asked for a steering prompt in an `<inject>` block (explicit param, `btw.inject`, or aside span). */
	inject: boolean;
	/** Headless ephemeral side turn: bypasses `BtwHistoryStore` disk I/O and `<btw>` prompt wrapper. */
	ephemeral?: boolean;
	/** Optional cap on read-only tool rounds (`0` disables read tools). */
	maxReadRounds?: number;
	images?: ImageContent[];
	span?: RpcBtwSpan;
	spanMessage?: RpcBtwSpanMessage;
}

type BtwSession = Pick<
	AgentSession,
	"model" | "runEphemeralTurn" | "sessionManager" | "branchFromBtw" | "settings" | "prompt"
> &
	Partial<
		Pick<AgentSession, "hasPendingDeferredExtensions" | "loadDeferredExtensions" | "promptCustomMessage" | "messages">
	> & {
		agent?: Partial<Pick<AgentSession["agent"], "peekSteeringQueue">>;
	};

const CANCELLED_WHILE_STARTING = "The /btw question was cancelled before it started";

/** The TUI-only `title` heading stays off the wire; hosts head a topic by its question. */
function toRpcRecord({ title: _title, ...record }: BtwHistoryRecord, inject?: RpcBtwInjectState): RpcBtwHistoryRecord {
	return inject ? { ...record, inject } : record;
}

export class RpcBtwController {
	readonly #session: BtwSession;
	readonly #output: (frame: RpcBtwOutputFrame) => void;
	#store: BtwHistoryStore | undefined;
	/** `sessionId \0 artifactsDir` the store was opened for. */
	#storeKey: string | undefined;
	#activeBtw: RunningBtw | undefined;
	#activeSpan: RunningBtw | undefined;
	/** Completed turn eligible for `btw_branch` until the next question starts. */
	#completed: CompletedBtw | undefined;
	/** Topic of an explicit `btw` command between validation and its first checkpoint (`null`: a new topic). */
	#startingBtwTopic: string | null | undefined;
	/** Topic of an aside span turn between validation and its first checkpoint (`null`: a new topic). */
	#startingSpanTopic: string | null | undefined;
	/** Bumped by explicit `/btw` cancel and session change; a `btw` still starting from before gives up. */
	#btwEpoch = 0;
	/** Bumped by aside span cancel and session change; an aside still starting from before gives up. */
	#spanEpoch = 0;
	/** Bumped only on session close / session change; cancel() never invalidates in-flight sends. */
	#sessionEpoch = 0;
	/** Terminal and initial checkpoint writes still in flight. */
	readonly #writes = new Set<Promise<void>>();
	/** Terminal checkpoints that failed, keyed by record id (latest wins); retried before any move. */
	readonly #unsaved = new Map<string, RunningBtw>();
	/**
	 * Steering prompts by turn key (TUI parity): only answers asked here with `btw.inject` on get
	 * an entry, so history from another process or an earlier run never sends.
	 */
	readonly #injects = new Map<string, RpcBtwInjectState>();
	/** Full-conversation steer state by turn key, preventing double-sends per turn. */
	readonly #steers = new Map<string, "sending" | "sent">();
	/** Active working-run span for `steeringTarget: aside`, scoped to one main run. */
	#span: RpcBtwSpan | undefined;
	/** In-flight verbatim/inject prompts reclaimed from `session.setPromptDropped` (TUI parity). */
	readonly #droppedSends = new Map<string, (prompt: DroppedPrompt) => void>();

	constructor(session: BtwSession, output: (frame: RpcBtwOutputFrame) => void) {
		this.#session = session;
		this.#output = output;
	}

	/** Whether a completed /btw answer is currently available to promote via {@link branch}. */
	get hasCompleted(): boolean {
		return this.#completed !== undefined;
	}

	/**
	 * Promote the last completed answer into a session branch (fork-only
	 * `btw_branch` command; the TUI branches from its own controller).
	 */
	async branch(): Promise<{
		cancelled: boolean;
		sessionFile: string | undefined;
	}> {
		const completed = this.#completed;
		if (!completed) throw new Error("No completed /btw answer is available to branch.");
		const result = await this.#session.branchFromBtw(
			completed.question,
			completed.assistantMessage,
			completed.leafId,
			completed.sessionId,
			completed.images,
		);
		if (!result.cancelled) this.#completed = undefined;
		return result;
	}

	/**
	 * Start a side question (or a follow-up in topic `recordId`); resolves once it is
	 * checkpointed as running. The turn itself starts after the caller has answered.
	 * With `inject` (default: the `btw.inject` setting), the turn asks for a steering prompt in an
	 * `<inject>` block, which the completed turn's `btw_record` frame carries parsed.
	 */
	async ask(
		question: string,
		recordId?: string,
		inject?: boolean,
		rawImages?: ImageContent[],
		options?: { ephemeral?: boolean; maxReadRounds?: number },
	): Promise<RpcBtwHistoryRecord> {
		const trimmed = typeof question === "string" ? question.trim() : "";
		if (!trimmed) throw new Error("btw requires a non-empty question");
		const images = sanitizeBtwImages(rawImages);
		if (options?.ephemeral === true && recordId !== undefined) {
			throw new Error("ephemeral /btw turns cannot continue an existing topic");
		}
		const isEphemeral = options?.ephemeral === true;
		const maxReadRounds =
			typeof options?.maxReadRounds === "number" && Number.isFinite(options.maxReadRounds)
				? Math.max(0, Math.min(8, Math.floor(options.maxReadRounds)))
				: undefined;
		if (this.#startingBtwTopic !== undefined || this.#activeBtw) {
			throw new Error("A /btw question is still running; cancel it first");
		}
		if (
			recordId !== undefined &&
			(this.#activeSpan?.record.id === recordId || this.#startingSpanTopic === recordId)
		) {
			throw new Error("A /btw question is still running; cancel it first");
		}
		if (isEphemeral) {
			if (!this.#session.model) throw new Error("No active model available for /btw.");
			const manager = this.#session.sessionManager;
			const { record, history, conversationKey } = beginBtwTurn(trimmed, manager.getLeafId(), undefined, images);
			const running: RunningBtw = {
				record,
				abort: new AbortController(),
				inject: false,
				ephemeral: true,
				...(maxReadRounds !== undefined ? { maxReadRounds } : {}),
			};
			this.#activeBtw = running;
			this.#output({ type: "btw_record", record: toRpcRecord(record), branchable: false });
			setTimeout(() => void this.#run(running, trimmed, history, conversationKey, images), 0);
			return toRpcRecord(record);
		}
		this.#startingBtwTopic = recordId ?? null;
		this.#completed = undefined;
		const epoch = this.#btwEpoch;
		try {
			await this.#settleWrites();
			const spanIdle = this.#activeSpan === undefined && this.#startingSpanTopic === undefined;
			const store = await this.#openStore(spanIdle);
			if (epoch !== this.#btwEpoch) throw new Error(CANCELLED_WHILE_STARTING);
			const previous = recordId === undefined ? undefined : store.getRecords().find(r => r.id === recordId);
			if (recordId !== undefined && !previous) throw new Error(`Unknown /btw topic: ${recordId}`);
			if (previous && getBtwLatestTurn(previous).status === "running") {
				throw new Error("A /btw question is still running; cancel it first");
			}
			if (!this.#session.model) throw new Error("No active model available for /btw.");
			const manager = this.#session.sessionManager;
			await manager.ensureOnDisk();
			if (epoch !== this.#btwEpoch) throw new Error(CANCELLED_WHILE_STARTING);
			const { record, history, conversationKey } = beginBtwTurn(trimmed, manager.getLeafId(), previous, images);
			try {
				const initialWrite = store.upsert(record);
				this.#writes.add(initialWrite);
				try {
					await initialWrite;
				} finally {
					this.#writes.delete(initialWrite);
				}
			} catch (error) {
				throw new Error(`Could not save /btw history: ${toError(error).message}`, { cause: error });
			}
			if (epoch !== this.#btwEpoch) {
				// Cancelled or the session changed while the first checkpoint was written; reconcile on disk silently.
				const cancelled = patchLatestBtwTurn(record, { status: "cancelled", updatedAt: Date.now() });
				const cancelWrite = store.upsert(cancelled);
				this.#writes.add(cancelWrite);
				try {
					await cancelWrite;
				} catch (error) {
					logger.warn("Could not cancel superseded /btw history", { error: toError(error).message });
				} finally {
					this.#writes.delete(cancelWrite);
				}
				throw new Error(CANCELLED_WHILE_STARTING);
			}
			const running: RunningBtw = {
				record,
				store,
				abort: new AbortController(),
				inject: inject ?? cfgBtwInject.get(this.#session.settings),
				...(maxReadRounds !== undefined ? { maxReadRounds } : {}),
			};
			this.#activeBtw = running;
			this.#output({ type: "btw_record", record: toRpcRecord(record) });
			// A macrotask: the `btw` response is written first, so it never trails this turn's frames.
			setTimeout(() => void this.#run(running, trimmed, history, conversationKey, images), 0);
			return toRpcRecord(record);
		} finally {
			this.#startingBtwTopic = undefined;
		}
	}

	/**
	 * Answer a message sent while the main agent works (`steeringTarget: aside`) in the run's
	 * side conversation. Returns `{ accepted: false }` when no turn could start and nothing queued
	 * behind it (caller should steer main normally).
	 */
	async askWhileWorking(
		question: string,
		rawImages?: ImageContent[],
	): Promise<{ accepted: boolean; asideId?: string }> {
		const trimmed = typeof question === "string" ? question.trim() : "";
		if (!trimmed) return { accepted: false };
		const images = sanitizeBtwImages(rawImages);
		const sessionId = this.#session.sessionManager.getSessionId();
		if (this.#span?.sessionId !== sessionId) {
			if (this.#span) this.#closeSpan(this.#span, "stopped");
			this.#span = {
				sessionId,
				record: undefined,
				answering: false,
				starting: false,
				queue: [],
				replay: [],
				asides: [],
			};
		}
		const span = this.#span;
		const asideId = Snowflake.next();
		const spanMessage: RpcBtwSpanMessage = {
			id: asideId,
			question: trimmed,
			...(images?.length ? { images } : {}),
			state: {
				id: asideId,
				question: trimmed,
				...(images?.length ? { images } : {}),
				answer: "",
				status: "running",
			},
		};
		span.asides.push(spanMessage);
		if (span.answering) {
			span.queue.push(spanMessage);
			this.#emitAside(spanMessage);
			return { accepted: true, asideId };
		}
		if (await this.#askInSpan(span, spanMessage)) return { accepted: true, asideId };
		if (span.queue.length === 0) {
			const idx = span.asides.indexOf(spanMessage);
			if (idx !== -1) span.asides.splice(idx, 1);
			if (this.#span === span && span.asides.length === 0 && !span.record) {
				this.#span = undefined;
			}
			return { accepted: false };
		}
		const batch = [spanMessage, ...span.queue.splice(0)];
		for (const entry of batch) {
			entry.state = { ...entry.state, status: "cancelled", handBack: "agent" };
			this.#emitAside(entry);
		}
		void this.#sendAllVerbatim(batch, span.sessionId, this.#sessionEpoch);
		return { accepted: true, asideId };
	}

	/** Reclaim a dropped prompt that came from a /btw inject/steer/verbatim send so RPC does not leak it to the editor. */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedSends.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedSends.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/** Main started a new run: close any stale span left by a run that ended without `agent_end`. */
	beginWorkingRun(): void {
		this.endWorkingSpan("stopped");
	}

	/** Main's run ended: hand back unjudged aside messages (to main if finished, or composer if stopped). */
	endWorkingSpan(outcome: "finished" | "stopped"): void {
		const span = this.#span;
		if (!span) return;
		this.#span = undefined;
		this.#closeSpan(span, outcome, "run");
	}

	#closeSpan(span: RpcBtwSpan, outcome: "finished" | "stopped", reason: "run" | "session-close" = "run"): void {
		span.ended = outcome;
		span.closeReason = reason;
		this.#handBackSpan(span);
		const running = this.#activeSpan;
		if (running?.span === span) this.#cancelRunning(running);
		if (outcome === "stopped" && reason === "run") {
			const taken = this.#session.messages ?? [];
			const queued = this.#session.agent?.peekSteeringQueue?.() ?? [];
			for (const entry of span.asides) {
				if (!entry.injectedMessage) continue;
				if (taken.includes(entry.injectedMessage) || queued.includes(entry.injectedMessage)) continue;
				entry.state = { ...entry.state, delivery: "failed", handBack: "editor" };
				this.#emitAside(entry);
			}
		}
	}

	#handBackSpan(span: RpcBtwSpan): void {
		if (span.starting || !span.ended) return;
		const pending: RpcBtwSpanMessage[] = [];
		const running = this.#activeSpan;
		if (running?.span === span && running.spanMessage && !this.#injects.has(getBtwTurnKey(running.record))) {
			pending.push(running.spanMessage);
			this.#cancelRunning(running);
		}
		pending.push(...span.queue.splice(0));
		if (pending.length === 0) return;
		if (span.closeReason === "session-close") {
			for (const entry of pending) {
				if (entry.state.status === "running") {
					entry.state = { ...entry.state, status: "cancelled" };
					this.#emitAside(entry);
				}
			}
			return;
		}
		const handBack = span.ended === "stopped" ? "editor" : "agent";
		for (const entry of pending) {
			entry.state = {
				...entry.state,
				...(entry.state.status === "running" ? { status: "cancelled" as const } : {}),
				handBack,
			};
			this.#emitAside(entry);
		}
		if (span.ended === "stopped") {
			this.#output({
				type: "btw_aside_restore",
				messages: pending.map(entry => ({
					text: entry.question,
					...(entry.images?.length ? { images: entry.images } : {}),
				})),
			});
			return;
		}
		void this.#sendAllVerbatim(pending, span.sessionId, this.#sessionEpoch);
	}

	async #askInSpan(span: RpcBtwSpan, spanMessage: RpcBtwSpanMessage): Promise<boolean> {
		span.answering = true;
		span.starting = true;
		let outcome: "started" | "cancelled" | "failed" = "failed";
		try {
			outcome = await this.#startSpanTurn(span, spanMessage);
		} finally {
			span.starting = false;
			if (outcome !== "started") span.answering = false;
		}
		if (outcome === "cancelled") {
			if (!span.ended) void this.#pumpSpan(span);
			else this.#handBackSpan(span);
			return true;
		}
		if (!span.ended) return outcome === "started";
		if (outcome !== "started") span.queue.unshift(spanMessage);
		this.#handBackSpan(span);
		return true;
	}

	async #startSpanTurn(span: RpcBtwSpan, spanMessage: RpcBtwSpanMessage): Promise<"started" | "cancelled" | "failed"> {
		if (this.#startingSpanTopic !== undefined || this.#activeSpan) return "failed";
		if (!this.#session.model) return "failed";
		this.#startingSpanTopic = span.record?.id ?? null;
		const epoch = this.#spanEpoch;
		try {
			await this.#settleWrites();
			const btwIdle = this.#activeBtw === undefined && this.#startingBtwTopic === undefined;
			const store = await this.#openStore(btwIdle);
			if (span.ended || span.sessionId !== this.#session.sessionManager.getSessionId()) {
				return "failed";
			}
			if (epoch !== this.#spanEpoch) {
				spanMessage.state = { ...spanMessage.state, status: "cancelled" };
				this.#emitAside(spanMessage);
				return "cancelled";
			}
			const previous = span.record ? store.getRecords().find(r => r.id === span.record?.id) : undefined;
			if (!this.#session.model) return "failed";
			const manager = this.#session.sessionManager;
			await manager.ensureOnDisk();
			if (span.ended || span.sessionId !== manager.getSessionId()) {
				return "failed";
			}
			if (epoch !== this.#spanEpoch) {
				spanMessage.state = { ...spanMessage.state, status: "cancelled" };
				this.#emitAside(spanMessage);
				return "cancelled";
			}
			const { record, history, conversationKey } = beginBtwTurn(
				spanMessage.question,
				manager.getLeafId(),
				previous,
				spanMessage.images,
			);
			try {
				const initialWrite = store.upsert(record);
				this.#writes.add(initialWrite);
				try {
					await initialWrite;
				} finally {
					this.#writes.delete(initialWrite);
				}
			} catch (error) {
				logger.warn("Could not save /btw aside history", { error: toError(error).message });
				return "failed";
			}
			if (epoch !== this.#spanEpoch || span.ended || span.sessionId !== manager.getSessionId()) {
				const cancelled = patchLatestBtwTurn(record, { status: "cancelled", updatedAt: Date.now() });
				const cancelWrite = store.upsert(cancelled);
				this.#writes.add(cancelWrite);
				try {
					await cancelWrite;
				} catch (error) {
					logger.warn("Could not cancel superseded /btw aside history", { error: toError(error).message });
				} finally {
					this.#writes.delete(cancelWrite);
				}
				if (epoch !== this.#spanEpoch && !span.ended && span.sessionId === manager.getSessionId()) {
					spanMessage.state = { ...spanMessage.state, recordId: record.id, status: "cancelled" };
					this.#emitAside(spanMessage);
					this.#output({ type: "btw_record", record: this.#toRpc(cancelled), branchable: false });
					return "cancelled";
				}
				return "failed";
			}
			const running: RunningBtw = {
				record,
				store,
				abort: new AbortController(),
				inject: true,
				...(spanMessage.images?.length ? { images: spanMessage.images } : {}),
				span,
				spanMessage,
			};
			this.#activeSpan = running;
			span.record = record;
			spanMessage.state = { ...spanMessage.state, recordId: record.id };
			this.#emitAside(spanMessage);
			this.#output({ type: "btw_record", record: toRpcRecord(record), branchable: false });
			setTimeout(
				() => void this.#run(running, spanMessage.question, history, conversationKey, spanMessage.images),
				0,
			);
			return "started";
		} catch (error) {
			logger.warn("Failed to start /btw aside turn", { error: toError(error).message });
			return "failed";
		} finally {
			this.#startingSpanTopic = undefined;
		}
	}

	async #pumpSpan(span: RpcBtwSpan): Promise<void> {
		while (!span.answering && !span.ended) {
			if (span.sessionId !== this.#session.sessionManager.getSessionId()) return;
			const next = span.queue.shift();
			if (!next) return;
			if (await this.#askInSpan(span, next)) return;
			next.state = { ...next.state, status: "cancelled", handBack: "agent" };
			this.#emitAside(next);
			await this.#sendVerbatim(next, span.sessionId, this.#sessionEpoch);
		}
	}

	#lastUserMessage(): AgentMessage | undefined {
		return this.#session.messages?.findLast(
			message =>
				message.role === "user" || (message.role === "custom" && message.customType === BTW_INJECT_MESSAGE_TYPE),
		);
	}

	async #sendAllVerbatim(
		messages: readonly RpcBtwSpanMessage[],
		sessionId: string,
		sessionEpoch: number,
	): Promise<void> {
		for (const message of messages) {
			if (sessionEpoch !== this.#sessionEpoch || sessionId !== this.#session.sessionManager.getSessionId()) return;
			await this.#sendVerbatim(message, sessionId, sessionEpoch);
		}
	}

	async #sendVerbatim(message: RpcBtwSpanMessage, sessionId: string, sessionEpoch: number): Promise<void> {
		const isCurrentSession = (): boolean =>
			sessionEpoch === this.#sessionEpoch && sessionId === this.#session.sessionManager.getSessionId();
		const restore = (): void => {
			if (!isCurrentSession()) return;
			message.state = { ...message.state, handBack: "editor" };
			this.#emitAside(message);
			this.#output({
				type: "btw_aside_restore",
				messages: [{ text: message.question, ...(message.images?.length ? { images: message.images } : {}) }],
			});
		};
		if (!isCurrentSession()) return;
		const ready = await this.#awaitDeferredExtensions();
		if (!ready.ok || !isCurrentSession()) {
			restore();
			return;
		}
		const outcome = Promise.withResolvers<boolean>();
		let settled = false;
		let queued = false;
		let rolledBack = false;
		let reclaimed = false;
		const userBefore = this.#lastUserMessage();
		const rollback = (): void => {
			if (rolledBack) return;
			rolledBack = true;
			restore();
		};
		const settle = (sent: boolean): void => {
			if (settled) return;
			settled = true;
			if (!sent) rollback();
			outcome.resolve(sent);
		};
		const reclaim = (): void => {
			reclaimed = true;
			if (!settled) settle(false);
			else rollback();
		};
		this.#droppedSends.set(message.question, reclaim);
		this.#session
			.prompt(message.question, {
				expandPromptTemplates: false,
				streamingBehavior: "steer",
				throwOnDrop: true,
				...(message.images?.length ? { images: message.images } : {}),
				onPromptQueued: () => {
					queued = true;
				},
				onPromptAdmitted: () => settle(true),
			})
			.then(
				() => {
					if (!settled && !reclaimed) settle(false);
				},
				() => {
					if (reclaimed) return;
					if (!settled) {
						settle(queued);
						return;
					}
					// Pre-dispatch failure after idle onPromptAdmitted: roll back if never queued or committed.
					if (!queued && this.#lastUserMessage() === userBefore) rollback();
				},
			)
			.finally(() => {
				if (this.#droppedSends.get(message.question) === reclaim) this.#droppedSends.delete(message.question);
			});
		await outcome.promise;
	}

	async #steerHeld(running: RunningBtw, key: string, text: string, verbatim = false): Promise<void> {
		const spanMessage = running.spanMessage;
		const sessionEpoch = this.#sessionEpoch;
		this.#injects.set(key, "sending");
		if (spanMessage) {
			spanMessage.state = {
				...spanMessage.state,
				delivery: "sending",
				injectedText: text,
				...(verbatim ? { verbatim: true } : {}),
			};
			this.#emitAside(spanMessage);
		}
		this.#output({ type: "btw_record", record: this.#toRpc(running.record), branchable: false });
		const ready = await this.#awaitDeferredExtensions();
		if (!ready.ok) {
			this.#injects.set(key, "ready");
			if (spanMessage) {
				spanMessage.state = { ...spanMessage.state, delivery: "failed" };
				this.#emitAside(spanMessage);
			}
			this.#output({ type: "btw_record", record: this.#toRpc(running.record), branchable: false });
			return;
		}
		const rollback = (): void => {
			if (sessionEpoch !== this.#sessionEpoch) return;
			this.#injects.set(key, "ready");
			if (spanMessage) {
				spanMessage.state = { ...spanMessage.state, delivery: "failed" };
				this.#emitAside(spanMessage);
			}
			this.#output({ type: "btw_record", record: this.#toRpc(running.record), branchable: false });
		};
		const sent = await this.#sendBtwInjectMessage(
			text,
			running.images,
			messages => {
				const queuedMsg = messages.at(-1);
				if (spanMessage && queuedMsg) spanMessage.injectedMessage = queuedMsg;
			},
			rollback,
		);
		if (sessionEpoch !== this.#sessionEpoch) return;
		this.#injects.set(key, sent.sent ? "sent" : "ready");
		if (spanMessage) {
			spanMessage.state = { ...spanMessage.state, delivery: sent.sent ? "sent" : "failed" };
			this.#emitAside(spanMessage);
		}
		this.#output({ type: "btw_record", record: this.#toRpc(running.record), branchable: false });
	}

	#emitAside(entry: RpcBtwSpanMessage): void {
		this.#output({ type: "btw_aside", aside: { ...entry.state } });
	}

	#sendBtwInjectMessage(
		text: string,
		images?: ImageContent[],
		onQueued?: (messages: readonly AgentMessage[]) => void,
		onLateRollback?: () => void,
	): Promise<{ sent: boolean; reason?: string }> {
		const outcome = Promise.withResolvers<{ sent: boolean; reason?: string }>();
		let settled = false;
		let queued = false;
		let reclaimed = false;
		const userBefore = this.#lastUserMessage();
		const settle = (sent: boolean, reason?: string): void => {
			if (settled) return;
			settled = true;
			outcome.resolve(reason ? { sent, reason } : { sent });
		};
		const reclaim = (prompt: DroppedPrompt): void => {
			reclaimed = true;
			if (!settled) settle(false, prompt.reason);
			else onLateRollback?.();
		};
		this.#droppedSends.set(text, reclaim);
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			onPromptQueued: (messages: readonly AgentMessage[]) => {
				queued = true;
				onQueued?.(messages);
			},
			onPromptAdmitted: () => settle(true),
		};
		const sendPromise = this.#session.promptCustomMessage
			? this.#session.promptCustomMessage(
					{
						customType: BTW_INJECT_MESSAGE_TYPE,
						content: images?.length ? [{ type: "text", text }, ...images] : text,
						display: true,
						attribution: "user",
					},
					{ ...delivery, queueChipText: text },
				)
			: this.#session.prompt(text, {
					...delivery,
					expandPromptTemplates: false,
					...(images?.length ? { images } : {}),
				});
		sendPromise
			.then(
				// A drop while queueing resolves without admission: nothing was sent.
				() => {
					if (!settled && !reclaimed) settle(false);
				},
				// Already in the steer queue: it was sent, so keep the mark; pre-dispatch failure after idle admission rolls back.
				(error: unknown) => {
					if (reclaimed) return;
					if (!settled) {
						settle(queued, queued ? undefined : toError(error).message);
						return;
					}
					if (!queued && this.#lastUserMessage() === userBefore) onLateRollback?.();
				},
			)
			.finally(() => {
				if (this.#droppedSends.get(text) === reclaim) this.#droppedSends.delete(text);
			});
		return outcome.promise;
	}

	#isActive(running: RunningBtw): boolean {
		return running.span ? this.#activeSpan === running : this.#activeBtw === running;
	}

	#cancelRunning(running: RunningBtw): void {
		if (running.span) this.#spanEpoch++;
		else this.#btwEpoch++;
		this.#finish(running, { status: "cancelled", updatedAt: Date.now() });
		running.abort.abort();
	}

	/** Cancel the running or starting question (explicit /btw first when `recordId` is omitted). */
	cancel(recordId?: string): boolean {
		if (recordId === undefined) {
			let cancelledBtw = false;
			if (this.#activeBtw) {
				this.#cancelRunning(this.#activeBtw);
				cancelledBtw = true;
			}
			if (this.#startingBtwTopic !== undefined) {
				this.#btwEpoch++;
				cancelledBtw = true;
			}
			if (cancelledBtw) return true;
			let cancelledSpan = false;
			if (this.#activeSpan) {
				this.#cancelRunning(this.#activeSpan);
				cancelledSpan = true;
			}
			if (this.#startingSpanTopic !== undefined) {
				this.#spanEpoch++;
				cancelledSpan = true;
			}
			return cancelledSpan;
		}
		let cancelled = false;
		for (const running of [this.#activeBtw, this.#activeSpan]) {
			if (!running || running.record.id !== recordId) continue;
			this.#cancelRunning(running);
			cancelled = true;
		}
		if (this.#startingBtwTopic === recordId) {
			this.#btwEpoch++;
			cancelled = true;
		}
		if (this.#startingSpanTopic === recordId) {
			this.#spanEpoch++;
			cancelled = true;
		}
		return cancelled;
	}

	/** Newest first, re-read from disk when idle; a running topic carries its live partial answer. */
	async history(): Promise<readonly RpcBtwHistoryRecord[]> {
		const idle =
			this.#activeBtw === undefined &&
			this.#activeSpan === undefined &&
			this.#startingBtwTopic === undefined &&
			this.#startingSpanTopic === undefined;
		const store = await this.#openStore(idle);
		const records = new Map(store.getRecords().map(record => [record.id, record]));
		for (const unsaved of this.#unsaved.values()) {
			if (unsaved.store === store) records.set(unsaved.record.id, unsaved.record);
		}
		for (const running of [this.#activeBtw, this.#activeSpan]) {
			if (running?.store === store) records.set(running.record.id, running.record);
		}
		return [...records.values()]
			.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
			.map(record => this.#toRpc(record));
	}

	async #awaitDeferredExtensions(): Promise<{ ok: true } | { ok: false; reason?: string }> {
		if (!this.#session.hasPendingDeferredExtensions || !this.#session.loadDeferredExtensions) {
			return { ok: true };
		}
		const sessionEpoch = this.#sessionEpoch;
		const sessionId = this.#session.sessionManager.getSessionId();
		try {
			await this.#session.loadDeferredExtensions();
		} catch (error) {
			return { ok: false, reason: toError(error).message };
		}
		if (sessionEpoch !== this.#sessionEpoch || sessionId !== this.#session.sessionManager.getSessionId()) {
			return { ok: false, reason: "Session changed before message could be sent" };
		}
		return { ok: true };
	}

	/**
	 * Send topic `recordId`'s steering prompt to the main session as a user message: a steer
	 * while the agent runs, else a new turn, with templates and slash commands left unexpanded
	 * (TUI parity). Resolves once the prompt is admitted or refused; a refused send turns back
	 * to `ready` so it can be retried, and a sent one is never sent again.
	 */
	async inject(recordId: string): Promise<{ sent: boolean; reason?: string }> {
		const store = await this.#openStore(false);
		const record =
			(this.#activeSpan?.record.id === recordId ? this.#activeSpan.record : undefined) ??
			this.#unsaved.get(recordId)?.record ??
			store.getRecords().find(candidate => candidate.id === recordId);
		const latest = record ? getBtwLatestTurn(record) : undefined;
		const resolved = latest ? resolveBtwInject(latest.answer, latest.question) : undefined;
		const text =
			record && latest
				? latest.status === "complete"
					? getBtwRecordInject(record)
					: this.#activeSpan?.record.id === recordId
						? resolved?.text
						: undefined
				: undefined;
		const key = record ? getBtwTurnKey(record) : undefined;
		if (!record || !text || !key || this.#injects.get(key) === undefined) {
			throw new Error("This /btw answer has no steering prompt to send");
		}
		if (this.#injects.get(key) !== "ready") return { sent: this.#injects.get(key) === "sent" };
		const spanMessage =
			this.#span?.record?.id === recordId
				? (this.#span.asides.findLast(
						entry => entry.state.recordId === recordId && entry.state.delivery === "failed",
					) ?? this.#span.asides.findLast(entry => entry.state.recordId === recordId))
				: undefined;
		const isSpanRecord = spanMessage !== undefined || this.#span?.record?.id === recordId;
		const emitState = (delivery?: "sending" | "sent" | "failed"): void => {
			if (spanMessage && delivery) {
				spanMessage.state = { ...spanMessage.state, delivery, injectedText: text };
				this.#emitAside(spanMessage);
			}
			this.#output({
				type: "btw_record",
				record: this.#toRpc(record),
				...(isSpanRecord ? { branchable: false } : {}),
			});
		};
		this.#injects.set(key, "sending");
		emitState("sending");
		const ready = await this.#awaitDeferredExtensions();
		if (!ready.ok) {
			this.#injects.set(key, "ready");
			emitState("failed");
			return ready.reason ? { sent: false, reason: ready.reason } : { sent: false };
		}
		const sessionEpoch = this.#sessionEpoch;
		const result = await this.#sendBtwInjectMessage(
			text,
			spanMessage?.images,
			messages => {
				const queuedMsg = messages.at(-1);
				if (spanMessage && queuedMsg) spanMessage.injectedMessage = queuedMsg;
			},
			() => {
				if (sessionEpoch !== this.#sessionEpoch) return;
				this.#injects.set(key, "ready");
				emitState("failed");
			},
		);
		if (sessionEpoch !== this.#sessionEpoch) return result;
		this.#injects.set(key, result.sent ? "sent" : "ready");
		emitState(result.sent ? "sent" : "failed");
		return result;
	}

	/**
	 * Send the full /btw side conversation for `recordId` to the main session as a steer
	 * (or new turn when idle), matching the TUI's "Steer with this" action.
	 */
	async steer(recordId: string): Promise<{ sent: boolean; reason?: string }> {
		const store = await this.#openStore(false);
		let record =
			this.#unsaved.get(recordId)?.record ?? store.getRecords().find(candidate => candidate.id === recordId);
		if (!record) {
			const idle =
				this.#activeBtw === undefined &&
				this.#activeSpan === undefined &&
				this.#startingBtwTopic === undefined &&
				this.#startingSpanTopic === undefined;
			const refreshed = await this.#openStore(idle);
			record = refreshed.getRecords().find(candidate => candidate.id === recordId);
		}
		const key = record ? getBtwTurnKey(record) : undefined;
		const latest = record ? getBtwLatestTurn(record) : undefined;
		if (!record || !key || !latest || latest.status === "running") {
			throw new Error("No completed /btw answer is available to steer with");
		}
		const conversation = formatBtwConversation(record, (turn, index) =>
			index === 0 && record.title ? record.title : turn.question,
		)?.trim();
		if (!conversation) throw new Error("This /btw conversation has no completed turns to send");
		const existing = this.#steers.get(key);
		if (existing === "sent") return { sent: false, reason: "Already sent to main conversation" };
		if (existing === "sending") return { sent: false, reason: "Already sending this /btw conversation" };

		const text = renderBtwSteerPrompt(conversation);
		this.#steers.set(key, "sending");
		const ready = await this.#awaitDeferredExtensions();
		if (!ready.ok) {
			this.#steers.delete(key);
			return ready.reason ? { sent: false, reason: ready.reason } : { sent: false };
		}
		const sessionEpoch = this.#sessionEpoch;
		const result = await this.#sendBtwInjectMessage(text, undefined, undefined, () => {
			if (sessionEpoch !== this.#sessionEpoch) return;
			this.#steers.delete(key);
		});
		if (sessionEpoch !== this.#sessionEpoch) return result;
		if (result.sent) this.#steers.set(key, "sent");
		else this.#steers.delete(key);
		return result;
	}

	#toRpc(record: BtwHistoryRecord): RpcBtwHistoryRecord {
		return toRpcRecord(record, this.#injects.get(getBtwTurnKey(record)));
	}

	/**
	 * Before the session is replaced or the process exits: cancel the running or starting
	 * question and land every terminal checkpoint. Throws, after one retry, when a checkpoint
	 * still cannot be saved, so the caller keeps the session instead of losing that answer.
	 */
	async close(): Promise<void> {
		this.#btwEpoch++;
		this.#spanEpoch++;
		this.#sessionEpoch++;
		const span = this.#span;
		if (span) {
			this.#span = undefined;
			this.#closeSpan(span, "stopped", "session-close");
		}
		this.cancel();
		await this.#settleWrites();
	}

	/**
	 * Await terminal checkpoints, retrying failed ones once against their original revision.
	 * A retry that conflicts (the topic was deleted or rewritten on disk) can never succeed:
	 * the record is reported lost and dropped instead of blocking every later session change.
	 */
	async #settleWrites(): Promise<void> {
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		for (const [id, failed] of this.#unsaved) {
			try {
				if (failed.store) await failed.store.retry(failed.record);
				this.#unsaved.delete(id);
			} catch (error) {
				if (error instanceof BtwHistoryConflictError) {
					this.#unsaved.delete(id);
					const message = `/btw answer ${id} was not saved: ${error.message}; it changed or was removed on disk`;
					logger.error(message);
					this.#output({
						type: "notice",
						level: "error",
						message,
						source: "btw-history",
					});
					continue;
				}
				throw new Error(
					`/btw history could not be saved: ${toError(error).message}. Fix the storage and retry; unsaved answers remain in this session.`,
					{ cause: error },
				);
			}
		}
	}

	/**
	 * The current session's store with every queued checkpoint landed, so a just-finished
	 * turn reads as finished. `fresh` re-reads a persisted store from disk, picking up topics
	 * another process (the TUI) wrote; callers pass it only while nothing runs here. A store
	 * whose write failed (already reported) is replaced by a fresh read instead of failing
	 * every later call.
	 */
	async #openStore(fresh: boolean): Promise<BtwHistoryStore> {
		const manager = this.#session.sessionManager;
		const artifactsDir = manager.getArtifactsDir() ?? undefined;
		const key = `${manager.getSessionId()}\0${artifactsDir ?? ""}`;
		const cached = this.#storeKey === key ? this.#store : undefined;
		if (cached) {
			try {
				await cached.flush();
				// Without an artifacts dir the store is the only copy: never drop it.
				if (!fresh || artifactsDir === undefined) return cached;
			} catch {
				// A failed checkpoint was already reported as a `notice`; re-read from disk below.
				if ([...this.#unsaved.values()].some(unsaved => unsaved.store === cached)) return cached;
			}
		} else if (this.#activeBtw || this.#activeSpan) {
			// Replaced outside a host command (an extension switched sessions): the old
			// session's question must not keep streaming into this one's view.
			this.#sessionEpoch++;
			this.cancel();
		}
		const store = await BtwHistoryStore.open(artifactsDir);
		// A concurrent open for the same session already replaced the cache: keep one store.
		if (this.#storeKey === key && this.#store !== cached) return this.#store!;
		this.#store = store;
		this.#storeKey = key;
		return store;
	}

	async #run(
		running: RunningBtw,
		question: string,
		history: readonly BtwHistoryTurn[] | undefined,
		conversationKey: string,
		images?: ImageContent[],
	): Promise<void> {
		if (!this.#isActive(running)) return;
		const startedAt = Date.now();
		const ternActions =
			!running.ephemeral && sideTernExe() !== undefined && cfgBtwTernActions.get(this.#session.settings);
		const flags = {
			inject: running.inject,
			...(running.span ? { working: true } : {}),
			ternActions,
		};
		const spanReplay = running.span?.replay;
		const { model } = this.#session;
		const seededReplay =
			spanReplay !== undefined
				? spanReplay.length > 0
					? [...spanReplay]
					: model && history?.length
						? btwHistoryMessages(model, history, flags)
						: []
				: undefined;
		try {
			const { replyText, assistantMessage, messages } = await runBtwTurn(this.#session, {
				question,
				images,
				history,
				...(seededReplay?.length ? { replay: seededReplay } : {}),
				...flags,
				...(running.ephemeral ? { rawPrompt: true } : {}),
				...(running.maxReadRounds !== undefined ? { maxReadRounds: running.maxReadRounds } : {}),
				conversationKey,
				signal: running.abort.signal,
				onTextDelta: delta => {
					if (!this.#isActive(running)) return;
					const latest = getBtwLatestTurn(running.record);
					const nextAnswer = latest.answer + delta;
					running.record = patchLatestBtwTurn(running.record, {
						answer: nextAnswer,
						updatedAt: Date.now(),
					});
					if (running.spanMessage) {
						running.spanMessage.state = { ...running.spanMessage.state, answer: nextAnswer };
						this.#output({
							type: "btw_aside_delta",
							asideId: running.spanMessage.id,
							delta,
						});
					} else if (!running.ephemeral) {
						this.#output({
							type: "btw_delta",
							recordId: running.record.id,
							delta,
						});
					}
					// A span turn's `<inject>` / `<inject/>` block steers main as soon as it closes, while prose keeps streaming.
					if (running.span) {
						const key = getBtwTurnKey(running.record);
						const held = this.#injects.has(key) ? undefined : resolveBtwInject(nextAnswer, question);
						if (held) void this.#steerHeld(running, key, held.text, held.verbatim);
					}
				},
			});
			// Cancelled (or superseded) while the reply resolved: the turn is not
			// complete, so it must not become branchable.
			if (!this.#isActive(running)) return;
			if (spanReplay) {
				spanReplay.splice(
					0,
					spanReplay.length,
					...(seededReplay ?? []),
					btwPromptMessage(question, images, flags, startedAt),
					...messages,
				);
			}
			this.#finish(running, {
				answer: replyText,
				status: "complete",
				updatedAt: Date.now(),
			});
			if (!running.span && !running.ephemeral) {
				const leafId = running.record.leafId;
				const sessionId = this.#session.sessionManager?.getSessionId() ?? null;
				// A null leaf (ephemeral start) can't be branched — branchFromBtw requires it.
				// Branch the visible answer (TUI parity), not raw provider parts.
				this.#completed =
					leafId && sessionId
						? {
								question,
								assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
								leafId,
								sessionId,
								...(images?.length ? { images } : {}),
							}
						: undefined;
			}
		} catch (error) {
			this.#finish(running, {
				status: "error",
				error: toError(error).message,
				updatedAt: Date.now(),
			});
		}
	}

	/** Record the turn's terminal state once; later outcomes of the same turn are ignored. */
	#finish(running: RunningBtw, patch: Partial<BtwHistoryTurn>): void {
		if (!this.#isActive(running)) return;
		if (running.span) this.#activeSpan = undefined;
		else this.#activeBtw = undefined;
		running.record = patchLatestBtwTurn(running.record, patch);
		const latest = getBtwLatestTurn(running.record);
		const key = getBtwTurnKey(running.record);
		const resolved =
			latest.status === "complete" && running.inject && !this.#injects.has(key)
				? resolveBtwInject(latest.answer, latest.question)
				: undefined;
		const inject = resolved?.text;
		// Only an answer asked with the inject instruction can be sent, even if the setting is turned on later.
		if (resolved && running.span) {
			void this.#steerHeld(running, key, resolved.text, resolved.verbatim);
		} else if (resolved) {
			this.#injects.set(key, "ready");
		}
		if (running.span && (latest.status === "cancelled" || latest.status === "error")) {
			running.span.replay.length = 0;
		}
		if (running.spanMessage) {
			running.spanMessage.state = {
				...running.spanMessage.state,
				recordId: running.record.id,
				answer: latest.answer,
				status: latest.status,
				...(latest.error !== undefined ? { error: latest.error } : {}),
			};
			this.#emitAside(running.spanMessage);
		}
		this.#output({
			type: "btw_record",
			record: this.#toRpc(running.record),
			...(inject === undefined ? {} : { inject }),
			...(running.span || running.ephemeral ? { branchable: false } : {}),
		});
		if (running.store) {
			const write = running.store.upsert(running.record).then(
				() => {
					this.#unsaved.delete(running.record.id);
				},
				error => {
					this.#unsaved.set(running.record.id, running);
					const message = `Could not save /btw history: ${toError(error).message}`;
					logger.error(message);
					this.#output({
						type: "notice",
						level: "error",
						message,
						source: "btw-history",
					});
				},
			);
			this.#writes.add(write);
			void write.finally(() => this.#writes.delete(write));
		}
		if (running.span) {
			const span = running.span;
			span.record = running.record;
			span.answering = false;
			if (running.spanMessage && latest.status === "error" && !this.#injects.has(key)) {
				running.spanMessage.state = { ...running.spanMessage.state, handBack: "agent" };
				this.#emitAside(running.spanMessage);
				void this.#sendVerbatim(running.spanMessage, span.sessionId, this.#sessionEpoch);
			}
			void this.#pumpSpan(span);
		}
	}
}
