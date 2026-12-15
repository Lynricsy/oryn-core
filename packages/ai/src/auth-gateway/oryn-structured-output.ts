/**
 * Oryn: `/v1/chat/completions` `response_format` on upstreams without a native
 * structured-output knob.
 *
 * Chat Completions upstreams take `response_format` verbatim (see
 * `buildStreamOptions`). Everything else is served the way those APIs express
 * structured output themselves:
 *
 * - `json_schema` on a wire that honours a forced named tool (Anthropic,
 *   Bedrock, Gemini, Responses, OpenRouter): a synthetic tool whose parameters
 *   are the schema, forced via `tool_choice` (`required` when the caller has its
 *   own tools, so those stay callable). The tool call comes back as the
 *   assistant `content` JSON string with OpenAI's finish reasons, streamed or not.
 * - `json_object`, a schema-less `json_schema`, or a wire / model that cannot
 *   force a tool: the constraint (and schema, when given) goes into the system
 *   prompt.
 */

import { isRecord } from "@oh-my-pi/pi-utils";
import type { AssistantMessage, AssistantMessageEvent, Model, TextContent, Tool, TSchema } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { AuthGatewayParsedRequest } from "./types";

/** Wires whose `streamSimple` mapping turns `{type:"tool", name}` into a forced named tool call. */
const FORCED_TOOL_APIS: Readonly<Record<string, true>> = {
	"anthropic-messages": true,
	"bedrock-converse-stream": true,
	openrouter: true,
	"openai-responses": true,
	"azure-openai-responses": true,
	"openai-codex-responses": true,
	"google-generative-ai": true,
	"google-vertex": true,
};

const DEFAULT_TOOL_NAME = "json_response";
const DEFAULT_TOOL_DESCRIPTION =
	"Return your final answer by calling this tool. Its arguments are the answer and must match the parameters schema.";
/** Property a non-object root schema is wrapped under: tool parameters must be an object. */
const WRAPPED_KEY = "value";

/** Restores the forced tool call as OpenAI structured-output content on the way back to the client. */
export interface StructuredOutputRestorer {
	message(message: AssistantMessage): AssistantMessage;
	stream(events: AssistantMessageEventStream): AssistantMessageEventStream;
}

export type StructuredOutputAdoption = StructuredOutputRestorer | { error: string } | undefined;

/**
 * Rewrites `parsed` so `model` honours the structured `format` (already
 * normalized: `undefined` / `{type:"text"}` never reach here). Returns the
 * restorer for the forced-tool path, `undefined` when nothing has to be
 * restored (native Chat Completions, prompt constraint, or a caller-forced
 * tool), or an error for a format this gateway cannot serve.
 */
export function adoptStructuredOutput(
	model: Model,
	parsed: AuthGatewayParsedRequest,
	format: unknown,
): StructuredOutputAdoption {
	if (model.api === "openai-completions") return undefined;
	if (!isRecord(format) || (format.type !== "json_object" && format.type !== "json_schema")) {
		const type = isRecord(format) ? format.type : format;
		return { error: `Unsupported response_format type: ${JSON.stringify(type)}` };
	}
	// The native passthrough in `buildStreamOptions` must not see it any more.
	delete parsed.options.responseFormat;
	// OpenAI `json_schema: {name, description?, schema?, strict?}`; fields are checked where read.
	const spec = format.type === "json_schema" && isRecord(format.json_schema) ? format.json_schema : {};
	const schema = isRecord(spec.schema) ? spec.schema : undefined;
	const { context, options } = parsed;
	const toolChoice = options.toolChoice;
	// The caller forces one of its own tools: that turn answers with a tool call, not content.
	if (isRecord(toolChoice)) return undefined;

	const forcedToolCompat = model.compat as { supportsForcedToolChoice?: boolean } | undefined;
	const canForceTool = FORCED_TOOL_APIS[model.api] === true && forcedToolCompat?.supportsForcedToolChoice !== false;
	if (schema === undefined || !canForceTool) {
		context.systemPrompt = [...(context.systemPrompt ?? []), promptConstraint(schema)];
		return undefined;
	}

	const callerTools = toolChoice === "none" ? [] : (context.tools ?? []);
	const name = uniqueToolName(spec.name, context.tools);
	const wrapped = schema.type !== "object";
	context.tools = [
		...(context.tools ?? []),
		{
			name,
			description: typeof spec.description === "string" ? spec.description : DEFAULT_TOOL_DESCRIPTION,
			parameters: (wrapped ? wrapSchema(schema) : schema) as TSchema,
		},
	];
	// With its own tools in play the caller may still get a tool call; otherwise the answer is forced.
	options.toolChoice = callerTools.length > 0 ? "required" : { name };
	return new ForcedToolRestorer(name, wrapped, callerTools.length === 0);
}

function uniqueToolName(requested: unknown, tools: readonly Tool[] | undefined): string {
	const base =
		typeof requested === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(requested) ? requested : DEFAULT_TOOL_NAME;
	const taken = new Set(tools?.map(tool => tool.name));
	let name = base;
	for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 60)}_${n}`;
	return name;
}

/** Object root around a non-object schema; `$defs` / `definitions` move up so `#/$defs/…` refs still resolve. */
function wrapSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const { $defs, definitions, ...value } = schema;
	return {
		type: "object",
		properties: { [WRAPPED_KEY]: value },
		required: [WRAPPED_KEY],
		...($defs !== undefined ? { $defs } : {}),
		...(definitions !== undefined ? { definitions } : {}),
	};
}

function promptConstraint(schema: Record<string, unknown> | undefined): string {
	if (schema === undefined) {
		return "Respond with a single valid JSON object only: no prose before or after it, no Markdown code fences.";
	}
	return `Respond with a single JSON value that conforms to the JSON schema below, and nothing else: no prose before or after it, no Markdown code fences.\n\n${JSON.stringify(schema)}`;
}

type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;

class ForcedToolRestorer implements StructuredOutputRestorer {
	readonly #name: string;
	readonly #wrapped: boolean;
	/** The synthetic tool is the only one offered, so any tool call is it (even before its name streams in). */
	readonly #sole: boolean;

	constructor(name: string, wrapped: boolean, sole: boolean) {
		this.#name = name;
		this.#wrapped = wrapped;
		this.#sole = sole;
	}

	#ours(name: string | undefined): boolean {
		return name === this.#name || (this.#sole && !name);
	}

	#json(args: Record<string, unknown>): string {
		return JSON.stringify(this.#wrapped ? (args[WRAPPED_KEY] ?? null) : args);
	}

	message(message: AssistantMessage): AssistantMessage {
		let found = false;
		let callerCalls = false;
		const content: AssistantMessage["content"] = [];
		for (const block of message.content) {
			if (block.type === "toolCall") {
				if (this.#ours(block.name)) {
					// One answer: a second call of the synthetic tool would concatenate into invalid JSON.
					if (!found) content.push({ type: "text", text: this.#json(block.arguments) } satisfies TextContent);
					found = true;
					continue;
				}
				callerCalls = true;
			}
			content.push(block);
		}
		if (!found) return message;
		const stopReason = message.stopReason === "toolUse" && !callerCalls ? "stop" : message.stopReason;
		return { ...message, content, stopReason };
	}

	stream(events: AssistantMessageEventStream): AssistantMessageEventStream {
		const out = new AssistantMessageEventStream();
		void this.#pipe(events, out);
		return out;
	}

	/**
	 * Re-emits the synthetic tool call as a text block at the same content index:
	 * object-root argument deltas stream through as text deltas; a wrapped value
	 * is only known whole, so it lands at `toolcall_end`. Other events pass
	 * through untouched (their `partial` snapshots still hold the tool call; the
	 * wire encoders read deltas, not partials).
	 */
	async #pipe(events: AssistantMessageEventStream, out: AssistantMessageEventStream): Promise<void> {
		const ours = new Set<number>();
		const streamed = new Set<number>();
		try {
			for await (const event of events) {
				switch (event.type) {
					case "toolcall_start": {
						const block = event.partial.content[event.contentIndex];
						if (block?.type !== "toolCall" || !this.#ours(block.name)) break;
						ours.add(event.contentIndex);
						out.push({ type: "text_start", contentIndex: event.contentIndex, partial: event.partial });
						continue;
					}
					case "toolcall_delta":
						if (!ours.has(event.contentIndex)) break;
						if (!this.#wrapped && event.delta.length > 0) {
							streamed.add(event.contentIndex);
							out.push({ ...event, type: "text_delta" });
						}
						continue;
					case "toolcall_end": {
						if (!ours.has(event.contentIndex)) break;
						const text = this.#json(event.toolCall.arguments);
						const { contentIndex, partial } = event;
						if (!streamed.has(contentIndex)) out.push({ type: "text_delta", contentIndex, delta: text, partial });
						out.push({ type: "text_end", contentIndex, content: text, partial });
						continue;
					}
					case "done": {
						const message = this.message(event.message);
						const reason: DoneEvent["reason"] =
							message.stopReason === "stop" || message.stopReason === "length"
								? message.stopReason
								: event.reason;
						out.push({ type: "done", reason, message });
						continue;
					}
				}
				out.push(event);
			}
			out.end();
		} catch (error) {
			out.fail(error);
		}
	}
}
