/**
 * The RPC command table: every `RpcCommand` with its parameters, its success
 * `data`, and the client-library metadata generators need.
 *
 * Inline `params`/`result` object definitions are registered in the scope as
 * `<Command>Params` / `<Command>Result`; a string names a shared definition.
 */
import { doc } from "./dsl";

/** One RPC command as described to generators. */
export interface RpcCommandSpec {
	/** Wire `type` of the command. */
	name: string;
	/** One-line description emitted on generated client methods. */
	doc: string;
	/** Command fields besides `id`/`type`: an object definition, or the name of one. */
	params?: Record<string, unknown> | string;
	/** `data` of a successful response; absent when the response carries none. */
	result?: Record<string, unknown> | string;
	/** `data` may be `null` (e.g. nothing to cycle to, no handoff produced). */
	nullable?: boolean;
	/** The result is a one-field envelope; client libraries return this field. */
	unwrap?: string;
	/** Response deadline that overrides the client default, in milliseconds. */
	timeoutMs?: number;
	/** The command's work ends with a `prompt_result` frame carrying the request id. */
	completion?: "prompt_result";
	/** Parameters client libraries intentionally leave to raw-protocol callers. */
	clientOmit?: string[];
}

const IMAGES = doc("ImageContent[]", "Images attached to the message.");

export const rpcCommands: readonly RpcCommandSpec[] = [
	{
		name: "get_gitlab_diff_slice",
		doc: "Preview one changed file from a GitLab merge request.",
		params: { url: "string" },
		result: { text: "string" },
	},
	{
		name: "get_workspace_presets",
		doc: "List effective saved model presets for a workspace without activating it.",
		params: { cwd: "string" },
		result: { names: "string[]" },
	},
	{
		name: "get_mention_candidates",
		doc: "Complete a composer mention in the current session. Oryn: `lock` keeps the results to one category (the palette's scope); a bare `@` defaults to `files`.",
		params: { token: "string", "lock?": "'files' | 'models' | 'chat' | 'vcs' | 'integrations' | 'ssh' | 'secrets'" },
		result: { items: "MentionCandidate[]" },
	},
	{
		name: "get_internal_url_candidates",
		doc: "Complete an internal-URL token (scheme://...) in the current session.",
		params: { token: "string" },
		result: { prefix: "string", items: "InternalUrlCandidate[]" },
	},
	{
		name: "review_foreign_config",
		doc: "Inspect previously inherited configuration, or apply one explicit choice per detected tool.",
		params: { "choices?": "Record<string, MigrationChoice>" },
		result: { sources: "MigrationSource[]", kept: "number.integer", skipped: "string[]" },
	},
	{
		name: "negotiate_protocol",
		doc: "Switch the connection to a protocol version advertised by `ready`.",
		params: { protocolVersion: "number.integer" },
		result: { protocolVersion: "number.integer" },
	},
	{
		name: "prompt",
		doc: "Submit a prompt; acknowledged once admitted, completed by its `prompt_result`.",
		params: { message: "string", "images?": IMAGES, "streamingBehavior?": "StreamingBehavior" },
		result: "PromptAck",
		completion: "prompt_result",
	},
	{ name: "steer", doc: "Queue a steering message.", params: { message: "string", "images?": IMAGES } },
	{ name: "follow_up", doc: "Queue a follow-up message.", params: { message: "string", "images?": IMAGES } },
	{
		name: "remove_queued_message",
		doc: "Remove one pending queued message by its queue-chip text.",
		params: { message: "string", queue: "QueuedMessageQueue" },
		result: "RemoveQueuedMessageResult",
	},
	{
		name: "promote_queued_message",
		doc: "Move one queued follow-up to the end of the steering queue.",
		params: { message: "string" },
		result: "PromoteQueuedMessageResult",
	},
	{
		name: "abort",
		doc: "Abort the current run.",
		params: {
			"orynNotice?": doc(
				"OrynStopNotice",
				"Oryn: written to the transcript (never to the model context) when this command stops a turn.",
			),
			"orynTurn?": doc(
				"string",
				"Oryn: only abort while this turn is running, else fail with code `turn_changed` or `turn_ended`.",
			),
		},
	},
	{
		name: "abort_and_prompt",
		doc: "Abort the current run and submit a prompt; completed by its `prompt_result`.",
		params: {
			message: "string",
			"images?": IMAGES,
			"orynTurn?": doc(
				"string",
				"Oryn: only abort while this turn is running, else fail with code `turn_changed` or `turn_ended`.",
			),
		},
		completion: "prompt_result",
	},
	{
		name: "abort_and_restore_queue",
		doc: "Withdraw queued user input, then abort the current run; returns the withdrawn input.",
		params: {
			"orynTurn?": doc(
				"string",
				"Oryn: only abort while this turn is running, else fail with code `turn_changed` or `turn_ended`.",
			),
		},
		result: "AbortAndRestoreQueueResult",
	},
	{
		name: "abort_and_deliver_queue",
		doc: "Abort the current run and continue it with the queued user input (the TUI's empty Enter); `aborted` is false when no run was streaming with queued input.",
		params: {
			"orynTurn?": doc(
				"string",
				"Oryn: only abort while this turn is running, else fail with code `turn_changed` or `turn_ended`.",
			),
		},
		result: { aborted: "boolean" },
	},
	{
		name: "resume",
		doc: "Continue the agent (the TUI's `.`/`c` shortcut), interrupting a running turn first; queued input continues the run in place of the continue directive. Acknowledged once the continuation is under way.",
	},
	{
		name: "new_session",
		doc: "Start a new session. `sessionId` names it in place of a minted id: a lowercase UUID no other session carries, else the request fails and the current session stays.",
		params: { "parentSession?": "string", "sessionId?": "string" },
		result: "CancellationResult",
	},
	{
		name: "clear_context",
		doc: "Clear the conversation in place, as the TUI's `/clear` does: the session id, title, model, settings and transcript file survive. Fails with `session_busy` while a response streams or a foreground bash/eval runs.",
		result: { droppedCount: "number" },
	},
	{
		name: "open_session",
		doc: "Open a session, or start it when none exists: with `sessionDir` alone, the newest non-empty session in that directory; with `sessionId` (a lowercase UUID), the session carrying it, looked up as `switch_session` does (only in `sessionDir` when given), else a fresh session under that id. Give provider and modelId together to override the saved model; otherwise an unavailable saved model fails the request. Oryn: thinkingLevel sets the session thinking level; when the opened session is in plan mode on the plan model, the given model and thinkingLevel become the pre-plan baseline restored on exit instead.",
		params: {
			"sessionDir?": "string",
			"sessionId?": "string",
			"provider?": "string",
			"modelId?": "string",
			"thinkingLevel?": "ThinkingLevel",
		},
		result: "OpenSessionResult",
	},

	{
		name: "get_state",
		doc: "Snapshot the session state.",
		params: {
			"includeDump?": doc(
				"boolean",
				"Include `systemPrompt` and `dumpTools` for `/dump`-style inspection; omitted by default.",
			),
		},
		result: "SessionState",
		clientOmit: ["includeDump"],
	},
	{
		name: "set_fast_mode",
		doc: "Set Fast or, when the model supports it, Ultrafast serving for the session.",
		params: { enabled: "boolean", "ultrafast?": "boolean" },
		result: "FastModeResult",
	},
	{
		name: "set_ultrafast_mode",
		doc: "Turn `/fast ultra` (the OpenAI `ultrafast` service tier) on or off for the active model.",
		params: { enabled: "boolean" },
		result: "FastModeResult",
	},
	{
		name: "set_slow_mode",
		doc: "Turn `/slow` on or off for the active model; returns whether it is now on.",
		params: { enabled: "boolean" },
		result: { enabled: "boolean" },
		unwrap: "enabled",
	},
	{
		name: "get_precise_mode",
		doc: "Oryn: read whether `/precise` is enabled for the current session.",
		result: { enabled: "boolean" },
		unwrap: "enabled",
	},
	{
		name: "set_precise_mode",
		doc: "Oryn: turn `/precise` on or off for the current session; returns whether it is now on.",
		params: { enabled: "boolean" },
		result: { enabled: "boolean" },
		unwrap: "enabled",
	},
	{
		name: "goal",
		doc: "Read or change goal mode with the lifecycle of the interactive `/goal` command.",
		params: { op: "GoalOp", "objective?": "string", "token_budget?": "number.integer" },
		result: "GoalResult",
	},
	{
		name: "set_ask_dialog",
		doc: "Opt in to `ask` UI requests; returns the applied setting.",
		params: {
			enabled: "boolean",
			"form?": doc(
				"boolean",
				"Also take the `ask` tool's whole form as one `form` request, instead of field by field.",
			),
		},
		result: { enabled: "boolean" },
		unwrap: "enabled",
	},
	{
		name: "get_available_commands",
		doc: "List the slash-command catalog.",
		result: { commands: "AvailableSlashCommand[]" },
		unwrap: "commands",
	},
	{
		name: "get_entries",
		doc: "Read the append-history; with `since`, only entries strictly after that durable entry id.",
		params: { "since?": "string" },
		result: "SessionEntries",
	},
	{ name: "get_tree", doc: "Read the raw session tree.", result: "SessionTree" },
	{
		name: "set_todos",
		doc: "Replace the session's todo phases.",
		params: { phases: "TodoPhase[]" },
		result: { todoPhases: "TodoPhase[]" },
		unwrap: "todoPhases",
	},
	{
		name: "set_host_tools",
		doc: "Replace the host-owned tools the server may call back into.",
		params: { tools: "HostToolDefinition[]" },
		result: { toolNames: "string[]" },
		unwrap: "toolNames",
	},
	{
		name: "set_host_uri_schemes",
		doc: "Replace the host-owned URI schemes.",
		params: { schemes: "HostUriSchemeDefinition[]" },
		result: { schemes: "string[]" },
		unwrap: "schemes",
	},
	{
		name: "set_subagent_subscription",
		doc: "Select which subagent frames are forwarded.",
		params: { level: "SubagentSubscriptionLevel" },
		result: { level: "SubagentSubscriptionLevel" },
		unwrap: "level",
	},
	{
		name: "set_event_filter",
		doc: "Forward only the listed session event types; null forwards all.",
		params: { events: "string[] | null", "messageUpdates?": "MessageUpdates" },
		result: { events: "string[] | null", "messageUpdates?": "MessageUpdates" },
		unwrap: "events",
		clientOmit: ["messageUpdates"],
	},
	{
		name: "get_subagents",
		doc: "List running subagents.",
		result: { subagents: "SubagentSnapshot[]" },
		unwrap: "subagents",
	},
	{
		name: "get_subagent_messages",
		doc: "Read a subagent transcript by id or registered session file (`subagentId` wins).",
		params: {
			"subagentId?": "string",
			"sessionFile?": "string",
			"fromByte?": "number.integer",
			"includeEntries?": "boolean",
			"maxBytes?": "number.integer",
		},
		result: "SubagentMessages",
	},
	{
		name: "cancel_subagent",
		doc: "Hard-kill one running subagent; false when it is not running.",
		params: { subagentId: "string" },
		result: { cancelled: "boolean" },
		unwrap: "cancelled",
	},
	{
		name: "oryn_cancel_job",
		doc: "Oryn: cancel one running background job this session owns (`/jobs kill <id>`); false when there is none by that id.",
		params: { jobId: "string" },
		result: { cancelled: "boolean" },
		unwrap: "cancelled",
	},
	{
		name: "oryn_tool_defs",
		doc: "Oryn: definitions of the named session tools (default: the enabled ones); unknown and denied names are skipped.",
		params: { "names?": "string[]" },
		result: { tools: "ToolDescriptor[]" },
		unwrap: "tools",
	},
	{
		name: "oryn_tool_call",
		doc: "Oryn: run one session tool directly, without the model; partial output streams as `oryn_tool_update` frames. A tool that throws yields `isError: true`.",
		params: { callId: "string", toolName: "string", "arguments?": "Record<string, unknown>" },
		result: { result: "HostToolResultPayload" },
		unwrap: "result",
		timeoutMs: 1_800_000,
	},
	{
		name: "oryn_tool_cancel",
		doc: "Oryn: abort a running `oryn_tool_call`; false when no call with that id is running.",
		params: { callId: "string" },
		result: { cancelled: "boolean" },
		unwrap: "cancelled",
	},
	{
		name: "oryn_register_secret",
		doc: "Oryn: authorize a secret value for this session so `@s:<secretId>` in later messages resolves to it; idempotent. `n` numbers ephemeral secrets.",
		params: { secretId: "string", value: "string", "ephemeral?": "boolean" },
		result: { id: "string", "n?": "number.integer" },
	},
	{
		name: "oryn_unregister_secret",
		doc: "Oryn: revoke a secret registered with `oryn_register_secret` from this session; false when the id was not registered.",
		params: { secretId: "string" },
		result: { removed: "boolean" },
		unwrap: "removed",
	},
	{
		name: "inspect_job_output",
		doc: "Read a bounded tail for a background job and list its available output streams.",
		params: { jobId: "string", "streamId?": "string" },
		result: {
			streams: "JobOutputStream[]",
			"text?": "string",
			truncated: "boolean",
		},
	},
	{
		name: "cancel_job",
		doc: "Cancel a running background job by id; returns whether it was cancelled.",
		params: { jobId: "string" },
		result: { cancelled: "boolean" },
		unwrap: "cancelled",
	},
	{
		name: "set_subagent_selection",
		doc: "Change a live child agent's model via a permitted agent kind, or set its effort.",
		params: { subagentId: "string", field: "'model' | 'effort'", value: "string" },
		result: { model: "string", "effort?": "ConfiguredThinkingLevel" },
	},
	{
		name: "steer_subagent",
		doc: "Send a message to a running subagent as its user.",
		params: {
			subagentId: "string",
			message: "string",
			"images?": IMAGES,
			"orynMessageId?": doc(
				"string",
				"Oryn: the host's unique id for this message; `subagent_queue_remove` withdraws it by this id, and sending the same id again delivers nothing.",
			),
			"orynInstance?": doc(
				"string",
				"Oryn: the subagent session this message is for (`instance` of `subagent_queue_remove`); refused with code `subagent_changed` when that session is no longer the one running. Without it the message goes to whichever session runs under this id.",
			),
		},
	},
	{
		name: "live_start",
		doc: "Start a live voice session bound to this session; returns the voice requested, absent when the account's selected voice is used.",
		params: { "voice?": "string", "instructions?": "string" },
		result: { "voice?": "string" },
		unwrap: "voice",
	},
	{
		name: "live_connect",
		doc: "Start a live voice session whose audio runs on a caller-owned WebRTC peer: send its SDP offer, apply the returned answer.",
		params: { sdpOffer: "string", "voice?": "string", "instructions?": "string" },
		result: { "voice?": "string", sdpAnswer: "string" },
	},
	{ name: "live_stop", doc: "Stop the live voice session, if any." },
	{
		name: "live_mute",
		doc: "Set microphone mute, or toggle it when `muted` is omitted; returns the new state.",
		params: { "muted?": "boolean" },
		result: { muted: "boolean" },
		unwrap: "muted",
	},
	{
		name: "dictation_start",
		doc: "Start draft-only speech-to-text; resolves once the microphone is recording.",
		params: { captureId: "string" },
		timeoutMs: 600_000,
	},
	{
		name: "dictation_stop",
		doc: "Stop and flush draft-only dictation, returning the accumulated text.",
		result: { text: "string" },
		unwrap: "text",
		timeoutMs: 600_000,
	},

	{
		name: "set_model",
		doc: "Select a model by provider and id.",
		params: {
			provider: "string",
			modelId: "string",
			"thinkingLevel?": doc(
				"ConfiguredThinkingLevel",
				"Thinking level to run the model at, clamped to it; omitted re-applies the session's level.",
			),
			"role?": doc(
				"string",
				"Model role the switch records (a quick-role pick passes its role); default `default`. Nothing is persisted.",
			),
		},
		result: "ModelInfo",
	},
	{ name: "cycle_model", doc: "Cycle to the next model.", result: "ModelCycleResult", nullable: true },
	{
		name: "oryn_select_model",
		doc: "Oryn: select the session model by role or by provider/id and record the selection source in the transcript. thinkingLevel is applied after the selection. startup marks the role a new Oryn thread starts with: when the session is already in plan mode, the role becomes the pre-plan baseline (baseline: true) instead of replacing the plan model.",
		params: {
			"role?": "string",
			"provider?": "string",
			"modelId?": "string",
			"startup?": "boolean",
			"thinkingLevel?": "ThinkingLevel",
		},
		result: {
			model: "ModelInfo",
			"thinkingLevel?": "ThinkingLevel",
			source: "'role' | 'manual'",
			"role?": "string",
			"alias?": "string",
			"baseline?": "boolean",
		},
	},
	{
		name: "oryn_mark_session_start",
		doc: "Oryn: record how a fresh session's model was chosen; a no-op once the session has messages or a recorded source.",
		params: { "explicitModel?": "boolean" },
		result: {
			recorded: "boolean",
			"source?": "'startup' | 'manual'",
			"role?": "string",
			"alias?": "string",
			"model?": "string",
		},
	},
	{
		name: "get_available_models",
		doc: "List available models.",
		result: { models: "ModelInfo[]" },
		unwrap: "models",
	},
	{
		name: "discover_provider_models",
		doc: "List the models an endpoint offers, for a provider being configured. Saves nothing.",
		params: {
			"provider?": doc(
				"string",
				"A saved provider whose credential authenticates the request when `apiKey` is absent.",
			),
			api: "string",
			baseUrl: "string",
			"apiKey?": "string",
			"authHeader?": "boolean",
			"headers?": "Record<string, string>",
			"discoveryType?": doc(
				"'ollama' | 'llama.cpp' | 'lm-studio' | 'openai-models-list' | 'proxy' | 'litellm' | 'openrouter'",
				"The server's model-list protocol; `openai-models-list` by default.",
			),
			"timeoutMs?": "number.integer",
		},
		result: { models: "DiscoveredModel[]" },
		unwrap: "models",
		timeoutMs: 30_000,
	},
	{
		name: "get_model_picker",
		doc: "Model picker rows ordered and ranked as omp's session model picker shows them; a query starting with `@` lists quick roles.",
		params: {
			"query?": doc("string", "Search text; blank browses every model, `provider/` limits matches to a provider."),
			"limit?": doc("number.integer", "Most rows to return; default 100."),
		},
		result: "ModelPickerResult",
	},
	{
		name: "set_thinking_level",
		doc: "Set the thinking level.",
		params: { level: doc("ConfiguredThinkingLevel", "`auto` lets omp pick the effort per turn.") },
	},
	{
		name: "cycle_thinking_level",
		doc: "Cycle to the next thinking level.",
		result: "ThinkingLevelCycleResult",
		nullable: true,
	},
	{
		name: "get_available_thinking_levels",
		doc: 'Selectable thinking levels for the live model, `"off"` first.',
		result: { levels: "ThinkingLevel[]" },
		unwrap: "levels",
	},
	{ name: "set_steering_mode", doc: "Set how queued steering is delivered.", params: { mode: "QueueMode" } },
	{ name: "set_follow_up_mode", doc: "Set how queued follow-ups are delivered.", params: { mode: "QueueMode" } },
	{ name: "set_interrupt_mode", doc: "Set how steering interrupts tools.", params: { mode: "InterruptMode" } },
	{
		name: "compact",
		doc: "Compact the conversation.",
		params: { "customInstructions?": "string" },
		result: "CompactionResult",
	},
	{ name: "set_auto_compaction", doc: "Enable or disable auto-compaction.", params: { enabled: "boolean" } },
	{
		name: "set_cache_warming",
		doc: "Override cache warming for this session only; returns the effective mode.",
		params: { mode: "CacheWarmingMode" },
		result: { mode: "CacheWarmingMode" },
		unwrap: "mode",
	},
	{ name: "set_auto_retry", doc: "Enable or disable auto-retry.", params: { enabled: "boolean" } },
	{ name: "abort_retry", doc: "Abort a pending auto-retry." },
	{
		name: "retry",
		doc: "Retry the last failed turn. Before disabling tool replay, require get_state.supportsRetryWithoutToolReplay to be true.",
		params: {
			"replayTools?": doc("boolean", "Set false to keep all tool results instead of replaying a failed batch."),
		},
		result: { retried: "boolean" },
		unwrap: "retried",
	},
	{
		name: "bash",
		doc: "Run a shell command. Before excluding output, require ready.supportsBashExcludeFromContext to be true.",
		params: { command: "string", "excludeFromContext?": "boolean" },
		result: "BashResult",
	},
	{ name: "abort_bash", doc: "Abort the running shell command." },

	{ name: "get_session_stats", doc: "Session statistics.", result: "SessionStats" },
	{
		name: "ensure_local_directory",
		doc: "Create the host session's local artifact directory if needed.",
		result: { directory: "string" },
	},
	{
		name: "sync_editor_draft",
		doc: "Set the current session's in-memory host editor snapshot for extensions.",
		params: { sessionId: "string", text: "string" },
	},
	{
		name: "get_context_breakdown",
		doc: "What fills the context window, by the categories of the `/context` panel. Counts every message, so request it when it is shown instead of polling. Fails when no model is selected or its context window is unknown.",
		result: "ContextCategoryBreakdown",
	},
	{
		name: "get_session_lease",
		doc: "Which of these sessions a running process (this one included) owns, probed without taking ownership. Ids in neither list are free; `unknown` could not be probed.",
		params: { sessionIds: "string[]" },
		result: { held: "string[]", unknown: "string[]" },
	},
	{
		name: "export_html",
		doc: "Export the session as HTML; returns the written path.",
		params: { "outputPath?": "string" },
		result: { path: "string" },
		unwrap: "path",
	},
	{
		name: "switch_session",
		doc: "Switch to another session, named by exactly one of `sessionPath` (its file) or `sessionId` (resolved as `--resume <id>` resolves it: this session's directory first, then every project's, following a conversation that went on in another file). Give provider and modelId together to override the saved model; otherwise an unavailable saved model fails the request and keeps the current session.",
		params: { "sessionPath?": "string", "sessionId?": "string", "provider?": "string", "modelId?": "string" },
		result: "CancellationResult",
	},
	{
		name: "branch",
		doc: "Branch the session at an entry.",
		params: {
			entryId: "string",
			"interrupt?": doc("boolean", "Stop the active turn and discard queued input before branching."),
		},
		result: "BranchResult",
	},
	{
		name: "fork",
		doc: "Fork into a new session file: history through `entryId`, or the whole session.",
		params: { "entryId?": "string" },
		result: "CancellationResult",
	},
	{
		name: "navigate_tree",
		doc: "Move the session's leaf to an entry in the same file, optionally summarizing the branch it leaves; refused while busy.",
		params: {
			entryId: "string",
			"summarize?": doc("boolean", "Summarize the abandoned branch at the target."),
			"customInstructions?": doc("string", "Instructions for the summarizer."),
		},
		result: "NavigateTreeResult",
		timeoutMs: 600_000,
	},
	{ name: "abort_branch_summary", doc: "Stop a running `navigate_tree` branch summary; the navigation is cancelled." },
	{
		name: "set_label",
		doc: "Set or clear (omit `label`) an entry's label.",
		params: { entryId: "string", "label?": "string" },
	},
	{
		name: "get_branch_messages",
		doc: "List user messages that can be branched from.",
		result: { messages: "BranchMessage[]" },
		unwrap: "messages",
	},
	{
		name: "get_last_assistant_text",
		doc: "Text of the last assistant message, if any.",
		result: { text: "string | null" },
		unwrap: "text",
	},
	{ name: "set_session_name", doc: "Rename the session.", params: { name: "string" } },
	{
		name: "handoff",
		doc: "Hand the conversation off to a fresh session, or with `local` save a model-free brief and keep the session; null when no handoff was produced.",
		params: { "customInstructions?": "string", "local?": "boolean" },
		result: "HandoffResult",
		nullable: true,
	},

	{
		name: "get_messages",
		doc: "Every message of the session in one response.",
		result: { messages: "AgentMessage[]" },
		unwrap: "messages",
	},
	{
		name: "get_messages_page",
		doc: "One stable page of messages.",
		params: {
			"cursor?": "string",
			"limit?": "number.integer",
			"tail?": doc(
				"boolean",
				"Start from the end of the snapshot and return the last page of messages in chronological order.",
			),
		},
		result: "MessagesPage",
		clientOmit: ["tail"],
	},

	{
		name: "get_login_providers",
		doc: "List OAuth providers and their authentication status.",
		result: { providers: "LoginProvider[]" },
		unwrap: "providers",
	},
	{
		name: "login",
		doc: "Run OAuth login; the flow arrives as `open_url` and `input` UI requests.",
		params: { providerId: "string" },
		result: { providerId: "string" },
		unwrap: "providerId",
		timeoutMs: 600_000,
	},
	{
		name: "set_api_key",
		doc: "Store an API key the host collected itself as the provider's login credential, without running its login flow. Works for providers whose login asks for a secret, which `login` refuses over RPC.",
		params: { providerId: "string", apiKey: "string" },
		result: { providerId: "string" },
		unwrap: "providerId",
	},
	{
		name: "get_logout_accounts",
		doc: "List the stored credentials `logout` can remove for a provider, active first.",
		params: { providerId: "string" },
		result: { accounts: "LogoutAccount[]" },
		unwrap: "accounts",
	},
	{
		name: "logout",
		doc: "Remove one stored credential. The default disconnect also requests provider revocation when supported. Use sign-out-local to remove it only on this device. remainingSource names auth that still applies; signOutError reports a provider revocation failure.",
		params: { providerId: "string", credentialId: "number.integer", "action?": "'sign-out-local' | 'disconnect'" },
		result: { "remainingSource?": "string", "signOutError?": "string" },
	},

	{
		name: "predict_word",
		doc: "Ghost-text suffix for the prose word ending at `cursor` (a UTF-16 offset); null when none applies.",
		params: { text: "string", cursor: "number.integer" },
		result: { suffix: "string | null" },
		unwrap: "suffix",
		// One prediction runs per session with one more held behind it: a request may wait
		// out a cold daemon start (~150 s) before its own completion.
		timeoutMs: 155_000,
	},
	{
		name: "predict_word_feedback",
		doc: "Report a shown suggestion as accepted or typed past.",
		params: { text: "string", cursor: "number.integer", suggestion: "string", accepted: "boolean" },
	},
	{
		name: "btw",
		doc: "Ask a side question, or a follow-up in topic `recordId`; returns the record once it is running.",
		params: {
			question: "string",
			"recordId?": "string",
			"inject?": doc(
				"boolean",
				"Ask for a steering prompt for the main session in an `<inject>` block (the TUI's `btw.inject`); applies to this turn. Defaults to the `btw.inject` setting.",
			),
		},
		result: { record: "BtwHistoryRecord" },
		unwrap: "record",
	},
	{
		name: "btw_cancel",
		doc: "Cancel the running side question (only topic `recordId` when given); false when none matches.",
		params: { "recordId?": "string" },
		result: { cancelled: "boolean" },
		unwrap: "cancelled",
	},
	{
		name: "get_btw_history",
		doc: "List the session's side-question records, newest first.",
		result: { records: "BtwHistoryRecord[]" },
		unwrap: "records",
	},
	{
		name: "composer_prediction_request",
		doc: "Predict the user's next message for the run that just finished; the alternatives arrive as a `composer_prediction` frame. A no-op when composer.predictions is off or the session is busy.",
	},
	{
		name: "composer_prediction_feedback",
		doc: "Report the current composer prediction as shown, inserted (`rank`: the alternative used), or dismissed; dismissing aborts a request still running.",
		params: { action: "'shown' | 'accepted' | 'dismissed'", "rank?": "number.integer" },
	},
	{
		name: "abort_compaction",
		doc: "Cancel a running manual compaction, a background handoff included, without stopping the live turn; false when none was running.",
		result: { aborted: "boolean" },
		unwrap: "aborted",
	},
];
