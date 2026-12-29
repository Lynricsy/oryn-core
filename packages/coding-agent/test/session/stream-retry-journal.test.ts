import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { bareSessionOptions } from "../helpers/session-dirs-3";

/** A Copilot Messages SSE reply: `text` (empty for an empty completion) billed `nano` nano-AIU. */
function copilotReply(text: string, nano: number): Response {
	const message = { id: `msg_${nano}`, type: "message", role: "assistant", content: [], stop_reason: null };
	const events = [
		{
			type: "message_start",
			message: { ...message, model: "claude-sonnet-4.5", usage: { input_tokens: 1_000, output_tokens: 0 } },
		},
		...(text
			? [
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
					{ type: "content_block_stop", index: 0 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: text ? 20 : 0 },
			copilot_usage: { total_nano_aiu: nano },
		},
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => vi.restoreAllMocks());

it("records thinking probes as separate usage without replaying their messages in the conversation", async () => {
	using dir = TempDir.createSync("omp-thinking-journal-");
	const authStorage = await AuthStorage.create(dir.join("auth.db"));
	authStorage.keys.setRuntime("probe-relay", "test");
	const model = buildModel({
		id: "unlisted-model",
		name: "Unlisted",
		provider: "probe-relay",
		api: "openai-completions",
		baseUrl: "https://probe-relay.example/v1",
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			if (!String(input).endsWith("/chat/completions")) return new Response(null, { status: 404 });
			const probe = String(init?.body).includes("17 times 23");
			const chunk = {
				choices: [{ index: 0, delta: { content: probe ? "391" : "done" }, finish_reason: "stop" }],
				usage: { prompt_tokens: probe ? 22 : 101, completion_tokens: probe ? 13 : 3 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}),
	);
	const { session } = await createAgentSession({
		...bareSessionOptions(dir.path()),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
		settings: Settings.isolated({ "compaction.enabled": false }),
		model,
		thinkingLevel: Effort.High,
		cacheWarming: "off",
	});
	try {
		await session.prompt("hi");
		const rows = session.sessionManager.getEntries().flatMap(entry => (entry.type === "model_usage" ? [entry] : []));
		expect(rows.map(row => [row.purpose, row.provider, row.model, row.usage.totalTokens, row.completion])).toEqual(
			Array(7).fill(["thinking-probe", "probe-relay", "unlisted-model", 35, undefined]),
		);
		expect(session.sessionManager.getUsageStatistics().cost).toBeCloseTo(0.000443, 9);
		expect(session.sessionManager.buildSessionContext().messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
		]);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});

it("journals an empty completion the retry replaced, counting it and the delivered reply once each", async () => {
	using dir = TempDir.createSync("omp-stream-retry-journal-");
	// The fake Copilot token must not reach github.com through the background billing probe.
	const authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"), { copilotBillingProbe: false });
	authStorage.keys.setRuntime("github-copilot", "ghu_test");
	const replies = [copilotReply("", 100_000_000), copilotReply("done", 400_000_000)];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(input => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.endsWith("/v1/messages")) return new Response("not found", { status: 404 });
			return replies.shift() ?? Promise.reject(new Error("unexpected extra request"));
		}),
	);
	const { session } = await createAgentSession({
		...bareSessionOptions(dir.path()),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
		settings: Settings.isolated({ "compaction.enabled": false }),
		model: getBundledModel("github-copilot", "claude-sonnet-4.5"),
		cacheWarming: "off",
		workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	});
	try {
		await session.prompt("hi");

		expect(replies).toEqual([]);
		const entries = session.sessionManager.getEntries();
		const journaled = entries.flatMap(entry => (entry.type === "model_usage" ? [entry] : []));
		const delivered = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
		);
		expect(journaled.map(entry => [entry.purpose, entry.usage.totalTokens])).toEqual([
			["stream-retry:empty-completion", 1_000],
		]);
		expect(delivered.map(message => message.usage.aiu?.nano)).toEqual([400_000_000]);
		const { cost } = session.sessionManager.getUsageStatistics();
		expect(cost).toBeCloseTo(journaled[0]!.usage.cost.total + delivered[0]!.usage.cost.total, 10);
		expect(cost).toBeGreaterThan(delivered[0]!.usage.cost.total);
		expect(session.getSessionStats().aiu).toEqual({ nano: 500_000_000, unknownCalls: 0 });
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
