import type { AgentTool, AgentToolResult, AgentToolUpdateCallback, ToolLoadMode } from "@oh-my-pi/pi-agent-core";
import type { Static, TSchema } from "@oh-my-pi/pi-ai";
import { isRecord, Snowflake } from "@oh-my-pi/pi-utils";
import { type HostRequestHandlers, registerHostRequest } from "./host-request";
import { applyToolProxy } from "../../extensibility/tool-proxy";
import { computerBashApproval } from "../../tools/bash";
import { probeComputerRepos } from "../../tools/workspace-deletion";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import type {
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
} from "./rpc-types";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

type RpcHostToolOutput = (frame: RpcHostToolCallRequest | RpcHostToolCancelRequest) => void;

type PendingHostToolCall = HostRequestHandlers<AgentToolResult<unknown>> & {
	onUpdate?: AgentToolUpdateCallback<unknown>;
};

function isAgentToolResult(value: unknown): value is AgentToolResult<unknown> {
	if (!value || typeof value !== "object") return false;
	const content = (value as { content?: unknown }).content;
	return Array.isArray(content);
}

export function isRpcHostToolResult(value: unknown): value is RpcHostToolResult {
	if (!value || typeof value !== "object") return false;
	const frame = value as { type?: unknown; id?: unknown; result?: unknown };
	return frame.type === "host_tool_result" && typeof frame.id === "string" && isAgentToolResult(frame.result);
}

export function isRpcHostToolUpdate(value: unknown): value is RpcHostToolUpdate {
	if (!value || typeof value !== "object") return false;
	const frame = value as { type?: unknown; id?: unknown; partialResult?: unknown };
	return frame.type === "host_tool_update" && typeof frame.id === "string" && isAgentToolResult(frame.partialResult);
}

class RpcHostToolAdapter<TParams extends TSchema = TSchema, TTheme extends Theme = Theme> implements AgentTool<
	TParams,
	unknown,
	TTheme
> {
	declare name: string;
	declare label: string;
	declare description: string;
	declare parameters: TParams;
	declare readonly approval?: AgentTool["approval"];
	readonly strict = true;
	readonly loadMode: ToolLoadMode;
	#bridge: RpcHostToolBridge;
	#definition: RpcHostToolDefinition;

	constructor(definition: RpcHostToolDefinition, bridge: RpcHostToolBridge) {
		this.#definition = definition;
		this.#bridge = bridge;
		if (definition.name === "computer_bash") this.approval = computerBashApproval;
		applyToolProxy(definition, this);
		this.loadMode = defaultLoadModeForToolName(definition.name, definition.loadMode);
	}

	[probeComputerRepos](names: string[], signal: AbortSignal): Promise<boolean[]> {
		return this.#bridge.inspectRepos(names, signal);
	}

	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	): Promise<AgentToolResult<unknown>> {
		return this.#bridge.requestExecution(
			this.#definition,
			toolCallId,
			params as Record<string, unknown>,
			signal,
			onUpdate,
		);
	}
}

export class RpcHostToolBridge {
	#output: RpcHostToolOutput;
	#pendingCalls = new Map<string, PendingHostToolCall>();
	#closedError: Error | undefined;

	constructor(output: RpcHostToolOutput) {
		this.#output = output;
	}

	#computerRead?: RpcHostToolDefinition;

	setTools(tools: RpcHostToolDefinition[]): AgentTool[] {
		this.#computerRead = tools.find(tool => tool.name === "computer_read");
		return tools.map(tool => new RpcHostToolAdapter(tool, this));
	}

	// 沿用电脑的只读工具通道。独立调用编号，不占实际删除的去重键，不把路径拼入命令。
	async inspectRepos(names: string[], signal: AbortSignal): Promise<boolean[]> {
		if (!this.#computerRead) throw new Error("Computer read unavailable");
		const result = await this.requestExecution(
			this.#computerRead,
			Snowflake.next() as string,
			{ orynWorkspaceRepos: names },
			signal,
		);
		const flags = isRecord(result.details) && result.details.repositories;
		if (
			result.isError ||
			!Array.isArray(flags) ||
			flags.length !== names.length ||
			!flags.every(flag => typeof flag === "boolean")
		) {
			throw new Error("Computer did not confirm repository status");
		}
		return flags;
	}

	handleResult(frame: RpcHostToolResult): boolean {
		const pending = this.#pendingCalls.get(frame.id);
		if (!pending) return false;
		this.#pendingCalls.delete(frame.id);
		if (frame.isError) {
			const text = frame.result.content
				.filter(
					(item): item is { type: "text"; text: string } => item.type === "text" && typeof item.text === "string",
				)
				.map(item => item.text)
				.join("\n")
				.trim();
			pending.reject(new Error(text || "Host tool execution failed"));
			return true;
		}
		pending.resolve(frame.result);
		return true;
	}

	handleUpdate(frame: RpcHostToolUpdate): boolean {
		const pending = this.#pendingCalls.get(frame.id);
		if (!pending) return false;
		pending.onUpdate?.(frame.partialResult);
		return true;
	}

	requestExecution(
		definition: RpcHostToolDefinition,
		toolCallId: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	): Promise<AgentToolResult<unknown>> {
		if (signal?.aborted) {
			return Promise.reject(new Error(`Host tool "${definition.name}" was aborted`));
		}

		if (this.#closedError) {
			return Promise.reject(this.#closedError);
		}

		const { id, promise } = registerHostRequest<AgentToolResult<unknown>, PendingHostToolCall>(
			this.#pendingCalls,
			signal,
			handlers => ({ ...handlers, onUpdate }),
			targetId => {
				this.#output({ type: "host_tool_cancel", id: Snowflake.next() as string, targetId });
				return new Error(`Host tool "${definition.name}" was aborted`);
			},
		);

		this.#output({
			type: "host_tool_call",
			id,
			toolCallId,
			toolName: definition.name,
			arguments: args,
		});

		return promise;
	}

	/** Reject active and future host tool requests after the RPC client disconnects. */
	close(message: string): void {
		if (!this.#closedError) this.#closedError = new Error(message);
		const pendingCalls = Array.from(this.#pendingCalls.values());
		this.#pendingCalls.clear();
		for (const pending of pendingCalls) {
			pending.reject(this.#closedError);
		}
	}
}
