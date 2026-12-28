import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { encodeRpcFrame, MAX_RPC_FRAME_BYTES } from "../src/modes/rpc/rpc-frame";
import {
	attachRpcMessageEntryIds,
	attachRpcTranscriptEntryIds,
	pageRpcMessages,
	type RpcMessageSnapshot,
} from "../src/modes/rpc/rpc-messages";
import { ColdStore } from "../src/session/cold-store";
import type { SessionEntry } from "../src/session/session-entries";

function message(index: number, bytes = 32 * 1024): AgentMessage {
	return { role: "user", content: `${index}:${"x".repeat(bytes)}`, timestamp: index };
}

const snapshot: RpcMessageSnapshot = {
	sessionId: "session-1",
	leafId: "leaf-1",
	messageCount: 40,
};

describe("RPC message pagination", () => {
	it("exposes persisted tree ids for cloned and display-rewritten messages", () => {
		const user = message(1, 8);
		const assistant = {
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			provider: "openai",
			model: "gpt-test",
			timestamp: 2,
			stopReason: "stop",
		} as AgentMessage;
		const branch = [
			{ type: "message", id: "user-entry", parentId: null, timestamp: "2026-01-01", message: user },
			{
				type: "message",
				id: "assistant-entry",
				parentId: "user-entry",
				timestamp: "2026-01-01",
				message: assistant,
			},
		] as SessionEntry[];
		const displayAssistant = {
			...assistant,
			content: [{ type: "text", text: "deobfuscated answer" }],
		} as AgentMessage;

		expect(attachRpcMessageEntryIds([structuredClone(user), displayAssistant], branch)).toMatchObject([
			{ role: "user", entryId: "user-entry" },
			{ role: "assistant", entryId: "assistant-entry" },
		]);
	});

	it("exposes persisted ids for tool results and exact transcript projections", () => {
		const toolResult = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 3,
		} as AgentMessage;
		const branch = [
			{ type: "message", id: "tool-entry", parentId: null, timestamp: "2026-01-01", message: toolResult },
		] as SessionEntry[];

		expect(attachRpcMessageEntryIds([toolResult], branch)).toMatchObject([{ entryId: "tool-entry" }]);
		expect(attachRpcMessageEntryIds([toolResult], [], () => "settled-entry")).toMatchObject([
			{ entryId: "settled-entry" },
		]);
		expect(attachRpcTranscriptEntryIds(structuredClone([toolResult]), ["tool-entry"])).toMatchObject([
			{ entryId: "tool-entry" },
		]);
	});

	it("reconstructs a large history from v1-safe pages without loss or overlap", () => {
		const messages = Array.from({ length: snapshot.messageCount }, (_, index) => message(index));
		const reconstructed: AgentMessage[] = [];
		let cursor: string | undefined;
		let pageCount = 0;

		do {
			const page = pageRpcMessages(messages, snapshot, { cursor, limit: 256 });
			const encoded = encodeRpcFrame({
				id: `page-${pageCount}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
			expect(JSON.parse(encoded).data).toEqual(page);
			reconstructed.push(...page.messages);
			cursor = page.nextCursor;
			pageCount++;
		} while (cursor);

		expect(pageCount).toBeGreaterThan(1);
		expect(reconstructed).toEqual(messages);
	});

	it("sizes pages by escaped bytes, so line breakers that fit raw still split across pages", () => {
		// 100,000 U+0085 are 200 KB raw but 600 KB as `\u0085` escapes: two fit 768 KiB raw, not 1 MiB escaped.
		const messages: AgentMessage[] = [0, 1].map(index => ({
			role: "user",
			content: `${index}:${"\u0085".repeat(100_000)}`,
			timestamp: index,
		}));
		const nelSnapshot = { sessionId: "session-3", leafId: "leaf-3", messageCount: messages.length };
		const first = pageRpcMessages(messages, nelSnapshot, { limit: 256 });
		expect(first.messages).toEqual([messages[0]]);
		const second = pageRpcMessages(messages, nelSnapshot, { cursor: first.nextCursor, limit: 256 });
		expect(second.messages).toEqual([messages[1]]);
		expect(second.nextCursor).toBeUndefined();

		for (const [index, page] of [first, second].entries()) {
			const encoded = encodeRpcFrame({
				id: `page-${index}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(JSON.parse(encoded)).toMatchObject({ success: true, data: page });
		}
	});

	it("rejects a cursor after the session snapshot changes", () => {
		const messages = [message(0, 10), message(1, 10)];
		const original = { ...snapshot, messageCount: messages.length };
		const first = pageRpcMessages(messages, original, { limit: 1 });
		if (!first.nextCursor) throw new Error("Expected the second page cursor");

		expect(() =>
			pageRpcMessages(messages, { ...original, leafId: "leaf-2" }, { cursor: first.nextCursor, limit: 1 }),
		).toThrow("RPC message cursor is stale");
	});

	it("returns one individually oversized message so negotiated v2 can carry it losslessly", () => {
		const messages = [message(0, 2 * 1024 * 1024), message(1, 128)];
		const first = pageRpcMessages(
			messages,
			{ sessionId: "session-2", leafId: "leaf-2", messageCount: messages.length },
			{ limit: 10 },
		);

		expect(first.messages).toEqual([messages[0]]);
		expect(first.nextCursor).toBeDefined();
	});

	it("returns only messages after afterEntryId when the anchor is on the active branch", () => {
		const messages = Array.from({ length: 5 }, (_, index) => ({
			...message(index, 20),
			entryId: `entry-${index}`,
		})) as AgentMessage[];
		const snap = { sessionId: "session-delta", leafId: "entry-4", messageCount: messages.length };

		// Already at tip: 0 messages, incremental=true, anchorFound=true, no nextCursor.
		const empty = pageRpcMessages(messages, snap, { afterEntryId: "entry-4", limit: 10 });
		expect(empty).toEqual({
			messages: [],
			totalMessages: 5,
			sessionId: "session-delta",
			incremental: true,
			anchorFound: true,
		});

		// Multi-page delta after entry-1 -> returns entry-2, entry-3, then entry-4 via nextCursor.
		const p1 = pageRpcMessages(messages, snap, { afterEntryId: "entry-1", limit: 2 });
		expect(p1.incremental).toBe(true);
		expect(p1.anchorFound).toBe(true);
		expect(p1.totalMessages).toBe(5);
		expect(p1.messages).toEqual([messages[2], messages[3]]);
		expect(p1.nextCursor).toBeDefined();

		const p2 = pageRpcMessages(messages, snap, { cursor: p1.nextCursor, limit: 2 });
		expect(p2.messages).toEqual([messages[4]]);
		expect(p2.nextCursor).toBeUndefined();
		expect(p2.totalMessages).toBe(5);
	});

	it("falls back to page 0 with anchorFound=false when afterEntryId is absent (rewind/branch/switch)", () => {
		const messages = Array.from({ length: 3 }, (_, index) => ({
			...message(index, 20),
			entryId: `entry-${index}`,
		})) as AgentMessage[];
		const snap = { sessionId: "session-delta", leafId: "entry-2", messageCount: messages.length };

		const page = pageRpcMessages(messages, snap, { afterEntryId: "entry-old-branch", limit: 2 });
		expect(page.incremental).toBe(false);
		expect(page.anchorFound).toBe(false);
		expect(page.totalMessages).toBe(3);
		expect(page.messages).toEqual([messages[0], messages[1]]);
		expect(page.nextCursor).toBeDefined();
	});

	it("falls back to page 0 on expectedSessionId or expectedBodyRevision mismatch and invalidates cursors on bodyRevision change", () => {
		const messages = Array.from({ length: 3 }, (_, index) => ({
			...message(index, 20),
			entryId: `entry-${index}`,
		})) as AgentMessage[];
		const snap = { sessionId: "sess-a", leafId: "entry-2", messageCount: 3, bodyRevision: 2 };

		// Matching sessionId & bodyRevision serves incremental delta.
		const matched = pageRpcMessages(messages, snap, {
			afterEntryId: "entry-2",
			expectedSessionId: "sess-a",
			expectedBodyRevision: 2,
			limit: 10,
		});
		expect(matched).toEqual({
			messages: [],
			totalMessages: 3,
			sessionId: "sess-a",
			bodyRevision: 2,
			incremental: true,
			anchorFound: true,
		});

		// Different sessionId (e.g. forked session sharing parent entryIds) forces full page 0 in 1 RTT.
		const sessionChanged = pageRpcMessages(messages, snap, {
			afterEntryId: "entry-2",
			expectedSessionId: "sess-parent",
			expectedBodyRevision: 2,
			limit: 2,
		});
		expect(sessionChanged.incremental).toBe(false);
		expect(sessionChanged.anchorFound).toBe(false);
		expect(sessionChanged.messages).toEqual([messages[0], messages[1]]);
		expect(sessionChanged.sessionId).toBe("sess-a");
		expect(sessionChanged.bodyRevision).toBe(2);

		// Different bodyRevision (e.g. /shake or dropImages in-place rewrite) forces full page 0 in 1 RTT.
		const revChanged = pageRpcMessages(messages, snap, {
			afterEntryId: "entry-2",
			expectedSessionId: "sess-a",
			expectedBodyRevision: 1,
			limit: 2,
		});
		expect(revChanged.incremental).toBe(false);
		expect(revChanged.anchorFound).toBe(false);
		expect(revChanged.messages).toEqual([messages[0], messages[1]]);

		// Cursor created at bodyRevision=2 is rejected as stale_cursor once bodyRevision advances to 3.
		expect(() =>
			pageRpcMessages(messages, { ...snap, bodyRevision: 3 }, { cursor: revChanged.nextCursor, limit: 2 }),
		).toThrow(/stale/i);
	});

	it("supports tail=true to fetch the last page in 1 round-trip and page backwards via prevCursor", () => {
		const messages = Array.from({ length: 7 }, (_, index) => ({
			...message(index, 32),
			entryId: `entry-${index}`,
		})) as AgentMessage[];
		const snap = { sessionId: "sess-tail", leafId: "entry-6", messageCount: 7, bodyRevision: 4 };

		const tailPage = pageRpcMessages(messages, snap, { limit: 3, tail: true });
		expect(tailPage.messages).toEqual([messages[4], messages[5], messages[6]]);
		expect(tailPage.startOffset).toBe(4);
		expect(tailPage.totalMessages).toBe(7);
		expect(tailPage.nextCursor).toBeUndefined();
		expect(tailPage.prevCursor).toBeDefined();

		const middlePage = pageRpcMessages(messages, snap, { cursor: tailPage.prevCursor, limit: 3 });
		expect(middlePage.messages).toEqual([messages[1], messages[2], messages[3]]);
		expect(middlePage.startOffset).toBe(1);
		expect(middlePage.prevCursor).toBeDefined();
		expect(middlePage.nextCursor).toBeDefined();

		const headPage = pageRpcMessages(messages, snap, { cursor: middlePage.prevCursor, limit: 3 });
		expect(headPage.messages).toEqual([messages[0]]);
		expect(headPage.startOffset).toBe(0);
		expect(headPage.prevCursor).toBeUndefined();
		expect(headPage.nextCursor).toBeDefined();

		// Stale prevCursor is rejected when snapshot changes.
		expect(() =>
			pageRpcMessages(messages, { ...snap, bodyRevision: 5 }, { cursor: tailPage.prevCursor, limit: 3 }),
		).toThrow(/stale/i);
	});

	it("attaches entryIds lazily without invoking getters on un-paged cold messages", () => {
		const readCounts = Array.from({ length: 10 }, () => 0);
		const entryIds = Array.from({ length: 10 }, (_, index) => `entry-${index}`);
		const messages = Array.from({ length: 10 }, (_, index) => {
			const msg: Record<string, unknown> = { role: "user", timestamp: index };
			Object.defineProperty(msg, "content", {
				enumerable: true,
				configurable: true,
				get() {
					readCounts[index]++;
					return `cold-body-${index}`;
				},
			});
			return msg as unknown as AgentMessage;
		});
		const snap: RpcMessageSnapshot = {
			sessionId: "sess-cold-getter",
			leafId: "entry-9",
			messageCount: messages.length,
			bodyRevision: 1,
		};

		// Tail page of last 2 messages: indices 0..7 must never have their content getter called.
		const tailPage = pageRpcMessages(messages, snap, { limit: 2, tail: true, entryIds });
		expect(tailPage.messages).toEqual([
			{ role: "user", timestamp: 8, content: "cold-body-8", entryId: "entry-8" } as AgentMessage,
			{ role: "user", timestamp: 9, content: "cold-body-9", entryId: "entry-9" } as AgentMessage,
		]);
		expect(readCounts.slice(0, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		expect(readCounts[8]).toBe(1);
		expect(readCounts[9]).toBe(1);

		// afterEntryId lookup uses entryIds directly and never reads getters on older messages.
		const incremental = pageRpcMessages(messages, snap, {
			afterEntryId: "entry-8",
			limit: 5,
			entryIds,
		});
		expect(incremental.incremental).toBe(true);
		expect(incremental.anchorFound).toBe(true);
		expect(incremental.messages).toEqual([
			{ role: "user", timestamp: 9, content: "cold-body-9", entryId: "entry-9" } as AgentMessage,
		]);
		expect(readCounts.slice(0, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

		// Even a missing afterEntryId scans entryIds without firing getters on un-paged messages.
		const missingAnchor = pageRpcMessages(messages, snap, {
			afterEntryId: "entry-missing",
			tail: true,
			limit: 1,
			entryIds,
		});
		expect(missingAnchor.anchorFound).toBe(false);
		expect(missingAnchor.messages).toEqual([
			{ role: "user", timestamp: 9, content: "cold-body-9", entryId: "entry-9" } as AgentMessage,
		]);
		expect(readCounts.slice(0, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
	});

	it("keeps real ColdStore fields stowed when paging with entryIds", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-cold-page-"));
		try {
			const store = ColdStore.open(dir);
			if (!store) throw new Error("Expected ColdStore.open to succeed");
			const messages = Array.from({ length: 6 }, (_, index) => message(index, 4096));
			const entryIds = messages.map((_, index) => `cold-${index}`);
			for (const msg of messages) {
				expect(store.stow(msg, "content")).toBe(true);
				expect(typeof Object.getOwnPropertyDescriptor(msg, "content")?.get).toBe("function");
			}

			const snap: RpcMessageSnapshot = {
				sessionId: "sess-real-cold",
				leafId: "cold-5",
				messageCount: messages.length,
				bodyRevision: 1,
			};
			const tailPage = pageRpcMessages(messages, snap, { limit: 2, tail: true, entryIds });
			expect(tailPage.messages).toHaveLength(2);
			expect((tailPage.messages[0] as { entryId?: string }).entryId).toBe("cold-4");
			expect((tailPage.messages[1] as { entryId?: string }).entryId).toBe("cold-5");

			// Returned page entries carry plain materialized data properties, so later JSON encoding
			// outside readColdTransiently never touches the stowed source messages.
			for (const pageMessage of tailPage.messages) {
				const descriptor = Object.getOwnPropertyDescriptor(pageMessage, "content");
				expect(descriptor && "value" in descriptor).toBe(true);
			}
			const encoded = encodeRpcFrame({
				id: "cold-tail",
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: tailPage,
			});
			expect(JSON.parse(encoded).data.messages[0].content).toBe(`4:${"x".repeat(4096)}`);

			// Every original message (both un-paged 0..3 and paged 4..5) remains stowed in ColdStore!
			for (const msg of messages) {
				const descriptor = Object.getOwnPropertyDescriptor(msg, "content");
				expect(typeof descriptor?.get).toBe("function");
			}

			// Shallow-cloning inside readColdTransiently also materializes ColdStore fields when entryIds is omitted.
			const plainPage = pageRpcMessages(messages, snap, { limit: 2, tail: true });
			expect(plainPage.messages).toHaveLength(2);
			for (const [offset, pageMessage] of plainPage.messages.entries()) {
				const source = messages[4 + offset]!;
				expect(pageMessage).not.toBe(source);
				const descriptor = Object.getOwnPropertyDescriptor(pageMessage, "content");
				expect(descriptor && "value" in descriptor).toBe(true);
				expect((pageMessage as { content?: unknown }).content).toBe(`${4 + offset}:${"x".repeat(4096)}`);
				expect(typeof Object.getOwnPropertyDescriptor(source, "content")?.get).toBe("function");
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
