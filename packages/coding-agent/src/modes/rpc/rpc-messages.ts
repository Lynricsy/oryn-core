import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, stringifyJsonLine } from "@oh-my-pi/pi-utils";
import { readColdTransiently } from "../../session/cold-store";
import type { SessionEntry } from "../../session/session-entries";
import { sameMessageContent, sessionMessagePersistenceKey } from "../../session/turn-persistence";

const DEFAULT_RPC_MESSAGE_PAGE_LIMIT = 100;
const MAX_RPC_MESSAGE_PAGE_LIMIT = 256;
const MAX_RPC_MESSAGE_PAGE_BYTES = 768 * 1024;
const MAX_RPC_MESSAGE_CURSOR_CHARS = 2048;

export const RPC_MESSAGES_PAGE_BUSY_ERROR = "Cannot page messages while the session is changing";
export const RPC_MESSAGES_PAGE_STALE_ERROR = "RPC message cursor is stale";

/** Machine-readable reasons a message-page request can fail; carried as `code` on the error response. */
export type RpcMessagesPageErrorCode = "session_busy" | "stale_cursor";

/** Paging failure that maps to a structured wire `code`, so clients can react without matching message text. */
export class RpcMessagesPageError extends Error {
	constructor(
		message: string,
		readonly code: RpcMessagesPageErrorCode,
	) {
		super(message);
		this.name = "RpcMessagesPageError";
	}
}

export interface RpcMessageSnapshot {
	sessionId: string;
	leafId: string | null;
	messageCount: number;
	bodyRevision?: number;
}

export interface RpcMessagesPage {
	messages: AgentMessage[];
	nextCursor?: string;
	/** Opaque cursor for the preceding page when paging backwards (`tail: true`). */
	prevCursor?: string;
	/** Zero-based index of `messages[0]` (or `totalMessages` when empty) within the snapshot when tail-paging. */
	startOffset?: number;
	totalMessages: number;
	/** Authoritative session identity of this page snapshot. */
	sessionId?: string;
	/** Authoritative SessionManager.bodyRevision of this page snapshot. */
	bodyRevision?: number;
	/** True when this page begins strictly after a requested `afterEntryId` anchor. */
	incremental?: boolean;
	/** Present on the first page when `afterEntryId` was supplied: whether the anchor exists on the active branch. */
	anchorFound?: boolean;
}

type RpcCursorDirection = "forward" | "backward";

interface RpcMessageCursorPayload extends RpcMessageSnapshot {
	version: 1;
	offset: number;
	direction?: RpcCursorDirection;
}

export interface RpcMessagesPageOptions {
	cursor?: string;
	limit?: number;
	/** Start from the end of the snapshot and return the last `limit` messages in chronological order. */
	tail?: boolean;
	afterEntryId?: string;
	expectedSessionId?: string;
	expectedBodyRevision?: number;
	/** Parallel entry ids for `messages`; attached lazily to the selected page inside `readColdTransiently`. */
	entryIds?: readonly string[];
}

/** Attach persisted tree node ids to committed conversation messages on the RPC wire. */
export function attachRpcMessageEntryIds(
	messages: readonly AgentMessage[],
	branch: readonly SessionEntry[],
	entryIdForMessage?: (message: AgentMessage) => string | undefined,
): AgentMessage[] {
	const directIds = new Map<AgentMessage, string>();
	const entriesByKey = new Map<string, { id: string; message: AgentMessage }[]>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		directIds.set(entry.message, entry.id);
		const key = sessionMessagePersistenceKey(entry.message);
		if (!key) continue;
		const keyed = entriesByKey.get(key);
		if (keyed) keyed.push(entry);
		else entriesByKey.set(key, [entry]);
	}

	return messages.map(message => {
		const key = sessionMessagePersistenceKey(message);
		const keyed = key ? entriesByKey.get(key) : undefined;
		const keyedEntry =
			keyed?.length === 1 ? keyed[0] : keyed?.find(entry => sameMessageContent(entry.message, message));
		const entryId = entryIdForMessage?.(message) ?? directIds.get(message) ?? keyedEntry?.id;
		if (!entryId) return message;
		return { ...message, entryId };
	});
}

/** Attach ids from the exact transcript projection; no content or timestamp matching. */
export function attachRpcTranscriptEntryIds(
	messages: readonly AgentMessage[],
	entryIds: readonly string[],
): AgentMessage[] {
	if (messages.length !== entryIds.length) throw new Error("RPC transcript entry ids do not match messages");
	return messages.map((message, index) => ({ ...message, entryId: entryIds[index] }));
}

function encodeCursor(snapshot: RpcMessageSnapshot, offset: number, direction?: RpcCursorDirection): string {
	const payload: RpcMessageCursorPayload = {
		version: 1,
		...snapshot,
		offset,
		...(direction === "backward" ? { direction } : {}),
	};
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): RpcMessageCursorPayload {
	if (cursor.length === 0 || cursor.length > MAX_RPC_MESSAGE_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(cursor))
		throw new Error("Invalid RPC message cursor");
	const bytes = Buffer.from(cursor, "base64url");
	if (bytes.toString("base64url") !== cursor) throw new Error("Invalid RPC message cursor");
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new Error("Invalid RPC message cursor");
	}
	if (!isRecord(value)) throw new Error("Invalid RPC message cursor");
	const { version, sessionId, leafId, messageCount, bodyRevision, offset, direction } = value;
	if (
		version !== 1 ||
		typeof sessionId !== "string" ||
		sessionId.length === 0 ||
		sessionId.length > 256 ||
		!((typeof leafId === "string" && leafId.length > 0 && leafId.length <= 256) || leafId === null) ||
		typeof messageCount !== "number" ||
		!Number.isSafeInteger(messageCount) ||
		messageCount < 0 ||
		(bodyRevision !== undefined &&
			(typeof bodyRevision !== "number" || !Number.isSafeInteger(bodyRevision) || bodyRevision < 0)) ||
		(direction !== undefined && direction !== "forward" && direction !== "backward") ||
		typeof offset !== "number" ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > messageCount
	)
		throw new Error("Invalid RPC message cursor");
	return {
		version,
		sessionId,
		leafId,
		messageCount,
		...(bodyRevision !== undefined ? { bodyRevision } : {}),
		offset,
		...(direction ? { direction } : {}),
	};
}

function sameSnapshot(cursor: RpcMessageCursorPayload, snapshot: RpcMessageSnapshot): boolean {
	return (
		cursor.sessionId === snapshot.sessionId &&
		cursor.leafId === snapshot.leafId &&
		cursor.messageCount === snapshot.messageCount &&
		cursor.bodyRevision === snapshot.bodyRevision
	);
}

/** Page one stable in-memory message snapshot without crossing the v1 frame budget. */
export function pageRpcMessages(
	messages: readonly AgentMessage[],
	snapshot: RpcMessageSnapshot,
	options: RpcMessagesPageOptions = {},
): RpcMessagesPage {
	if (snapshot.messageCount !== messages.length)
		throw new Error("RPC message snapshot does not match current messages");
	const entryIds = options.entryIds;
	if (entryIds !== undefined && entryIds.length !== messages.length)
		throw new Error("RPC transcript entry ids do not match messages");
	const limit = options.limit ?? DEFAULT_RPC_MESSAGE_PAGE_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RPC_MESSAGE_PAGE_LIMIT)
		throw new Error(`RPC message page limit must be between 1 and ${MAX_RPC_MESSAGE_PAGE_LIMIT}`);
	let offset = 0;
	let backward = false;
	let incremental: boolean | undefined;
	let anchorFound: boolean | undefined;
	if (options.cursor !== undefined) {
		const cursor = decodeCursor(options.cursor);
		if (!sameSnapshot(cursor, snapshot))
			throw new RpcMessagesPageError(RPC_MESSAGES_PAGE_STALE_ERROR, "stale_cursor");
		offset = cursor.offset;
		backward = cursor.direction === "backward";
	} else if (typeof options.afterEntryId === "string" && options.afterEntryId.length > 0) {
		const sessionMatches =
			options.expectedSessionId === undefined || options.expectedSessionId === snapshot.sessionId;
		const revisionMatches =
			options.expectedBodyRevision === undefined || options.expectedBodyRevision === snapshot.bodyRevision;
		let anchorIndex = -1;
		if (sessionMatches && revisionMatches) {
			for (let i = messages.length - 1; i >= 0; i--) {
				const candidateId = entryIds !== undefined ? entryIds[i] : (messages[i] as { entryId?: unknown }).entryId;
				if (candidateId === options.afterEntryId) {
					anchorIndex = i;
					break;
				}
			}
		}
		if (anchorIndex >= 0) {
			offset = anchorIndex + 1;
			incremental = true;
			anchorFound = true;
		} else if (options.tail === true) {
			offset = messages.length;
			backward = true;
			incremental = false;
			anchorFound = false;
		} else {
			offset = 0;
			incremental = false;
			anchorFound = false;
		}
	} else if (options.tail === true) {
		offset = messages.length;
		backward = true;
	}

	const materialize = (index: number): AgentMessage => {
		const raw = messages[index]!;
		if (entryIds === undefined) return { ...raw };
		const withEntryId = { ...raw, entryId: entryIds[index] };
		return withEntryId;
	};

	if (backward) {
		const endOffset = offset;
		const reversed = readColdTransiently(() => {
			const selected: AgentMessage[] = [];
			let pageBytes = 2;
			for (let index = endOffset - 1; index >= 0 && selected.length < limit; index--) {
				const message = materialize(index);
				const messageBytes =
					Buffer.byteLength(stringifyJsonLine(message), "utf8") + (selected.length === 0 ? 0 : 1);
				if (selected.length > 0 && pageBytes + messageBytes > MAX_RPC_MESSAGE_PAGE_BYTES) break;
				selected.push(message);
				pageBytes += messageBytes;
			}
			selected.reverse();
			return selected;
		});
		const startOffset = endOffset - reversed.length;
		return {
			messages: reversed,
			...(endOffset < messages.length ? { nextCursor: encodeCursor(snapshot, endOffset) } : {}),
			...(startOffset > 0 ? { prevCursor: encodeCursor(snapshot, startOffset, "backward") } : {}),
			startOffset,
			totalMessages: messages.length,
			sessionId: snapshot.sessionId,
			...(snapshot.bodyRevision !== undefined ? { bodyRevision: snapshot.bodyRevision } : {}),
			...(incremental !== undefined ? { incremental } : {}),
			...(anchorFound !== undefined ? { anchorFound } : {}),
		};
	}

	const page = readColdTransiently(() => {
		const selected: AgentMessage[] = [];
		let pageBytes = 2;
		while (offset + selected.length < messages.length && selected.length < limit) {
			const message = materialize(offset + selected.length);
			const messageBytes = Buffer.byteLength(stringifyJsonLine(message), "utf8") + (selected.length === 0 ? 0 : 1);
			if (selected.length > 0 && pageBytes + messageBytes > MAX_RPC_MESSAGE_PAGE_BYTES) break;
			selected.push(message);
			pageBytes += messageBytes;
		}
		return selected;
	});

	const nextOffset = offset + page.length;
	return {
		messages: page,
		...(nextOffset < messages.length ? { nextCursor: encodeCursor(snapshot, nextOffset) } : {}),
		totalMessages: messages.length,
		sessionId: snapshot.sessionId,
		...(snapshot.bodyRevision !== undefined ? { bodyRevision: snapshot.bodyRevision } : {}),
		...(incremental !== undefined ? { incremental } : {}),
		...(anchorFound !== undefined ? { anchorFound } : {}),
	};
}
