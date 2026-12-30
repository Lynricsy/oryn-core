import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	handleRpcSessionChange,
	type RpcSessionChangeCommand,
	type RpcSessionChangeResult,
	type RpcSessionChangeSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame, RpcSubagentSubscriptionLevel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { startFakeRpcServer } from "./helpers/ucodingagen23";

const SESSION_FILE = "/tmp/subagent.jsonl";
const BOUNDARIES = { thresholdPercent: 85, speculationPercent: null };
const tempPaths: string[] = [];
const registries: RpcSubagentRegistry[] = [];

afterEach(() => {
	for (const registry of registries.splice(0)) registry.dispose();
	for (const tempPath of tempPaths.splice(0)) removeSyncWithRetries(tempPath);
});

function createProgress(overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id: "SubagentA",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "Do work",
		assignment: "Implement work",
		description: "Worker",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...overrides,
	};
}

function tracked(level?: RpcSubagentSubscriptionLevel) {
	const frames: RpcSubagentFrame[] = [];
	const bus = new EventBus();
	const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame));
	registries.push(registry);
	if (level) registry.setSubscriptionLevel(level);
	const lifecycle = (overrides: Partial<SubagentLifecyclePayload> = {}) =>
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: SESSION_FILE,
			...overrides,
		} satisfies SubagentLifecyclePayload);
	const progress = (
		overrides: Partial<Omit<SubagentProgressPayload, "progress">> = {},
		progressOverrides: Partial<AgentProgress> = {},
	) =>
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "Do work",
			assignment: "Implement work",
			parentToolCallId: "toolu_parent",
			sessionFile: SESSION_FILE,
			compactionBoundaries: BOUNDARIES,
			...overrides,
			progress: createProgress(progressOverrides),
		} satisfies SubagentProgressPayload);
	const event = (id = "SubagentA") =>
		bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id, event: { type: "agent_start" } } satisfies SubagentEventPayload);
	return { frames, bus, registry, lifecycle, progress, event };
}

describe("RPC subagent registry", () => {
	test("defaults subagent frame emission to off while tracking snapshots", () => {
		const { frames, registry, lifecycle, progress, event } = tracked();
		expect(registry.getSubscriptionLevel()).toBe("off");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		event();
		expect(frames).toHaveLength(0);
		expect(registry.getSubagents()).toMatchObject([
			{ id: "SubagentA", status: "running", sessionFile: SESSION_FILE },
		]);
	});

	test("emits progress frames after explicit progress subscription and snapshots tracked subagents", () => {
		const { frames, registry, lifecycle, progress } = tracked("progress");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		expect(frames.map(frame => frame.type)).toEqual(["subagent_lifecycle", "subagent_progress"]);
		expect(frames[1]).toMatchObject({ payload: { compactionBoundaries: BOUNDARIES } });
		// A later lifecycle frame carries no positions and must not drop the known ones.
		lifecycle();
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				sessionFile: SESSION_FILE,
				parentToolCallId: "toolu_parent",
				compactionBoundaries: BOUNDARIES,
			},
		]);
	});

	test("clears stale snapshots when the active RPC session changes", () => {
		AgentRegistry.resetGlobalForTests();
		try {
			const { registry, lifecycle } = tracked();
			AgentRegistry.global().register({
				id: "SubagentA",
				displayName: "SubagentA",
				kind: "sub",
				session: null,
				status: "idle",
			});
			AgentRegistry.global().register({
				id: "RegistryOnly",
				displayName: "RegistryOnly",
				kind: "advisor",
				session: null,
				status: "parked",
			});
			lifecycle();

			expect(registry.getSubagents()).toHaveLength(2);
			registry.clear();

			expect(registry.getSubagents()).toHaveLength(0);
			// A real lifecycle in the new session may reuse the stable id and must
			// become visible again instead of remaining permanently filtered.
			lifecycle({ sessionFile: "/tmp/new-subagent.jsonl" });
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA", sessionFile: "/tmp/new-subagent.jsonl" }]);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test.each<{ command: RpcSessionChangeCommand; session: Partial<RpcSessionChangeSession>; data: object }>([
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "drop_session" },
			session: { isStreaming: false, isCompacting: false, newSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "Branch text", selectedImages: [], cancelled: false }) },
			data: { text: "Branch text", cancelled: false },
		},
		{
			command: { type: "fork", entryId: "entry-1" },
			session: { fork: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "drop_session" },
			session: { isStreaming: false, isCompacting: false, newSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "", selectedImages: [], cancelled: true }) },
			data: { text: "", cancelled: true },
		},
		{ command: { type: "fork" }, session: { fork: async () => false }, data: { cancelled: true } },
	])("a $command.type with $data clears stale snapshots only when it succeeds", async ({ command, session, data }) => {
		const { registry, lifecycle } = tracked();
		lifecycle();
		const result = await handleRpcSessionChange(session as RpcSessionChangeSession, command, registry);
		expect(result).toEqual({ type: command.type, data } as RpcSessionChangeResult);
		if ("cancelled" in data && data.cancelled) {
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA" }]);
			expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		} else {
			expect(registry.getSubagents()).toHaveLength(0);
			expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow(
				/Unknown subagent or session file unavailable/,
			);
		}
	});

	test("drop_session passes the destructive new-session option", async () => {
		let receivedOptions: unknown;
		const session = {
			isStreaming: false,
			isCompacting: false,
			newSession: async (options?: unknown) => {
				receivedOptions = options;
				return true;
			},
		} as RpcSessionChangeSession;

		expect(await handleRpcSessionChange(session, { type: "drop_session" })).toEqual({
			type: "drop_session",
			data: { cancelled: false },
		});
		expect(receivedOptions).toEqual({ drop: true });
	});

	test("drop_session refuses to delete while the session is compacting", async () => {
		const session = { isStreaming: false, isCompacting: true } as RpcSessionChangeSession;

		await expect(handleRpcSessionChange(session, { type: "drop_session" })).rejects.toThrow(
			"Cannot delete a session while it is running",
		);
	});

	test("retains terminal snapshots with last-known labels while retaining transcript selectors", () => {
		const { registry, lifecycle, progress } = tracked();
		lifecycle();
		// The wire's task is the full rendered prompt template for task-tool
		// spawns; assignment carries the raw task text.
		progress(
			{
				task: "<rendered template>…Implement work…</rendered template>",
				assignment: "Implement work",
				parentToolCallId: undefined,
			},
			{ durationMs: 19_800 },
		);

		expect(registry.getSubagents()).toHaveLength(1);
		lifecycle({ status: "completed" });

		// Terminal rows stay discoverable with their last-known labels and final
		// progress — the GUI keeps showing the finished card (elapsed from
		// durationMs) instead of a blank rediscovered row.
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "completed",
				task: "<rendered template>…Implement work…</rendered template>",
				assignment: "Implement work",
				progress: { durationMs: 19_800 },
			},
		]);
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		expect(registry.resolveSessionFile({ sessionFile: SESSION_FILE })).toBe(SESSION_FILE);
	});

	test("lists agents in spawn order across task calls, and a revived agent keeps its place", () => {
		const { registry, lifecycle } = tracked();
		const emit = (id: string, index: number, parentToolCallId: string, status: "started" | "completed") =>
			lifecycle({ id, index, parentToolCallId, status, sessionFile: undefined });
		const now = spyOn(Date, "now");
		try {
			now.mockReturnValue(1_000);
			emit("Zed", 0, "call-1", "started");
			emit("Yew", 1, "call-1", "started");
			now.mockReturnValue(2_000);
			emit("Amy", 0, "call-2", "started");
			emit("Zed", 0, "call-1", "completed");
			now.mockReturnValue(3_000);
			emit("Zed", 0, "call-1", "started");
		} finally {
			now.mockRestore();
		}

		expect(registry.getSubagents().map(row => [row.id, row.spawnedAt])).toEqual([
			["Zed", 1_000],
			["Yew", 1_000],
			["Amy", 2_000],
		]);
	});

	test("an idle registry ref never resurrects a finished agent; parked refs stay revivable", () => {
		AgentRegistry.resetGlobalForTests();
		try {
			const { registry, lifecycle, progress } = tracked();
			lifecycle();
			progress({ parentToolCallId: undefined }, { durationMs: 19_800 });
			lifecycle({ status: "completed" });

			// Finished agents stay registered as idle refs (agent-registry
			// retention model): the ref merge must not flip the card back live.
			const agents = AgentRegistry.global();
			const ref = agents.register({
				id: "SubagentA",
				displayName: "SubagentA",
				kind: "sub",
				session: null,
				status: "idle",
			});
			expect(registry.getSubagents()).toMatchObject([
				{
					id: "SubagentA",
					status: "completed",
					assignment: "Implement work",
					progress: { durationMs: 19_800 },
				},
			]);

			// A resumable ref status (abort → park) legitimately takes over the card.
			agents.setStatus("SubagentA", "parked", ref);
			expect(registry.getSubagents()).toMatchObject([
				{
					id: "SubagentA",
					status: "parked",
					assignment: "Implement work",
					progress: { durationMs: 19_800 },
				},
			]);

			// Once the ref goes away the terminal snapshot remains.
			agents.unregister("SubagentA", ref);
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA", status: "completed" }]);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test("marks a claimed-running registry ref without an attached turn as stale", () => {
		AgentRegistry.resetGlobalForTests();
		try {
			const { registry } = tracked();
			AgentRegistry.global().register({
				id: "Zombie",
				displayName: "Zombie",
				kind: "sub",
				session: null,
				status: "running",
			});

			expect(registry.getSubagents()).toMatchObject([{ id: "Zombie", status: "running", live: false }]);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test("gates raw subagent events behind the events subscription level, and stops after dispose", () => {
		const { frames, registry, event } = tracked();
		const counts: number[] = [];
		for (const level of ["off", "events", "progress", "events"] as const) {
			registry.setSubscriptionLevel(level);
			event();
			counts.push(frames.length);
		}
		expect(counts).toEqual([0, 1, 1, 2]);
		expect(frames[0]).toEqual({
			type: "subagent_event",
			payload: { id: "SubagentA", event: { type: "agent_start" } },
		});
		registry.dispose();
		registry.setSubscriptionLevel("events");
		event();
		expect(frames).toHaveLength(2);
	});

	test("forwards nested subagent frames published on the shared observability bus", () => {
		const { frames, lifecycle, event } = tracked("events");
		lifecycle({ id: "Kid", index: 1, parentToolCallId: "call-1", sessionFile: undefined });
		lifecycle({ id: "Kid.Grandkid", index: 2, parentToolCallId: "call-2", sessionFile: undefined });
		event("Kid.Grandkid");
		expect(frames.map(frame => [frame.type, "id" in frame.payload ? frame.payload.id : undefined])).toEqual([
			["subagent_lifecycle", "Kid"],
			["subagent_lifecycle", "Kid.Grandkid"],
			["subagent_event", "Kid.Grandkid"],
		]);
	});

	test("scopes observability to each root session — another tree's bus stays invisible", () => {
		const a = tracked("events");
		const b = tracked("events");
		b.lifecycle({ id: "Kid", index: 1 });
		expect(a.frames).toEqual([]);
		expect(b.frames).toHaveLength(1);
	});

	test("projects subagent message_update events to O(1) deltas when messageUpdates is set to delta", () => {
		const frames: unknown[] = [];
		const bus = new EventBus();
		const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame));
		registry.setSubscriptionLevel("events");
		registry.setMessageUpdates("delta");

		const partial = {
			role: "assistant",
			content: [{ type: "text", text: "Hello subagent" }],
			api: "openai-completions",
			provider: "acme",
			model: "m1",
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		bus.emit("task:subagent:event", {
			id: "SubagentA",
			event: {
				type: "message_update",
				message: partial,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " subagent", partial },
			},
		});

		expect(frames).toEqual([
			{
				type: "subagent_event",
				payload: {
					id: "SubagentA",
					event: {
						type: "message_update",
						message: { role: "assistant" },
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " subagent" },
					},
				},
			},
		]);
	});
});

describe("readRpcSubagentTranscript", () => {
	const tempDir = () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-subagent-transcript-"));
		tempPaths.push(dir);
		return dir;
	};

	test("returns complete JSONL entries and byte cursor", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const complete = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "hello" }] },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await Bun.write(sessionFile, `${complete}{"type":"message"`);

		const result = await readRpcSubagentTranscript(sessionFile);
		expect(result.entries).toHaveLength(2);
		expect(result.messages).toHaveLength(1);
		expect(result.nextByte).toBe(Buffer.byteLength(complete, "utf8"));
		expect(result.reset).toBe(false);
	});

	test("returns empty cursor result for missing transcript files", async () => {
		const sessionFile = path.join(tempDir(), "missing.jsonl");
		expect(await readRpcSubagentTranscript(sessionFile, 42)).toEqual({
			sessionFile,
			fromByte: 42,
			nextByte: 42,
			reset: false,
			entries: [],
			messages: [],
		});
	});

	test("omits raw entries when includeEntries is false while preserving messages and byte cursor", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session-no-entries.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const lines = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "alpha" }] },
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "beta" }] },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await Bun.write(sessionFile, lines);

		const result = await readRpcSubagentTranscript(sessionFile, 0, { includeEntries: false });
		expect(result.entries).toEqual([]);
		expect(result.messages).toHaveLength(2);
		expect(result.nextByte).toBe(Buffer.byteLength(lines, "utf8"));
		expect(result.hasMore).toBeUndefined();
	});

	test("paginates multi-byte JSONL across maxBytes chunks and always advances oversized lines", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session-paged.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const records = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "你好世界 🚀 first" }] },
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp,
				// Oversized single line exceeding maxBytes to verify forward scan never stalls.
				message: { role: "user", content: [{ type: "text", text: `巨型消息:${"中".repeat(200)}` }] },
			},
			{
				type: "message",
				id: "m3",
				parentId: "m2",
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "final line ✅" }] },
			},
		];
		const raw = records.map(entry => `${JSON.stringify(entry)}\n`).join("");
		const totalSize = Buffer.byteLength(raw, "utf8");
		// Append an incomplete trailing fragment to ensure bounded pagination terminates cleanly.
		await Bun.write(sessionFile, `${raw}{"type":"message","partial":`);

		const collectedTexts: string[] = [];
		let fromByte = 0;
		let chunks = 0;
		while (true) {
			const page = await readRpcSubagentTranscript(sessionFile, fromByte, {
				includeEntries: false,
				maxBytes: 180,
			});
			chunks++;
			expect(page.entries).toEqual([]);
			expect(page.reset).toBe(false);
			for (const msg of page.messages) {
				if (msg.role === "user" && Array.isArray(msg.content) && msg.content[0]?.type === "text") {
					collectedTexts.push(msg.content[0].text);
				}
			}
			expect(page.nextByte).toBeGreaterThanOrEqual(fromByte);
			fromByte = page.nextByte;
			if (!page.hasMore) break;
			if (chunks > 20) throw new Error("Pagination did not terminate");
		}

		expect(chunks).toBeGreaterThan(2);
		expect(fromByte).toBe(totalSize);
		expect(collectedTexts).toEqual(["你好世界 🚀 first", `巨型消息:${"中".repeat(200)}`, "final line ✅"]);
	});
});

describe("RpcClient subagent frames", () => {
	test("dispatches subagent frames and session-specific events", async () => {
		const subagent = { id: "SubagentA", index: 0, agent: "task", agentSource: "bundled" };
		const progress = {
			...subagent,
			status: "running",
			task: "Do work",
			assignment: "Implement work",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
		const { client, stop } = await startFakeRpcServer(
			() => `
	const subagent = ${JSON.stringify(subagent)};
	if (frame.type === "set_subagent_subscription") respond(frame, { level: frame.level });
	if (frame.type === "get_subagents") respond(frame, { subagents: [{ ...subagent, status: "running", lastUpdate: 1 }] });
	if (frame.type === "get_subagent_messages") {
		respond(frame, { sessionFile: frame.sessionFile || ${JSON.stringify(SESSION_FILE)}, fromByte: frame.fromByte || 0, nextByte: 0, reset: false, entries: [], messages: [] });
	}
	if (frame.type === "prompt") {
		respond(frame);
		write({ type: "notice", level: "info", message: "subagent test" });
		write({ type: "subagent_lifecycle", payload: { ...subagent, status: "started", sessionFile: ${JSON.stringify(SESSION_FILE)} } });
		write({ type: "subagent_progress", payload: { index: 0, agent: "task", agentSource: "bundled", task: "Do work", assignment: "Implement work", sessionFile: ${JSON.stringify(SESSION_FILE)}, progress: ${JSON.stringify(progress)} } });
		write({ type: "subagent_event", payload: { id: "SubagentA", event: { type: "agent_start" } } });
		write({ type: "agent_end", messages: [] });
		write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed" });
	}`,
		);
		try {
			const lifecycleIds: string[] = [];
			const progressTasks: string[] = [];
			const rawEventTypes: string[] = [];
			const sessionEventTypes: string[] = [];
			client.onSubagentLifecycle(payload => lifecycleIds.push(payload.id));
			client.onSubagentProgress(payload => progressTasks.push(payload.task));
			client.onSubagentEvent(payload => rawEventTypes.push(payload.event.type));
			client.onSessionEvent(event => sessionEventTypes.push(event.type));

			// Plain await, not `.resolves`: on Windows Bun's in-place promise wait never services the child pipe.
			expect(await client.setSubagentSubscription("events")).toBe("events");
			await client.promptAndWait("Trigger subagent frames");
			expect(await client.getSubagents()).toHaveLength(1);
			expect(await client.getSubagentMessages({ sessionFile: SESSION_FILE })).toMatchObject({
				sessionFile: SESSION_FILE,
			});
			expect(lifecycleIds).toEqual(["SubagentA"]);
			expect(progressTasks).toEqual(["Do work"]);
			expect(rawEventTypes).toEqual(["agent_start"]);
			expect(sessionEventTypes).toContain("notice");
		} finally {
			await stop();
		}
	});
});
