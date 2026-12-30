import * as fs from "node:fs/promises";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { FileEntry } from "../../session/session-entries";
import { parseSessionEntries } from "../../session/session-loader";
import { customMessageEntryMessage } from "../../session/transcript/transcript-entry";
import { type AgentProgress } from "../../task/task-details";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task";
import type { EventBus } from "../../utils/event-bus";
import type {
	RpcDeltaSubagentEventFrame,
	RpcMessageUpdates,
	RpcSubagentEventFrame,
	RpcSubagentFrame,
	RpcSubagentMessagesResult,
	RpcSubagentSnapshot,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";
import { projectMessageUpdateDelta } from "./rpc-session-events";
import { readPersistedSubagents } from "./rpc-subagent-restore";

export interface RpcSubagentTranscriptSelector {
	subagentId?: string;
	sessionFile?: string;
	fromByte?: number;
	includeEntries?: boolean;
	maxBytes?: number;
}

export interface ReadRpcSubagentTranscriptOptions {
	/** When false, omit raw `entries` (`entries: []`) while still returning projected `messages`. Defaults to true. */
	includeEntries?: boolean;
	/** Maximum bytes to read from `fromByte`, aligned to the last complete line (`\n`); advances at least one complete line if oversized. */
	maxBytes?: number;
}

type RpcSubagentOutput = (frame: RpcSubagentFrame) => void;

const MAX_RETAINED_TRANSCRIPT_REFERENCES = 256;
const MAX_RETAINED_TERMINAL_SUBAGENTS = 256;

/**
 * Snapshot statuses a bare AgentRegistry ref must never overwrite: finished
 * agents stay registered as `idle` refs (agent-registry.ts retention model),
 * and letting such a ref replace the terminal snapshot resurrects the card as
 * live — blank label (task/assignment lived on the deleted snapshot), elapsed
 * restarting from first-seen, durationMs lost with the progress payload.
 * Resumable ref statuses (parked/aborted — the revive path) still win.
 */
const TERMINAL_SNAPSHOT_STATUSES: Record<string, true> = { completed: true, failed: true };
const RESUMABLE_REF_STATUSES: Record<string, true> = { parked: true, aborted: true };

function projectTranscriptEntry(entry: FileEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message" && entry.display !== false) {
		return customMessageEntryMessage(entry);
	}
	return undefined;
}

function statusFromLifecycle(status: SubagentLifecyclePayload["status"]): AgentProgress["status"] {
	return status === "started" ? "running" : status;
}

function isTerminalLifecycleStatus(status: SubagentLifecyclePayload["status"]): boolean {
	return status !== "started";
}

function hasSameOwner(
	payload: Pick<SubagentLifecyclePayload | SubagentProgressPayload, "parentToolCallId" | "sessionFile">,
	snapshot: RpcSubagentSnapshot,
): boolean {
	if (payload.parentToolCallId !== undefined && snapshot.parentToolCallId !== undefined) {
		return payload.parentToolCallId === snapshot.parentToolCallId;
	}
	if (payload.sessionFile !== undefined && snapshot.sessionFile !== undefined) {
		return payload.sessionFile === snapshot.sessionFile;
	}
	return true;
}

function addPruned(set: Set<string>, value: string, maxSize: number): void {
	set.delete(value);
	set.add(value);
	while (set.size > maxSize) {
		const oldest = set.keys().next();
		if (oldest.done) break;
		set.delete(oldest.value);
	}
}

const utf8Decoder = new TextDecoder("utf-8");

export async function readRpcSubagentTranscript(
	sessionFile: string,
	fromByte = 0,
	options: ReadRpcSubagentTranscriptOptions = {},
): Promise<RpcSubagentMessagesResult> {
	let startByte = Number.isFinite(fromByte) ? Math.max(0, Math.trunc(fromByte)) : 0;
	const includeEntries = options.includeEntries ?? true;
	const maxBytes =
		options.maxBytes !== undefined && Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
			? options.maxBytes
			: undefined;
	const file = Bun.file(sessionFile);
	let size: number;
	try {
		({ size } = await fs.stat(sessionFile));
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return {
			sessionFile,
			fromByte: startByte,
			nextByte: startByte,
			reset: false,
			entries: [],
			messages: [],
			...(maxBytes !== undefined ? { hasMore: false } : {}),
		};
	}
	let reset = false;
	if (startByte > size) {
		startByte = 0;
		reset = true;
	}

	let completeText = "";
	let nextByte = startByte;
	let hasMore: boolean | undefined;

	if (maxBytes === undefined) {
		const text = startByte >= size ? "" : await file.slice(startByte).text();
		const lastNewline = text.lastIndexOf("\n");
		completeText = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
		nextByte = startByte + Buffer.byteLength(completeText, "utf8");
	} else if (startByte >= size) {
		hasMore = false;
	} else {
		const readEnd = Math.min(size, startByte + maxBytes);
		const chunk = await file.slice(startByte, readEnd).bytes();
		const lastNewline = chunk.lastIndexOf(0x0a);
		if (lastNewline >= 0) {
			const completeBytes = chunk.subarray(0, lastNewline + 1);
			completeText = utf8Decoder.decode(completeBytes);
			nextByte = startByte + completeBytes.byteLength;
			hasMore = readEnd < size;
		} else if (readEnd < size) {
			// Single line exceeds maxBytes: advance until the first newline so pagination never stalls.
			const parts: Uint8Array[] = [chunk];
			let totalBytes = chunk.byteLength;
			let cursor = readEnd;
			let foundNewline = false;
			const scanStep = Math.max(maxBytes, 64 * 1024);
			while (cursor < size) {
				const nextEnd = Math.min(size, cursor + scanStep);
				const more = await file.slice(cursor, nextEnd).bytes();
				const nl = more.indexOf(0x0a);
				if (nl >= 0) {
					const tail = more.subarray(0, nl + 1);
					parts.push(tail);
					totalBytes += tail.byteLength;
					foundNewline = true;
					break;
				}
				parts.push(more);
				totalBytes += more.byteLength;
				cursor = nextEnd;
			}
			if (foundNewline) {
				const combined = new Uint8Array(totalBytes);
				let offset = 0;
				for (const part of parts) {
					combined.set(part, offset);
					offset += part.byteLength;
				}
				completeText = utf8Decoder.decode(combined);
				nextByte = startByte + totalBytes;
				hasMore = nextByte < size;
			} else {
				hasMore = false;
			}
		} else {
			hasMore = false;
		}
	}

	const entries = completeText.length > 0 ? parseSessionEntries(completeText) : [];
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		const message = projectTranscriptEntry(entry);
		if (message) messages.push(message);
	}

	return {
		sessionFile,
		fromByte: startByte,
		nextByte,
		reset,
		entries: includeEntries ? entries : [],
		messages,
		...(hasMore !== undefined ? { hasMore } : {}),
	};
}

export class RpcSubagentRegistry {
	#subagents = new Map<string, RpcSubagentSnapshot>();
	/**
	 * Finished agents, newest-last (LRU). Terminal lifecycle used to DELETE the
	 * row, so the getSubagents AgentRegistry merge re-discovered the id from a
	 * bare ref (idle, no task/assignment/progress) and the GUI showed fresh
	 * blank cards with restarted elapsed timers. Kept until evicted or revived.
	 */
	#terminalSubagents = new Map<string, RpcSubagentSnapshot>();
	#transcriptSessionFilesBySubagentId = new Map<string, string>();
	#staleSubagentIds = new Set<string>();
	#unsubscribers: Array<() => void> = [];
	#eventUnsubscribe: (() => void) | undefined;
	#observabilityBus: EventBus | undefined;
	#output: RpcSubagentOutput;
	#subscriptionLevel: RpcSubagentSubscriptionLevel = "off";
	#messageUpdates: RpcMessageUpdates = "full";
	#sessionFile: () => string | undefined;
	#sessionEntries: () => readonly unknown[];
	/** The session file whose saved agents were read back, and that read. */
	#restored: { sessionFile: string; done: Promise<void> } | undefined;

	constructor(
		observabilityBus: EventBus,
		output: RpcSubagentOutput,
		sessionFile: () => string | undefined = () => undefined,
		sessionEntries: () => readonly unknown[] = () => [],
	) {
		this.#observabilityBus = observabilityBus;
		this.#output = output;
		this.#sessionFile = sessionFile;
		this.#sessionEntries = sessionEntries;
		this.#unsubscribers.push(
			observabilityBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				this.handleLifecycle(data as SubagentLifecyclePayload);
			}),
			observabilityBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				this.handleProgress(data as SubagentProgressPayload);
			}),
		);
	}

	dispose(): void {
		this.#eventUnsubscribe?.();
		this.#eventUnsubscribe = undefined;
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
		this.#observabilityBus = undefined;
		this.#subagents.clear();
		this.#terminalSubagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#staleSubagentIds.clear();
		this.#restored = undefined;
	}

	clear(): void {
		for (const subagentId of this.#subagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#terminalSubagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#transcriptSessionFilesBySubagentId.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		// Registry-only rows (parked/advisor refs restored independently of task
		// frames) belong to the old session too. Mark them stale before clearing,
		// otherwise getSubagents() immediately merges them back into the new one.
		for (const ref of AgentRegistry.global().list()) {
			if (ref.id !== MAIN_AGENT_ID && ref.kind !== "main") {
				addPruned(this.#staleSubagentIds, ref.id, MAX_RETAINED_TRANSCRIPT_REFERENCES);
			}
		}
		this.#subagents.clear();
		this.#terminalSubagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#restored = undefined;
	}

	/**
	 * Read the current session's finished subagents back from its transcripts,
	 * once per session file, so a session opened in this process lists the
	 * agents an earlier process ran and can read their transcripts. Rows this
	 * process already reports win: they are newer.
	 */
	restorePersisted(): Promise<void> {
		const sessionFile = this.#sessionFile();
		if (!sessionFile) return Promise.resolve();
		if (this.#restored?.sessionFile === sessionFile) return this.#restored.done;
		const restored = {
			sessionFile,
			done: readPersistedSubagents(sessionFile, MAX_RETAINED_TERMINAL_SUBAGENTS, this.#sessionEntries()).then(
				rows => {
					if (this.#restored !== restored) return;
					for (const row of rows) {
						if (this.#subagents.has(row.id) || this.#terminalSubagents.has(row.id)) continue;
						// Ids this session reuses from the one before are its own again.
						this.#staleSubagentIds.delete(row.id);
						this.#terminalSubagents.set(row.id, row);
						this.#rememberTranscriptSession(row.id, row.sessionFile);
					}
				},
				error => {
					logger.warn("Reading saved subagents failed", { sessionFile, error: String(error) });
				},
			),
		};
		this.#restored = restored;
		return restored.done;
	}

	setSubscriptionLevel(level: RpcSubagentSubscriptionLevel): void {
		const observabilityBus = this.#observabilityBus;
		if (level === "events" && !this.#eventUnsubscribe && observabilityBus) {
			this.#eventUnsubscribe = observabilityBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				this.handleEvent(data as SubagentEventPayload);
			});
		} else if (level !== "events" && this.#eventUnsubscribe) {
			this.#eventUnsubscribe();
			this.#eventUnsubscribe = undefined;
		}
		this.#subscriptionLevel = level;
	}

	setMessageUpdates(mode: RpcMessageUpdates): void {
		this.#messageUpdates = mode;
	}

	getSubscriptionLevel(): RpcSubagentSubscriptionLevel {
		return this.#subscriptionLevel;
	}

	/**
	 * The unfinished row this session's own task lifecycle reported for `subagentId`.
	 * Unlike {@link getSubagents}, never a registry-merged or retained terminal row,
	 * so it can prove the subagent belongs to this session.
	 */
	getReportedSubagent(subagentId: string): RpcSubagentSnapshot | undefined {
		return this.#subagents.get(subagentId);
	}

	getSubagents(): RpcSubagentSnapshot[] {
		// Terminal rows seed the roster so finished agents keep their last-known
		// task/assignment/progress; live rows then win outright (revival race).
		const snapshots = new Map(this.#terminalSubagents);
		for (const [id, snapshot] of this.#subagents) snapshots.set(id, snapshot);
		let fallbackIndex = 1;
		for (const snapshot of snapshots.values()) fallbackIndex = Math.max(fallbackIndex, snapshot.index + 1);

		// The task event bus only retains currently executing task rows. The TUI
		// Hub is registry-backed, so merge idle, parked, aborted, and advisor
		// refs here as well; otherwise revive and read-only advisor transcripts
		// are impossible to discover from a GUI attachment.
		const agentRegistry = AgentRegistry.global();
		for (const ref of agentRegistry.list()) {
			if (ref.id === MAIN_AGENT_ID || ref.kind === "main") continue;
			// Session changes clear the RPC roster but deliberately keep process-
			// global refs alive for lifecycle cleanup/history. Do not merge those
			// old-session refs back into the freshly cleared roster. A genuine new
			// lifecycle start removes the id from this set in handleLifecycle().
			if (this.#staleSubagentIds.has(ref.id)) continue;
			const existing = snapshots.get(ref.id);
			// A bare ref must never resurrect a finished agent as live — see
			// TERMINAL_SNAPSHOT_STATUSES. The terminal snapshot stays authoritative.
			if (existing && TERMINAL_SNAPSHOT_STATUSES[existing.status] && !RESUMABLE_REF_STATUSES[ref.status]) {
				continue;
			}
			snapshots.set(ref.id, {
				id: ref.id,
				index: existing?.index ?? fallbackIndex++,
				agent: ref.history?.agent ?? existing?.agent ?? ref.displayName,
				agentSource: existing?.agentSource,
				description: existing?.description,
				status: ref.status,
				live: ref.status === "running" ? agentRegistry.isRunning(ref) : undefined,
				task: existing?.task ?? ref.activity,
				assignment: existing?.assignment,
				sessionFile: ref.sessionFile ?? existing?.sessionFile,
				lastUpdate: ref.lastActivity,
				spawnedAt: existing?.spawnedAt ?? ref.createdAt,
				progress: existing?.progress,
				parentToolCallId: existing?.parentToolCallId,
				parentSubagentId:
					ref.parentId && ref.parentId !== MAIN_AGENT_ID ? ref.parentId : existing?.parentSubagentId,
				kind: ref.kind,
			});
		}
		// Spawn order: `index` is only an agent's place within its own task call.
		return [...snapshots.values()].sort(
			(a, b) => (a.spawnedAt ?? 0) - (b.spawnedAt ?? 0) || a.index - b.index || a.id.localeCompare(b.id),
		);
	}

	#rememberTranscriptSession(subagentId: string, sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#transcriptSessionFilesBySubagentId.delete(subagentId);
		this.#transcriptSessionFilesBySubagentId.set(subagentId, sessionFile);
		while (this.#transcriptSessionFilesBySubagentId.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = this.#transcriptSessionFilesBySubagentId.keys().next();
			if (oldest.done) break;
			this.#transcriptSessionFilesBySubagentId.delete(oldest.value);
		}
	}

	#hasTranscriptSessionFile(sessionFile: string): boolean {
		for (const snapshot of this.#subagents.values()) {
			if (snapshot.sessionFile === sessionFile) return true;
		}
		for (const transcriptSessionFile of this.#transcriptSessionFilesBySubagentId.values()) {
			if (transcriptSessionFile === sessionFile) return true;
		}
		return false;
	}

	handleLifecycle(payload: SubagentLifecyclePayload): void {
		const existing = this.#subagents.get(payload.id);
		if (existing && !hasSameOwner(payload, existing)) return;
		if (!existing && payload.status !== "started") return;
		const spawnedAt = existing?.spawnedAt ?? this.#terminalSubagents.get(payload.id)?.spawnedAt ?? Date.now();
		if (payload.status === "started") {
			this.#staleSubagentIds.delete(payload.id);
			// Revival: the live row (set below) replaces the finished one outright.
			this.#terminalSubagents.delete(payload.id);
		}
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		const snapshot: RpcSubagentSnapshot = {
			id: payload.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: payload.description ?? existing?.description,
			status: statusFromLifecycle(payload.status),
			task: existing?.task,
			assignment: existing?.assignment,
			sessionFile,
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			parentSubagentId: payload.parentSubagentId ?? existing?.parentSubagentId,
			lastUpdate: Date.now(),
			spawnedAt,
			progress: existing?.progress,
			compactionBoundaries: existing?.compactionBoundaries,
		};
		this.#rememberTranscriptSession(payload.id, sessionFile);
		if (isTerminalLifecycleStatus(payload.status)) {
			this.#subagents.delete(payload.id);
			this.#terminalSubagents.delete(payload.id);
			this.#terminalSubagents.set(payload.id, snapshot);
			while (this.#terminalSubagents.size > MAX_RETAINED_TERMINAL_SUBAGENTS) {
				const oldest = this.#terminalSubagents.keys().next();
				if (oldest.done) break;
				this.#terminalSubagents.delete(oldest.value);
			}
		} else {
			this.#subagents.set(payload.id, snapshot);
		}
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_lifecycle", payload });
		}
	}

	handleProgress(payload: SubagentProgressPayload): void {
		const progress = payload.progress;
		if (this.#staleSubagentIds.has(progress.id)) return;
		const existing = this.#subagents.get(progress.id);
		if (!existing) return;
		if (!hasSameOwner(payload, existing)) return;
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		this.#rememberTranscriptSession(progress.id, sessionFile);
		this.#subagents.set(progress.id, {
			id: progress.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: progress.description ?? existing?.description,
			status: progress.status,
			task: payload.task,
			assignment: payload.assignment,
			sessionFile,
			lastUpdate: Date.now(),
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			parentSubagentId: payload.parentSubagentId ?? existing?.parentSubagentId,
			spawnedAt: existing.spawnedAt,
			progress,
			compactionBoundaries: payload.compactionBoundaries,
		});
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_progress", payload });
		}
	}

	handleEvent(payload: SubagentEventPayload): void {
		if (this.#staleSubagentIds.has(payload.id)) return;
		if (this.#subscriptionLevel !== "events") return;
		if (this.#messageUpdates === "delta" && payload.event.type === "message_update") {
			this.#output({
				type: "subagent_event",
				payload: {
					...payload,
					event: projectMessageUpdateDelta(payload.event),
				},
			} satisfies RpcDeltaSubagentEventFrame);
			return;
		}
		this.#output({ type: "subagent_event", payload } satisfies RpcSubagentEventFrame);
	}

	resolveSessionFile(selector: RpcSubagentTranscriptSelector): string {
		if (selector.subagentId) {
			const snapshot = this.#subagents.get(selector.subagentId);
			const sessionFile = snapshot?.sessionFile ?? this.#transcriptSessionFilesBySubagentId.get(selector.subagentId);
			if (!sessionFile) {
				throw new Error(`Unknown subagent or session file unavailable: ${selector.subagentId}`);
			}
			return sessionFile;
		}

		if (selector.sessionFile) {
			if (this.#hasTranscriptSessionFile(selector.sessionFile)) return selector.sessionFile;
			throw new Error("Unknown subagent session file");
		}

		throw new Error("get_subagent_messages requires subagentId or sessionFile");
	}
}

/** A running subagent from this session's roster, bound to its live registry ref. */
export interface RpcOwnedSubagent {
	ref: AgentRef;
	session: AgentSessionHandle;
}

/**
 * Resolve a `get_subagents` id to its running, live registry ref, or
 * `undefined` when the host must not reach it (unknown, finished, accepted,
 * parked, aborted, or another session's agent).
 *
 * Agent ids are unique only within one parent session's artifacts scope, and
 * the process-global registry keeps the latest ref per id, so the ref must
 * carry the transcript file this session's roster recorded
 * (`<artifactsDir>/<id>.jsonl`). The ref must also still be `running`: it goes
 * `idle` once the parent accepts its result, before the terminal lifecycle
 * frame prunes the roster, and a running ref always holds a live session.
 */
export function resolveOwnedLiveSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
): RpcOwnedSubagent | undefined {
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	return ref?.session ? { ref, session: ref.session } : undefined;
}

/**
 * {@link resolveOwnedLiveSubagent}, also accepting a running agent an extension runs elsewhere, which has no local
 * session and is reached through its job and bus receiver instead. A local spawn still opening its session is not
 * accepted.
 */
export function resolveOwnedRunningSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
): AgentRef | undefined {
	// Not getSubagents(): it merges every process-global registry ref, so any
	// running ref would vouch for itself.
	const snapshot = subagentRegistry.getReportedSubagent(subagentId);
	// Progress can briefly report a terminal status before the terminal
	// lifecycle frame prunes the snapshot; treat that as not running.
	if ((snapshot?.status !== "running" && snapshot?.status !== "pending") || !snapshot.sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || ref.status !== "running" || ref.sessionFile !== snapshot.sessionFile) return undefined;
	return ref.session || ref.runsElsewhere ? ref : undefined;
}
