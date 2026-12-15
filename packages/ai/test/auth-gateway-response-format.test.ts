/**
 * `/v1/chat/completions` `response_format` reaches a Chat Completions upstream
 * verbatim; other wires serve it as a forced tool (answer restored as JSON
 * content) or a prompt constraint. Serving unconstrained text as a 200 breaks
 * callers that parse the reply as JSON (#20815).
 */
import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { anthropicChunks, type CapturedRequest, captureFetch, completionsChunks } from "./helpers/factory-droid";
import { readSse, startGateway } from "./helpers/tai7";
import { geminiModel, testModel } from "./helpers/uai7";

withOfficialAnthropicEndpoint();

const completions = testModel({
	id: "gpt-4o-mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
});

const claude = testModel({
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
});

const gemini = geminiModel("google-generative-ai");

const PLACE_SCHEMA = {
	type: "object",
	properties: { city: { type: "string" }, country: { type: "string" } },
	required: ["city", "country"],
};

const JSON_SCHEMA = {
	type: "json_schema",
	json_schema: { name: "place", strict: true, schema: PLACE_SCHEMA },
};

const PLACE = { city: "Paris", country: "France" };

/** Anthropic SSE for a `tool_use` turn whose input JSON streams in two halves. */
function anthropicToolChunks(name: string, halves: [string, string]): string[] {
	return [
		JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_t",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 7 },
			},
		}),
		JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_1", name, input: {} },
		}),
		JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: halves[0] },
		}),
		JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: halves[1] },
		}),
		JSON.stringify({ type: "content_block_stop", index: 0 }),
		JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
		JSON.stringify({ type: "message_stop" }),
	];
}

/** Gemini generateContent chunk carrying one complete function call. */
function geminiCallChunks(name: string, args: Record<string, unknown>): string[] {
	return [
		JSON.stringify({
			candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 6 },
		}),
	];
}

interface SendOptions {
	chunks?: string[];
	extra?: Record<string, unknown>;
}

interface CompletionBody {
	error?: { type?: string; message?: string };
	choices?: { message: { content: string | null; tool_calls?: unknown[] }; finish_reason: string }[];
}

/** Posts one chat completion and hands the raw response to `read` before the gateway closes. */
async function post<T>(
	model: Model<Api>,
	responseFormat: unknown,
	{ chunks, extra }: SendOptions,
	stream: boolean,
	read: (response: Response) => Promise<T>,
) {
	const upstream: CapturedRequest[] = [];
	const replies =
		chunks ?? (model.api === "anthropic-messages" ? anthropicChunks("ok") : completionsChunks("ok", model.id));
	await using gw = await startGateway({
		keys: { [model.provider]: "test-key" },
		models: [model],
		fetch: captureFetch(upstream, replies),
	});
	const response = await gw.post("/v1/chat/completions", {
		model: `${model.provider}/${model.id}`,
		messages: [{ role: "user", content: "The Eiffel Tower is in which city and country?" }],
		response_format: responseFormat,
		stream,
		...extra,
	});
	return { status: response.status, upstream, result: await read(response) };
}

async function send(model: Model<Api>, responseFormat: unknown, options: SendOptions = {}) {
	const { result, ...rest } = await post(model, responseFormat, options, false, async response => {
		return (await response.json()) as CompletionBody;
	});
	return { ...rest, body: result };
}

async function sendStream(model: Model<Api>, responseFormat: unknown, options: SendOptions = {}) {
	const { result, ...rest } = await post(model, responseFormat, options, true, response => readSse(response.body!));
	return { ...rest, frames: result };
}

describe("auth-gateway openai-chat response_format", () => {
	it.each([JSON_SCHEMA, { type: "json_object" }])("forwards $type to a Chat Completions upstream", async format => {
		const { status, upstream } = await send(completions, format);
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.response_format).toEqual(format);
	});

	it("forces a schema tool on Anthropic and returns its input as JSON content", async () => {
		const { status, body, upstream } = await send(claude, JSON_SCHEMA, {
			chunks: anthropicToolChunks("place", ['{"city":"Paris",', '"country":"France"}']),
		});
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		const request = upstream[0].body;
		expect(request.response_format).toBeUndefined();
		expect(request.tools).toEqual([
			expect.objectContaining({ name: "place", input_schema: expect.objectContaining(PLACE_SCHEMA) }),
		]);
		expect(request.tool_choice).toEqual({ type: "tool", name: "place" });
		const choice = body.choices![0];
		expect(JSON.parse(choice.message.content!)).toEqual(PLACE);
		expect(choice.message.tool_calls).toBeUndefined();
		expect(choice.finish_reason).toBe("stop");
	});

	it("streams the forced tool input as content deltas with a stop finish", async () => {
		const { status, frames } = await sendStream(claude, JSON_SCHEMA, {
			chunks: anthropicToolChunks("place", ['{"city":"Paris",', '"country":"France"}']),
		});
		expect(status).toBe(200);
		const deltas = frames
			.filter(frame => frame.raw !== "[DONE]")
			.map(frame => (frame.data.choices as { delta: Record<string, unknown>; finish_reason: string | null }[])[0]);
		expect(deltas.some(delta => delta.delta.tool_calls !== undefined)).toBe(false);
		const content = deltas
			.map(delta => (typeof delta.delta.content === "string" ? delta.delta.content : ""))
			.join("");
		expect(JSON.parse(content)).toEqual(PLACE);
		expect(deltas.at(-1)?.finish_reason).toBe("stop");
	});

	it("forces a schema function on Gemini and returns its args as JSON content", async () => {
		const { status, body, upstream } = await send(gemini, JSON_SCHEMA, { chunks: geminiCallChunks("place", PLACE) });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		const request = upstream[0].body as {
			tools?: { functionDeclarations: { name: string; parametersJsonSchema: unknown }[] }[];
			toolConfig?: unknown;
		};
		expect(request.tools?.[0].functionDeclarations).toEqual([
			expect.objectContaining({
				name: "place",
				parametersJsonSchema: expect.objectContaining({ required: ["city", "country"] }),
			}),
		]);
		expect(request.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["place"] } });
		const choice = body.choices![0];
		expect(JSON.parse(choice.message.content!)).toEqual(PLACE);
		expect(choice.finish_reason).toBe("stop");
	});

	it("wraps a non-object root schema and unwraps the answer", async () => {
		const format = {
			type: "json_schema",
			json_schema: { name: "cities", schema: { type: "array", items: { type: "string" } } },
		};
		const { body, upstream } = await send(claude, format, {
			chunks: anthropicToolChunks("cities", ['{"value":["Paris",', '"Lyon"]}']),
		});
		const tools = upstream[0].body.tools as { input_schema: { type: string; required: string[] } }[];
		expect(tools[0].input_schema).toMatchObject({ type: "object", required: ["value"] });
		expect(JSON.parse(body.choices![0].message.content!)).toEqual(["Paris", "Lyon"]);
	});

	it("keeps the caller's tools callable next to the schema tool", async () => {
		const lookup = { type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } };
		const { upstream } = await send(claude, JSON_SCHEMA, {
			chunks: anthropicToolChunks("place", ['{"city":"Paris",', '"country":"France"}']),
			extra: { tools: [lookup] },
		});
		const request = upstream[0].body;
		expect((request.tools as { name: string }[]).map(tool => tool.name)).toEqual(["lookup", "place"]);
		expect(request.tool_choice).toEqual({ type: "any" });
	});

	it("puts json_object in the system prompt where no schema can be forced", async () => {
		const { status, body, upstream } = await send(
			claude,
			{ type: "json_object" },
			{ chunks: anthropicChunks('{"a":1}') },
		);
		expect(status).toBe(200);
		const request = upstream[0].body;
		expect(request.tools).toBeUndefined();
		expect(request.tool_choice).toBeUndefined();
		expect(JSON.stringify(request.system)).toContain("valid JSON object");
		expect(body.choices![0].message.content).toBe('{"a":1}');
	});

	it("rejects an unknown response_format type", async () => {
		const { status, body, upstream } = await send(claude, { type: "yaml" });
		expect(status).toBe(400);
		expect(body.error?.type).toBe("invalid_request_error");
		expect(body.error?.message).toContain("response_format");
		expect(upstream).toHaveLength(0);
	});

	it("serves the default text format on any upstream", async () => {
		const { status, upstream } = await send(claude, { type: "text" });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.tools).toBeUndefined();
	});
});

describe("auth-gateway relayed models on the deepseek provider", () => {
	// A `deepseek` provider pointed at a third-party relay lists Claude / Gemini too;
	// DeepSeek's `thinking` toggle on those is rejected by the relay (HTTP 422).
	const relayed = (id: string) =>
		testModel({
			id,
			api: "openai-completions",
			provider: "deepseek",
			baseUrl: "https://relay.example.com/v1",
			reasoning: true,
		});

	async function upstreamBody(model: Model<Api>, reasoningEffort?: string) {
		const upstream: CapturedRequest[] = [];
		await using gw = await startGateway({
			keys: { deepseek: "test-key" },
			models: [model],
			fetch: captureFetch(upstream, completionsChunks("ok", model.id)),
		});
		const response = await gw.post("/v1/chat/completions", {
			model: `deepseek/${model.id}`,
			messages: [{ role: "user", content: "hi" }],
			...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
		});
		expect(response.status).toBe(200);
		return upstream[0].body;
	}

	it.each([
		["claude-sonnet-5-5", ""],
		["claude-sonnet-5-5", "none"],
		["claude-sonnet-5-5", "high"],
		["gemini-3-flash", "none"],
	])("does not send DeepSeek's thinking toggle for %s (reasoning_effort %p)", async (id, effort) => {
		const body = await upstreamBody(relayed(id), effort || undefined);
		expect(body.thinking).toBeUndefined();
	});

	it("keeps the thinking toggle for a DeepSeek model on the same relay", async () => {
		expect((await upstreamBody(relayed("deepseek-v4-flash"), "high")).thinking).toEqual({ type: "enabled" });
		expect((await upstreamBody(relayed("deepseek-v4-flash"), "none")).thinking).toEqual({ type: "disabled" });
	});
});
