/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur (message frames stamped with `messageId`)
 * - Prompt completion: one `prompt_result` per accepted prompt, correlated by the command `id`
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentMessage, type AgentTool, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AudioContent,
	type ImageContent,
	type Model,
	PASTE_CODE_LOGIN_PROVIDERS,
} from "@oh-my-pi/pi-ai";
import { LoginCancelledError, OAuthError } from "@oh-my-pi/pi-ai/error";
import { getOAuthProviders, isLoginListed } from "@oh-my-pi/pi-ai/oauth";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { providerLogo } from "@oh-my-pi/pi-catalog/compat/auth";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { $env, isRecord, logger, Snowflake, setProjectDir, stringifyJsonLine, toError } from "@oh-my-pi/pi-utils";
import { collectWireReferences } from "../../atoms/session-refs";
import { orderedSettings } from "../../config/all-settings";
import { reportedModelLimits } from "../../config/model-discovery";
import { modelPresetsState } from "../../config/model-presets";
import { resolveRoleChain } from "../../config/model-resolver";
import { roleCandidatePool } from "../../config/model-roles";
import { lookup as lookupSetting } from "../../config/registry";
import { resolveConfigHeaders } from "../../config/resolve-config-value";
import { COMPUTER_PRELUDE } from "../../eval/mentionable-preludes";
import { isUnsafeSecretName } from "../../secrets/detect";
import { generateEphemeralSecretId, normalizeSecretId } from "../../secrets/id";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../../secrets/settings";
import { toSessionPinAccounts } from "../../slash-commands/helpers/session-pin";
import {
	type ExtensionAskDialogQuestion,
	type ExtensionAskDialogResult,
	type ExtensionAskDialogSubmitResult,
	type ExtensionCustomOptions,
	type ExtensionFormDialogResult,
	type ExtensionFormDismissal,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	type ExtensionUISelectItem,
	type ExtensionWidgetOptions,
	getExtensionUISelectOptionLabel,
	type InteractiveTerminalHost,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import {
	type BuiltSkillPromptMessage,
	loadSkillPrompt,
	parseSkillInvocation,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoverySource,
} from "../../extensibility/skills";
import { memoryBeforeCwdMove, rebindMemoryBackendForCwd } from "../../hindsight/backend";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "../../plan-mode/settings";
import { chatConfig, isChatSession } from "../../session/chat-session";
import { resolveScheduleWhen } from "../../session/scheduled-prompts";
import { cfgChatSettings } from "../../session/chat-settings";
import { cfgSttLanguage } from "../../stt/settings";
import { cfgSpeechVoice } from "../../tts/settings";
import { getAvailableThemesWithPaths, getResolvedThemeColors } from "../../ui/theme/service";
import { buildCopyTargets } from "../view-model/overlays/copy-targets";
import {
	choiceValue,
	defaultFormData,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	textValue,
} from "../../tools/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, type TextField } from "../../tools/html-form/parse";
import { sendOperatorMessage } from "../../registry/agent-chat";
import {
	type WordCompletionEngine,
	type WordCompletionMethod,
	type WordCompletionQuery,
	wordCompletionQuery,
} from "../view-model/prompt/word-completion";
import { requestTextPrediction, textPredictionBackend } from "../../predict/client";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type AgentSession,
	type NavigateTreeResult,
	PromptDroppedError,
	SessionBusyError,
} from "../../session/agent-session";
import { computeSessionContextCategories } from "../../session/context-view";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { agentMesh } from "../../irc/mesh";
import { disposeLocalMcpHost } from "../../mcp/host/local";
import type { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { DroppedPrompt, RestoredQueuedMessage } from "../../session/agent-session-types";
import { CACHE_WARMING_MODES } from "../../session/cache-warmer";
import { readColdTransiently } from "../../session/cold-store";
import { saveLocalHandoff } from "../../session/compaction/local-handoff";
import { cfgExtendedContext } from "../../session/context-settings";
import type { NewSessionOptions, SessionEntry } from "../../session/session-entries";
import {
	assertSessionIdFormat,
	findRecentSessionContinuation,
	resolveResumeTarget,
} from "../../session/session-listing";
import { SessionManager } from "../../session/session-manager";
import { resolveBranchMode } from "../../session/session-context";
import { setSessionPinned } from "../../session/session-pins";
import { probeSessionLeasesAsync } from "../../session/lease-client";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { buildInteractiveSshArgs } from "../../ssh/connection-manager";
import { resolveSshDestination } from "../../internal-urls/ssh-protocol";
import { createSkillPromptMessage } from "../skill-command";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "../../slash-commands/available-commands";
import type { SlashCommandHostFeature } from "../../slash-commands/types";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import { describeRedeemOutcome, toResetSelectorAccounts } from "../../slash-commands/helpers/reset-usage";
import { sttClient } from "../../stt/asr-client";
import { resolveSttModelSpec } from "../../stt/models";
import type { ToolSession } from "../../tools";
import { interactivePtyEnv } from "../../tools/bash-interactive";
import { DebugTool } from "../../tools/debug";
import { cfgSttEnabled } from "../../stt/settings";
import { isDictationAvailable } from "../../stt/stt-controller";
import { canTurnThinkingOff } from "../../thinking/levels";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import { DEFAULT_TTS_VOICE } from "../../tts/models";
import { ttsClient } from "../../tts/tts-client";
import { resolveLocalSpeechModelId } from "../../tts/vocalizer";
import { decodeVoiceWav, encodeWav } from "../../tts/wav";
import type { EventBus } from "../../utils/event-bus";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import {
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
	writeStderrLineFlushed,
} from "../persistence-failure";
import { initializeExtensions } from "../runtime-init";
import { cfgBtwInject, cfgContinueShortcuts, cfgSpellingAutocomplete, cfgSteeringTarget } from "../settings";
import { acknowledgeDefaultIfTracked } from "../default-changes";
import { isRpcHostToolResult, isRpcHostToolUpdate, RpcHostToolBridge } from "./host-tools";
import { isRpcHostUriResult, RpcHostUriBridge } from "./host-uris";
import { applyRpcHookEnabled, applyRpcMcpAction, applyRpcPluginEnabled, applyRpcSkillEnabled } from "./rpc-actions";
import { applyRpcAbortSubagent, applyRpcReviveSubagent, buildRpcAgentDefinitions } from "./rpc-agents";
import { RpcBtwController } from "./rpc-btw";
import { RpcComposerPrediction } from "./rpc-composer-prediction";
import { isReadOnlyCollabCommand, RpcCollabController } from "./rpc-collab";
import { RpcHostDictationBridge } from "./rpc-host-dictation";
import { selectRpcEntries } from "./rpc-compat";
import { buildRpcCommandArgCompletions } from "./rpc-completions";
import { UnifiedMentionEngine } from "../../autocomplete/mentions/engine";
import { getInternalUrlSuggestions } from "../../internal-urls/completion";
import { MrProtocolHandler, parseMrUrl } from "../../internal-urls/mr-protocol";
import { parseInternalUrl } from "../../internal-urls/parse";
import { gitlab } from "../../utils/gitlab";
import { Settings } from "../../config/settings";
import {
	applyModelPreset,
	deleteModelPreset,
	editSessionModelRole,
	formatModelPresetSwitch,
	getModelPresetNames,
	saveSessionModelPreset,
	sessionModelPresetInEffect,
} from "../../config/model-presets";
import { cfgModelPreset, cfgModelRoleStorage } from "../../config/model-settings";
import type { ExtensionUISearchSource } from "../../extensibility/extensions/search-select";
import { createModelBrowserSource } from "../model-browser-source";
import { reviewForeignConfig } from "../foreign-config-migration";
import { bindAgentMesh } from "../../irc/mesh";
import {
	buildRpcHooksResult,
	buildRpcMarketplacesResult,
	buildRpcMcpServersResult,
	buildRpcMemoryReport,
	buildRpcPluginsResult,
	buildRpcPromptTemplatesResult,
	buildRpcSkillsResult,
} from "./rpc-domains";
import {
	buildRpcProvidersResult,
	buildRpcSettingsSchema,
	buildRpcUsageResult,
	validateRpcSettingValue,
} from "./rpc-extensions";
import { applyRpcImportForeignSession, buildRpcForeignSessionList } from "./rpc-foreign";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "./rpc-frame";
import { getRpcGitChanges, getRpcGitDiff } from "./rpc-git-diff";
import { RpcGoalController } from "./rpc-goal";
import { claimRpcInput, readRpcInputFrames } from "./rpc-input";
import type { PlanModeState } from "../../plan-mode/state";
import { RpcLoopController } from "./rpc-loop";
import { RpcPlanApprovalController } from "./rpc-plan";
import { DEFAULT_MODEL_PICKER_LIMIT, RpcModelPicker } from "./rpc-model-picker";
import { thinkingSlider } from "../view-model/overlays/model-picker";
import { RpcDictationBridge, type RpcDictationControllerFactory } from "./rpc-dictation";
import { RpcLiveBridge, type RpcLiveSessionFactory } from "./rpc-live";
import { RpcTerminalHost, resolveTerminalShell } from "./rpc-terminal";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { createAdvisorConfigOverlay } from "../advisor-config-overlay";
import { TerminalTool } from "./rpc-terminal-tool";
import { RpcBrowserHost } from "./rpc-browser-host";
import { applyRpcMarketplaceAction } from "./rpc-marketplace";
import {
	applyRpcMcpAdd,
	applyRpcMcpReauth,
	applyRpcMcpReauthCancel,
	applyRpcMcpTest,
	applyRpcMcpUpdate,
	type RpcMcpOAuthUi,
	RpcMcpReauthBusyError,
} from "./rpc-mcp-extra";
import { applyRpcMemoryEdit, applyRpcMemoryUpdate, buildRpcMemoryActivity, buildRpcMemoryOverview } from "./rpc-memory";
import {
	attachRpcMessageEntryIds,
	attachRpcTranscriptEntryIds,
	pageRpcMessages,
	RPC_MESSAGES_PAGE_BUSY_ERROR,
	RpcMessagesPageError,
} from "./rpc-messages";
import {
	buildRpcActiveModelPreset,
	buildRpcModelPresets,
	buildRpcModelRoleMetadata,
	buildRpcModelRoles,
	rpcModelRoleValue,
} from "./rpc-model-roles";
import { RpcGoalModeController, RpcVibeModeController } from "./rpc-modes";
import { runRpcOmfg } from "./rpc-omfg";
import {
	buildRpcOmpUpdate,
	buildRpcSecurityDashboard,
	buildRpcSecurityScan,
	buildRpcSecurityValidationPrompt,
	buildRpcSshHosts,
	cancelRpcSecurityScan,
	manageRpcSshHost,
	setRpcSecurityDisposition,
	startRpcSecurityScan,
	testRpcSshHost,
} from "./rpc-operations";
import { RpcOutputWriter, streamDeltaOf } from "./rpc-output";
import { applyRpcWriteLocalPaste } from "./rpc-paste";
import {
	applyRpcDeletePluginSetting,
	applyRpcSetPluginFeatures,
	applyRpcSetPluginSetting,
	buildRpcGuiThemes,
	buildRpcPluginDetail,
} from "./rpc-plugins";
import {
	buildRpcPrDetail,
	buildRpcPrDraft,
	buildRpcPrFileDiff,
	buildRpcPrList,
	buildRpcPrRepo,
	checkoutRpcPr,
	createRpcPr,
	RpcPrError,
} from "./rpc-pr";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	watchAndReportPromptResult,
} from "./rpc-prompt-results";
import {
	applyRpcGetQueue,
	applyRpcQueueClear,
	applyRpcQueueEdit,
	applyRpcQueueMove,
	applyRpcQueueRemove,
} from "./rpc-queue";
import {
	buildRpcActiveTools,
	buildRpcContextReport,
	buildRpcJobs,
	previewRpcShareSession,
	readRpcJobOutput,
	shareRpcSession,
} from "./rpc-reports";
import {
	applyRpcAbortCompaction,
	applyRpcFresh,
	applyRpcGetForceTool,
	applyRpcReloadPlugins,
	reconnectRpcMcpServers,
	type RpcReloadPluginsOptions,
	applyRpcSetForceTool,
	applyRpcSetPrewalk,
	applyRpcShakeContext,
} from "./rpc-session-actions";
import { RpcSessionEventForwarder } from "./rpc-session-events";
import { type HostedComponentFactory, showHostedComponent } from "./rpc-custom-ui";
import { applyRpcForkFrom, applyRpcSwitchLeaf } from "./rpc-session-extra";
import { RpcSessionSettleWatcher, watchedScheduledTurnProbe } from "./rpc-session-settle";
import { buildRpcSessionTree } from "./rpc-session-tree";
import { applyRpcManageSkill, buildRpcSkillDetail } from "./rpc-skills";
import {
	RpcSubagentRegistry,
	readRpcSubagentTranscript,
	resolveOwnedLiveSubagent,
	resolveOwnedRunningSubagent,
} from "./rpc-subagents";
import { startRpcTan } from "./rpc-tan";
import { OrynCommandDedupe } from "./oryn-command-dedupe";
import { OrynComposerPredictor } from "./oryn-composer-prediction";
import { OrynEntryCommit } from "./oryn-entry-commit";
import { type OrynTurnRefusal, OrynTurns, recordStopNotice } from "./oryn-turn";
import { OrynIdleMaintenance } from "./oryn-idle-maintenance";
import { persistRpcLeaf } from "./oryn-leaf";
import { orynMentionLock } from "./oryn-mention-lock";
import {
	awaitDiscoveryBounded,
	findRpcModel,
	handleOrynMarkSessionStart,
	handleOrynSelectModel,
	type RpcModelLookupSession,
} from "./oryn-model-source";
import { type OrynModelSourceData } from "./oryn-model-source";
import { OrynPlanModelController } from "./oryn-plan-model";
import { createOrynPlanExecutionTiers } from "./oryn-plan-tiers";
import { findRpcResumeFile, OrynPreciseModeController } from "./oryn-precise";
import { handleOrynRegisterSecret, handleOrynUnregisterSecret } from "./oryn-secrets";
import { orynBackloggedResponse } from "./oryn-output-budget";
import {
	ORYN_SUBAGENT_CHANGED,
	ORYN_SUBAGENT_CHANGED_CODE,
	orynSubagentInstance,
	OrynSubagentSteers,
} from "./oryn-subagent-queue";
import { OrynShellPseudoProjector } from "./oryn-shell-pseudo";
import { OrynToolExecutor } from "./oryn-tool-exec";
import { handleOrynCancelJob, orynPlanModeConflict } from "./oryn-ui-parity";
import type {
	RpcAbortAndRestoreQueueResult,
	RpcAvailableModelsResult,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcFormBlock,
	RpcFormSection,
	RpcSwipeCard,
	RpcExtensionUISelectOptionDetail,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcLoopModeState,
	RpcModelCatalogUpdateFrame,
	RpcOpenSessionResult,
	RpcReloadPluginsResult,
	RpcRemoveQueuedMessageResult,
	RpcResponse,
	RpcSamplingState,
	RpcSessionInfoUpdateFrame,
	RpcSessionState,
	RpcSettingProvenance,
	RpcSubagentSubscriptionLevel,
	RpcTerminalCliSubcommand,
} from "./rpc-types";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type {
	ExtensionTheme,
	ExtensionUiFactory,
	ExtensionWidgetContent,
} from "../../extensibility/extensions/render-types";
import { extensionTheme } from "../../ui/extensions/render-output";
import { renderRpcExtensionPanel } from "./rpc-extension-panels";
import { presentRpcNativeCustom } from "./rpc-native-custom";
import {
	applyRpcAddDirectory,
	applyRpcMoveSession,
	applyRpcRemoveDirectory,
	buildRpcWorkspaceDirectories,
	RpcWorkspaceBusyError,
	RpcWorkspaceRestoreError,
} from "./rpc-workspace";
import {
	buildRpcGitStatus,
	createRpcWorktree,
	resolveRpcSessionWorktree,
	RpcWorktreeError,
	removeRpcWorktree,
} from "./rpc-worktree";

const INVALID_TEXT_CURSOR_ERROR = "cursor must be an integer UTF-16 offset within text";

function isTextCursor(text: unknown, cursor: unknown): text is string {
	return (
		typeof text === "string" &&
		typeof cursor === "number" &&
		Number.isInteger(cursor) &&
		cursor >= 0 &&
		cursor <= text.length
	);
}

/**
 * Composer ghost-text query at a UTF-16 cursor offset, gated like the TUI
 * editor's: only at the end of a line, and only for a prose word.
 */
function wordQueryAt(text: string, cursor: number): WordCompletionQuery | undefined {
	if (cursor < text.length && text[cursor] !== "\n") return undefined;
	const lines = text.split("\n");
	let cursorLine = 0;
	let lineStart = 0;
	while (lineStart + lines[cursorLine]!.length < cursor) lineStart += lines[cursorLine++]!.length + 1;
	return wordCompletionQuery(lines, cursorLine, cursor - lineStart);
}

interface QueuedWordPrediction {
	engine: WordCompletionEngine;
	query: WordCompletionQuery;
	resolve(suffix: string | null): void;
	reject(error: unknown): void;
}

/**
 * `predict_word` answers for one RPC session, with the TUI provider's flow
 * control: one engine request in flight, and a newer request replaces the one
 * waiting behind it (the replaced request answers `null`), so a burst of
 * typing costs the shared daemon at most two inferences.
 */
export class RpcWordPredictor {
	#busy = false;
	#queued: QueuedWordPrediction | undefined;
	readonly #request: typeof requestTextPrediction;

	/** `request` is a test seam. */
	constructor(request: typeof requestTextPrediction = requestTextPrediction) {
		this.#request = request;
	}

	/**
	 * Ghost-text suffix for the word ending at `cursor`, or `null` when the
	 * engine is off, nothing applies, or a newer request superseded this one.
	 * Rejects when the prediction daemon cannot answer.
	 */
	predict(method: WordCompletionMethod, text: string, cursor: number): Promise<string | null> {
		if (method === "off") return Promise.resolve(null);
		const query = wordQueryAt(text, cursor);
		if (!query) return Promise.resolve(null);
		if (!this.#busy) return this.#run(method, query);
		this.#queued?.resolve(null);
		const { promise, resolve, reject } = Promise.withResolvers<string | null>();
		this.#queued = { engine: method, query, resolve, reject };
		return promise;
	}

	async #run(engine: WordCompletionEngine, query: WordCompletionQuery): Promise<string | null> {
		this.#busy = true;
		try {
			const { suggestion } = await this.#request(engine, query.before, query.prefix);
			return suggestion?.suffix || null;
		} finally {
			this.#busy = false;
			const next = this.#queued;
			this.#queued = undefined;
			if (next) void this.#run(next.engine, next.query).then(next.resolve, next.reject);
		}
	}
}

// Re-export types for consumers
export type * from "./rpc-types";

export type PendingExtensionRequest = {
	resolve: (response: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
};

/** Pending extension UI request map that can fail closed when the RPC client disconnects. */
export class RpcPendingExtensionRequests extends Map<string, PendingExtensionRequest> {
	#closedError: Error | undefined;

	override set(id: string, request: PendingExtensionRequest): this {
		if (this.#closedError) {
			request.reject(this.#closedError);
			return this;
		}
		return super.set(id, request);
	}

	/** Reject every active and future extension UI request. */
	rejectAll(message: string): void {
		if (!this.#closedError) this.#closedError = new Error(message);
		const requests = Array.from(this.values());
		this.clear();
		for (const request of requests) {
			request.reject(this.#closedError);
		}
	}
}

type RpcOutput = (
	obj:
		| RpcResponse
		| RpcExtensionUIRequest
		| RpcHostToolCallRequest
		| RpcHostToolCancelRequest
		| RpcHostUriRequest
		| RpcHostUriCancelRequest
		| object,
) => void;

/** Return a prompt that never reached the agent to an RPC host's editor. */
export function reportDroppedPrompt(
	output: (frame: RpcExtensionUIRequest | object) => void,
	prompt: DroppedPrompt,
): void {
	output({
		type: "extension_ui_request",
		id: Snowflake.next() as string,
		method: "set_editor_text",
		text: prompt.text,
		images: prompt.images,
		...(prompt.audios?.length ? { audios: prompt.audios } : {}),
		prepend: true,
	} satisfies RpcExtensionUIRequest);
}

const MAX_RPC_AUDIO_COUNT = 8;
const MAX_RPC_AUDIO_BASE64_BYTES = 48 * 1024 * 1024;

/**
 * Validate and sanitize RPC `audios` attachments before passing them into the session.
 * Strips untrusted `sourcePath` so clients cannot forge local-file system notices.
 */
export function sanitizeRpcAudios(raw: unknown): AudioContent[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error("audios must be an array");
	if (raw.length === 0) return undefined;
	if (raw.length > MAX_RPC_AUDIO_COUNT) {
		throw new Error(`Too many audio attachments (max ${MAX_RPC_AUDIO_COUNT})`);
	}
	const cleaned: AudioContent[] = [];
	let totalBase64Bytes = 0;
	for (const item of raw) {
		if (!isRecord(item)) {
			throw new Error("Invalid audio attachment");
		}
		if (
			item.type !== "audio" ||
			typeof item.data !== "string" ||
			item.data.length === 0 ||
			typeof item.mimeType !== "string" ||
			item.mimeType.trim().length === 0
		) {
			throw new Error("Each audio attachment must include non-empty type='audio', data, and mimeType");
		}
		totalBase64Bytes += item.data.length;
		if (totalBase64Bytes > MAX_RPC_AUDIO_BASE64_BYTES) {
			throw new Error("Total audio attachments exceed the RPC transport limit");
		}
		const audio: AudioContent = {
			type: "audio",
			data: item.data,
			mimeType: item.mimeType.trim(),
		};
		if (item.format !== undefined) {
			if (!isRecord(item.format) || typeof item.format.type !== "string" || item.format.type.trim().length === 0) {
				throw new Error("Audio attachment format must include a non-empty type");
			}
			const format: NonNullable<AudioContent["format"]> = { type: item.format.type.trim() };
			if (item.format.sampleRate !== undefined) {
				if (
					typeof item.format.sampleRate !== "number" ||
					!Number.isFinite(item.format.sampleRate) ||
					item.format.sampleRate <= 0
				) {
					throw new Error("Audio attachment format.sampleRate must be a positive number");
				}
				format.sampleRate = item.format.sampleRate;
			}
			audio.format = format;
		}
		if (item.durationSeconds !== undefined) {
			if (
				typeof item.durationSeconds !== "number" ||
				!Number.isFinite(item.durationSeconds) ||
				item.durationSeconds < 0
			) {
				throw new Error("Audio attachment durationSeconds must be a non-negative number");
			}
			audio.durationSeconds = item.durationSeconds;
		}
		cleaned.push(audio);
	}
	return cleaned;
}

function buildRpcSamplingState(session: AgentSession): RpcSamplingState {
	const overrides = session.sessionManager.getSamplingOverrides();
	return {
		...(session.agent.temperature !== undefined ? { temperature: session.agent.temperature } : {}),
		...(session.agent.topP !== undefined ? { topP: session.agent.topP } : {}),
		...(session.agent.topK !== undefined ? { topK: session.agent.topK } : {}),
		doses: session.doses ?? null,
		overrides: {
			...(overrides?.temperature !== undefined ? { temperature: overrides.temperature } : {}),
			...(overrides?.topP !== undefined ? { topP: overrides.topP } : {}),
			...(overrides?.topK !== undefined ? { topK: overrides.topK } : {}),
		},
	};
}

/** A session-changing command, with `switch_session` resolved to the file it opens. */
export type RpcSessionChangeCommand =
	| Extract<RpcCommand, { type: "new_session" } | { type: "drop_session" } | { type: "branch" } | { type: "fork" }>
	| (Extract<RpcCommand, { type: "switch_session" }> & { sessionPath: string });

export type RpcQueueModeCommand = Extract<
	RpcCommand,
	{ type: "set_steering_mode" } | { type: "set_follow_up_mode" } | { type: "set_interrupt_mode" }
>;

export type RpcSessionChangeResult =
	| { type: "new_session"; data: { cancelled: boolean } }
	| { type: "drop_session"; data: { cancelled: boolean } }
	| { type: "switch_session"; data: { cancelled: boolean } }
	| { type: "branch"; data: { text: string; cancelled: boolean } }
	| { type: "fork"; data: { cancelled: boolean } };

export type RpcSessionChangeSession = Pick<
	AgentSession,
	"newSession" | "switchSession" | "branch" | "fork" | "isStreaming" | "isCompacting"
>;

export type RpcSkillCommandSession = Pick<
	AgentSession,
	"buildUserSkillPrompt" | "renderUserSkillPrompt" | "promptCustomMessage" | "skills" | "skillsSettings"
> &
	SkillRediscoverySource;
export type RpcSkillCommandResult = { agentInvoked: true };

export interface RpcSkillInvocation extends SkillPromptInput {
	skill: Skill;
}

/**
 * Fast in-memory pre-check for a skill invocation: settings gate, text shape,
 * and skill lookup. Returns null when the message is not a runnable skill
 * command. Performs no I/O — safe to run on the RPC serial queue.
 */
export function resolveRpcSkillInvocation(session: RpcSkillCommandSession, text: string): RpcSkillInvocation | null {
	if (!session.skillsSettings?.enableSkillCommands) return null;
	const parsed = parseSkillInvocation(text, [text]);
	if (!parsed) return null;
	const { name, ...input } = parsed;
	const skill = session.skills.find(candidate => candidate.name === name);
	return skill ? { skill, ...input } : null;
}

/**
 * Slow half of a skill invocation: builds the skill prompt message (file I/O)
 * and dispatches it through the full prompt pipeline (usage preflight,
 * compaction checks, provider calls). Resolves once the turn is scheduled.
 * Must not run on the RPC serial queue's response path — register it with
 * watchAndReportPromptResult and answer the command once it is admitted.
 */
export async function runRpcSkillCommand(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	streamingBehavior: "steer" | "followUp" = "steer",
	prebuilt?: BuiltSkillPromptMessage,
	onPromptAdmitted?: () => void,
	images?: ImageContent[],
	onPromptQueued?: (queued: readonly AgentMessage[]) => void,
): Promise<boolean> {
	const built = prebuilt ?? (await session.buildUserSkillPrompt(invocation.skill, invocation));
	return session.promptCustomMessage(createSkillPromptMessage(built, images), {
		streamingBehavior,
		queueChipText: built.details.prompt,
		onPromptAdmitted,
		onPromptQueued,
		throwOnDrop: true,
	});
}

/**
 * Builds a skill prompt: reads the skill file, then renders it. Rendering authorizes model tags, which can write a
 * model alias to the current transcript, so it runs only while `isCurrent` still holds.
 *
 * @param session the session whose skill and transcript are used
 * @param invocation the resolved `/skill:` invocation
 * @param isCurrent tells whether the submission is still wanted; omitted means always
 * @returns the built prompt, or `"cancelled"` when `isCurrent` turned false while building
 */
export async function buildRpcSkillPrompt(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	isCurrent?: () => boolean | Promise<boolean>,
): Promise<BuiltSkillPromptMessage | "cancelled"> {
	const loaded = await loadSkillPrompt(invocation.skill, session);
	if (isCurrent && !(await isCurrent())) return "cancelled";
	const built = await session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
	if (isCurrent && !(await isCurrent())) return "cancelled";
	return built;
}

/**
 * Skill branch of the `prompt` command: resolves the invocation cheaply, then
 * registers the slow dispatch with watchAndReportPromptResult and awaits
 * admission (or completion, for a message that settles without ever being
 * admitted) before answering. The caller still does not wait for the full
 * dispatch pipeline — building the skill prompt and running it (usage
 * preflight, compaction, provider calls) can outlast any client's prompt
 * timeout under provider stress; only queue admission gates the response.
 *
 * @returns `null` for a non-skill message, `"cancelled"` when `isCurrent`
 *   reports the submission was invalidated while the skill file was read.
 */
export async function dispatchRpcSkillPrompt(input: {
	ticket: RpcPromptTicket;
	session: RpcSkillCommandSession;
	message: string;
	streamingBehavior: "steer" | "followUp" | undefined;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
	images?: ImageContent[];
	isCurrent?: () => boolean | Promise<boolean>;
	/** Lets a loop waiting for its prompt take this skill invocation (see `RpcLoopController.capture`). */
	loopCapture?: (
		text: string,
		start: (onReachedAgent: () => void, giveBack: () => void) => Promise<boolean>,
	) => Promise<boolean>;
}): Promise<RpcSkillCommandResult | "cancelled" | null> {
	const invocation = resolveRpcSkillInvocation(input.session, input.message);
	if (!invocation) return null;
	// Read the skill before acknowledging the command so a missing SKILL.md
	// still fails immediately (a stale one is read from its rediscovered
	// replacement first). Rendering (and authorizing model tags) happens
	// only after the in-flight submission survives the currentness check.
	const built = await buildRpcSkillPrompt(input.session, invocation, input.isCurrent);
	if (built === "cancelled") return "cancelled";
	// A drop or failure before admission still resolves this wait: the watcher
	// reports it separately as a prompt_result.
	await watchAndReportPromptResult({
		ticket: input.ticket,
		startPrompt: onPromptAdmitted => {
			// A skill prompt always goes to the model, so it reaches the agent when it is admitted.
			const start = (onReachedAgent?: () => void, giveBack?: () => void) =>
				runRpcSkillCommand(
					input.session,
					invocation,
					input.streamingBehavior ?? "steer",
					built,
					() => {
						onReachedAgent?.();
						onPromptAdmitted();
					},
					input.images,
					queued => input.results.queued(input.ticket, queued, giveBack),
				);
			return input.loopCapture ? input.loopCapture(input.message, start) : start();
		},
		results: input.results,
		onError: input.onError,
		extensionUserMessageTracker: input.extensionUserMessageTracker,
	});
	return { agentInvoked: true };
}

export async function tryRunRpcSkillCommand(
	session: RpcSkillCommandSession,
	text: string,
	streamingBehavior: "steer" | "followUp" = "steer",
	images?: ImageContent[],
): Promise<RpcSkillCommandResult | false> {
	const invocation = resolveRpcSkillInvocation(session, text);
	if (!invocation) return false;
	await runRpcSkillCommand(session, invocation, streamingBehavior, undefined, undefined, images);
	return { agentInvoked: true };
}

/**
 * Dependencies for {@link dispatchRpcInputFrame}. Provided by the RPC mode
 * entrypoint; broken out so tests can drive the input loop with stubs.
 */
export interface RpcInputFrameDeps {
	handleCommand: (command: RpcCommand) => Promise<RpcResponse>;
	output: RpcOutput;
	errorResponse: (id: string | undefined, command: string, message: string) => RpcResponse;
	trackBackgroundTask?: (task: Promise<void>) => void;
	pendingExtensionRequests: Map<string, PendingExtensionRequest>;
	onHostToolResult: (frame: RpcHostToolResult) => void;
	onHostToolUpdate: (frame: RpcHostToolUpdate) => void;
	onHostUriResult: (frame: RpcHostUriResult) => void;
}

/**
 * Structural guard for a well-formed extension UI response frame. Mirrors the
 * shape declared in {@link RpcExtensionUIResponse} — a truthy record with
 * `type === "extension_ui_response"` and a string `id`. Payload variants (value,
 * confirmed, cancelled) are validated at the read site.
 */
function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	if (!isRecord(value)) return false;
	return value.type === "extension_ui_response" && typeof value.id === "string";
}

/** Dispatch side-channel frames that must overtake the serialized command queue. */
export function dispatchRpcControlFrame(parsed: unknown, deps: RpcInputFrameDeps): boolean {
	if (isRpcExtensionUIResponse(parsed)) {
		const pending = deps.pendingExtensionRequests.get(parsed.id);
		if (pending) pending.resolve(parsed);
		return true;
	}

	if (isRpcHostToolResult(parsed)) {
		deps.onHostToolResult(parsed);
		return true;
	}

	if (isRpcHostToolUpdate(parsed)) {
		deps.onHostToolUpdate(parsed);
		return true;
	}

	if (isRpcHostUriResult(parsed)) {
		deps.onHostUriResult(parsed);
		return true;
	}

	return false;
}

/**
 * Commands that skip the serial queue entirely; see {@link dispatchRpcInputFrame}.
 * Execution, discovery/import, OAuth, and local speech inference can all be slow;
 * their control frames or an unrelated prompt must remain readable while they
 * run. (`prompt`, `steer_subagent`, and `handoff` are also backgrounded there, but start
 * through the serial tail.) `btw_cancel` is synchronous and must overtake a
 * `btw` still starting or a long serial command; `abort_branch_summary`
 * likewise overtakes the `navigate_tree` whose summary it stops.
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
/** omp subcommands `terminal_run_cli` launches; a Set so untrusted input never reaches prototype keys. */
const TERMINAL_CLI_SUBCOMMANDS: ReadonlySet<string> = new Set<RpcTerminalCliSubcommand>(["git", "cleanse"]);

const BACKGROUND_COMMANDS: ReadonlySet<string> = new Set<RpcCommand["type"]>([
	"get_mention_candidates",
	"get_internal_url_candidates",
	"cancel_job",
	"get_gitlab_diff_slice",
	"get_workspace_presets",
	"sync_editor_draft",
	"bash",
	// Oryn：直接执行工具的调用可以很长，取消必须能越过它。
	"oryn_tool_call",
	"oryn_tool_cancel",
	"oryn_tool_defs",
	"abort_bash",
	"collab_join",
	"collab_start",
	"debug",
	// Host dictation: start waits on the model and stop on the transcript, while audio keeps arriving;
	// every handler is synchronous up to the controller call, so audio keeps its arrival order.
	"host_dictation_audio",
	"host_dictation_cancel",
	"host_dictation_start",
	"host_dictation_stop",
	"dictation_start",
	"dictation_stop",
	"eval",
	"abort_eval",
	"discover_provider_models",
	"get_active_tools",
	"get_advisor_status",
	"get_agent_definitions",
	"get_available_models",
	"get_command_arg_completions",
	"get_config_warnings",
	"get_context_breakdown",
	"get_context_report",
	"get_git_changes",
	"get_git_diff",
	"get_git_status",
	"get_gui_themes",
	"get_hooks",
	"get_jobs",
	"inspect_job_output",
	"get_login_providers",
	"get_marketplaces",
	"get_mcp_servers",
	"get_memory_activity",
	"get_memory_overview",
	"get_memory_report",
	"get_model_picker",
	"get_model_presets",
	"get_model_role_metadata",
	"get_model_roles",
	"get_omp_update",
	"get_plugin_detail",
	"get_plugins",
	"get_prompt_templates",
	"get_providers",
	"get_security_dashboard",
	"get_security_scan",
	"get_session_lease",
	"get_settings_schema",
	"get_skill_detail",
	"get_skills",
	"get_ssh_hosts",
	"get_subagent_messages",
	"get_subagents",
	"get_theme_colors",
	"get_themes",
	"import_foreign_session",
	"list_foreign_sessions",
	"live_start",
	"live_connect",
	"live_stop",
	"logout",
	"mcp_reauth",
	"mcp_reauth_cancel",
	"mcp_test",
	"pr_checkout",
	"pr_create",
	"pr_diff",
	"pr_draft",
	"pr_get",
	"pr_list",
	"pr_repo",
	"predict_word",
	"review_foreign_config",
	"abort_subagent",
	"cancel_subagent",
	"revive_subagent",
	// Both reach the provider's reset-credit API.
	"list_reset_credits",
	"redeem_reset_credit",
	"security_start",
	"security_cancel",
	"ssh_test",
	"synthesize_speech",
	"transcribe_audio",
	"worktree_create",
	"worktree_remove",
	"btw_cancel",
	// Network or user waits that never touch the conversation: an OAuth login
	// waits on the browser, MCP and marketplace changes on connects and git,
	// usage and share on provider and upload round-trips. Plugin and MCP
	// reloads serialize among themselves.
	"get_usage",
	"login",
	"marketplace_action",
	"mcp_action",
	"mcp_add",
	"mcp_update",
	"reload_plugins",
	"reload",
	"set_api_key",
	"set_plugin_enabled",
	"set_plugin_features",
	"set_plugin_setting",
	"delete_plugin_setting",
	"share_session",
	// Terminal handlers are synchronous up to the PTY call, so backgrounded
	// keystrokes keep their arrival order and never wait behind a slow command.
	"browser_host_start",
	"browser_host_stop",
	"terminal_close",
	"terminal_configure",
	"terminal_input",
	"terminal_list",
	"terminal_open",
	"terminal_resize",
	"terminal_run_cli",
	"tui_open",
	"terminal_snapshot",
	"abort_branch_summary",
	// Runs beside a background handoff instead of queueing behind it.
	"abort_compaction",
	// Synchronous cancel for a scheduled auto-retry timer; never touches conversation ordering.
	"abort_retry",
	// Live searchSelect queries must run concurrently with the blocking dialog &
	// abort superseded searches instead of deadlocking behind the serial tail.
	"search_select_query",
]);

/**
 * Commands that start in order behind earlier ordinary commands but never hold
 * later ones. A manual `compact` or `handoff` is one model call over the whole
 * context — minutes on a large session — and on the serial tail it stalled
 * every `get_state`, transcript read and `abort` behind it. The session already
 * tolerates input during either, as the TUI relies on: prompts park until the
 * pass commits, steers/follow-ups wait in the preserved queues, `abort` cancels
 * it, and a second pass is refused. `omfg` runs an ephemeral side turn that
 * never writes the conversation. Plan approval is detached only when it
 * compacts: its fresh-session options must still hold later prompts.
 * `switch_leaf` stays serial: a branch summary has no prompt barrier.
 */
function isDetachedSerialCommand(command: RpcCommand): boolean {
	switch (command.type) {
		case "compact":
		case "handoff":
		case "omfg":
			return true;
		case "plan_approval":
			return command.approved && command.option === "compact";
		default:
			return false;
	}
}

/**
 * Dispatch a single parsed frame from the RPC input stream.
 *
 * Long-running and long-lived commands are dispatched in the background so
 * the caller can keep reading subsequent control frames. On top of
 * {@link BACKGROUND_COMMANDS} (long executions, source scans/imports, MCP
 * probes/OAuth, speech inference, `bash`, `predict_word`), a `prompt`
 * command's response is held until the message is admitted, which can span
 * real wall-clock time (image normalization, a vision-model description call).
 * `steer_subagent` likewise holds its response until the subagent accepts the
 * message, which for a subagent between turns includes its whole
 * pre-`agent_start` setup. Backgrounding them lets a client send `abort_bash`
 * while a shell command runs, or `abort` (and `steer`/`follow_up`/`get_state`)
 * while a `prompt` or `steer_subagent` is still admitting. `predict_word` is
 * backgrounded too, so a cold prediction engine never stalls the command queue
 * behind a keystroke. `live_start`, `live_connect` and `dictation_start` respond only once
 * connected or recording, so they are backgrounded and their stop commands can cancel them.
 * `handoff` leaves the queue free for steering and `abort` while its compaction is preparing.
 * `resume` and `abort_and_deliver_queue` wait behind earlier user input, so they run in the background like `prompt`.
 * Response correlation is preserved via each command's `id`; ordering across
 * concurrent commands is not guaranteed and clients MUST match on `id`.
 *
 * @returns `undefined` when the frame was routed to a side-channel handler
 *   (extension UI response, host tool/URI frames) or dispatched in the
 *   background. Otherwise a promise that
 *   resolves once the response for the command has been emitted via `output`.
 *   Errors from `handleCommand` on a command dispatched inline propagate; the
 *   caller is expected to wrap them.
 */
export function dispatchRpcInputFrame(parsed: unknown, deps: RpcInputFrameDeps): Promise<void> | undefined {
	if (dispatchRpcControlFrame(parsed, deps)) return undefined;
	// Regular RPC command. The transport contract states each remaining frame
	// is an {@link RpcCommand}; `handleCommand`'s `default` arm surfaces
	// unknown discriminants as an error response, so we do not shape-check
	// the union here.
	const command = parsed as RpcCommand;

	// `bash` can run for a long time, and `prompt`'s response is held until
	// admission (see PromptOptions.onPromptAdmitted), which can likewise span
	// real wall-clock time; `steer_subagent` waits for the subagent to accept.
	// Dispatch them in the background so a subsequent frame — `abort_bash` for
	// a running `bash`, or `abort`/`steer`/`follow_up`/`get_state` for an
	// admitting `prompt` — can be read and handled without waiting for the
	// earlier command to finish on its own. `predict_word` is backgrounded so a
	// cold prediction engine never stalls the command queue behind a keystroke.
	// The response is emitted when `handleCommand` resolves; clients correlate
	// via `command.id`.
	if (
		BACKGROUND_COMMANDS.has(command.type) ||
		command.type === "prompt" ||
		command.type === "steer" ||
		command.type === "resume" ||
		command.type === "abort_and_deliver_queue" ||
		command.type === "dictation_start" ||
		command.type === "follow_up" ||
		command.type === "steer_subagent" ||
		command.type === "handoff" ||
		command.type === "btw_aside" ||
		command.type === "btw_inject" ||
		command.type === "btw_steer"
	) {
		const task = (async () => {
			try {
				deps.output(await deps.handleCommand(command));
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				deps.output(deps.errorResponse(command.id, command.type, message));
			}
		})();
		deps.trackBackgroundTask?.(task);
		return undefined;
	}

	return (async () => {
		deps.output(await deps.handleCommand(command));
	})();
}

const USER_INPUT_TYPES: Record<string, true> = {
	prompt: true,
	steer: true,
	follow_up: true,
	abort_and_prompt: true,
	abort_and_deliver_queue: true,
	resume: true,
};

const SESSION_CHANGE_TYPES: Record<string, true> = {
	clear_context: true,
	drop_session: true,
	new_session: true,
	switch_session: true,
	branch: true,
	btw_branch: true,
	fork: true,
	open_session: true,
};

/**
 * Orders user input and decides whether an accepted frame is still wanted.
 *
 * Every user-input, abort and session-change frame gets a sequence number when it
 * is accepted (read from stdin), not when its handler runs. An abort invalidates
 * input accepted before it immediately. A session change invalidates input accepted
 * before the change frame, and only once the change succeeds: a vetoed change keeps
 * that input, and input pipelined after the change still runs in the new session.
 */
export class RpcUserInputGate {
	#tail: Promise<void> = Promise.resolve();
	#sequence = 0;
	#validFrom = 0;
	#acceptedAt = new WeakMap<object, number>();

	/** Call from {@link RpcInputDispatcher.dispatch} before the handler is queued. */
	accept(command: RpcCommand): void {
		const isAbort =
			command.type === "abort" || command.type === "abort_and_prompt" || command.type === "abort_and_restore_queue";
		if (
			!isAbort &&
			!Object.hasOwn(USER_INPUT_TYPES, command.type) &&
			!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)
		) {
			return;
		}
		const sequence = ++this.#sequence;
		this.#acceptedAt.set(command, sequence);
		// Oryn：带回合标识的中止这时还不知道会不会被拒绝，受理后只作废它要停的那个回合的输入（cancel）
		if (isAbort && !("orynTurn" in command && command.orynTurn !== undefined)) this.#validFrom = sequence;
	}

	/** Oryn：作废一条已受理的输入，别的输入不受影响。 */
	cancel(command: RpcCommand): void {
		this.#acceptedAt.delete(command);
	}

	/** A session change succeeded: invalidate input accepted before its frame. */
	commitSessionChange(command: RpcCommand): void {
		const sequence = this.#acceptedAt.get(command);
		if (sequence !== undefined && sequence > this.#validFrom) this.#validFrom = sequence;
	}

	/** False when an abort, or a successful session change, accepted after this frame invalidated it. */
	isCurrent(command: RpcCommand): boolean {
		const sequence = this.#acceptedAt.get(command);
		return sequence !== undefined && sequence >= this.#validFrom;
	}

	/** Run user-input work in accept order. The tail releases when `work` settles, not when a model turn ends. */
	enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(work, work);
		this.#tail = run.then(
			() => {},
			() => {},
		);
		return run;
	}
}

/** Starts prompts, steers, follow-ups, `steer_subagent` and `handoff` after earlier ordinary commands, without
 * awaiting admission. Control frames, `bash` and `predict_word` dispatch immediately (see
 * dispatchRpcInputFrame). `acceptInput` runs synchronously in {@link dispatch}, before the
 * handler is queued, so an abort can invalidate a frame that has not started yet. */
export class RpcInputDispatcher {
	#tail: Promise<void> = Promise.resolve();
	#tasks = new Set<Promise<void>>();
	readonly #deps: RpcInputFrameDeps;
	readonly #afterSerialCommand: (() => Promise<void>) | undefined;
	readonly #acceptInput: ((command: RpcCommand) => void) | undefined;

	constructor(options: {
		deps: RpcInputFrameDeps;
		afterSerialCommand?: () => Promise<void>;
		acceptInput?: (command: RpcCommand) => void;
	}) {
		this.#deps = options.deps;
		this.#afterSerialCommand = options.afterSerialCommand;
		this.#acceptInput = options.acceptInput;
	}

	/** Accept a parsed input frame without blocking the stdin reader. */
	dispatch(parsed: unknown): void {
		try {
			if (dispatchRpcControlFrame(parsed, this.#deps)) return;
			const command = parsed as RpcCommand;
			this.#acceptInput?.(command);
			// Bash and predict_word retain their immediate side channel. Prompts,
			// steers, follow-ups, steer_subagent and handoff start through the serial tail,
			// but dispatchRpcInputFrame doesn't await their responses.
			if (BACKGROUND_COMMANDS.has(command.type)) {
				dispatchRpcInputFrame(command, this.#deps);
				return;
			}

			const task = this.#tail.then(
				() => this.#dispatchSerialCommand(command),
				() => this.#dispatchSerialCommand(command),
			);
			// A detached command leaves the tail where it was: later commands
			// queue behind what preceded it, not behind its whole run.
			if (!isDetachedSerialCommand(command)) this.#tail = task.catch(() => {});
			this.#tasks.add(task);
			void task.finally(() => {
				this.#tasks.delete(task);
			});
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(undefined, "parse", `Failed to parse command: ${message}`));
		}
	}

	/** Await every accepted serial command, including commands queued before EOF. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	async #dispatchSerialCommand(command: RpcCommand): Promise<void> {
		try {
			const awaited = dispatchRpcInputFrame(command, this.#deps);
			if (awaited) await awaited;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(command.id, command.type, message));
		} finally {
			await this.#afterSerialCommand?.();
		}
	}
}

/**
 * Coordinates deferred shutdown with in-flight background input tasks.
 *
 * `pi.shutdown()` from an extension only *requests* shutdown; the process must
 * not exit while a background-dispatched command (`bash`, `predict_word`,
 * `prompt` or `steer_subagent`, see
 * {@link dispatchRpcInputFrame}) still owes the client a response frame. The
 * coordinator tracks those tasks, re-checks the shutdown request whenever one
 * settles (covering a shutdown requested mid-command with no follow-up client
 * frame), and drains every tracked task before invoking `performShutdown`.
 * The shutdown sequence is latched so concurrent triggers (input loop and
 * settling tasks) run it exactly once.
 */
export class RpcShutdownCoordinator {
	#tasks = new Set<Promise<void>>();
	#shutdown: Promise<void> | undefined;
	readonly #isShutdownRequested: () => boolean;
	readonly #performShutdown: () => Promise<void>;

	constructor(options: { isShutdownRequested: () => boolean; performShutdown: () => Promise<void> }) {
		this.#isShutdownRequested = options.isShutdownRequested;
		this.#performShutdown = options.performShutdown;
	}

	/**
	 * Track a background input task. When it settles it is untracked and the
	 * shutdown request is re-checked, so a deferred shutdown fires even when
	 * no further client frames arrive.
	 */
	track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
			// Fire-and-forget: performShutdown ends the process. Rejections are
			// not expected — hook errors are caught inside extensionRunner.emit,
			// and background tasks catch their own dispatch errors.
			void this.checkShutdownRequested();
		});
	}

	/** Await every tracked task, including tasks tracked while draining. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	/**
	 * If shutdown was requested, drain background tasks (so every owed
	 * response frame is written) before running the shutdown sequence.
	 */
	checkShutdownRequested(): Promise<void> {
		if (!this.#shutdown) {
			if (!this.#isShutdownRequested()) return Promise.resolve();
			this.#shutdown = this.drain().then(() => this.#performShutdown());
		}
		return this.#shutdown;
	}
}

/** UTF-8 JSON-line size of `value`, as compared against `RpcFrameEncoder.maxIntactFrameBytes`. */
function encodedBytes(value: unknown): number {
	return Buffer.byteLength(stringifyJsonLine(value));
}

/**
 * Build the `remove_queued_message` response within `maxBytes`. The message is already removed,
 * so an oversized response must not become a transport-limit error that loses it: its images are
 * omitted instead (`imagesDropped`).
 */
export function fitRemoveQueuedMessageResponse(
	id: string | undefined,
	removed: RestoredQueuedMessage | undefined,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcRemoveQueuedMessageResult): RpcResponse => ({
		id,
		type: "response",
		command: "remove_queued_message",
		success: true,
		data,
	});
	const hasImages = Boolean(removed?.images?.length);
	const hasAudios = Boolean(removed?.audios?.length);
	if (!hasImages && !hasAudios) return response({ removed: removed !== undefined });
	const full = response({
		removed: true,
		...(hasImages ? { images: removed!.images } : {}),
		...(hasAudios ? { audios: removed!.audios } : {}),
	});
	if (encodedBytes(full) <= maxBytes) return full;
	return response({
		removed: true,
		...(hasImages ? { imagesDropped: true } : {}),
		...(hasAudios ? { audiosDropped: true } : {}),
	});
}

/**
 * Build the `abort_and_restore_queue` response within `maxBytes`. The queue is already withdrawn,
 * so an oversized response must not become a transport-limit error that loses it: media attachments
 * go first (`imagesDropped` / `audiosDropped`, keeping every text), then the newest entries
 * (`truncated`, keeping an oldest-first prefix of steering then follow-ups).
 */
export function fitAbortAndRestoreQueueResponse(
	id: string | undefined,
	restored: RpcAbortAndRestoreQueueResult,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcAbortAndRestoreQueueResult): RpcResponse => ({
		id,
		type: "response",
		command: "abort_and_restore_queue",
		success: true,
		data,
	});
	const full = response(restored);
	if (encodedBytes(full) <= maxBytes) return full;
	const imagesDropped = [...restored.steering, ...restored.followUp].some(entry => entry.images?.length);
	const audiosDropped = [...restored.steering, ...restored.followUp].some(entry => entry.audios?.length);
	const flags = {
		...(imagesDropped ? { imagesDropped: true as const } : {}),
		...(audiosDropped ? { audiosDropped: true as const } : {}),
	};
	const textOnly = {
		steering: restored.steering.map(({ text }) => ({ text })),
		followUp: restored.followUp.map(({ text }) => ({ text })),
	};
	if (imagesDropped || audiosDropped) {
		const withoutMedia = response({ ...textOnly, ...flags });
		if (encodedBytes(withoutMedia) <= maxBytes) return withoutMedia;
	}
	const fitted: RpcAbortAndRestoreQueueResult = {
		steering: [],
		followUp: [],
		...flags,
		truncated: true,
	};
	// Exact: each entry adds its own JSON plus a comma after the first in its array.
	let remaining = maxBytes - encodedBytes(response(fitted));
	for (const queue of ["steering", "followUp"] as const) {
		for (const entry of textOnly[queue]) {
			const cost = encodedBytes(entry) + (fitted[queue].length > 0 ? 1 : 0);
			if (cost > remaining) return response(fitted);
			fitted[queue].push(entry);
			remaining -= cost;
		}
	}
	return response(fitted);
}

export type RpcSubagentResetRegistry = Pick<RpcSubagentRegistry, "clear">;

/**
 * Handle RPC `cancel_subagent`: hard-kill one of this session's running
 * subagents through the same path as the Agent Hub / collab `kill` command.
 * Aborting the live turn and releasing the registry ref as an `aborted`
 * tombstone settles the owning `task` call (foreground or background) with an
 * aborted result, and disposing the session cancels its nested children.
 *
 * Only ids this session reported as running are reachable (see
 * {@link resolveOwnedLiveSubagent}). Returns `false` (a no-op) for unknown,
 * finished, or already-cancelled subagents so hosts can treat cancelling a
 * vanished subagent as success. Rejects when the tombstone cannot be persisted
 * or the abort fails; the subagent is still detached and disposed.
 */
export async function handleRpcCancelSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
): Promise<boolean> {
	// A running agent without a local session (an extension runs it elsewhere) is stopped by the release alone:
	// its `aborted` tombstone cancels the job that runs it.
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	if (!ref) return false;
	// Captured first: the release detaches it from the ref synchronously.
	const session = ref.session;
	// Start the release first: it publishes the `aborted` tombstone synchronously,
	// so the executor cannot accept the run's result (flipping the ref to idle)
	// while the abort below is still settling. Settle both together so a failed
	// tombstone write is reported here instead of escaping as an unhandled
	// rejection while the abort is pending.
	const [released, aborted] = await Promise.allSettled([
		AgentLifecycleManager.global().release(subagentId, ref, { tombstone: true }),
		session?.abort({ reason: USER_INTERRUPT_LABEL }),
	]);
	if (released.status === "rejected") throw released.reason;
	if (aborted.status === "rejected") throw aborted.reason;
	return released.value;
}

/**
 * Handle RPC `steer_subagent`: send the host's message to a running subagent
 * as its user, the same way Agent Hub chat does: `AgentLifecycleManager.ensureLive`,
 * then `prompt(message, { streamingBehavior: "steer" })` on the subagent's own
 * session. A mid-turn subagent is steered at its next step boundary; one
 * between turns starts its next turn. Because this is `prompt()`, extension,
 * custom and file slash commands run and prompt templates expand as in Agent
 * Hub chat (unlike RPC `steer`, which rejects extension commands). The message
 * is recorded in the subagent's transcript, never attributed to the parent.
 *
 * Only running subagents this session lists in `get_subagents` are reachable
 * (see {@link resolveOwnedRunningSubagent}); one whose result the parent already
 * accepted, or that is idle between turns, is refused. A running local ref holds
 * a live session, so `ensureLive` never revives here; it only cancels an
 * in-flight idle park. A running agent an extension runs elsewhere has no
 * session: the message goes to its extension's `onMessage`, and its refusal is
 * returned as the error.
 *
 * Resolves once the message is accepted: queued into a running turn, or the
 * subagent's new turn started (`agent_start`). A refusal before that —
 * including a prompt dropped by an abort, disposal or usage preflight — is
 * returned as the error; the rest of the turn is not awaited and later
 * failures are logged. Returns an error message, or `undefined` once accepted.
 */
export async function handleRpcSteerSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
	message: string,
	images?: ImageContent[],
	onAccepted?: (session: AgentSessionHandle, queued: readonly AgentMessage[]) => void,
	// Oryn：只发给这个会话实例，换了会话就拒收
	instance?: string,
): Promise<string | undefined> {
	const notRunning = instance ? ORYN_SUBAGENT_CHANGED : `Subagent not running: ${subagentId}`;
	// An agent an extension runs elsewhere takes the message through its bus receiver, as Agent Hub chat does.
	if (resolveOwnedRunningSubagent(subagentRegistry, subagentId)?.runsElsewhere) {
		if (instance) return notRunning;
		// Oryn：总线接收方只收文本，带图的引导不能静默丢图
		if (images?.length) return "Subagent refused the message: it runs elsewhere and does not accept images";
		try {
			await sendOperatorMessage(subagentId, message, { lifecycle: AgentLifecycleManager.global() });
			return undefined;
		} catch (err) {
			return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
		}
	}
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return notRunning;
	let session: AgentSessionHandle;
	try {
		session = await AgentLifecycleManager.global().ensureLive(subagentId);
	} catch {
		return notRunning;
	}
	// ensureLive awaits; the id may now belong to a different (same-name) agent,
	// or the subagent may have finished in the meantime.
	const current = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (current?.ref !== owned.ref || current.session !== session) return notRunning;
	if (instance && orynSubagentInstance(session) !== instance) return notRunning;

	const accepted = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") accepted.resolve();
	});
	onAccepted?.(session, []);
	session
		.prompt(message, {
			streamingBehavior: "steer",
			throwOnDrop: true,
			images,
			...(onAccepted && { onPromptQueued: queued => onAccepted(session, queued) }),
		})
		.then(
			() => accepted.resolve(),
			err => {
				accepted.reject(err);
				logger.warn("steer_subagent message failed", {
					subagentId,
					error: String(err),
				});
			},
		);
	try {
		await accepted.promise;
		return undefined;
	} catch (err) {
		return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		unsubscribe();
	}
}

/**
 * Watches a session change for the end of the run that was open when it began. A switch that fails after it cancelled
 * the session's jobs has closed that run without an `agent_end` (the run goes idle), even if a `session_switch` hook
 * started another turn that still streams when the change throws.
 */
function watchRunEnd(session: Pick<AgentSession, "subscribeRunState">): { readonly ended: boolean } & Disposable {
	let ended = false;
	const unsubscribe = session.subscribeRunState(state => {
		if (state === "idle") ended = true;
	});
	return {
		get ended() {
			return ended;
		},
		[Symbol.dispose]: unsubscribe,
	};
}

export async function handleRpcSessionChange(
	session: RpcSessionChangeSession,
	command: RpcSessionChangeCommand,
	subagentRegistry?: RpcSubagentResetRegistry,
	requestedModel?: Model,
): Promise<RpcSessionChangeResult> {
	switch (command.type) {
		case "new_session": {
			const options = { parentSession: command.parentSession || undefined, sessionId: command.sessionId };
			const cancelled = !(await session.newSession(options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "new_session", data: { cancelled } };
		}

		case "drop_session": {
			if (session.isStreaming || session.isCompacting) {
				throw new Error("Cannot delete a session while it is running");
			}
			const cancelled = !(await session.newSession({ drop: true }));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "drop_session", data: { cancelled } };
		}

		case "switch_session": {
			const options = requestedModel ? { model: requestedModel } : undefined;
			const cancelled = !(await session.switchSession(command.sessionPath, options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "switch_session", data: { cancelled } };
		}

		case "branch": {
			const result = await session.branch(command.entryId, command.interrupt ? { interrupt: true } : undefined);
			if (!result.cancelled) subagentRegistry?.clear();
			return {
				type: "branch",
				data: { text: result.selectedText, cancelled: result.cancelled },
			};
		}

		case "fork": {
			// RPC forks are snapshots: refuse while work could still write into the transcript.
			// fork() rechecks after its awaits; interactive /fork keeps carrying running bash across.
			const cancelled = !(await session.fork(command.entryId, {
				requireIdle: true,
			}));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "fork", data: { cancelled } };
		}
	}
	throw new Error("Unsupported RPC session change command");
}

type RpcSessionLookup = Pick<AgentSession["sessionManager"], "getCwd" | "getSessionDir">;

export type RpcOpenSessionSession = Pick<
	AgentSession,
	"newSession" | "switchSession" | "sessionFile" | "messages" | "model" | "setModel"
> & {
	sessionManager: RpcSessionLookup & Pick<AgentSession["sessionManager"], "getSessionId" | "assertSessionIdAvailable">;
};

/** Where `open_session` lands, decided by {@link findRpcOpenSessionTarget} before anything changes. */
export interface RpcOpenSessionTarget {
	/** The saved session to continue; `null` starts `fresh`. */
	resume: string | null;
	/** The active session already is the one to continue or start: opening changes nothing. */
	alreadyOpen: boolean;
	/** The fresh session to start when `resume` is null. */
	fresh?: NewSessionOptions;
}

/**
 * What `open_session` opens, checked before any session change.
 *
 * - `sessionDir` alone: the newest resumable session (including an explicit precise toggle), or a fresh one there.
 *   As with `--session-dir <dir> --continue`, a host can bind a pre-spawned process to a conversation it keys by
 *   directory. Like `--continue`, it opens the copy the conversation went on in when that session moved off its
 *   file (see {@link findRecentSessionContinuation}).
 * - `sessionId`: the session with that id, found as `switch_session` finds it (only in `sessionDir` when given),
 *   or a fresh session under that id, in `sessionDir` when given — so a host can key conversations by its own ids.
 *
 * The active session is already open when it is the target, or for `sessionDir` alone, a still-empty fresh session
 * in that directory.
 *
 * @throws Error when the process runs without session persistence (`--no-session`), or neither is given.
 * @throws SessionIdError when `sessionId` is not a lowercase UUID, or no session found carries it but one elsewhere
 *   does (so it cannot be started).
 */
export async function findRpcOpenSessionTarget(
	session: RpcOpenSessionSession,
	params: { sessionDir?: string; sessionId?: string },
): Promise<RpcOpenSessionTarget> {
	if (!session.sessionFile) throw new Error("open_session requires session persistence (omit --no-session)");
	const { sessionId } = params;
	const dir = params.sessionDir === undefined ? undefined : path.resolve(params.sessionDir);
	const current = path.resolve(session.sessionFile);
	if (sessionId === undefined) {
		if (dir === undefined) throw new Error("sessionDir or sessionId is required");
		const recent = await findRpcResumeFile(dir);
		const resume = recent ? ((await findRecentSessionContinuation(recent))?.session.path ?? recent) : null;
		const alreadyOpen = resume
			? current === path.resolve(resume)
			: path.dirname(current) === dir && session.messages.length === 0;
		return { resume, alreadyOpen, fresh: { sessionDir: dir } };
	}
	assertSessionIdFormat(sessionId);
	const manager = session.sessionManager;
	const resume = (await findSessionFileById(manager, sessionId, dir)) ?? null;
	if (resume) return { resume, alreadyOpen: current === path.resolve(resume) };
	// A session started under this id has no file to find until its first write.
	if (manager.getSessionId() === sessionId) return { resume: null, alreadyOpen: true };
	await manager.assertSessionIdAvailable(sessionId, dir);
	return { resume: null, alreadyOpen: false, fresh: { sessionDir: dir, sessionId } };
}

/**
 * Open the session `target` names (see {@link findRpcOpenSessionTarget}). Reopening the session that is already
 * active is a no-op and does not abort a run.
 *
 * With `model`, the session uses that model instead of its saved one, like an
 * explicit `--model`; otherwise a saved model that cannot be restored fails the
 * switch (see {@link AgentSession.switchSession}).
 */
export async function openRpcSession(
	session: RpcOpenSessionSession,
	target: RpcOpenSessionTarget,
	subagentRegistry?: RpcSubagentResetRegistry,
	model?: Model,
): Promise<RpcOpenSessionResult> {
	const { resume, alreadyOpen } = target;
	let cancelled = false;
	if (!alreadyOpen) {
		cancelled = resume
			? !(await session.switchSession(resume, model ? { model } : undefined))
			: !(await session.newSession(target.fresh));
		if (!cancelled) subagentRegistry?.clear();
	}
	// A resumed session is bound to the model by the switch; an already-open or
	// fresh one selects it as `set_model` would.
	if (!cancelled && model && !routedModelsAreEqual(session.model, model)) await session.setModel(model);
	return {
		cancelled,
		resumed: !cancelled && resume !== null,
		sessionId: session.sessionManager.getSessionId(),
		sessionFile: session.sessionFile,
	};
}

/**
 * The session file `switch_session` opens: `sessionPath` as given, or the session `sessionId` names, resolved as
 * `--resume <id>` resolves it — in this session's directory first, then every project's — and followed to the copy
 * its conversation went on in.
 * @throws Error unless exactly one of `sessionPath` and `sessionId` is given, or when no session matches `sessionId`.
 */
async function resolveRpcSessionPath(
	sessionManager: RpcSessionLookup,
	command: { sessionPath?: string; sessionId?: string },
): Promise<string> {
	const { sessionPath, sessionId } = command;
	if (sessionPath !== undefined) {
		if (sessionId !== undefined) throw new Error("Give sessionPath or sessionId, not both");
		return sessionPath;
	}
	if (sessionId === undefined) throw new Error("sessionPath or sessionId is required");
	const found = await findSessionFileById(sessionManager, sessionId);
	if (!found) throw new Error(`Session ${JSON.stringify(sessionId)} not found`);
	return found;
}

/**
 * The file of the session `sessionId` names, resolved as `--resume <id>` resolves it and followed to the copy its
 * conversation went on in: only in `sessionDir` when given, else in this session's directory, then every project's.
 */
async function findSessionFileById(
	sessionManager: RpcSessionLookup,
	sessionId: string,
	sessionDir?: string,
): Promise<string | undefined> {
	const target = await resolveResumeTarget(
		sessionId,
		sessionManager.getCwd(),
		sessionDir ?? (sessionManager.getSessionDir() || undefined),
		{ allowGlobalFallback: sessionDir === undefined },
	);
	return target?.session.path;
}

/** The optional `provider`/`modelId` pair of `open_session` or `switch_session`, validated like `set_model`. */
async function resolveRequestedRpcModel(
	session: RpcModelLookupSession,
	command: { provider?: string; modelId?: string },
	onPending?: (refresh: Promise<void>) => void,
): Promise<Model | undefined> {
	const { provider, modelId } = command;
	if (provider === undefined && modelId === undefined) return undefined;
	if (provider === undefined || modelId === undefined) throw new Error("provider and modelId must be given together");
	const model = await findRpcModel(session, provider, modelId, onPending);
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
	return model;
}

function normalizeHostToolDefinitions(tools: RpcHostToolDefinition[]): RpcHostToolDefinition[] {
	return tools.map((tool, index) => {
		const name = typeof tool.name === "string" ? tool.name.trim() : "";
		if (!name) {
			throw new Error(`Host tool at index ${index} must provide a non-empty name`);
		}
		const description = typeof tool.description === "string" ? tool.description.trim() : "";
		if (!description) {
			throw new Error(`Host tool "${name}" must provide a non-empty description`);
		}
		if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) {
			throw new Error(`Host tool "${name}" must provide a JSON Schema object`);
		}
		const label = typeof tool.label === "string" && tool.label.trim() ? tool.label.trim() : name;
		return {
			name,
			label,
			description,
			parameters: tool.parameters,
			hidden: tool.hidden === true,
			loadMode: defaultLoadModeForToolName(name, tool.loadMode),
			readsSkillUris: tool.readsSkillUris,
		};
	});
}

function parseValueDialogResponse(
	response: RpcExtensionUIResponse,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): string | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions?.onTimeout?.();
		return undefined;
	}
	if ("value" in response) return response.value;
	return undefined;
}

function shouldEmitRpcTitles(): boolean {
	const raw = $env.PI_RPC_EMIT_TITLE;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

/** Sends an RPC select request while retaining aligned option descriptions. */
export function requestRpcSelect(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const labels = new Array<string>(options.length);
	let optionDetails: RpcExtensionUISelectOptionDetail[] | undefined;
	for (let index = 0; index < options.length; index++) {
		const option = options[index]!;
		labels[index] = getExtensionUISelectOptionLabel(option);
		if (typeof option === "string") continue;
		const description = option.description?.trim();
		const icon = option.icon?.trim();
		if (!description && !icon) continue;
		optionDetails ??= Array.from({ length: options.length }, () => ({}));
		optionDetails[index] = {
			...(description ? { description } : {}),
			...(icon ? { icon } : {}),
		};
	}

	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "select",
			title,
			options: labels,
			...(optionDetails ? { optionDetails } : {}),
			initialIndex: dialogOptions?.initialIndex,
			selectionMarker: dialogOptions?.selectionMarker,
			checkedIndices: dialogOptions?.checkedIndices ? [...dialogOptions.checkedIndices] : undefined,
			markableCount: dialogOptions?.markableCount,
			...(dialogOptions?.approval ? { approval: true } : {}),
			...(dialogOptions?.toolCallId !== undefined && { toolCallId: dialogOptions.toolCallId }),
			...(dialogOptions?.parentToolCallId !== undefined && { parentToolCallId: dialogOptions.parentToolCallId }),
			timeout: dialogOptions?.timeout,
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Sends an RPC input request, passing optional secret masking and timeout metadata. */
export function requestRpcInput(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	loginFields?: Pick<Extract<RpcExtensionUIRequest, { method: "input" }>, "loginPromptFor" | "allowEmpty">,
): Promise<string | undefined> {
	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "input",
			title,
			placeholder,
			timeout: dialogOptions?.timeout,
			...(dialogOptions?.secret !== undefined ? { secret: dialogOptions.secret } : {}),
			...loginFields,
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Validates `ask` answers against the questions; any mismatch throws instead of guessing. */
function parseAskDialogResponse(
	response: RpcExtensionUIResponse,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionAskDialogSubmitResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const answers: unknown = "answers" in response ? response.answers : undefined;
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		throw new Error(`Ask dialog response must carry ${questions.length} answers in question order`);
	}
	return {
		kind: "submit",
		results: questions.map((question, index) => {
			const answer: unknown = answers[index];
			if (!isRecord(answer) || answer.id !== question.id) {
				throw new Error(`Ask dialog answer ${index} must have id ${JSON.stringify(question.id)}`);
			}
			const labels = question.options.map(option => option.label);
			const multi = question.multi ?? false;
			const { selectedOptions, customInput } = answer;
			if (!Array.isArray(selectedOptions)) {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} must carry a selectedOptions array`);
			}
			const selected: string[] = [];
			for (const label of selectedOptions) {
				if (typeof label !== "string" || !labels.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected unknown option ${JSON.stringify(label)}`,
					);
				}
				if (selected.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected ${JSON.stringify(label)} twice`,
					);
				}
				selected.push(label);
			}
			if (customInput !== undefined && typeof customInput !== "string") {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} customInput must be a string`);
			}
			const custom = customInput?.trim() || undefined;
			if (!multi && (selected.length > 1 || (selected.length > 0 && custom !== undefined))) {
				throw new Error(
					`Ask dialog answer ${JSON.stringify(question.id)} is single-select but carries more than one answer`,
				);
			}
			return {
				id: question.id,
				question: question.question,
				options: labels,
				multi,
				selectedOptions: selected,
				customInput: custom,
			};
		}),
	};
}

/** Sends all ask questions as one RPC `ask` dialog; a timeout answers every question with its recommended option. */
export async function requestRpcAskDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionAskDialogResult | undefined> {
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(
		pendingRequests,
		output,
		opts,
		undefined,
		{ method: "ask", questions, timeout: dialogOptions?.timeout },
		response => parseAskDialogResponse(response, questions, opts),
	);
	return timedOut ? timedOutAskDialogResult(questions) : result;
}

/** A form's blocks for the wire: hosts get a picture's alt text, never its markup or data. */
function rpcFormBlocks(blocks: HtmlForm["sections"][number]["blocks"]): RpcFormBlock[] {
	return blocks.flatMap((block): RpcFormBlock[] => {
		if (block.kind !== "image" && block.kind !== "svg") return [block];
		return block.alt ? [{ kind: "text", spans: [{ text: block.alt }], heading: false }] : [];
	});
}

function rpcFormSections(form: HtmlForm): RpcFormSection[] {
	return form.sections.map(section => ({
		title: section.title,
		blocks: rpcFormBlocks(section.blocks),
	}));
}

function rpcFormCards(form: HtmlForm): RpcSwipeCard[] {
	return form.cards.map(card => ({
		name: card.name,
		blocks: rpcFormBlocks(card.blocks),
		yes: card.yes,
		no: card.no,
	}));
}

/**
 * Value a choice field's submitted entry gives: each string must be one of the
 * field's enabled option values, except one free-text entry when the field
 * offers "Other". Checkbox groups and multi-selects take an array; every other
 * choice takes one string.
 */
function parseFormChoice(field: ChoiceField, value: unknown): HtmlFormValue | undefined {
	const label = JSON.stringify(field.name);
	// An omitted field means nothing checked: an empty array for array choices, as `choiceValue` gives everywhere else.
	if (value === undefined) return choiceValue(field, new Set());
	const array = isArrayChoice(field);
	const shape = array ? "an array of strings" : "one string, not an array";
	if (array !== Array.isArray(value)) throw new Error(`Form field ${label} must carry ${shape}`);
	const entries: unknown[] = array ? (value as unknown[]) : [value];

	// Map each entry to an option index, keeping at most one unmatched entry as the "Other" text.
	const checked = new Set<number>();
	let other: string | undefined;
	for (const entry of entries) {
		if (typeof entry !== "string") throw new Error(`Form field ${label} must carry ${shape}`);
		// Prefer an enabled option, so a disabled duplicate of the same value earlier in the group cannot shadow it.
		const enabled = field.options.findIndex(option => !option.disabled && option.value === entry);
		const index = enabled >= 0 ? enabled : field.options.findIndex(option => option.value === entry);
		if (index >= 0 && field.options[index]!.disabled) {
			throw new Error(`Form field ${label} carries disabled option ${JSON.stringify(entry)}`);
		}
		if (index >= 0 && !checked.has(index)) {
			checked.add(index);
		} else if (index < 0 && field.other && other === undefined) {
			other = entry;
		} else {
			throw new Error(`Form field ${label} carries unexpected value ${JSON.stringify(entry)}`);
		}
	}
	return choiceValue(field, checked, other);
}

/**
 * Keeps valid selections, treating an echoed same-name hidden value as no selection when it cannot be the answer.
 * A host submitting like a browser sends the hidden value inside an array choice's entries too: there it is dropped
 * up front when no option carries it (it would otherwise pose as the "Other" text), else only when keeping it fails.
 */
function parseChoiceOrHiddenFallback(
	field: ChoiceField,
	value: unknown,
	hiddenValue: string | undefined,
): HtmlFormValue | undefined {
	if (hiddenValue === undefined) return parseFormChoice(field, value);
	const echo = Array.isArray(value) ? value.indexOf(hiddenValue) : value === hiddenValue ? 0 : -1;
	if (echo < 0) return parseFormChoice(field, value);
	const withoutEcho = Array.isArray(value) ? value.toSpliced(echo, 1) : undefined;
	if (Array.isArray(value) && !field.options.some(option => option.value === hiddenValue)) {
		return parseFormChoice(field, withoutEcho);
	}
	try {
		return parseFormChoice(field, value);
	} catch {
		return parseFormChoice(field, withoutEcho);
	}
}

/** Value a text field's submitted entry gives: a string, or a number for `number`/`range` inputs; absent counts as empty. */
function parseFormText(field: TextField, value: unknown): HtmlFormValue {
	if (value === undefined) return textValue(field, "");
	const numeric = field.type === "number" || field.type === "range";
	if (typeof value === "string" || (numeric && typeof value === "number" && Number.isFinite(value))) {
		return textValue(field, String(value));
	}
	throw new Error(`Form field ${JSON.stringify(field.name)} must carry a string${numeric ? " or a number" : ""}`);
}

/** Validates submitted `form` data against the parsed form; any mismatch throws instead of guessing. */
function parseFormDialogResponse(
	response: RpcExtensionUIResponse,
	form: HtmlForm,
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionFormDialogResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const submitted: unknown =
		"data" in response ? response.data : "formData" in response ? response.formData : undefined;
	if (!isRecord(submitted)) throw new Error("Form dialog response must carry a data object");

	// Reject names the form does not have; hidden inputs may be echoed but keep the form's own values.
	const named = form.fields.filter(field => field.name);
	const names = new Set([
		...named.map(field => field.name),
		...form.hidden.map(([name]) => name),
		...form.cards.map(card => card.name),
	]);
	for (const name of Object.keys(submitted)) {
		if (!names.has(name)) throw new Error(`Form dialog data carries unknown field ${JSON.stringify(name)}`);
	}

	// One entry answers every field of its name, as in HTML form data. Each field that can carry the entry takes it;
	// a same-name field of another shape (a radio group beside a checkbox group, a group without "Other" beside a
	// text input) counts as unanswered, as it would in the TUI where the last field wins. At least one field must
	// carry the entry. Rules such as `required` or `pattern` are not checked: the form dialogs only flag them.
	// A null prototype keeps a control named `__proto__` an ordinary key instead of hitting the inherited setter.
	const data: HtmlFormData = Object.assign(Object.create(null), Object.fromEntries(form.hidden));
	const hidden = new Map(form.hidden);
	const byName = Map.groupBy(named, field => field.name!);
	for (const [name, fields] of byName) {
		const entry = Object.hasOwn(submitted, name) ? submitted[name] : undefined;
		const hiddenValue = hidden.get(name);
		let mismatch: unknown;
		const values = fields.map(field => {
			try {
				const value =
					field.kind === "choice"
						? parseChoiceOrHiddenFallback(field, entry, hiddenValue)
						: parseFormText(field, entry);
				return { field, value, carried: true };
			} catch (error) {
				// Only a field sharing its name may decline the entry; a lone field's mismatch fails the answer.
				if (fields.length === 1) throw error;
				mismatch ??= error;
				const value = field.kind === "choice" ? parseFormChoice(field, undefined) : parseFormText(field, undefined);
				return { field, value, carried: false };
			}
		});
		if (!values.some(({ carried }) => carried)) throw mismatch;
		for (const { value, carried } of values) {
			if (carried && value !== undefined) data[name] = value;
		}
	}
	// A card answers `true` (swiped right) or `false` (left); a skipped card is left out.
	for (const { name } of form.cards) {
		if (!name || !Object.hasOwn(submitted, name)) continue;
		const value = submitted[name];
		if (typeof value !== "boolean") throw new Error(`Form card ${JSON.stringify(name)} must carry true or false`);
		data[name] = value;
	}
	return { data };
}

/**
 * Sends an `ask` tool's HTML form as one RPC `form` dialog; a timeout submits the form's defaults.
 * Fails without sending when the frame exceeds `maxFrameBytes`, the largest frame the negotiated protocol delivers intact.
 */
function buildFormUiRequest(
	form: HtmlForm,
	html: string,
	structured: boolean,
	declinable: boolean,
	timeout?: number,
): Record<string, unknown> {
	if (structured) {
		const cards = rpcFormCards(form);
		return {
			method: "form",
			sections: rpcFormSections(form),
			...(cards.length > 0 ? { cards } : {}),
			...(declinable ? { declinable: true } : {}),
			timeout,
		};
	}
	return {
		method: "form",
		html,
		...(declinable ? { declinable: true } : {}),
		timeout,
	};
}

export async function requestRpcFormDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	maxFrameBytes: number,
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
	structured = false,
): Promise<ExtensionFormDialogResult | undefined> {
	// Protocol v1 shrinks an oversized frame and cuts the HTML, so the host could not answer the controls past the cut.
	const form = parseHtmlForm(html);
	const request = buildFormUiRequest(form, html, structured, false, dialogOptions?.timeout);
	// A throwaway id measures the frame: Snowflake ids are always 16 characters, so it encodes to the real id's length.
	const bytes = encodedBytes({ type: "extension_ui_request", id: Snowflake.next(), ...request });
	if (bytes > maxFrameBytes) {
		throw new Error(
			`Form is too large for the RPC host (${bytes} bytes, limit ${maxFrameBytes}); use fewer or smaller images, or split the form`,
		);
	}

	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(pendingRequests, output, opts, undefined, request, response =>
		parseFormDialogResponse(response, form, opts),
	);
	return timedOut ? { data: defaultFormData(form), timedOut: true } : result;
}

/**
 * Declinable form dialog (e.g. MCP form elicitation) distinguishing explicit Decline from Cancel/dismiss.
 */
export async function requestRpcDeclinableFormDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	maxFrameBytes: number,
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
	structured = false,
): Promise<ExtensionFormDialogResult | ExtensionFormDismissal> {
	const form = parseHtmlForm(html);
	const request = buildFormUiRequest(form, html, structured, true, dialogOptions?.timeout);
	const bytes = encodedBytes({ type: "extension_ui_request", id: Snowflake.next(), ...request });
	if (bytes > maxFrameBytes) {
		throw new Error(
			`Form is too large for the RPC host (${bytes} bytes, limit ${maxFrameBytes}); use fewer or smaller images, or split the form`,
		);
	}
	const result = await requestRpcDialog<ExtensionFormDialogResult | ExtensionFormDismissal>(
		pendingRequests,
		output,
		dialogOptions,
		"cancel",
		request,
		response => {
			if ("declined" in response && response.declined) return "decline";
			const parsed = parseFormDialogResponse(response, form, dialogOptions ?? {});
			return parsed ?? "cancel";
		},
	);
	return result;
}

export function requestRpcEditor(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
): Promise<string | undefined> {
	if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
	let settled = false;

	const cleanup = () => {
		dialogOptions?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	const finish = (value: string | undefined) => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(value);
	};
	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(error);
	};
	const onAbort = () => {
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
		finish(undefined);
	};

	dialogOptions?.signal?.addEventListener("abort", onAbort, { once: true });
	pendingRequests.set(id, {
		resolve: response => {
			if ("cancelled" in response && response.cancelled) {
				finish(undefined);
			} else if ("value" in response) {
				finish(response.value);
			} else {
				finish(undefined);
			}
		},
		reject: fail,
	});
	output({
		type: "extension_ui_request",
		id,
		method: "editor",
		title,
		prefill,
		promptStyle: editorOptions?.promptStyle,
	} as RpcExtensionUIRequest);
	return promise;
}

/** Sends an RPC extension dialog and cancels the remote presentation when its signal aborts. */
export function requestRpcDialog<T>(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	opts: ExtensionUIDialogOptions | undefined,
	defaultValue: T,
	request: Record<string, unknown>,
	parseResponse: (response: RpcExtensionUIResponse) => T,
	explicitId?: string,
): Promise<T> {
	if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

	const id = explicitId ?? (Snowflake.next() as string);
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let timeoutId: NodeJS.Timeout | undefined;

	const cleanup = () => {
		clearTimeout(timeoutId);
		opts?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	// Tells the host to close a dialog omp has already settled, so a late answer
	// cannot look actionable after abort or timeout.
	const cancelHostDialog = () =>
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
	const onAbort = () => {
		cancelHostDialog();
		cleanup();
		resolve(defaultValue);
	};
	opts?.signal?.addEventListener("abort", onAbort, { once: true });

	if (opts?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			opts.onTimeout?.();
			cancelHostDialog();
			cleanup();
			resolve(defaultValue);
		}, opts.timeout);
	}

	pendingRequests.set(id, {
		resolve: response => {
			cleanup();
			try {
				resolve(parseResponse(response));
			} catch (err) {
				reject(err);
			}
		},
		reject,
	});
	output({
		type: "extension_ui_request",
		id,
		...request,
	} as RpcExtensionUIRequest);
	return promise;
}
/**
 * Shows an OAuth authorization URL. A host that answers `cancelled: true`, or
 * a channel that closes, calls `onDismiss`; aborting `signal` closes a dialog
 * the host has not answered once the flow that opened it ends. Returns the
 * request id, which pasted-code prompts carry as `authCodeFor`.
 */
export function requestRpcOpenUrl(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	info: { url: string; launchUrl?: string; instructions?: string },
	options: { signal: AbortSignal; onDismiss: (reason?: Error) => void },
): string {
	const id = Snowflake.next() as string;
	const close = () => {
		pendingRequests.delete(id);
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
	};
	const settle = () => {
		options.signal.removeEventListener("abort", close);
		pendingRequests.delete(id);
	};
	pendingRequests.set(id, {
		resolve: response => {
			settle();
			if ("cancelled" in response && response.cancelled) options.onDismiss();
		},
		reject: reason => {
			settle();
			options.onDismiss(reason);
		},
	});
	options.signal.addEventListener("abort", close, { once: true });
	output({
		type: "extension_ui_request",
		id,
		method: "open_url",
		url: info.url,
		launchUrl: info.launchUrl,
		instructions: info.instructions,
	} as RpcExtensionUIRequest);
	return id;
}

/**
 * Applies a queue-mode RPC command to the calling session only. Owns the
 * `persist: false` contract (#11555) in one place so no dispatcher arm can
 * silently restore machine-global writes.
 */
export function applyRpcQueueModeCommand(session: AgentSession, command: RpcQueueModeCommand): void {
	switch (command.type) {
		case "set_steering_mode":
			session.setSteeringMode(command.mode, false);
			break;
		case "set_follow_up_mode":
			session.setFollowUpMode(command.mode, false);
			break;
		case "set_interrupt_mode":
			session.setInterruptMode(command.mode, false);
			break;
	}
}

/**
 * Report a store failure as an error `notice` frame and a session move as a
 * warning one (each with a stderr mirror) — issue #11493. Frames go straight
 * through the mode's `output` rather than `session.emitNotice`: dispose clears
 * the session's event listeners before it closes the store (agent-session.ts
 * `#doDispose`), so a failure latched during `close()` would have no subscriber
 * left to forward it and the client would see a nonzero exit with no notice at
 * all. `onFailure` records the failure for the mode's own teardown
 * attribution: a failure still latched at dispose is what makes
 * `session.dispose()` reject.
 */
export function registerRpcPersistenceSurface(
	session: Pick<AgentSession, "sessionManager">,
	output: (frame: object) => void,
	onFailure?: (error: Error) => void,
): () => void {
	const unsubscribeFailures = session.sessionManager.onPersistenceError(error => {
		onFailure?.(error);
		const message = formatPersistenceFailure(error.message);
		output({
			type: "notice",
			level: "error",
			message,
			source: "session-persistence",
		});
		process.stderr.write(`${message}\n`);
	});
	const unsubscribeNotices = session.sessionManager.onPersistenceNotice(notice => {
		const message = formatPersistenceNotice(notice);
		output({
			type: "notice",
			level: "warning",
			message,
			source: "session-persistence",
		});
		process.stderr.write(`${message}\n`);
	});
	return () => {
		unsubscribeFailures();
		unsubscribeNotices();
	};
}

/** Maximum time `clear_context` waits for an aborted compaction to settle before returning an error. */
export const CLEAR_CONTEXT_COMPACTION_ABORT_TIMEOUT_MS = 30_000;

/**
 * Abort an active compaction and wait up to `timeoutMs` for it to settle.
 * Returns `false` if compaction did not settle before the deadline, preventing
 * `clear_context` from spinning forever on the serial RPC queue.
 */
export async function waitForCompactionAbortBeforeClear(
	session: Pick<AgentSession, "isCompacting" | "abortCompaction">,
	timeoutMs = CLEAR_CONTEXT_COMPACTION_ABORT_TIMEOUT_MS,
): Promise<boolean> {
	if (!session.isCompacting) return true;
	session.abortCompaction();
	const deadline = Date.now() + Math.max(0, timeoutMs);
	while (session.isCompacting) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		await Bun.sleep(Math.min(10, remaining));
	}
	return true;
}

/** Build the wire `session_info_update` frame from live session metadata. */
export function buildRpcSessionInfoUpdate(
	session: Pick<AgentSession, "sessionName" | "sessionFile" | "sessionManager">,
): RpcSessionInfoUpdateFrame {
	const cwd = session.sessionManager.getCwd();
	return {
		type: "session_info_update",
		// JSON.stringify drops undefined properties. Null is the protocol's
		// explicit "clear the previous session title" value.
		title: session.sessionName ?? null,
		sessionId: session.sessionManager.getSessionId(),
		kind: session.sessionManager.getHeader()?.kind,
		cwd,
		sessionFile: session.sessionFile ?? null,
		worktree: resolveRpcSessionWorktree(cwd),
	};
}

/** Re-scope a moved RPC session before acknowledging the move to its host. */
export async function rebindRpcSessionCwd(
	session: AgentSession,
	newCwd: string,
	reloadPluginState: () => Promise<unknown>,
): Promise<void> {
	const memoryBefore = await memoryBeforeCwdMove(session);
	setProjectDir(newCwd);
	await session.settings.reloadForCwd(newCwd);
	const warning = await rebindMemoryBackendForCwd(session, memoryBefore);
	if (warning) logger.warn(warning);
	await reloadPluginState();
}

/** Startup options for {@link runRpcMode}. */
export interface RpcModeOptions {
	/** 只有助手电脑的无会话执行器由外层 computer_bash 负责询问。 */
	orynComputerExecutor?: boolean;
	/** `--mode rpc-ui`: route tool UI (e.g. ask) over the protocol, independently of headless extensions. */
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** `--no-ui`: extensions run with `hasUI=false` and no UI frames; tool UI and host-issued login are unaffected. */
	headless?: boolean;
	subagentEventBus?: EventBus;
	input?: ReadableStream<Uint8Array>;
	/** Builds `live_start` sessions; defaults to the real {@link LiveSessionController}. */
	createLiveSession?: RpcLiveSessionFactory;
	/** Builds the native speech controller; tests may substitute the capture boundary. */
	createDictationController?: RpcDictationControllerFactory;
	/** The session's MCP manager, so `/mcp` builtins resolve and reconnect live servers. */
	mcpManager?: MCPManager;
	/** Invoked immediately after the `ready` frame is emitted so deferred startup work never stalls cold start. */
	onReady?: () => void;
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(session: AgentSession, options: RpcModeOptions = {}): Promise<never> {
	const modelPicker = new RpcModelPicker(session);
	const {
		setToolUIContext,
		headless = false,
		subagentEventBus,
		input = claimRpcInput(),
		createLiveSession,
		createDictationController,
	} = options;
	// Signal to RPC clients that the server is ready to accept commands
	// Suppress terminal notifications: they write \x07 (BEL) or OSC sequences directly to
	// process.stdout with no newline, which the reader merges with the next JSON line and
	// breaks JSON.parse. In RPC mode stdout is the JSON protocol channel — nothing else
	// may write there.
	process.env.PI_NOTIFICATIONS = "off";

	const frameEncoder = new RpcFrameEncoder();
	// Bun on Windows writes a piped process.stdout with a blocking WriteFile on the
	// JS thread and never reports backpressure, so a client that stops reading
	// stdout froze the whole worker, stdin reader included. An fd write stream
	// writes from the threadpool and reports backpressure, letting the writer spool.
	const stdout = process.platform === "win32" ? fs.createWriteStream("", { fd: 1, autoClose: false }) : process.stdout;
	// The writer can fail before the bridge is constructed.
	let dictationBridge: RpcDictationBridge | undefined = undefined;
	const outputWriter = new RpcOutputWriter(stdout, failure => {
		logger.error("RPC output delivery failed", { error: String(failure) });
		// Oryn: orbd shows the stderr tail in the crash notice; without it the exit looks causeless.
		process.stderr.write(`RPC output delivery failed: ${failure.message}\n`);
		dictationBridge?.dispose();
		void session
			.dispose()
			.finally(() => disposeLocalMcpHost())
			.finally(() => process.exit(1));
	});
	const encodeFrames = (frame: object) => frameEncoder.encodeFrames(frame);
	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		const delta = streamDeltaOf(obj, encodeFrames);
		if (delta) outputWriter.writeDelta(delta);
		else if (isRecord(obj) && obj.type === "response" && typeof obj.command === "string") {
			const { id, command } = obj;
			outputWriter.writeResponse(encodeFrames(obj), `response:${command}`, (bytes, undelivered) => {
				logger.warn("RPC response dropped: output backlogged", { command, bytes, undelivered });
				return encodeFrames(orynBackloggedResponse({ id, command }, bytes, undelivered));
			});
		} else
			outputWriter.write(encodeFrames(obj), isRecord(obj) && typeof obj.type === "string" ? obj.type : undefined);
		if (isRecord(obj) && obj.type === "response" && obj.command === "negotiate_protocol" && obj.success === true)
			frameEncoder.setProtocolVersion(2);
	};
	const emitRpcTitles = shouldEmitRpcTitles();
	let mentionEngine: UnifiedMentionEngine | undefined;
	let mentionSessionId: string | undefined;
	let mentionRequest: AbortController | undefined;
	let internalUrlRequest: AbortController | undefined;
	let meshWorkspace: string | null = null;
	let releaseMesh: (() => void) | null = null;
	let deferredMeshTimer: NodeJS.Immediate | undefined;
	const detachDesktopMesh = () => {
		releaseMesh?.();
		releaseMesh = null;
		meshWorkspace = null;
	};
	const attachDesktopMesh = () => {
		if (session.isDisposed || shutdownState.requested) {
			detachDesktopMesh();
			return;
		}
		if (collabController.isGuest || isChatSession(session.sessionManager)) {
			detachDesktopMesh();
			return;
		}
		const cwd = session.sessionManager.getCwd();
		if (cwd === meshWorkspace && releaseMesh !== null) return;
		detachDesktopMesh();
		releaseMesh = bindAgentMesh(cwd, session.settings, session);
		meshWorkspace = cwd;
	};
	session.addDisposer(() => {
		mentionRequest?.abort();
		internalUrlRequest?.abort();
		if (deferredMeshTimer !== undefined) {
			clearImmediate(deferredMeshTimer);
			deferredMeshTimer = undefined;
		}
		detachDesktopMesh();
		transcriptCache = undefined;
		messagesPageCache = undefined;
	});
	let editorSnapshot: { sessionId: string; text: string } | undefined;
	let messagesPageCache:
		| {
				sessionId: string;
				messagesRef: readonly AgentMessage[];
				messageCount: number;
				lastMessageRef: AgentMessage | undefined;
				entriesRef: readonly SessionEntry[];
				entryCount: number;
				leafId: string | null;
				bodyRevision: number;
				messages: AgentMessage[];
		  }
		| undefined;
	const getCachedMessagesForPaging = (): {
		sessionId: string;
		leafId: string | null;
		messages: AgentMessage[];
	} => {
		const sessionId = session.sessionManager.getSessionId();
		const messagesRef = session.messages;
		const messageCount = messagesRef.length;
		const lastMessageRef = messagesRef.at(-1);
		const entriesRef = session.sessionManager.getEntriesView();
		const entryCount = entriesRef.length;
		const leafId = session.sessionManager.getLeafId();
		const bodyRevision = session.sessionManager.bodyRevision;
		if (
			messagesPageCache &&
			messagesPageCache.sessionId === sessionId &&
			messagesPageCache.messagesRef === messagesRef &&
			messagesPageCache.messageCount === messageCount &&
			messagesPageCache.lastMessageRef === lastMessageRef &&
			messagesPageCache.entriesRef === entriesRef &&
			messagesPageCache.entryCount === entryCount &&
			messagesPageCache.leafId === leafId &&
			messagesPageCache.bodyRevision === bodyRevision
		) {
			return messagesPageCache;
		}
		const messages = attachRpcMessageEntryIds(messagesRef, session.sessionManager.getBranch());
		messagesPageCache = {
			sessionId,
			messagesRef,
			messageCount,
			lastMessageRef,
			entriesRef,
			entryCount,
			leafId,
			bodyRevision,
			messages,
		};
		return messagesPageCache;
	};
	// Cache the projected full display transcript across sequential get_transcript_page
	// requests keyed by SessionManager's complete mutation stamp (sessionId, entries array ref,
	// entryCount, leafId, bodyRevision) so multi-page loads stay O(N) and any append, rewrite,
	// branch, or session switch invalidates automatically without manual clear sites.
	let transcriptCache:
		| {
				sessionId: string;
				entriesRef: readonly SessionEntry[];
				entryCount: number;
				leafId: string | null;
				bodyRevision: number;
				messages: AgentMessage[];
				entryIds: readonly string[];
		  }
		| undefined;
	const getCachedTranscriptMessages = (): {
		sessionId: string;
		leafId: string | null;
		bodyRevision: number;
		messages: AgentMessage[];
		entryIds: readonly string[];
	} => {
		const sessionId = session.sessionManager.getSessionId();
		const entriesRef = session.sessionManager.getEntriesView();
		const entryCount = entriesRef.length;
		const leafId = session.sessionManager.getLeafId();
		const bodyRevision = session.sessionManager.bodyRevision;
		if (
			transcriptCache &&
			transcriptCache.sessionId === sessionId &&
			transcriptCache.entriesRef === entriesRef &&
			transcriptCache.entryCount === entryCount &&
			transcriptCache.leafId === leafId &&
			transcriptCache.bodyRevision === bodyRevision
		) {
			return transcriptCache;
		}
		const transcript = session.buildTranscriptSessionContext({ includeLiveTranscript: true });
		const entryIds = transcript.messageEntryIds ?? [];
		if (transcript.messages.length !== entryIds.length)
			throw new Error("RPC transcript entry ids do not match messages");
		transcriptCache = {
			sessionId,
			entriesRef,
			entryCount,
			leafId,
			bodyRevision,
			messages: transcript.messages,
			entryIds,
		};
		return transcriptCache;
	};

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return {
			id,
			type: "response",
			command,
			success: true,
			data,
		} as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse => {
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			...(code ? { code } : {}),
		};
	};

	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	const wordPredictor = new RpcWordPredictor();
	const btw = new RpcBtwController(session, output);
	const composerPredictor = new OrynComposerPredictor(session, output);
	const orynToolExec = new OrynToolExecutor(session, output, options.orynComputerExecutor === true);
	const orynCommandDedupe = new OrynCommandDedupe();
	const orynSubagentSteers = new OrynSubagentSteers();
	const composerPrediction = new RpcComposerPrediction(session, output);
	// Loop mode re-sends its prompt after each yield; an iteration abandoned while waiting re-checks settlement.
	const loopController = new RpcLoopController(session, {
		onUpdate: loop => {
			output({ type: "loop_updated", loop });
			// Oryn：前端的循环状态条读这个帧（带循环内容），与 `loop_updated` 同源
			output({ type: "loop_mode_update", state: projectRpcLoopModeState() });
			orynTurns.refresh();
			// The loop's last yield held goal continuation back; with the loop gone, the goal may go on.
			if (loop === null) goalController.continuationUnblocked();
		},
		onNotice: (level, message) => output({ type: "notice", level, message, source: "loop" }),
		onIterationDropped: () => {
			// Oryn：没有开始的这一轮不再占着回合标识（oryn-turn.ts）
			orynTurns.settle();
			orynTurns.refresh();
			void settleWatcher.check();
			session.refreshIdleMaintenance();
		},
		prepare: async (prompt, stale) => {
			// A skill loop prompt is built (its file read) before the send, so the send itself admits at once.
			const invocation = resolveRpcSkillInvocation(session, prompt);
			// A drop rejects, so the loop sees that no turn will follow.
			// Oryn：送出时就算新回合，准备阶段也停得住（oryn-turn.ts）
			if (!invocation) {
				return () => {
					orynTurns.admitted();
					return session.prompt(prompt, { throwOnDrop: true });
				};
			}
			// A build the loop left behind stops before rendering, which can write to the transcript.
			const built = await buildRpcSkillPrompt(session, invocation, () => !stale());
			if (built === "cancelled") return null;
			return () => {
				orynTurns.admitted();
				return runRpcSkillCommand(session, invocation, "steer", built);
			};
		},
	});
	// A continuation abandoned while waiting leaves nothing to end the activity stretch: re-check settlement.
	// An active loop owns the next turn, so goal continuation waits for it to end.
	const goalController = new RpcGoalController(
		session,
		() => {
			orynTurns.refresh();
			void settleWatcher.check();
			session.refreshIdleMaintenance();
		},
		() => loopController.enabled,
	);
	// A scheduled or held goal continuation, or a scheduled loop iteration, will start a turn: every settle
	// report treats it as busy, and any report of "not settled" for that reason is later closed by `session_settled`.
	const scheduledTurn = watchedScheduledTurnProbe(
		() => goalController.continuationPending || loopController.iterationPending,
		() => settleWatcher,
	);
	// Oryn：rpc-ui 会话只接入空闲压缩，计划随 session_settled 一起报给宿主（oryn-idle-maintenance.ts）。
	const orynIdleMaintenance = setToolUIContext
		? new OrynIdleMaintenance(session, output, {
				isBlocked: () => planApprovalController.pending !== undefined,
				scheduledTurn,
			})
		: undefined;
	const settleWatcher = new RpcSessionSettleWatcher(
		session,
		output,
		scheduledTurn,
		orynIdleMaintenance && (() => orynIdleMaintenance.settledDetails()),
	);
	const reportPromptResult: typeof output = frame => {
		output(frame);
		// Oryn：没有引起执行的 prompt 到此为止，不再占着回合标识（oryn-turn.ts）
		orynTurns.settle();
	};
	const promptResults = new RpcPromptResults(session, reportPromptResult, scheduledTurn, {
		costCapRefusal: () => session.costCapRefusal,
		// A follow-up an IRC wake parks off the queue is put back after the wake turn, which never read it.
		isQueued: message =>
			session.agent.peekSteeringQueue().includes(message) ||
			session.agent.peekFollowUpQueue().includes(message) ||
			session.heldQueuedMessages.has(message),
		sessionSettled: () => settleWatcher.isSettled(),
		settledWithoutRun: () => void settleWatcher.check(),
	});
	const orynEntryCommit = new OrynEntryCommit(session, output);
	const orynTurns = new OrynTurns(session, output, () => {
		const loop = loopController.scheduledKey;
		const goal = loop === undefined ? goalController.scheduledKey : undefined;
		if (loop !== undefined) return { kind: "loop", key: loop };
		return goal === undefined ? undefined : { kind: "goal", key: goal };
	});
	const sessionEvents = new RpcSessionEventForwarder(frame => orynEntryCommit.forward(frame), {
		onRunStart: () => frameEncoder.reset(),
	});
	const orynShellPseudo = new OrynShellPseudoProjector(() => session.obfuscator);

	const pendingExtensionRequests = new RpcPendingExtensionRequests();
	// OAuth UI bridge for mcp_reauth (C1): the browser URL rides the EXISTING
	// open_url frame (same emission as the login command), progress rides
	// notify, and the manual code paste-back rides the EXISTING input dialog
	// plumbing (requestRpcDialog over pendingExtensionRequests).
	const rpcMcpOAuthUi: RpcMcpOAuthUi = {
		openUrl: (info, options) => requestRpcOpenUrl(pendingExtensionRequests, output, info, options),
		notify: message =>
			output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: "info",
			} as RpcExtensionUIRequest),
		input: (title, placeholder, signal, authCodeFor) =>
			requestRpcDialog<string | undefined>(
				pendingExtensionRequests,
				output,
				// The reauth cancel channel: aborting dismisses the remote input
				// dialog (method:"cancel" frame) and resolves the pending extension
				// request instead of leaking it.
				signal ? { signal } : undefined,
				undefined,
				{ method: "input", title, placeholder, ...(authCodeFor ? { authCodeFor } : {}) },
				response => parseValueDialogResponse(response, undefined),
			),
	};
	const hostToolBridge = new RpcHostToolBridge(output);
	const hostUriBridge = new RpcHostUriBridge(output);
	// Live frames go straight to `output`, so `set_event_filter` (session events only) never drops them.
	const liveBridge = new RpcLiveBridge(session, output, createLiveSession);
	let lastDictationError: { message: string } | undefined;
	const sessionDictationBridge = new RpcDictationBridge(
		session,
		frame => {
			output(frame);
			if (frame.type === "dictation_end" && frame.error) lastDictationError = { message: frame.error };
		},
		createDictationController,
	);
	dictationBridge = sessionDictationBridge;
	const stopDictationForSessionChange = async (): Promise<void> => {
		const previousError = lastDictationError;
		try {
			await sessionDictationBridge.stop();
		} catch (cause) {
			// Only a reported transcription failure after cleanup may leave the change proceeding.
			if (
				sessionDictationBridge.active ||
				!lastDictationError ||
				lastDictationError === previousError ||
				!(cause instanceof Error) ||
				cause.message !== lastDictationError.message
			)
				throw cause;
			logger.warn("Dictation failed while changing sessions", { error: String(cause) });
		}
	};
	let sessionChangesInProgress = 0;
	const isSessionChanging = () => sessionChangesInProgress > 0 || session.isSessionTransitioning;
	const withSessionChange = async <T>(change: () => Promise<T>): Promise<T> => {
		sessionChangesInProgress++;
		frameEncoder.reset();
		// The whole change is one unit of settlement: every prompt_result it causes comes before session_settled.
		const releaseSettle = settleWatcher.hold();
		try {
			return await change();
		} finally {
			frameEncoder.reset();
			sessionChangesInProgress--;
			releaseSettle();
		}
	};
	// Two dictation paths share the speech model: the host's own microphone (`host_dictation_*`)
	// and omp's native capture (`dictation_*`). Only one may run, and neither during live voice.
	const hostDictation = new RpcHostDictationBridge(session, output, {
		isBlocked: () =>
			liveBridge.active
				? "End live mode before dictating."
				: dictationBridge?.active
					? "End dictation before starting another."
					: undefined,
	});
	const browserHost = new RpcBrowserHost();
	const terminalHost = new RpcTerminalHost({
		output,
		environment: async () => {
			const { shell: configuredShell, env } = session.settings.getShellConfig();
			return {
				...resolveTerminalShell(process.env.SHELL, configuredShell),
				cwd: session.sessionManager.getCwd(),
				env: interactivePtyEnv(env, { COLORTERM: "truecolor" }),
			};
		},
	});
	/** Tools the host registered with `set_host_tools` (executed by the host). */
	let hostTools: AgentTool[] = [];
	/** The agent's `terminal` tool while the host opts in with `terminal_configure`. */
	let terminalTool: TerminalTool | undefined;
	// A chat is tool-free: neither the host's tools nor the terminal ever join it.
	const refreshRpcTools = () =>
		session.refreshRpcHostTools(
			isChatSession(session.sessionManager)
				? []
				: terminalTool
					? [...hostTools, terminalTool as AgentTool]
					: hostTools,
		);
	const subagentRegistry = subagentEventBus
		? new RpcSubagentRegistry(
				subagentEventBus,
				output,
				() => session.sessionFile,
				() => session.sessionManager.getEntriesView(),
			)
		: undefined;
	const planModelController = new OrynPlanModelController({
		session,
		isPlanEnabled: () => cfgPlanEnabled.get(session.settings),
		onWarning: message => output({ type: "notice", level: "warning", message, source: "plan-mode" }),
	});
	const planApprovalController = new RpcPlanApprovalController({
		session,
		output,
		onError: err => output(error(undefined, "plan_approval", err.message)),
		onExitPlanMode: options => planModelController.onExitPlanMode(options),
		deferredRestoreModel: () => planModelController.baselineModel,
		onDeferredModelRestore: () => planModelController.applyDeferredRestore(),
		onPostNewSession: restored =>
			planModelController.recordRestoredSourceAfterNewSession(restored as OrynModelSourceData | undefined),
		executionTiers: createOrynPlanExecutionTiers(session, target => planModelController.setExecutionTarget(target)),
	});
	const preciseModeController = new OrynPreciseModeController(session, output);
	// Oryn：`switch_session` / `open_session` 换到已有会话文件时，计划模式按该文件的活动分支恢复（跨重启持久化），
	// 不像上游那样写 `mode_change:"none"` 退出；新建、分叉、分支与树内跳转仍照上游退出计划模式（模型随之恢复）。
	let planSwitchRestoresJournal = false;
	const reconcilePlanAfterSwitch = async (): Promise<void> => {
		await planApprovalController.resetForSessionSwitch({ keepPlanJournal: planSwitchRestoresJournal });
		await planModelController.reconcileAfterSessionOpen(() => planApprovalController.syncArmed());
	};
	// 会话只有一个切换对账钩子：取代精准模式控制器构造时装的那个，两者都在这里做
	session.setSessionSwitchReconciler(async () => {
		loopController.checkSession();
		preciseModeController.restore();
		await reconcilePlanAfterSwitch();
	});
	const hasActiveOrPausedGoal = (): boolean => {
		const state = session.getGoalModeState();
		return state?.enabled === true || state?.goal.status === "paused";
	};
	const projectRpcLoopModeState = (): RpcLoopModeState => {
		const state = loopController.state;
		if (!state) return { enabled: false, state: "off" };
		return {
			enabled: true,
			state: state.state,
			...(loopController.prompt !== undefined ? { prompt: loopController.prompt } : {}),
			...(state.limit ? { limit: state.limit } : {}),
			...(state.condition ? { condition: state.condition } : {}),
		};
	};
	const setPlanModeUnified = async (
		enabled: boolean,
	): Promise<{ ok: true; state: PlanModeState | undefined } | { ok: false; message: string; code?: string }> => {
		if (collabController.isGuest) {
			return {
				ok: false,
				message: "Plan mode can only be changed by the collaboration host.",
			};
		}
		if (session.planYoloConfigured) {
			return {
				ok: false,
				message: "Plan mode is managed by --plan-yolo for this session.",
			};
		}
		if (enabled && !cfgPlanEnabled.get(session.settings)) {
			return {
				ok: false,
				message: "Plan mode is disabled in settings.",
			};
		}
		if (enabled && session.restrictToolNames) {
			return {
				ok: false,
				message: "Plan mode is unavailable in a tool-free (chat) session.",
				code: "mode_unavailable_in_chat",
			};
		}
		const planConflict = enabled ? orynPlanModeConflict(session) : undefined;
		if (planConflict) return { ok: false, message: planConflict };
		const wasEnabled = session.getPlanModeState()?.enabled === true;
		if (enabled) {
			if (session.getPreciseModeState()?.enabled) {
				return { ok: false, message: "Exit precise mode first." };
			}
			if (vibeModeController.enabled) {
				return { ok: false, message: "Exit vibe mode first." };
			}
			if (hasActiveOrPausedGoal()) {
				return { ok: false, message: "Exit goal mode first." };
			}
			await planApprovalController.enter({ steerIfStreaming: true });
		} else {
			await planApprovalController.leave();
		}
		// Oryn：随计划模式切换 `plan` role 模型，切换落盘（见 oryn-plan-model.ts）
		if (enabled && !wasEnabled) await planModelController.onEnterPlanMode();
		else if (!enabled && wasEnabled) await planModelController.onExitPlanMode();
		if (enabled !== wasEnabled) await session.sessionManager.ensureOnDisk();
		return { ok: true, state: session.getPlanModeState() };
	};
	const vibeModeController = new RpcVibeModeController(session);
	const goalModeController = new RpcGoalModeController({
		session,
		goals: goalController,
		onError: err => output(error(undefined, "goal", err.message)),
	});

	// Shutdown request flag (wrapped in object to allow mutation with const)
	const shutdownState = { requested: false };

	/**
	 * Extension UI context that uses the RPC protocol.
	 */
	class RpcExtensionUIContext implements ExtensionUIContext {
		readonly #panels = new Map<string, () => void>();
		readonly supportsEditor = true;
		/** Set by `set_ask_dialog`; extension ask dialogs use select/editor until the host opts in. */
		askDialogEnabled = false;
		/** Use parsed sections for hosts that opt in; otherwise send upstream's HTML form. */
		formDialogEnabled = false;
		/** Opt-in live searchable/paginated picker for hosts that handle `method: "searchSelect"`. */
		searchSelectEnabled = false;
		readonly #searchSelects = new Map<
			string,
			{
				source: ExtensionUISearchSource<unknown>;
				values: Map<string, unknown>;
				nextItemId: number;
				inFlight?: AbortController;
			}
		>();
		/** Set by `terminal_configure`; `pty: true` bash runs here instead of without a terminal. */
		interactiveTerminal: InteractiveTerminalHost | undefined;
		nativeCustom = false;

		constructor(
			private pendingRequests: Map<string, PendingExtensionRequest>,
			private output: (obj: RpcResponse | RpcExtensionUIRequest | object) => void,
		) {}

		get askDialog(): ExtensionUIContext["askDialog"] {
			if (!this.askDialogEnabled) return undefined;
			return (questions, dialogOptions) =>
				requestRpcAskDialog(this.pendingRequests, this.output, questions, dialogOptions);
		}

		get formDialog(): ExtensionUIContext["formDialog"] {
			return (html, dialogOptions) =>
				requestRpcFormDialog(
					this.pendingRequests,
					this.output,
					frameEncoder.maxIntactFrameBytes,
					html,
					dialogOptions,
					this.formDialogEnabled,
				);
		}

		get declinableFormDialog(): ExtensionUIContext["declinableFormDialog"] {
			return (html, dialogOptions) =>
				requestRpcDeclinableFormDialog(
					this.pendingRequests,
					this.output,
					frameEncoder.maxIntactFrameBytes,
					html,
					dialogOptions,
					this.formDialogEnabled,
				);
		}

		get searchSelect(): ExtensionUIContext["searchSelect"] {
			if (!this.searchSelectEnabled) return undefined;
			return <T>(
				title: string,
				source: ExtensionUISearchSource<T>,
				dialogOptions?: ExtensionUIDialogOptions,
			): Promise<T | undefined> => {
				if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);
				const requestId = Snowflake.next() as string;
				const entry = {
					source: source as ExtensionUISearchSource<unknown>,
					values: new Map<string, unknown>(),
					nextItemId: 1,
					inFlight: undefined as AbortController | undefined,
				};
				this.#searchSelects.set(requestId, entry);
				return requestRpcDialog<T | undefined>(
					this.pendingRequests,
					this.output,
					dialogOptions,
					undefined,
					{
						method: "searchSelect",
						title,
						...(source.noun ? { noun: source.noun } : {}),
						...(source.placeholder ? { placeholder: source.placeholder } : {}),
						...(source.minQueryLength !== undefined ? { minQueryLength: source.minQueryLength } : {}),
						...(source.debounceMs !== undefined ? { debounceMs: source.debounceMs } : {}),
						timeout: dialogOptions?.timeout,
					},
					response => {
						const selectedId = parseValueDialogResponse(response, dialogOptions);
						if (selectedId === undefined) return undefined;
						return entry.values.get(selectedId) as T | undefined;
					},
					requestId,
				).finally(() => {
					entry.inFlight?.abort();
					this.#searchSelects.delete(requestId);
				});
			};
		}

		async querySearchSelect(requestId: string, query: string, cursor?: string) {
			const entry = this.#searchSelects.get(requestId);
			if (!entry) throw new Error(`Unknown or closed searchSelect request: ${requestId}`);
			entry.inFlight?.abort();
			const controller = new AbortController();
			entry.inFlight = controller;
			const trimmed = query.trim();
			const toWire = (
				items: ReadonlyArray<{ label: string; description?: string; hint?: string; value: unknown }>,
			) =>
				items.map(item => {
					const itemId = `s${entry.nextItemId++}`;
					entry.values.set(itemId, item.value);
					return {
						id: itemId,
						label: item.label,
						...(item.description ? { description: item.description } : {}),
						...(item.hint ? { hint: item.hint } : {}),
					};
				});
			const direct = trimmed && !cursor && entry.source.direct ? toWire(entry.source.direct(trimmed)) : [];
			const minLen = Math.max(1, entry.source.minQueryLength ?? 1);
			const effectiveQuery = trimmed.length >= minLen ? trimmed : "";
			try {
				const page = await entry.source.search(effectiveQuery, cursor, controller.signal);
				if (
					controller.signal.aborted ||
					entry.inFlight !== controller ||
					this.#searchSelects.get(requestId) !== entry
				) {
					throw new Error("searchSelect query cancelled");
				}
				return {
					direct,
					items: toWire(page.items),
					...(page.next !== undefined ? { next: page.next } : {}),
				};
			} finally {
				if (entry.inFlight === controller) entry.inFlight = undefined;
			}
		}

		select(
			title: string,
			options: ExtensionUISelectItem[],
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcSelect(this.pendingRequests, this.output, title, options, dialogOptions);
		}

		confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
			return requestRpcDialog(
				this.pendingRequests,
				this.output,
				dialogOptions,
				false,
				{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
				response => {
					if ("cancelled" in response && response.cancelled) {
						if (response.timedOut) dialogOptions?.onTimeout?.();
						return false;
					}
					if ("confirmed" in response) return response.confirmed;
					return false;
				},
			);
		}

		input(
			title: string,
			placeholder?: string,
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcInput(this.pendingRequests, this.output, title, placeholder, dialogOptions);
		}

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		}

		rerenderMessage(): void {
			// No transcript is drawn in RPC mode
		}

		refreshTranscript(): void {
			// No transcript is drawn in RPC mode
		}

		getLinkClicksAvailable(): boolean {
			return false;
		}

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		}

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		}

		setWorkingMessage(message?: string): void {
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next(),
				method: "setWorkingMessage",
				message: message?.slice(0, 1024),
			} satisfies RpcExtensionUIRequest);
		}

		#replacePanel(key: string, factory: ExtensionUiFactory | undefined, publish: (lines?: string[]) => void): void {
			this.#panels.get(key)?.();
			this.#panels.delete(key);
			publish();
			if (!factory) return;
			try {
				this.#panels.set(key, renderRpcExtensionPanel(factory, publish));
			} catch (cause) {
				logger.warn("Extension panel could not be mounted", { error: String(cause) });
			}
		}

		disposePanels(): void {
			for (const dispose of this.#panels.values()) dispose();
			this.#panels.clear();
		}

		setWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
			const publish = (lines?: string[]) => {
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next() as string,
					method: "setWidget",
					widgetKey: key,
					widgetLines: lines,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			};
			if (typeof content === "function") this.#replacePanel(`widget:${key}`, content, publish);
			else {
				const widgetKey = `widget:${key}`;
				this.#panels.get(widgetKey)?.();
				this.#panels.delete(widgetKey);
				publish(content === undefined ? undefined : [...content]);
			}
		}

		setFooter(factory: ExtensionUiFactory | undefined): void {
			this.#setPanel("footer", factory);
		}

		setHeader(factory: ExtensionUiFactory | undefined): void {
			this.#setPanel("header", factory);
		}

		#setPanel(position: "header" | "footer", factory: ExtensionUiFactory | undefined): void {
			this.#replacePanel(position, factory, lines =>
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next(),
					method: "setPanel",
					position,
					lines,
				} satisfies RpcExtensionUIRequest),
			);
		}

		setTitle(title: string): void {
			// Title updates are low-value noise for most RPC hosts; opt in via PI_RPC_EMIT_TITLE=1.
			if (!emitRpcTitles) return;
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		}

		custom<T>(factory: HostedComponentFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
			// A host that renders terminals (the GUI) shows the component in one;
			// any other host still resolves without running the factory.
			if (!this.interactiveTerminal) return Promise.resolve(undefined as T);
			return showHostedComponent(
				terminalHost,
				"Extension",
				factory,
				options,
				this.nativeCustom && !options?.fullscreen
					? (surface, close, fail, fallback) =>
							presentRpcNativeCustom(
								Snowflake.next(),
								surface,
								this.pendingRequests,
								this.output,
								close,
								fail,
								fallback,
							)
					: undefined,
			);
		}

		pasteToEditor(text: string): void {
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				operation: "insert",
				sessionId: session.sessionId,
				text,
			} satisfies RpcExtensionUIRequest);
		}

		setEditorText(text: string): void {
			editorSnapshot = { sessionId: session.sessionId, text };
			// Fire and forget - host can implement editor control
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				operation: "replace",
				sessionId: session.sessionId,
				text,
			} as RpcExtensionUIRequest);
		}

		getEditorText(): string {
			return editorSnapshot?.sessionId === session.sessionId ? editorSnapshot.text : "";
		}

		async editor(
			title: string,
			prefill?: string,
			dialogOptions?: ExtensionUIDialogOptions,
			editorOptions?: { promptStyle?: boolean },
		): Promise<string | undefined> {
			return requestRpcEditor(this.pendingRequests, this.output, title, prefill, dialogOptions, editorOptions);
		}

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		}

		get theme(): ExtensionTheme {
			return extensionTheme(currentTheme());
		}

		getAllThemes(): Promise<{ name: string; path: string | undefined }[]> {
			return Promise.resolve([]);
		}

		getTheme(_name: string): Promise<ExtensionTheme | undefined> {
			return Promise.resolve(undefined);
		}

		setTheme(_theme: string | Theme): Promise<{ success: boolean; error?: string }> {
			// Theme switching not supported in RPC mode
			return Promise.resolve({
				success: false,
				error: "Theme switching not supported in RPC mode",
			});
		}

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		}

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		}
	}

	// Wire up UI context for tool execution (ask tool, etc.) and extensions.
	// A single shared instance routes all responses received on stdin to the
	// correct waiting promise regardless of which code path created the request.
	const rpcUiContext = new RpcExtensionUIContext(pendingExtensionRequests, output);
	setToolUIContext?.(rpcUiContext, true);
	session.setPromptDropped(prompt => {
		if (!btw.reclaimDroppedPrompt(prompt)) reportDroppedPrompt(output, prompt);
	});
	const collabController = new RpcCollabController({
		session,
		eventBus: subagentEventBus,
		output: event => {
			output(event);
			if (isRecord(event) && event.type === "collab_state") {
				attachDesktopMesh();
			}
		},
		notify: (message, type) => rpcUiContext.notify(message, type),
		select: (title, options, dialogOptions) => rpcUiContext.select(title, options, dialogOptions),
		edit: (title, prefill, dialogOptions) => rpcUiContext.editor(title, prefill, dialogOptions),
	});
	const setAskDialog = (command: RpcCommand & { type: "set_ask_dialog" }): RpcResponse => {
		rpcUiContext.askDialogEnabled = command.enabled === true;
		rpcUiContext.formDialogEnabled = command.enabled === true && command.form === true;
		rpcUiContext.searchSelectEnabled = command.enabled === true && command.searchSelect === true;
		return success(command.id, "set_ask_dialog", {
			enabled: rpcUiContext.askDialogEnabled,
			searchSelect: rpcUiContext.searchSelectEnabled,
		});
	};
	const onPromptError = (id: string | undefined, command: string) => (promptError: Error) =>
		output(error(id, command, promptError.message));
	let askReanswerAwaitingResumeLeafId: string | undefined;

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	registerRpcPersistenceSurface(
		session,
		frame => output(frame),
		error => {
			persistenceFailure = error;
		},
	);

	/** Dispose the session, drain protocol output, then end the process. */
	const unsubscribeScheduledPrompts = session.scheduledPrompts.subscribe(() => {
		output({
			type: "scheduled_prompts_update",
			prompts: [...session.scheduledPrompts.prompts],
		});
	});
	session.scheduledPrompts.start();

	let watchedCatalogRefresh: Promise<void> | undefined;
	let unsubscribeCatalogLanded: (() => void) | undefined;
	let catalogUpdateThrottleTimer: NodeJS.Timeout | undefined;
	let lastIncrementalCatalogEmitAt = 0;
	let pendingIncrementalCatalogEmit = false;

	const disposeAndExit = async (exitCode = 0): Promise<never> => {
		try {
			if (catalogUpdateThrottleTimer !== undefined) {
				clearTimeout(catalogUpdateThrottleTimer);
				catalogUpdateThrottleTimer = undefined;
			}
			pendingIncrementalCatalogEmit = false;
			unsubscribeCatalogLanded?.();
			unsubscribeCatalogLanded = undefined;
			watchedCatalogRefresh = undefined;
			unsubscribeScheduledPrompts();
			session.scheduledPrompts.stop();
			// The process ends regardless; report an unsaved side answer instead of skipping dispose.
			await btw.close().catch(btwError => {
				const message = toError(btwError).message;
				logger.error(message);
				output({
					type: "notice",
					level: "error",
					message,
					source: "btw-history",
				});
			});
			loopController.dispose();
			// Close the realtime call (microphone, socket) before the session it delegates into.
			hostDictation.cancel();
			dictationBridge.dispose();
			await liveBridge.stop();
			terminalHost.dispose();
			await session.dispose();
			browserHost.stop();
			// Releasing the session's leases starts private unit shutdown, but
			// process.exit() cannot await the host's registered exit callback.
			await disposeLocalMcpHost();
		} catch (error) {
			if (!persistenceFailure || error !== persistenceFailure) throw error;
			await disposeLocalMcpHost();
			// The notice frame this failure queued must reach the client before the
			// process ends (review 3983906393).
			await outputWriter.close();
			try {
				await writeStderrLineFlushed(formatPersistenceDurabilityFailure(persistenceFailure.message));
			} catch {
				// A mirror that cannot be written must not strand process teardown.
			}
			process.exit(1);
		}
		await outputWriter.close();
		process.exit(exitCode);
	};

	const initialize = async (): Promise<void> => {
		// session_start handlers may await UI replies from the already-running reader.
		await initializeExtensions(session, {
			mode: "rpc",
			// Extension-initiated session changes get the same goal quiesce/reattach as the commands below.
			wrapSessionChange: <T extends { cancelled: boolean }>(
				change: () => Promise<T>,
				{ detachesRun }: { detachesRun: boolean },
			): Promise<T> =>
				withSessionChange(async () => {
					await stopDictationForSessionChange();
					await btw.close();
					await goalController.beginSessionChange();
					using runEnd = watchRunEnd(session);
					let result: T | undefined;
					try {
						result = await change();
						return result;
					} finally {
						// Reattaches only if the session actually changed, then re-checks settlement. A change that throws
						// detached the run if it ended it or no turn streams any more; a refusal throws while it still streams.
						await goalController.endSessionChange({
							detachedRun: detachesRun && (result ? !result.cancelled : runEnd.ended || !session.isStreaming),
						});
						// A reconcile this change queued behind a running one can outlast every handler's hold:
						// hold settlement until it has run. Never awaited here, since an extension hook inside
						// that running reconcile may be what started this change.
						const releaseTail = settleWatcher.hold();
						void goalController.settled().then(releaseTail, releaseTail);
						if (result && !result.cancelled) {
							// As for the host's new/switch commands: a detached run never yields, so
							// close the prompts it was answering. Branch and navigation leave a live
							// run streaming to its normal yield.
							if (detachesRun) promptResults.abortOpen();
							syncPreciseModeFromSession();
							void settleWatcher.check();
						}
					}
				}),
			reportSendError: (action, err) => {
				output(error(undefined, action, err.message));
			},
			reportRuntimeError: err => {
				output({
					type: "extension_error",
					extensionPath: err.extensionPath,
					event: err.event,
					error: err.error,
				});
			},
			onShutdown: () => {
				shutdownState.requested = true;
				dictationBridge.dispose();
			},
			trackAgentInvokingMessage: task => {
				extensionUserMessageTracker.trackAgentMessageTask(task);
			},
			// Headless hosts get the extension runner's no-op UI: hasUI=false, dialogs resolve to defaults.
			uiContext: headless ? undefined : rpcUiContext,
		});

		// Output all agent events as JSON; prompt results follow the frame that settled them.
		session.subscribe(event => {
			// Oryn：先补报已落盘的在途消息（oryn-entry-commit.ts）
			orynEntryCommit.before(event);
			// Forward through the single filter/stamping path (agent_end messages get
			// their persisted entry ids), then observe for prompt completion and settling.
			// Oryn：bash 运行帧补上 details.orynPseudo（oryn-shell-pseudo.ts）
			sessionEvents.forward(
				orynShellPseudo.project(
					event.type === "agent_end"
						? {
								...event,
								messages: attachRpcMessageEntryIds(
									event.messages,
									session.sessionManager.getBranch(),
									message => session.getPersistedMessageEntryId(message),
								),
							}
						: event,
				),
			);
			// Before the prompt-result and settle reports: a goal continuation or loop iteration decided at this
			// agent_end is scheduled (and reported as pending) before either reads settlement.
			goalController.observe(event);
			loopController.observe(event);
			promptResults.observe(event);
			settleWatcher.observe(event);
		});

		// Fork-specific event observers (plan approval + aside tracking).
		session.subscribeRunState(state => {
			if (state === "running") btw.beginWorkingRun();
		});
		session.subscribe(event => {
			void planApprovalController.handleSessionEvent(event).catch(err => {
				output(error(undefined, "plan_approval", err instanceof Error ? err.message : String(err)));
			});
			if (event.type === "agent_end") {
				if (!session.isRunActive) {
					const last = event.messages.findLast(message => message.role === "assistant");
					btw.endWorkingSpan(
						last?.stopReason === "aborted" || last?.stopReason === "error" ? "stopped" : "finished",
					);
				}
				// Oryn：目标与两套循环都已决定要不要自动续跑（oryn-turn.ts）
				orynTurns.yielded();
				if (planModelController.hasPendingSwitch) {
					void planModelController.flushPendingSwitch();
				}
			}
			composerPredictor.observe(event);
		});
		// A desktop client keeps the session open between turns, so `compaction.idle*` applies as it does in the TUI.
		if (setToolUIContext) {
			session.enableIdleMaintenance({
				recap: false,
				isBlocked: () => collabController.isGuest,
				scheduledTurn: () => goalController.continuationPending || loopController.iterationPending,
			});
		}
		// A chat without settings of its own follows the `chat.*` defaults: announce a change,
		// including one another process wrote to the config file, so the host re-reads them.
		if (session.sessionManager.getHeader()?.kind === "chat") {
			cfgChatSettings.listen(session, () => {
				output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
			});
		}
		// A resumed session may already carry plan mode (and persisted pre-plan baseline) from the journal.
		await planModelController.reconcileAfterSessionOpen(() => planApprovalController.syncArmed());
		preciseModeController.restore();

		// Mirror print-mode's startup arming, minus the abort-after-proposal hook.
		if (
			!session.restrictToolNames &&
			!session.planYoloConfigured &&
			cfgPlanDefaultOnStartup.get(session.settings) &&
			cfgPlanEnabled.get(session.settings) &&
			!session.sessionManager.getEntries().some(entry => entry.type === "mode_change") &&
			!session.getPlanModeState()?.enabled
		) {
			const planFilePath = session.getPlanReferencePath() || "local://PLAN.md";
			await planApprovalController.enter({
				planFilePath,
				workflow: "parallel",
				steerIfStreaming: false,
			});
			await planModelController.onEnterPlanMode();
		}
		session.subscribeCommandMetadataChanged(() => {
			void emitAvailableCommandsUpdate();
		});
		// Startup slash commands were already discovered during `createAgentSession`; avoid re-scanning disk pre-`ready`.
		await emitAvailableCommandsUpdate({ useWarmFileCommands: true });
		await goalController.reconcile();
		await goalController.settled();
	};

	// `--no-ui` hosts show no dialogs, so they cannot approve a plan (see `setPlanMode` below).
	const hostFeatures: Record<SlashCommandHostFeature, boolean> = { plan: !options.headless, loop: true, goal: true };
	const getAvailableCommands = async (commandOptions?: { useWarmFileCommands?: boolean }) => {
		if (!commandOptions?.useWarmFileCommands && session.hasPendingDeferredExtensions) {
			await session.loadDeferredExtensions();
		}
		return buildAvailableSlashCommands(
			session,
			hostFeatures,
			commandOptions?.useWarmFileCommands ? async () => [...session.slashCommands] : undefined,
			{
				includeTuiOnlyBuiltins: true,
			},
		);
	};
	// Plugin mutations and `reload` / `reload_plugins` run off the serial tail; one
	// reload at a time, in arrival order, so an older reload never lands after a newer one.
	let pluginReloadChain: Promise<unknown> = Promise.resolve();
	const serializePluginReload = <T>(work: () => Promise<T>): Promise<T> => {
		const result = pluginReloadChain.then(work, work);
		pluginReloadChain = result.catch(() => {});
		return result;
	};
	const runReloadPluginsNow = (reloadOptions?: RpcReloadPluginsOptions): Promise<RpcReloadPluginsResult> =>
		applyRpcReloadPlugins(
			session,
			hostFeatures,
			commands => {
				output({ type: "available_commands_update", commands });
			},
			reloadOptions,
		);
	const reloadPluginState = (): Promise<RpcReloadPluginsResult> => serializePluginReload(() => runReloadPluginsNow());
	const syncPreciseModeFromSession = () => {
		const restoredMode = resolveBranchMode(session.sessionManager.getBranchView()).mode;
		const canEnable =
			restoredMode === "precise" &&
			!session.restrictToolNames &&
			!session.getPlanModeState()?.enabled &&
			!vibeModeController.enabled &&
			!hasActiveOrPausedGoal();
		session.setPreciseModeState(canEnable ? { enabled: true } : undefined);
	};

	const hasExtraExtensionRoots = (): boolean => {
		const roots = session.effectiveExtensionRoots;
		return roots.explicit.length > 0 || roots.configured.length > 0 || roots.mode !== "merge";
	};
	const emitAvailableCommandsUpdate = async (commandOptions?: { useWarmFileCommands?: boolean }) => {
		output({
			type: "available_commands_update",
			commands: await getAvailableCommands(commandOptions),
		});
	};
	const emitSessionInfoUpdate = () => {
		output(buildRpcSessionInfoUpdate(session));
	};
	// A session is named in the background, well after the commands that report it.
	session.sessionManager.onSessionNameChanged(emitSessionInfoUpdate);

	const modelCatalogSnapshot = (refreshPending: boolean): RpcAvailableModelsResult => ({
		models: session.getAvailableModels(),
		discoveryStates: session.modelRegistry.getProviderDiscoveryStates(),
		refreshPending,
		generation: session.modelRegistry.getCatalogGeneration(),
	});
	const modelCatalogUpdateFrame = (refreshPending = false): RpcModelCatalogUpdateFrame => {
		const snapshot = modelCatalogSnapshot(refreshPending);
		return {
			type: "model_catalog_update",
			...snapshot,
			...buildRpcProvidersResult(session, snapshot.models),
		};
	};
	let lastCatalogEventGeneration = -1;
	let lastCatalogRefreshPending = false;
	let lastReportedModelSignature = "";
	const modelListSignature = (models: readonly Model[]): string =>
		models.map(model => `${model.provider}\0${model.id}`).join("\n");
	const recordReportedCatalog = (snapshot: RpcAvailableModelsResult): void => {
		lastCatalogEventGeneration = Math.max(lastCatalogEventGeneration, snapshot.generation);
		lastReportedModelSignature = modelListSignature(snapshot.models);
	};
	const emitModelCatalogUpdate = (
		refreshPending = watchedCatalogRefresh !== undefined,
		force = false,
		onlyIfModelsChanged = false,
	): void => {
		if (collabController.isGuest) return;
		const frame = modelCatalogUpdateFrame(refreshPending);
		const signature = modelListSignature(frame.models);
		const settledTransition = lastCatalogRefreshPending && !refreshPending;
		if (onlyIfModelsChanged && !settledTransition && signature === lastReportedModelSignature) return;
		if (!force && !settledTransition && frame.generation <= lastCatalogEventGeneration) return;
		lastCatalogEventGeneration = Math.max(lastCatalogEventGeneration, frame.generation);
		lastCatalogRefreshPending = refreshPending;
		lastReportedModelSignature = signature;
		output(frame);
	};
	const CATALOG_UPDATE_THROTTLE_MS = 250;
	const watchCatalogRefresh = (refresh: Promise<void>): void => {
		// `awaitBackgroundRefresh()` returns a fresh wrapper Promise on every call;
		// once a watch is active it stays attached until the entire refresh queue
		// drains, so deduplicate on presence rather than Promise identity.
		if (watchedCatalogRefresh !== undefined) return;
		unsubscribeCatalogLanded?.();
		unsubscribeCatalogLanded = undefined;
		watchedCatalogRefresh = refresh;
		lastCatalogRefreshPending = true;
		lastCatalogEventGeneration = Math.max(lastCatalogEventGeneration, session.modelRegistry.getCatalogGeneration());
		const unsubscribe = session.modelRegistry.onCatalogLanded(() => {
			if (watchedCatalogRefresh !== refresh) return;
			const now = Date.now();
			const elapsed = now - lastIncrementalCatalogEmitAt;
			if (elapsed >= CATALOG_UPDATE_THROTTLE_MS && catalogUpdateThrottleTimer === undefined) {
				lastIncrementalCatalogEmitAt = now;
				emitModelCatalogUpdate(true, true, true);
				return;
			}
			pendingIncrementalCatalogEmit = true;
			if (catalogUpdateThrottleTimer === undefined) {
				const delayMs = Math.max(1, CATALOG_UPDATE_THROTTLE_MS - elapsed);
				catalogUpdateThrottleTimer = setTimeout(() => {
					catalogUpdateThrottleTimer = undefined;
					if (!pendingIncrementalCatalogEmit || watchedCatalogRefresh !== refresh) return;
					pendingIncrementalCatalogEmit = false;
					lastIncrementalCatalogEmitAt = Date.now();
					emitModelCatalogUpdate(true, true, true);
				}, delayMs);
			}
		});
		unsubscribeCatalogLanded = unsubscribe;
		void refresh.finally(() => {
			if (watchedCatalogRefresh !== refresh) return;
			// A newer background refresh (e.g. from models.yml reload or login) may still
			// be pending; keep watching until the entire refresh queue has drained.
			if (session.modelRegistry.isBackgroundRefreshPending()) {
				const nextRefresh = session.modelRegistry.awaitBackgroundRefresh();
				if (nextRefresh !== refresh) {
					watchedCatalogRefresh = undefined;
					unsubscribeCatalogLanded?.();
					unsubscribeCatalogLanded = undefined;
					watchCatalogRefresh(nextRefresh);
					return;
				}
			}
			if (catalogUpdateThrottleTimer !== undefined) {
				clearTimeout(catalogUpdateThrottleTimer);
				catalogUpdateThrottleTimer = undefined;
			}
			const hadPendingIncremental = pendingIncrementalCatalogEmit;
			pendingIncrementalCatalogEmit = false;
			unsubscribeCatalogLanded?.();
			unsubscribeCatalogLanded = undefined;
			watchedCatalogRefresh = undefined;
			emitModelCatalogUpdate(false, hadPendingIncremental);
		});
	};
	let inFlightCatalogKickoff: Promise<{ authChanged: boolean }> | undefined;
	let inFlightUnforcedCatalogRefresh: Promise<RpcAvailableModelsResult> | undefined;
	let inFlightForcedCatalogRefresh: Promise<RpcAvailableModelsResult> | undefined;
	const kickoffCatalogRefresh = (forceRefresh: boolean): Promise<{ authChanged: boolean }> => {
		if (!forceRefresh && inFlightCatalogKickoff) return inFlightCatalogKickoff;
		const kickoff = (async () => {
			const authGeneration = session.modelRegistry.authStorage.credentials.generation;
			await session.modelRegistry.authStorage.credentials.reload();
			const authChanged = session.modelRegistry.authStorage.credentials.generation !== authGeneration;
			const staticConfigChanged = session.modelRegistry.reloadStaticConfigIfChanged();
			if (
				forceRefresh ||
				authChanged ||
				staticConfigChanged ||
				!session.modelRegistry.isBackgroundRefreshPending()
			) {
				session.modelRegistry.refreshInBackground(forceRefresh || authChanged ? "online" : "online-if-uncached");
			}
			return { authChanged };
		})();
		inFlightCatalogKickoff = kickoff;
		void kickoff.finally(() => {
			if (inFlightCatalogKickoff === kickoff) inFlightCatalogKickoff = undefined;
		});
		return kickoff;
	};
	const runRefreshModelCatalog = async (forceRefresh: boolean): Promise<RpcAvailableModelsResult> => {
		const { authChanged } = await kickoffCatalogRefresh(forceRefresh);
		const refresh = session.modelRegistry.awaitBackgroundRefresh();
		const mustWait = forceRefresh || authChanged || session.getAvailableModels().length === 0;
		if (!mustWait) {
			// Yield one macrotask so a cached/no-op refresh settles immediately without emitting `refreshPending: true`,
			// while slow provider discovery returns the already-available models immediately instead of blocking 4s.
			const macro = Promise.withResolvers<false>();
			setImmediate(() => macro.resolve(false));
			const settledFast = await Promise.race([refresh.then(() => true as const), macro.promise]);
			const snapshot = modelCatalogSnapshot(!settledFast);
			recordReportedCatalog(snapshot);
			if (!settledFast) watchCatalogRefresh(refresh);
			return snapshot;
		}
		const completed = await awaitDiscoveryBounded(refresh);
		const snapshot = modelCatalogSnapshot(!completed);
		recordReportedCatalog(snapshot);
		if (!completed) watchCatalogRefresh(refresh);
		return snapshot;
	};
	const refreshModelCatalog = (forceRefresh: boolean): Promise<RpcAvailableModelsResult> => {
		if (forceRefresh) {
			if (!inFlightForcedCatalogRefresh) {
				const task = runRefreshModelCatalog(true).finally(() => {
					if (inFlightForcedCatalogRefresh === task) inFlightForcedCatalogRefresh = undefined;
				});
				inFlightForcedCatalogRefresh = task;
			}
			return inFlightForcedCatalogRefresh;
		}
		if (!inFlightUnforcedCatalogRefresh) {
			const task = runRefreshModelCatalog(false).finally(() => {
				if (inFlightUnforcedCatalogRefresh === task) inFlightUnforcedCatalogRefresh = undefined;
			});
			inFlightUnforcedCatalogRefresh = task;
		}
		return inFlightUnforcedCatalogRefresh;
	};

	// Workspace-directory mutations surface streaming refusals with the
	// machine-readable "busy" code (TUI "Cannot … while streaming." parity);
	// domain refusals (missing path, primary removal) ride the plain message.
	const workspaceError = (id: string | undefined, command: string, err: unknown): RpcResponse => {
		if (err instanceof RpcWorkspaceRestoreError) {
			shutdownState.requested = true;
			return error(id, command, err.message, err.code);
		}
		if (err instanceof RpcWorkspaceBusyError) return error(id, command, err.message, err.code);
		return error(id, command, err instanceof Error ? err.message : String(err));
	};
	// Worktree refusals carry a machine-readable code (the GUI's close dialog
	// branches on "worktree_dirty"); everything else is a plain message.
	const worktreeError = (id: string | undefined, command: string, err: unknown): RpcResponse => {
		if (err instanceof RpcWorktreeError) return error(id, command, err.message, err.code);
		return error(id, command, err instanceof Error ? err.message : String(err));
	};
	// PR failures carry the typed reason (gh_missing / no_github_remote / …) so
	// the PR Center renders the matching empty state instead of a raw message.
	const prError = (id: string | undefined, command: string, err: unknown): RpcResponse => {
		if (err instanceof RpcPrError) return error(id, command, err.message, err.code);
		return error(id, command, err instanceof Error ? err.message : String(err));
	};

	const inputGate = new RpcUserInputGate();
	const rpcRuntimeOverriddenPaths = new Set<string>();
	// A pre-clear hook or queued admission can finish *during* reset (e.g. while session_clear
	// extensions run). Wait for its outcome before admitting that frame or discarding it.
	let clearingContext: Promise<void> | undefined;
	const isCurrentInput = async (command: RpcCommand): Promise<boolean> => {
		if (clearingContext) await clearingContext;
		return inputGate.isCurrent(command);
	};
	type OrderedUserInput = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" | "abort_and_prompt" }>;
	type OrderedInputOutcome = "local" | "cancelled" | "admitted" | "builtin-agent";
	const dispatchOrderedUserInput = (
		command: OrderedUserInput,
		ticket: RpcPromptTicket | undefined,
		validatedAudios?: AudioContent[],
	): Promise<OrderedInputOutcome> =>
		inputGate.enqueue(async () => {
			const sessionId = session.sessionId;
			// A pinned provider session id survives a branch; the transcript id does not.
			const transcriptId = session.sessionManager.getSessionId();
			const isCurrent = async () =>
				(await isCurrentInput(command)) && !shutdownState.requested && session.sessionId === sessionId;
			if (!(await isCurrent())) return "cancelled";
			let text = command.message;
			let images = command.images;
			const audios = validatedAudios ?? sanitizeRpcAudios(command.audios);
			// The slash invocation a builtin rewrote into its prompt; queued-message matching keeps using it.
			let typedText: string | undefined;
			// Set when `/goal` holds goal continuation back for the first turn this prompt carries; released once
			// that prompt is admitted or fails, or when no prompt follows.
			let releaseGoalFirstTurn: (() => void) | undefined;
			try {
				if (session.hasPendingDeferredExtensions) {
					await session.loadDeferredExtensions();
					if (!(await isCurrent())) return "cancelled";
				}
				// The client's user is attending: peers this instance is talking to get a fresh wake budget.
				if (text.trim() || images?.length || audios?.length) agentMesh()?.noteUserInput();
				const runner = session.extensionRunner;
				if (runner?.hasHandlers("input")) {
					const result = await runner.emitInput(text, images, "rpc");
					if (!(await isCurrent())) return "cancelled";
					if (result.handled) return "local";
					if (result.text !== undefined) text = result.text;
					if (result.images !== undefined) images = result.images;
				}
				if (!(await isCurrent())) return "cancelled";
				if (!text.trim() && !images?.length && !audios?.length) return "local";
				if (command.type === "steer") {
					await session.steer(text, images, audios ? { audios } : undefined);
					return "admitted";
				}
				if (command.type === "follow_up") {
					await session.followUp(text, images, audios ? { audios } : undefined);
					return "admitted";
				}
				if (command.type === "prompt") {
					if (!ticket) return "cancelled";
					const promptTicket = ticket;
					orynTurns.admitted(() => inputGate.cancel(command));
					const { streamingBehavior } = command;
					// Runs `text` as a skill when it is one; nothing when it is not and the submission is still current.
					const dispatchSkill = async (): Promise<OrderedInputOutcome | undefined> => {
						const skillResult = await dispatchRpcSkillPrompt({
							ticket: promptTicket,
							session,
							message: text,
							streamingBehavior,
							results: promptResults,
							onError: onPromptError(command.id, "prompt"),
							extensionUserMessageTracker,
							images,
							isCurrent,
							loopCapture: (skillText, start) => loopController.capture(skillText, start),
						});
						if (skillResult === "cancelled") return "cancelled";
						if (skillResult) return "admitted";
						return (await isCurrent()) ? undefined : "cancelled";
					};
					const skillOutcome = await dispatchSkill();
					if (skillOutcome) return skillOutcome;
					const builtinAbort = new AbortController();
					builtinCommandAborts.add(builtinAbort);
					let backgroundedBuiltin = false;
					// A builtin can change the session (`/session delete`): its outcome, and the prompt_result
					// it leads to, come before session_settled. Released before a returned prompt is dispatched.
					const releaseSettle = settleWatcher.hold();
					try {
						const builtinResult = await executeAcpBuiltinSlashCommand(text, {
							session,
							sessionManager: session.sessionManager,
							settings: session.settings,
							cwd: session.sessionManager.getCwd(),
							output: commandOutput => output({ type: "command_output", text: commandOutput }),
							refreshCommands: emitAvailableCommandsUpdate,
							reloadPlugins: restartExtensions =>
								serializePluginReload(async () => {
									if (typeof session.reloadSources === "function") {
										return session.reloadSources(Boolean(restartExtensions), {
											reconnectMcpServers: () => reconnectRpcMcpServers(session),
											refreshCommands: () => emitAvailableCommandsUpdate({ useWarmFileCommands: true }),
										});
									}
									await runReloadPluginsNow({ restartExtensions: Boolean(restartExtensions) });
									return null;
								}),
							mcpManager: options.mcpManager,
							reconnectMcpServer: options.mcpManager
								? async (mcpName, selected) => {
										const manager = options.mcpManager!;
										const state = await reconnectMcpManagerServer(manager, mcpName, selected);
										if (state) {
											// RPC mode wires no tools-changed callback; refresh the
											// session binding so later prompts see the recovered tools.
											await session.refreshMCPTools(manager.getTools());
										}
										return state;
									}
								: undefined,
							signal: builtinAbort.signal,
							// `--no-ui` hosts show no dialogs, so they cannot approve a plan.
							setPlanMode: options.headless
								? undefined
								: async enabled => {
										const result = await setPlanModeUnified(enabled);
										if (!result.ok) throw new Error(result.message);
									},
							// Only a prompt sent with a streamingBehavior can be queued behind a running turn.
							runLoopCommand: args =>
								loopController.command(args, { queued: command.streamingBehavior !== undefined }),
							runGoalCommand: args =>
								goalController.runCommand(args, {
									queued: command.streamingBehavior !== undefined,
									onFirstTurnReserved: release => {
										releaseGoalFirstTurn = release;
									},
								}),
							startGuidedGoal: initial =>
								goalController.startGuided(initial, { queued: command.streamingBehavior !== undefined }),
							runCommandInBackground: task => {
								backgroundedBuiltin = true;
								shutdownCoordinator.track(task().finally(() => builtinCommandAborts.delete(builtinAbort)));
							},
							notifyTitleChanged: async () => {
								emitSessionInfoUpdate();
								if (meshWorkspace !== null && session.sessionManager.getCwd() !== meshWorkspace) {
									attachDesktopMesh();
								}
							},
							notifyConfigChanged: async () => {
								output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
							},
						});
						if (!backgroundedBuiltin) builtinCommandAborts.delete(builtinAbort);
						if (!(await isCurrent())) return "cancelled";
						if (builtinResult !== false) {
							if (!("prompt" in builtinResult)) {
								if (builtinResult.agentInvoked === true && ticket) {
									void session.waitForIdle().then(
										() => promptResults.settle(ticket),
										(idleError: unknown) =>
											promptResults.fail(
												ticket,
												idleError instanceof Error ? idleError.message : String(idleError),
											),
									);
									return "builtin-agent";
								}
								return "local";
							}
							typedText = text;
							text = builtinResult.prompt;
						}
					} finally {
						releaseSettle();
					}
					// The prompt a builtin hands back (`/loop 2 /skill:x`) can itself be a skill.
					if (typedText !== undefined) {
						// A builtin that changed the transcript reported above; its prompt never lands in another one.
						if (session.sessionManager.getSessionId() !== transcriptId) return "cancelled";
						const outcome = await dispatchSkill();
						if (outcome) return outcome;
					}
				}
				if (!(await isCurrent()) || session.sessionManager.getSessionId() !== transcriptId || !ticket) {
					return "cancelled";
				}
				await watchAndReportPromptResult({
					ticket,
					// A loop waiting for its prompt takes this one only once it reaches the agent:
					// a prompt an extension or custom command handles locally is never repeated.
					startPrompt: onPromptAdmitted =>
						loopController.capture(text, (onPromptReachedAgent, giveBack) =>
							session.prompt(text, {
								images,
								...(audios ? { audios } : {}),
								typedText,
								...(command.type === "prompt" ? { streamingBehavior: command.streamingBehavior } : {}),
								onPromptAdmitted,
								onPromptReachedAgent,
								// A queued prompt the host takes back is no longer the loop prompt.
								onPromptQueued: queued => promptResults.queued(ticket, queued, giveBack),
								throwOnDrop: true,
							}),
						),
					results: promptResults,
					onError: onPromptError(command.id, command.type),
					extensionUserMessageTracker,
				});
				return "admitted";
			} finally {
				releaseGoalFirstTurn?.();
			}
		});
	// Abort controllers for builtin commands whose work outlives the prompt
	// response (e.g. the `/mcp reauth` browser wait, dispatched through
	// `runCommandInBackground`). Host abort and disconnect must tear those
	// down, or a tracked task parks the shutdown drain for up to five minutes
	// and can persist credentials after the client asked to abort.
	const builtinCommandAborts = new Set<AbortController>();
	const abortBuiltinCommands = (reason: string): void => {
		for (const controller of builtinCommandAborts) controller.abort(reason);
		builtinCommandAborts.clear();
	};

	// Handle a single command
	const handleCommandImpl = async (command: RpcCommand): Promise<RpcResponse> => {
		const id = command.id;
		if (collabController.state.readOnly && !isReadOnlyCollabCommand(command.type))
			return error(
				id,
				command.type,
				"This collaboration session is read-only. Leave it before changing the session.",
				"collab_read_only",
			);

		switch (command.type) {
			case "negotiate_protocol": {
				if (command.protocolVersion !== 2)
					return error(id, "negotiate_protocol", `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return success(id, "negotiate_protocol", { protocolVersion: 2 });
			}

			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				let audios: AudioContent[] | undefined;
				try {
					audios = sanitizeRpcAudios(command.audios);
				} catch (audioError) {
					return error(id, "prompt", toError(audioError).message);
				}
				// Guest prompts are relayed to the collaboration host and do not create a
				// local prompt ticket.
				if (collabController.isGuest && !command.message.trimStart().startsWith("/")) {
					if (audios?.length) {
						return error(id, "prompt", "Audio attachments are not supported in collaboration guest sessions");
					}
					collabController.sendPrompt(command.message, command.images);
					return success(id, "prompt");
				}
				// Allocate before dispatch so a builtin that schedules a turn (e.g.
				// `/retry`) cannot start its run ahead of the prompt's event position.
				const ticket = promptResults.begin(id);
				try {
					// Ack after admission, including hooks and skill image preparation, so a
					// queue edit sent after this response finds the message.
					const outcome = await dispatchOrderedUserInput(command, ticket, audios);
					if (outcome === "local") {
						promptResults.discard(ticket);
						orynTurns.settle();
						return success(id, "prompt", { agentInvoked: false });
					}
					if (outcome === "builtin-agent") return success(id, "prompt", { agentInvoked: true });
					if (outcome === "cancelled") promptResults.dropped(ticket);
					return success(id, "prompt");
				} catch (promptSetupError) {
					promptResults.discard(ticket);
					orynTurns.settle();
					throw promptSetupError;
				}
			}

			case "steer":
			case "follow_up": {
				let audios: AudioContent[] | undefined;
				try {
					audios = sanitizeRpcAudios(command.audios);
				} catch (audioError) {
					return error(id, command.type, toError(audioError).message);
				}
				if (collabController.isGuest) {
					if (audios?.length) {
						return error(id, command.type, "Audio attachments are not supported in collaboration guest sessions");
					}
					if (collabController.sendPrompt(command.message, command.images)) return success(id, command.type);
				}
				await dispatchOrderedUserInput(command, undefined, audios);
				return success(id, command.type);
			}

			case "remove_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "remove_queued_message", "message must be a string");
				}
				if (command.queue !== "steering" && command.queue !== "followUp") {
					return error(id, "remove_queued_message", 'queue must be "steering" or "followUp"');
				}
				return fitRemoveQueuedMessageResponse(
					id,
					promptResults.withdraw(() => session.takeQueuedMessage(command.message, command.queue)),
					frameEncoder.maxIntactFrameBytes,
				);
			}

			case "promote_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "promote_queued_message", "message must be a string");
				}
				return success(id, "promote_queued_message", {
					promoted: session.promoteQueuedMessage(command.message),
				});
			}

			case "abort": {
				const refused = orynTurns.refuse(command.orynTurn);
				if (refused) return error(id, "abort", refused.message, refused.code);
				orynTurns.cancelInput();
				// 与中止在同一个同步段里受理：只有真的停了回合、或取消了自动续跑才留下记录
				const cancelled = orynTurns.next?.kind;
				if (command.orynNotice && (session.isStreaming || cancelled)) recordStopNotice(session, command.orynNotice);
				// TUI Esc pauses the loop before aborting the current iteration.
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				if (!collabController.sendAbort()) await session.abort({ reason: USER_INTERRUPT_LABEL });
				orynTurns.refresh();
				return success(id, "abort", cancelled ? { orynCancelled: cancelled } : undefined);
			}

			case "abort_and_restore_queue": {
				const refused = orynTurns.refuse(command.orynTurn);
				if (refused) return error(id, command.type, refused.message, refused.code);
				orynTurns.cancelInput();
				// Mirrors the TUI Esc restore: withdraw queued user input (including input the run
				// dequeued but never recorded) before aborting, so neither the aborted turn nor
				// abort()'s stranded-queue drain can run it.
				const restored = promptResults.withdraw(() => session.clearQueue({ forInterrupt: true }));
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({
					reason: USER_INTERRUPT_LABEL,
					detachTools: restored.steering.length + restored.followUp.length > 0,
				});
				return fitAbortAndRestoreQueueResponse(id, restored, frameEncoder.maxIntactFrameBytes);
			}

			case "abort_and_deliver_queue": {
				if (collabController.isGuest) {
					const remote = collabController.guestState;
					const aborted =
						!!remote?.isStreaming &&
						remote.queuedMessageCount > 0 &&
						collabController.sendRunControl("deliver-queue");
					return success(id, command.type, { aborted });
				}
				// The TUI's empty Enter. Ordered behind earlier input, so a message sent just
				// before is queued by the time this runs and is the one the continuation takes.
				let refused: OrynTurnRefusal | undefined;
				const aborted = await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || !session.isStreaming || !session.hasInterruptibleInput) {
						return false;
					}
					refused = orynTurns.refuse(command.orynTurn);
					if (refused) return false;
					await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true });
					return true;
				});
				if (refused) return error(id, command.type, refused.message, refused.code);
				return success(id, "abort_and_deliver_queue", { aborted });
			}

			case "resume": {
				if (collabController.sendRunControl("resume")) return success(id, command.type);
				// The TUI's `.`/`c`, ordered behind earlier input like abort_and_deliver_queue.
				// Answer once the continuation is under way; a failure after that is a late error.
				await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || shutdownState.requested) return;
					const admitted = Promise.withResolvers<void>();
					const resuming = session.resume({ onAdmitted: admitted.resolve });
					await Promise.race([resuming, admitted.promise]);
					resuming.catch(onPromptError(id, "resume"));
				});
				return success(id, "resume");
			}

			case "abort_and_prompt": {
				let audios: AudioContent[] | undefined;
				try {
					audios = sanitizeRpcAudios(command.audios);
				} catch (audioError) {
					return error(id, "abort_and_prompt", toError(audioError).message);
				}
				if (collabController.isGuest && audios?.length) {
					return error(
						id,
						"abort_and_prompt",
						"Audio attachments are not supported in collaboration guest sessions",
					);
				}
				const refused = orynTurns.refuse(command.orynTurn);
				if (refused) return error(id, "abort_and_prompt", refused.message, refused.code);
				orynTurns.cancelInput();
				if (collabController.sendAbort()) {
					collabController.sendPrompt(command.message, command.images);
					return success(id, "abort_and_prompt");
				}
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				// After the abort so the aborted run's terminal agent_end cannot settle this prompt.
				const ticket = promptResults.begin(id);
				void dispatchOrderedUserInput(command, ticket, audios).then(
					outcome => {
						if (outcome === "cancelled") promptResults.dropped(ticket);
						else if (outcome === "local") promptResults.completeLocal(ticket);
					},
					(cause: unknown) => {
						// Already acknowledged: owe the late same-id error and a failed prompt_result.
						const promptError = cause instanceof Error ? cause : new Error(String(cause));
						onPromptError(id, "abort_and_prompt")(promptError);
						promptResults.fail(ticket, promptError.message);
					},
				);
				return success(id, "abort_and_prompt");
			}

			case "clear_context": {
				if (!(await waitForCompactionAbortBeforeClear(session))) {
					return error(
						id,
						"clear_context",
						"Timed out waiting for active compaction to abort before clearing context.",
						"compaction_abort_timeout",
					);
				}
				const clear = Promise.withResolvers<void>();
				clearingContext = clear.promise;
				try {
					const result = await session.resetSessionContext();
					if (!result) {
						return error(id, "clear_context", new SessionBusyError("clear the context").message, "session_busy");
					}
					await btw.close();
					inputGate.commitSessionChange(command);
					orynTurns.refresh();
					// Clearing can close a paused run without an agent_end for its prompts or settle subscribers.
					promptResults.abortOpen();
					void settleWatcher.check();
					return success(id, "clear_context", { droppedCount: result.droppedCount });
				} finally {
					clearingContext = undefined;
					clear.resolve();
				}
			}

			case "new_session":
			case "drop_session":
			case "switch_session":
			case "branch":
			case "fork": {
				// RPC 不像 TUI 那样交接 vibe 的 worker 和工具集。切换前先拒绝，不能把只读工具带到目标会话。
				if (vibeModeController.enabled && (command.type === "switch_session" || command.type === "branch")) {
					return error(id, command.type, "Exit vibe mode first.");
				}
				// Fast refusal before the goal controller voids a waiting continuation;
				// fork() repeats the check after each of its own awaits.
				if (command.type === "fork" && session.isBusyForSnapshot) {
					return error(id, "fork", new SessionBusyError("fork the session").message, "session_busy");
				}
				// A manual compaction or handoff no longer holds the queue; branching under it would
				// land its write in the new session file.
				if (command.type === "branch" && (session.isCompacting || session.isBackgroundCompacting)) {
					return error(id, "branch", new SessionBusyError("branch the session").message, "session_busy");
				}
				const rawRequestedModel =
					command.type === "switch_session"
						? await resolveRequestedRpcModel(session, command, watchCatalogRefresh)
						: undefined;
				const change: RpcSessionChangeCommand =
					command.type === "switch_session"
						? { ...command, sessionPath: await resolveRpcSessionPath(session.sessionManager, command) }
						: command;
				// Guard: refuse cross-kind switches (I3 — reject rather than degrade)
				if (change.type === "switch_session") {
					const targetKind = (await SessionManager.peekSessionKind(change.sessionPath)) ?? "agent";
					const ownKind = session.sessionManager.getHeader()?.kind ?? "agent";
					if (targetKind !== ownKind) {
						return error(
							id,
							"switch_session",
							`Cannot switch from ${ownKind} session to ${targetKind} session. Open the target session in a new tab instead.`,
							"session_kind_mismatch",
						);
					}
				}
				if (command.type === "new_session" && command.sessionId !== undefined) {
					await session.sessionManager.assertSessionIdAvailable(command.sessionId);
				}
				// Guard: refuse cross-kind switches (I3 — reject rather than degrade)
				if (change.type === "switch_session") {
					const targetKind = (await SessionManager.peekSessionKind(change.sessionPath)) ?? "agent";
					const ownKind = session.sessionManager.getHeader()?.kind ?? "agent";
					if (targetKind !== ownKind) {
						return error(
							id,
							"switch_session",
							`Cannot switch from ${ownKind} session to ${targetKind} session. Open the target session in a new tab instead.`,
							"session_kind_mismatch",
						);
					}
				}
				const requestedModel =
					change.type === "switch_session"
						? await planModelController.filterRequestedModelForSessionFile(change.sessionPath, rawRequestedModel)
						: undefined;
				// Validation first: a refused change must not cancel the running side question.
				await stopDictationForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				if (command.type === "branch" && command.interrupt) loopController.stopForHostAbort();
				using runEnd = watchRunEnd(session);
				let result: RpcSessionChangeResult | undefined;
				planSwitchRestoresJournal = change.type === "switch_session";
				try {
					result = await handleRpcSessionChange(session, change, subagentRegistry, requestedModel);
				} catch (err) {
					// fork() refuses when work started while its transition awaited.
					if (err instanceof SessionBusyError) return error(id, command.type, err.message, "session_busy");
					throw err;
				} finally {
					planSwitchRestoresJournal = false;
					// Branch and fork switch files in-process without detaching a run (fork requires idle). A change that
					// throws detached the run if it ended the run that was open when it began (a switch that fails after
					// it cancelled the session's jobs closes that run without an agent_end, even when a session_switch
					// hook has started another turn since), or if no turn streams any more. A refusal (vibe mode, for
					// example) throws before the change stops the turn, so the turn's agent_end still comes.
					const detaches = command.type !== "branch" && command.type !== "fork";
					await goalController.endSessionChange({
						detachedRun: detaches && (result ? !result.data.cancelled : runEnd.ended || !session.isStreaming),
					});
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
				}
				if (!result.data.cancelled) {
					inputGate.commitSessionChange(command);
					orynTurns.refresh();
					if (rpcRuntimeOverriddenPaths.size > 0 && command.type !== "branch" && command.type !== "fork") {
						for (const settingPath of rpcRuntimeOverriddenPaths) {
							lookupSetting(settingPath)?.clearOverride(session.settings);
						}
						rpcRuntimeOverriddenPaths.clear();
					}
					// `branch` leaves a live run streaming to its normal yield; new/switch detach it.
					if (command.type !== "branch" && command.type !== "fork") promptResults.abortOpen();
					// The detached run publishes no agent_end to settle on.
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
					emitSessionInfoUpdate();
					await planModelController.reconcileAfterSessionOpen(() => planApprovalController.syncArmed());
					attachDesktopMesh();
				} else {
					planApprovalController.syncArmed();
				}
				return success(id, result.type, result.data);
			}

			case "navigate_tree": {
				if (typeof command.entryId !== "string") return error(id, "navigate_tree", "entryId must be a string");
				// Validation first: a refused navigation must not cancel the running side question or touch the goal.
				if (!session.sessionManager.getEntry(command.entryId)) {
					return error(id, "navigate_tree", `Entry ${command.entryId} not found`, "entry_not_found");
				}
				// As `fork`: a run would keep writing into the branch the leaf just left.
				if (session.isBusyForSnapshot) {
					const busy = new SessionBusyError("navigate the session tree");
					return error(id, "navigate_tree", busy.message, "session_busy");
				}
				// Held from the first await to the response, as a session change holds it.
				const releaseSettle = settleWatcher.hold();
				try {
					await btw.close();
					// A goal continuation waiting to start is held until the navigation ends, then resumes (same session).
					await goalController.beginSessionChange();
					let result: NavigateTreeResult;
					try {
						result = await session.navigateTree(command.entryId, {
							summarize: command.summarize === true,
							customInstructions:
								typeof command.customInstructions === "string" ? command.customInstructions : undefined,
							// Only to detect a re-answer, which moves nothing yet: refused below, since it needs a
							// picker here.
							allowAskReopen: true,
							// Rechecked after the summary: work may have started while it ran.
							requireIdle: true,
						});
					} catch (err) {
						if (err instanceof SessionBusyError) return error(id, "navigate_tree", err.message, "session_busy");
						throw err;
					} finally {
						await goalController.endSessionChange();
						// Respond only once a resumed continuation is scheduled.
						await goalController.settled();
					}
					if (result.reopenAsk) {
						return error(
							id,
							"navigate_tree",
							"Re-answering an ask is not available over RPC; select another entry",
							"ask_reanswer_unsupported",
						);
					}
					if (!result.cancelled && !result.aborted) {
						const flush = persistRpcLeaf(session);
						if (flush) await flush;
						preciseModeController.restore("leaf");
					}
					if (!result.cancelled) await reconcilePlanAfterSwitch();
					return success(id, "navigate_tree", {
						cancelled: result.cancelled,
						aborted: result.aborted,
						editorText: result.editorText,
					});
				} finally {
					releaseSettle();
				}
			}

			case "abort_branch_summary": {
				session.abortBranchSummary();
				return success(id, "abort_branch_summary");
			}

			case "set_label": {
				if (typeof command.entryId !== "string") return error(id, "set_label", "entryId must be a string");
				if (command.label !== undefined && typeof command.label !== "string") {
					return error(id, "set_label", "label must be a string");
				}
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return success(id, "set_label");
			}

			case "open_session": {
				const requestedModel = await resolveRequestedRpcModel(session, command, watchCatalogRefresh);
				// Validation first, as for the other session changes.
				const target = await findRpcOpenSessionTarget(session, command);
				if (!target.alreadyOpen && vibeModeController.enabled)
					return error(id, command.type, "Exit vibe mode first.");
				const request = await planModelController.resolveOpenSessionRequest(target, {
					model: requestedModel,
					thinkingLevel: command.thinkingLevel,
				});
				await stopDictationForSessionChange();
				const fileBeforeOpen = session.sessionFile;
				await btw.close();
				await goalController.beginSessionChange();
				let result: RpcOpenSessionResult | undefined;
				planSwitchRestoresJournal = true;
				try {
					result = await openRpcSession(session, target, subagentRegistry, request.apply.model);
				} finally {
					planSwitchRestoresJournal = false;
					// Opening the session that is already open leaves a live run going (see below).
					await goalController.endSessionChange({
						detachedRun: session.sessionFile !== fileBeforeOpen,
					});
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
				}
				if (!result.cancelled) {
					inputGate.commitSessionChange(command);
					orynTurns.refresh();
					// Opening the session that is already open switches nothing and leaves a live run
					// going. Any real open (switch or new) changes the file, even when an aliased path
					// reopens a transcript with the same id.
					if (session.sessionFile !== fileBeforeOpen) {
						promptResults.abortOpen();
						await planModelController.reconcileAfterSessionOpen(() => planApprovalController.syncArmed());
					} else {
						planApprovalController.syncArmed();
					}
					if (request.baseline) await planModelController.adoptOpenSessionBaseline(request.baseline);
					else if (request.apply.thinkingLevel !== undefined)
						session.setThinkingLevel(request.apply.thinkingLevel);
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
					emitSessionInfoUpdate();
					attachDesktopMesh();
				} else {
					planApprovalController.syncArmed();
				}
				return success(id, "open_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "sync_editor_draft": {
				if (command.sessionId !== session.sessionId || typeof command.text !== "string" || collabController.isGuest)
					return error(id, command.type, "Invalid editor snapshot");
				editorSnapshot = { sessionId: command.sessionId, text: command.text };
				return success(id, command.type);
			}
			case "ensure_local_directory": {
				if (collabController.isGuest)
					return error(id, command.type, "Session artifacts are only available to the host");
				const directory = session.localRoot;
				await fs.promises.mkdir(directory, { recursive: true });
				return success(id, command.type, { directory });
			}
			case "get_state": {
				const includeDump = command.includeDump === true;
				if (includeDump && session.hasPendingDeferredExtensions) {
					await session.loadDeferredExtensions();
				}
				// A goal exit triggered by the last turn restores tools asynchronously; report after it.
				await goalController.settled();
				const queuedMessages = session.getQueuedMessages();
				const remote = collabController.guestState;
				const configuredThinking = remote
					? (remote.thinkingConfigured ?? remote.thinkingLevel)
					: session.configuredThinkingLevel();
				const advisorOverview = session.getAdvisorStatusOverview();
				const state: RpcSessionState = {
					collab: collabController.state,
					model: session.model,
					thinkingLevel: remote ? remote.thinkingLevel : session.thinkingLevel,
					thinkingConfigured: configuredThinking,
					availableThinkingLevels: [...session.getAvailableThinkingLevels()],
					configuredThinkingLevel: configuredThinking,
					thinkingLevels: session.getAvailableEffortSelectors(),
					isStreaming: remote?.isStreaming ?? session.isStreaming,
					isCompacting: session.isCompacting,
					isBackgroundCompacting: session.isBackgroundCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					interruptMode: session.interruptMode,
					steeringTarget: cfgSteeringTarget.get(session.settings),
					continueShortcuts: [...cfgContinueShortcuts.get(session.settings)],
					sessionFile: session.sessionFile,
					cwd: session.sessionManager.getCwd(),
					sessionId: session.sessionManager.getSessionId(),
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					autoRetryEnabled: session.autoRetryEnabled,
					supportsRetryWithoutToolReplay: true,
					queuedMessageCount: session.queuedMessageCount,
					hasPendingAsyncWork: session.wakeSources !== undefined,
					// A scheduled goal continuation will start a turn: not settled. A "not settled"
					// answer opens a stretch that `session_settled` closes.
					isSettled: settleWatcher.isSettled(),
					queuedMessages: {
						steering: [...queuedMessages.steering],
						followUp: [...queuedMessages.followUp],
						liveSteered: queuedMessages.liveSteered,
					},
					todoPhases: session.getVisibleTodoPhases(),
					fastModeEnabled: session.isFastModeEnabled(),
					planModeEnabled: session.getPlanModeState()?.enabled === true,
					tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
					fastModeActive: session.isFastModeActive(),
					fastModeSupported: session.isFastModeSupported(),
					ultrafastSupported: session.isUltrafastModeSupported(),
					ultrafastEnabled: session.isUltrafastModeEnabled(),
					fastModeUltrafast: session.isUltrafastModeEnabled(),
					extendedContextEnabled: cfgExtendedContext.get(session.settings),
					computerActive: session.getEvalPreludes().some(prelude => prelude.name === COMPUTER_PRELUDE.name),
					dictationAvailable: isDictationAvailable(
						session.settings,
						session.modelRegistry,
						session.model?.provider,
					),
					slowModeSupported: session.isSlowModeSupported(),
					slowModeEnabled: session.isSlowModeEnabled(),
					slowModeScope: session.getSlowModeScope(),
					usageLimit: session.getUsageLimitState(),
					preferredModel: remote ? null : (session.preferredModel ?? null),
					sampling: buildRpcSamplingState(session),
					advisorEnabled: advisorOverview.configured,
					// Stopping the runtime keeps the last statuses for the status line; a disabled advisor reports no roster.
					advisors: advisorOverview.configured
						? advisorOverview.advisors.map(({ name, status, model }) => ({ name, status, model }))
						: [],
					messageCount: session.messages.length,
					...(includeDump
						? {
								systemPrompt: session.systemPrompt,
								dumpTools: session.agent.state.tools.map(tool => ({
									name: tool.name,
									description: tool.description,
									parameters: toolWireSchema(tool),
									examples: tool.examples,
								})),
							}
						: {}),
					contextUsage: session.getContextUsage(),
					compactionCount: session.sessionManager.getCompactionCount(),
					scheduledPrompts: [...session.scheduledPrompts.prompts],
					preciseModeEnabled: preciseModeController.enabled,
					orynTurn: orynTurns.current,
					...(orynTurns.next ? { orynNext: orynTurns.next } : {}),
					pendingColdCompaction: session.getPendingColdCompaction() ?? null,
					activeModelPreset: buildRpcActiveModelPreset(session.settings),
					defaultModelPreset: cfgModelPreset.get(session.settings) ?? null,
					modelPresets: modelPresetsState(session.settings),
					compactionBoundaries: session.compactionBoundaries,
					prewalkArmed: session.getPrewalkState() !== undefined,
					agentsPaused: agentPauseGate.paused,
					agentsPausedAt: agentPauseGate.pausedAt,
					kind: session.sessionManager.getHeader()?.kind,
					goal: session.getGoalModeState() ?? null,
					idleMaintenance: session.idleMaintenancePlan,
					loop: loopController.state,
				};
				return success(id, "get_state", state);
			}

			case "set_fast_mode": {
				if (collabController.isGuest) {
					return error(id, "set_fast_mode", "Only the collaboration host can change fast mode.");
				}
				if (
					typeof command.enabled !== "boolean" ||
					(command.ultrafast !== undefined && typeof command.ultrafast !== "boolean") ||
					(command.ultrafast && !command.enabled)
				) {
					return error(id, "set_fast_mode", "Ultrafast requires an enabled fast mode.");
				}
				const supported = command.ultrafast ? session.setUltrafastMode(true) : session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(
						id,
						"set_fast_mode",
						command.ultrafast
							? "Ultrafast is unavailable for the current model."
							: "Fast mode is unavailable for the current model.",
					);
				}
				return success(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
					ultrafast: session.isUltrafastModeEnabled(),
				});
			}

			case "set_ultrafast_mode": {
				// 与 set_slow_mode 一致：非布尔的 enabled 直接拒绝，不改动档位。
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_ultrafast_mode", "set_ultrafast_mode requires boolean enabled");
				}
				const supported = session.setUltrafastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_ultrafast_mode", "Ultrafast is unavailable for the current model.");
				}
				return success(id, "set_ultrafast_mode", {
					enabled: session.isUltrafastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "set_slow_mode": {
				if (collabController.isGuest) {
					return error(id, "set_slow_mode", "Only the collaboration host can change slow mode.");
				}
				// A truthy non-boolean must not flip a persisted global setting.
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_slow_mode", "set_slow_mode requires boolean enabled");
				}
				const supported = session.setSlowMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_slow_mode", "Slow mode is unavailable for the current model.");
				}
				return success(id, "set_slow_mode", {
					enabled: session.isSlowModeEnabled(),
				});
			}

			case "set_sampling_override": {
				if (collabController.isGuest) {
					return error(id, "set_sampling_override", "Only the collaboration host can change sampling overrides.");
				}
				const { parameter, value } = command;
				if (parameter !== "temperature" && parameter !== "topP" && parameter !== "topK") {
					return error(id, "set_sampling_override", "Invalid sampling parameter.");
				}
				if (value !== null) {
					if (typeof value !== "number" || !Number.isFinite(value)) {
						return error(id, "set_sampling_override", "Sampling value must be a finite number or null.");
					}
					if (parameter === "temperature" && value < 0) {
						return error(id, "set_sampling_override", "temperature must be >= 0.");
					}
					if (parameter === "topP" && (value < 0 || value > 1)) {
						return error(id, "set_sampling_override", "topP must be between 0 and 1.");
					}
					if (parameter === "topK" && (!Number.isSafeInteger(value) || value < 0)) {
						return error(id, "set_sampling_override", "topK must be a non-negative integer.");
					}
				}
				await session.setSamplingOverride(parameter, value === null ? undefined : value);
				return success(id, "set_sampling_override", buildRpcSamplingState(session));
			}

			case "get_session_oauth_accounts": {
				if (collabController.isGuest) {
					return success(id, "get_session_oauth_accounts", null);
				}
				try {
					const list = await session.listCurrentProviderOAuthAccounts();
					if (!list) return success(id, "get_session_oauth_accounts", null);
					const providerName =
						getOAuthProviders().find(candidate => candidate.id === list.provider)?.name ?? list.provider;
					const sticky = session.modelRegistry.authStorage.sessions.sticky?.(list.provider, session.sessionId);
					const accounts = toSessionPinAccounts(list.accounts).map(account => ({
						credentialId: account.credentialId,
						label: account.label,
						active: account.active,
						...(account.email ? { email: account.email } : {}),
						...(account.accountId ? { accountId: account.accountId } : {}),
					}));
					return success(id, "get_session_oauth_accounts", {
						provider: list.provider,
						providerName,
						pinned: sticky?.explicit === true,
						accounts,
					});
				} catch (err: unknown) {
					return error(id, "get_session_oauth_accounts", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_session_oauth_account": {
				if (collabController.isGuest) {
					return error(
						id,
						"set_session_oauth_account",
						"OAuth account pinning is only available on the collaboration host.",
					);
				}
				if (session.isStreaming) {
					return error(id, "set_session_oauth_account", "Cannot change account pin while streaming.");
				}
				if (command.credentialId === null) {
					const changed = session.unpinCurrentProviderOAuthAccount();
					return success(id, "set_session_oauth_account", { pinned: false, changed });
				}
				if (typeof command.credentialId !== "number" || !Number.isSafeInteger(command.credentialId)) {
					return error(id, "set_session_oauth_account", "credentialId must be an integer or null.");
				}
				const changed = session.pinCurrentProviderOAuthAccount(command.credentialId);
				if (!changed) {
					return error(id, "set_session_oauth_account", "Could not pin the selected OAuth account.");
				}
				return success(id, "set_session_oauth_account", { pinned: true, changed: true });
			}

			case "goal": {
				try {
					return success(id, "goal", await goalController.handle(command));
				} catch (goalError) {
					return error(id, "goal", goalError instanceof Error ? goalError.message : String(goalError));
				}
			}

			case "set_ask_dialog":
				return setAskDialog(command);

			case "get_available_commands": {
				return success(id, "get_available_commands", {
					commands: await getAvailableCommands(),
				});
			}

			// Dynamic slash-command argument candidates (MCP server names, /move
			// directories). Static subcommand data rides get_available_commands.
			case "get_command_arg_completions": {
				try {
					const items = await buildRpcCommandArgCompletions(
						session.sessionManager.getCwd(),
						command.command,
						command.prefix,
						collabController.guestState?.model ?? session.model,
					);
					return success(id, "get_command_arg_completions", {
						items: items ?? [],
					});
				} catch (err) {
					return error(id, "get_command_arg_completions", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_entries": {
				try {
					return success(
						id,
						"get_entries",
						selectRpcEntries(
							session.sessionManager.getEntries(),
							session.sessionManager.getLeafId(),
							command.since,
						),
					);
				} catch (err) {
					return error(id, "get_entries", err instanceof Error ? err.message : String(err), "unknown_since");
				}
			}

			case "get_tree": {
				return success(id, "get_tree", {
					tree: session.sessionManager.getTree(),
					leafId: session.sessionManager.getLeafId(),
				});
			}

			case "set_todos": {
				session.commitTodoPhases(command.phases);
				const phases = session.getTodoPhases();
				return success(id, "set_todos", { todoPhases: phases });
			}

			case "set_host_tools": {
				const tools = normalizeHostToolDefinitions(command.tools);
				hostTools = hostToolBridge.setTools(tools);
				await refreshRpcTools();
				return success(id, "set_host_tools", {
					toolNames: tools.map(tool => tool.name),
				});
			}

			case "live_start":
			case "live_connect": {
				const sdpOffer = command.type === "live_connect" ? command.sdpOffer : undefined;
				// The frame is untyped input: without an offer, live_connect would open the host microphone.
				if (command.type === "live_connect" && (typeof sdpOffer !== "string" || !sdpOffer.trim())) {
					return error(id, command.type, "live_connect requires a non-empty sdpOffer");
				}
				if (dictationBridge.active) return error(id, command.type, "End dictation before starting live voice");
				if (sessionChangesInProgress > 0 || shutdownState.requested)
					return error(id, command.type, "Session is changing or shutting down");
				// The realtime call takes the microphone; a host dictation in progress ends without its words.
				hostDictation.cancel();
				try {
					return success(
						id,
						command.type,
						await liveBridge.start({
							voice: command.voice,
							instructions: command.instructions,
							sdpOffer,
						}),
					);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "live_stop": {
				await liveBridge.stop();
				return success(id, "live_stop");
			}

			// =================================================================
			// Host dictation (the host's microphone; see rpc-host-dictation.ts)
			// =================================================================

			case "host_dictation_start": {
				try {
					return success(id, "host_dictation_start", await hostDictation.start());
				} catch (err) {
					return error(id, "host_dictation_start", err instanceof Error ? err.message : String(err));
				}
			}

			case "host_dictation_audio":
				hostDictation.pushAudio(command.pcm16Base64);
				return success(id, "host_dictation_audio");

			case "host_dictation_stop":
				await hostDictation.stop();
				return success(id, "host_dictation_stop");

			case "host_dictation_cancel":
				hostDictation.cancel();
				return success(id, "host_dictation_cancel");

			// =================================================================
			// Interactive terminals
			// =================================================================

			case "terminal_open":
				return success(
					id,
					"terminal_open",
					await terminalHost.open({ cols: command.cols, rows: command.rows, cwd: command.cwd }),
				);

			case "terminal_input":
				terminalHost.input(command.terminalId, command.data);
				return success(id, "terminal_input");

			case "terminal_resize":
				terminalHost.resize(command.terminalId, command.cols, command.rows);
				return success(id, "terminal_resize");

			case "terminal_close":
				terminalHost.close(command.terminalId);
				return success(id, "terminal_close");

			case "terminal_run_cli": {
				if (!TERMINAL_CLI_SUBCOMMANDS.has(command.subcommand)) {
					return error(id, "terminal_run_cli", `Unsupported subcommand: ${String(command.subcommand)}`);
				}
				const args = Array.isArray(command.args) ? command.args.filter(arg => typeof arg === "string") : [];
				const [application, ...entryArgs] = resolveCliEntryCmd();
				return success(
					id,
					"terminal_run_cli",
					await terminalHost.runArgv({
						title: ["omp", command.subcommand, ...args].join(" "),
						application: application as string,
						args: [...entryArgs, command.subcommand, ...args],
					}),
				);
			}

			case "tui_open": {
				if (command.surface !== "advisor_config") {
					return error(id, "tui_open", `Unknown surface: ${String(command.surface)}`);
				}
				const shown = Promise.withResolvers<void>();
				const notify = (level: "info" | "warning") => (message: string) =>
					session.emitNotice(level, message, "advisor");
				void showHostedComponent<void>(
					terminalHost,
					"Advisor configuration",
					async (_ui, _theme, _keybindings, done) => {
						try {
							return await createAdvisorConfigOverlay(
								{
									session,
									settings: session.settings,
									cwd: session.sessionManager.getCwd(),
									status: notify("info"),
									warn: notify("warning"),
									advisorsChanged: () => {},
								},
								() => done(undefined),
							);
						} finally {
							shown.resolve();
						}
					},
					{
						overlay: true,
						fullscreen: true,
					},
				).catch((cause: unknown) => {
					shown.resolve();
					session.emitNotice("error", cause instanceof Error ? cause.message : String(cause), "advisor");
				});
				await shown.promise;
				return success(id, "tui_open");
			}

			case "terminal_list":
				return success(id, "terminal_list", { terminals: terminalHost.list() });

			case "terminal_snapshot":
				return success(id, "terminal_snapshot", terminalHost.snapshot(command.terminalId));

			case "browser_host_start":
				return success(id, "browser_host_start", browserHost.start());

			case "browser_host_stop":
				browserHost.stop();
				return success(id, "browser_host_stop");

			case "terminal_configure": {
				rpcUiContext.nativeCustom = command.nativeCustom === true;
				rpcUiContext.interactiveTerminal = command.interactiveCommands
					? terminalHost.asInteractiveTerminal()
					: undefined;
				const wantsTool = command.agentTools === true;
				if (wantsTool !== (terminalTool !== undefined)) {
					terminalTool = wantsTool
						? new TerminalTool(terminalHost, {
								commandEnvironment: async () => {
									const { shell, env } = session.settings.getShellConfig();
									return {
										shell,
										cwd: session.sessionManager.getCwd(),
										env: interactivePtyEnv(env, { COLORTERM: "truecolor" }),
									};
								},
								bashApproval: () => session.getToolByName("bash")?.approval,
								sshCommand: async (destination, remoteCommand) => {
									const target = await resolveSshDestination(
										destination,
										session.sessionManager.getCwd(),
										session.settings,
									);
									return { application: "ssh", args: await buildInteractiveSshArgs(target, remoteCommand) };
								},
							})
						: undefined;
					await refreshRpcTools();
				}
				return success(id, "terminal_configure", {
					interactiveCommands: rpcUiContext.interactiveTerminal !== undefined,
					agentTools: terminalTool !== undefined,
				});
			}

			case "live_mute": {
				try {
					return success(id, "live_mute", liveBridge.setMuted(command.muted));
				} catch (err) {
					return error(id, "live_mute", err instanceof Error ? err.message : String(err));
				}
			}

			case "dictation_start": {
				if (liveBridge.active) return error(id, "dictation_start", "End live voice before starting dictation");
				if (hostDictation.state !== "idle")
					return error(id, "dictation_start", "End dictation before starting another");
				if (sessionChangesInProgress > 0 || shutdownState.requested)
					return error(id, "dictation_start", "Session is changing or shutting down");
				if (!cfgSttEnabled.get(session.settings))
					return error(id, "dictation_start", "Speech-to-text is disabled. Enable it in settings: stt.enabled");
				await dictationBridge.start(command.captureId);
				return success(id, "dictation_start");
			}

			case "dictation_stop": {
				return success(id, "dictation_stop", await dictationBridge.stop());
			}

			case "set_host_uri_schemes": {
				try {
					const schemes = hostUriBridge.setSchemes(command.schemes);
					return success(id, "set_host_uri_schemes", { schemes });
				} catch (err) {
					return error(id, "set_host_uri_schemes", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_subscription": {
				if (!subagentRegistry) {
					return error(id, "set_subagent_subscription", "Subagent event bus is unavailable");
				}
				if (!isSubagentSubscriptionLevel(command.level)) {
					return error(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
					);
				}
				subagentRegistry.setSubscriptionLevel(command.level);
				return success(id, "set_subagent_subscription", {
					level: subagentRegistry.getSubscriptionLevel(),
				});
			}

			case "set_event_filter": {
				const events = command.events;
				if (
					events !== null &&
					(!Array.isArray(events) || !events.every(event => typeof event === "string" && event.length > 0))
				) {
					return error(id, "set_event_filter", "events must be null or an array of non-empty event type strings");
				}
				const messageUpdates = command.messageUpdates === undefined ? "full" : command.messageUpdates;
				if (messageUpdates !== "full" && messageUpdates !== "delta") {
					return error(id, "set_event_filter", 'messageUpdates must be "full" or "delta"');
				}
				subagentRegistry?.setMessageUpdates(messageUpdates);
				return success(id, "set_event_filter", {
					events: sessionEvents.setFilter(events, messageUpdates),
					messageUpdates,
				});
			}

			case "get_subagents": {
				if (!subagentRegistry) {
					return error(id, "get_subagents", "Subagent event bus is unavailable");
				}
				await subagentRegistry.restorePersisted();
				return success(id, "get_subagents", {
					subagents: subagentRegistry.getSubagents(),
				});
			}

			case "get_subagent_messages": {
				if (!subagentRegistry) {
					return error(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return error(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					if (
						command.maxBytes !== undefined &&
						(!Number.isSafeInteger(command.maxBytes) || command.maxBytes < 1)
					) {
						return error(id, "get_subagent_messages", "maxBytes must be a positive integer");
					}
					if (command.includeEntries !== undefined && typeof command.includeEntries !== "boolean") {
						return error(id, "get_subagent_messages", "includeEntries must be a boolean");
					}
					await subagentRegistry.restorePersisted();
					const sessionFile = subagentRegistry.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(sessionFile, command.fromByte, {
						includeEntries: command.includeEntries,
						maxBytes: command.maxBytes,
					});
					return success(id, "get_subagent_messages", transcript);
				} catch (err) {
					return error(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			// Per-subagent lifecycle (TUI Agent Hub `x`/`r` parity): abort one
			// subagent without touching the main turn, or revive a parked one.
			case "abort_subagent": {
				if (collabController.abortRemoteAgent(command.agentId)) {
					return success(id, "abort_subagent", { ok: true });
				}
				return success(id, "abort_subagent", await applyRpcAbortSubagent(command.agentId));
			}

			case "revive_subagent": {
				if (session.isSessionTransitioning) await session.waitForSessionTransition();
				if (collabController.reviveRemoteAgent(command.agentId)) {
					return success(id, "revive_subagent", { ok: true });
				}
				return success(id, "revive_subagent", await applyRpcReviveSubagent(command.agentId));
			}

			case "cancel_subagent": {
				if (!subagentRegistry) {
					return error(id, "cancel_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "cancel_subagent", "`subagentId` must be a non-empty string.");
				}
				try {
					const cancelled = await handleRpcCancelSubagent(subagentRegistry, command.subagentId);
					return success(id, "cancel_subagent", { cancelled });
				} catch (err) {
					return error(id, "cancel_subagent", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_selection": {
				if (
					collabController.isGuest ||
					!subagentRegistry ||
					!resolveOwnedLiveSubagent(subagentRegistry, command.subagentId)
				) {
					return error(id, command.type, "This subagent is not running in the local session");
				}
				if (
					(command.field !== "model" && command.field !== "effort") ||
					typeof command.value !== "string" ||
					!command.value.trim()
				) {
					return error(id, command.type, "A model kind or effort is required");
				}
				return success(
					id,
					command.type,
					await session.updateChildAgentSelection(command.subagentId, command.field, command.value.trim()),
				);
			}

			case "steer_subagent": {
				if (!subagentRegistry) {
					return error(id, "steer_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "steer_subagent", "`subagentId` must be a non-empty string.");
				}
				// Oryn：带图时允许正文为空（与 `prompt` 一样）
				if (typeof command.message !== "string" || (!command.message.trim() && !command.images?.length)) {
					return error(id, "steer_subagent", "`message` is required for steer_subagent.");
				}
				const { subagentId, message, images } = command;
				const failure = await orynSubagentSteers.send(command.orynMessageId, subagentId, onAccepted =>
					handleRpcSteerSubagent(subagentRegistry, subagentId, message, images, onAccepted, command.orynInstance),
				);
				if (failure === undefined) return success(id, "steer_subagent");
				const code = failure === ORYN_SUBAGENT_CHANGED ? ORYN_SUBAGENT_CHANGED_CODE : undefined;
				return error(id, "steer_subagent", failure, code);
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				if (collabController.isGuest) {
					const result = await collabController.modelControl({
						action: "model",
						provider: command.provider,
						modelId: command.modelId,
						thinkingLevel: command.thinkingLevel,
						role: command.role,
					});
					if (result?.action !== "model")
						return error(id, command.type, "The collaboration host did not confirm the model");
					return success(id, command.type, result.model);
				}
				const model = await findRpcModel(session, command.provider, command.modelId, watchCatalogRefresh);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model, command.role);
				if (command.thinkingLevel !== undefined) session.setThinkingLevel(command.thinkingLevel);
				planModelController.clearPendingSwitch();
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				// Wire frames are cast, not shape-validated — reject a direction
				// outside the declared union before forwarding to the session.
				if (
					command.direction !== undefined &&
					command.direction !== "forward" &&
					command.direction !== "backward"
				) {
					return error(
						id,
						"cycle_model",
						`Invalid direction: ${command.direction}. Expected "forward" or "backward".`,
					);
				}
				if (collabController.isGuest) {
					if (collabController.state.readOnly) {
						return error(id, "cycle_model", "Model controls require a writable collaboration link");
					}
					const listed = await collabController.modelControl({ action: "list" });
					if (listed?.action !== "list") {
						return error(id, "cycle_model", "The collaboration host did not return models");
					}
					const models = listed.models;
					if (models.length < 2) return success(id, "cycle_model", null);
					const active = collabController.guestState?.model ?? session.model;
					const currentIndex = active ? models.findIndex(m => routedModelsAreEqual(m, active)) : -1;
					const delta = command.direction === "backward" ? -1 : 1;
					const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + models.length) % models.length;
					const nextModel = models[nextIndex]!;
					const switched = await collabController.modelControl({
						action: "model",
						provider: nextModel.provider,
						modelId: nextModel.id,
					});
					if (switched?.action !== "model") {
						return error(id, "cycle_model", "The collaboration host did not confirm the model change");
					}
					return success(id, "cycle_model", {
						model: switched.model,
						thinkingLevel:
							switched.thinkingLevel ??
							(collabController.guestState
								? (collabController.guestState.thinkingLevel ?? ThinkingLevel.Off)
								: session.thinkingLevel),
						isScoped: false,
					});
				}
				const result = await session.cycleModel(command.direction);
				if (!result) {
					return success(id, "cycle_model", null);
				}
				planModelController.clearPendingSwitch();
				return success(id, "cycle_model", result);
			}

			case "oryn_select_model": {
				try {
					const selected = await handleOrynSelectModel(session, command, {
						adoptStartupRole: (role, thinkingLevel) => planModelController.adoptStartupRole(role, thinkingLevel),
					});
					if (!selected.baseline) planModelController.clearPendingSwitch();
					return success(id, "oryn_select_model", selected);
				} catch (err) {
					return error(id, "oryn_select_model", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_mark_session_start": {
				try {
					const marked = await handleOrynMarkSessionStart(session, command, record =>
						planModelController.adoptSessionStartRecord(record),
					);
					return success(id, "oryn_mark_session_start", marked);
				} catch (err) {
					return error(id, "oryn_mark_session_start", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_available_models": {
				if (collabController.isGuest) {
					if (collabController.state.readOnly) {
						return success(id, command.type, {
							models: [],
							discoveryStates: [],
							refreshPending: false,
							generation: modelCatalogSnapshot(false).generation,
						});
					}
					const result = await collabController.modelControl({ action: "list" });
					if (result?.action !== "list")
						return error(id, command.type, "The collaboration host did not return models");
					return success(id, command.type, {
						models: result.models,
						discoveryStates: [],
						refreshPending: false,
						generation: modelCatalogSnapshot(false).generation,
					});
				}
				const result = await refreshModelCatalog(command.forceRefresh === true);
				return success(id, "get_available_models", result);
			}

			case "discover_provider_models": {
				const models = await session.modelRegistry.listEndpointModels(
					{
						provider: command.provider ?? "custom",
						api: command.api as Api,
						baseUrl: command.baseUrl,
						authHeader: command.authHeader,
						headers: await resolveConfigHeaders(command.headers),
						discovery: { type: command.discoveryType ?? "openai-models-list", timeoutMs: command.timeoutMs },
					},
					{ apiKey: command.apiKey, useSavedCredential: command.provider !== undefined },
				);
				return success(id, "discover_provider_models", {
					models: models.map(model => ({
						id: model.id,
						name: model.name,
						reasoning: model.reasoning,
						input: model.input,
						...reportedModelLimits(model),
					})),
				});
			}

			case "get_model_picker": {
				const limit = command.limit ?? DEFAULT_MODEL_PICKER_LIMIT;
				if (!Number.isInteger(limit) || limit < 1) {
					return error(id, "get_model_picker", "`limit` must be a positive integer.");
				}
				if (collabController.isGuest) {
					if (collabController.state.readOnly) {
						return success(id, "get_model_picker", { rows: [], recent: 0, total: 0, preferredModel: null });
					}
					const rawQuery = typeof command.query === "string" ? command.query.trim().toLowerCase() : "";
					if (rawQuery.startsWith("@")) {
						return success(id, "get_model_picker", { rows: [], recent: 0, total: 0, preferredModel: null });
					}
					const listed = await collabController.modelControl({ action: "list" });
					if (listed?.action !== "list") {
						return error(id, "get_model_picker", "The collaboration host did not return models");
					}
					const activeModel = collabController.guestState?.model ?? session.model;
					const activeLevel = collabController.guestState
						? (collabController.guestState.thinkingConfigured ??
							collabController.guestState.thinkingLevel ??
							ThinkingLevel.Off)
						: session.configuredThinkingLevel();
					const contextTokens = collabController.guestState?.contextUsage?.tokens ?? 0;
					const tokens = rawQuery.split(/\s+/).filter(Boolean);
					const matched = listed.models.filter(model => {
						if (tokens.length === 0) return true;
						const hay = `${model.provider}/${model.id} ${model.name}`.toLowerCase();
						return tokens.every(tok => hay.includes(tok));
					});
					const rows = matched.slice(0, limit).map(model => {
						const slider = thinkingSlider(model, activeLevel);
						const current = activeModel ? routedModelsAreEqual(model, activeModel) : false;
						const overContext =
							contextTokens > 0 && typeof model.contextWindow === "number" && model.contextWindow > 0
								? contextTokens > model.contextWindow
								: false;
						return {
							provider: model.provider,
							id: model.id,
							name: model.name,
							...(slider.disabled ? {} : { thinking: [...slider.steps], thinkingLevel: slider.value }),
							...(current ? { current: true } : {}),
							...(overContext ? { overContext: true } : {}),
						};
					});
					return success(id, "get_model_picker", { rows, recent: 0, total: matched.length, preferredModel: null });
				}
				if (session.modelRegistry.isBackgroundRefreshPending()) {
					const refresh = session.modelRegistry.awaitBackgroundRefresh();
					if (session.getAvailableModels().length > 0) {
						// Models are already available: return immediately instead of stalling the
						// serial RPC queue on slow provider discovery; push catalog updates as they land.
						watchCatalogRefresh(refresh);
					} else {
						const completed = await awaitDiscoveryBounded(refresh);
						if (!completed) watchCatalogRefresh(refresh);
					}
				}
				return success(id, "get_model_picker", modelPicker.query(command.query ?? "", limit));
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				if (collabController.isGuest) {
					const result = await collabController.modelControl({ action: "effort", level: command.level });
					if (result?.action !== "effort")
						return error(id, command.type, "The collaboration host did not confirm the thinking level");
					return success(id, command.type, {
						thinkingLevel: result.thinkingLevel,
						thinkingConfigured: result.thinkingConfigured,
					});
				}
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level", {
					thinkingLevel: session.thinkingLevel,
					thinkingConfigured: session.configuredThinkingLevel(),
				});
			}

			case "cycle_thinking_level": {
				if (collabController.isGuest) {
					if (collabController.state.readOnly) {
						return error(id, "cycle_thinking_level", "Model controls require a writable collaboration link");
					}
					const hostModel = collabController.guestState?.model ?? session.model;
					const efforts = hostModel ? getSupportedEfforts(hostModel) : [];
					if (efforts.length === 0) return success(id, "cycle_thinking_level", null);
					const levels: Array<ThinkingLevel | "auto"> = canTurnThinkingOff(hostModel)
						? [ThinkingLevel.Off, "auto", ...efforts]
						: ["auto", ...efforts];
					const rawCurrent = collabController.guestState
						? (collabController.guestState.thinkingConfigured ??
							collabController.guestState.thinkingLevel ??
							ThinkingLevel.Off)
						: (session.configuredThinkingLevel() ?? ThinkingLevel.Off);
					const current = rawCurrent === ThinkingLevel.Inherit ? ThinkingLevel.Off : rawCurrent;
					const currentIndex = levels.indexOf(current);
					const next = levels[(currentIndex + 1) % levels.length]!;
					const result = await collabController.modelControl({ action: "effort", level: next });
					if (result?.action !== "effort") {
						return error(id, "cycle_thinking_level", "The collaboration host did not confirm the thinking level");
					}
					return success(id, "cycle_thinking_level", {
						level: result.thinkingConfigured ?? result.thinkingLevel ?? next,
					});
				}
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				if (collabController.isGuest) {
					const hostModel = collabController.guestState?.model ?? session.model;
					const efforts = hostModel ? getSupportedEfforts(hostModel) : [];
					const levels =
						efforts.length > 0
							? canTurnThinkingOff(hostModel)
								? [ThinkingLevel.Off, ...efforts]
								: [...efforts]
							: [ThinkingLevel.Off];
					return success(id, "get_available_thinking_levels", { levels });
				}
				// Pi-compatible discovery: the selectable levels for the live model,
				// including `off` where the model can stop thinking (the
				// effort-only helper excludes it). OMP-only `auto`/`inherit` are
				// intentionally omitted — that selector stays an OMP dialect.
				return success(id, "get_available_thinking_levels", {
					levels: canTurnThinkingOff(session.model)
						? [ThinkingLevel.Off, ...session.getAvailableThinkingLevels()]
						: [...session.getAvailableThinkingLevels()],
				});
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_interrupt_mode");
			}

			case "dequeue": {
				// Preserve delivery lanes and cross-lane enqueue order so a remote
				// editor can pull back the newest message and re-queue the rest
				// without demoting steers to follow-ups.
				const messages = promptResults.withdraw(() => session.clearQueueWithDelivery());
				return success(id, "dequeue", { messages });
			}

			case "get_queue": {
				return success(id, "get_queue", applyRpcGetQueue(session));
			}

			case "queue_edit": {
				try {
					return success(id, "queue_edit", applyRpcQueueEdit(session, command.queueId, command.text));
				} catch (err) {
					return error(id, "queue_edit", err instanceof Error ? err.message : String(err));
				}
			}

			case "queue_remove": {
				try {
					return success(
						id,
						"queue_remove",
						promptResults.withdraw(() => applyRpcQueueRemove(session, command.queueId)),
					);
				} catch (err) {
					return error(id, "queue_remove", err instanceof Error ? err.message : String(err));
				}
			}

			case "queue_move": {
				try {
					return success(
						id,
						"queue_move",
						applyRpcQueueMove(session, command.queueId, command.toIndex, command.toLane),
					);
				} catch (err) {
					return error(id, "queue_move", err instanceof Error ? err.message : String(err));
				}
			}

			case "queue_clear": {
				return success(
					id,
					"queue_clear",
					promptResults.withdraw(() => applyRpcQueueClear(session, command.lane)),
				);
			}

			case "get_subagent_queue":
			case "subagent_queue_remove": {
				if (!subagentRegistry) return error(id, command.type, "Subagent event bus is unavailable");
				try {
					return command.type === "get_subagent_queue"
						? success(id, command.type, orynSubagentSteers.list(subagentRegistry, command.subagentId))
						: success(
								id,
								command.type,
								await orynSubagentSteers.remove(subagentRegistry, command.subagentId, command.messageId),
							);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Cache warming
			// =================================================================

			case "set_cache_warming": {
				if (!CACHE_WARMING_MODES.includes(command.mode)) {
					return error(id, "set_cache_warming", `Invalid cache warming mode: ${String(command.mode)}`);
				}
				const mode = session.setCacheWarmingMode(command.mode);
				return success(id, "set_cache_warming", { mode });
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// TUI /retry parity: retry the last failed assistant turn. Distinct
			// from abort_retry (cancels a scheduled auto-retry) and from the GUI's
			// client-side re-send (this knows what "failed turn" means).
			case "retry": {
				if (command.replayTools !== undefined && typeof command.replayTools !== "boolean") {
					return error(id, "retry", "replayTools must be a boolean");
				}
				const didRetry = await session.retry(command);
				return success(id, "retry", { retried: didRetry });
			}

			// =================================================================
			// One-shot session actions (TUI /prewalk /fresh /shake
			// /reload-plugins /force parity)
			// =================================================================

			// /prewalk: arm/disarm the next-action model switch. Resolution and
			// auth failures land as ordinary errors (the TUI's usage() path).
			case "set_prewalk": {
				try {
					return success(id, "set_prewalk", applyRpcSetPrewalk(session, command.enabled));
				} catch (err) {
					return error(id, "set_prewalk", err instanceof Error ? err.message : String(err));
				}
			}

			// /fresh: reset provider stream state. Same busy boundary as
			// clear_context — the TUI refuses mid-stream too.
			case "fresh": {
				const result = applyRpcFresh(session);
				if (!result) {
					return error(id, "fresh", "Session is busy (streaming or foreground execution in flight)", "busy");
				}
				await btw.close();
				return success(id, "fresh", result);
			}

			// /shake elide|images: `removed` carries the TUI's one-line summary.
			case "shake_context": {
				try {
					return success(id, "shake_context", await applyRpcShakeContext(session, command.mode));
				} catch (err) {
					return error(id, "shake_context", err instanceof Error ? err.message : String(err));
				}
			}

			// /reload-plugins: full reload incl. MCP reconnect (#7189 parity);
			// data carries the post-reload counts for the GUI toast.
			case "reload_plugins": {
				return success(id, "reload_plugins", await reloadPluginState());
			}

			// /reload [tree] [keep]: reloads context sources (prompt files, rules,
			// skills, agents, commands, MCP) and folds head unless `keep: true`.
			case "reload": {
				const keep = command.keep === true;
				const tree = command.tree === true;
				const result = await serializePluginReload(async () => {
					let counts: RpcReloadPluginsResult = { plugins: 0, skills: 0, commands: 0 };
					const { head, errors } = await session.reloadAll(async () => {
						const extensions = await session.extensionRunner?.reloadExtensions();
						counts = await runReloadPluginsNow({ restartExtensions: false });
						return extensions;
					}, keep);
					if (errors.length) throw new Error(errors.map(error => error.error).join("\n"));
					const subagents = tree ? await session.reloadSubagents(keep) : undefined;
					return {
						...counts,
						changed: head !== "unchanged",
						headChangeHeld: session.headChangeHeld,
						...(subagents ? { subagents } : {}),
					};
				});
				return success(id, "reload", result);
			}

			// /force + GUI clear: unknown/inactive tool names land as errors
			// (the TUI's usage() path); the response reports the post-state.
			case "set_force_tool": {
				try {
					if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
					return success(id, "set_force_tool", applyRpcSetForceTool(session, command));
				} catch (err) {
					return error(id, "set_force_tool", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_force_tool": {
				return success(id, "get_force_tool", applyRpcGetForceTool(session));
			}

			// Write a large paste to the session's local:// store; the name
			// counter is allocated here so concurrent GUI windows never collide.
			case "write_local_paste": {
				try {
					return success(id, "write_local_paste", await applyRpcWriteLocalPaste(session, command.content));
				} catch (err) {
					return error(id, "write_local_paste", err instanceof Error ? err.message : String(err));
				}
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
				if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
					return error(id, "bash", "excludeFromContext must be a boolean");
				}
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Eval
			// =================================================================

			case "eval": {
				// Same user-eval path as the TUI `$`/`$$` composer modes
				// (AgentSession.executePython → EvalRunner): records the execution
				// message in session history, so the pythonExecution event flows to
				// the host like any other session event. Background-dispatched (see
				// dispatchRpcInputFrame) so a long cell never wedges the command queue.
				const language = command.language ?? "python";
				if (language !== "python") {
					return error(
						id,
						"eval",
						`Interactive eval supports only "python" today (got "${language}"); other backends are agent-tool-only`,
					);
				}
				const result = await session.executePython(command.code, undefined, {
					excludeFromContext: command.excluded === true,
				});
				return success(id, "eval", {
					language,
					code: command.code,
					output: result.output,
					exitCode: result.exitCode,
					cancelled: result.cancelled,
					truncated: result.truncated,
					excluded: command.excluded === true,
				});
			}

			case "abort_eval": {
				// TUI Esc parity (input-controller's isEvalRunning branch).
				session.abortEval();
				return success(id, "abort_eval");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				// A resumed session's persisted subagents count toward its credits from the first call.
				await session.hydratePersistedSubagents();
				const stats = session.getSessionStats();
				// `/session`'s Prompt Cache section; the TUI reads it off the session directly.
				const promptCache = session.getPromptCacheStatus();
				return success(id, "get_session_stats", {
					...stats,
					promptCache,
					localDirectory: collabController.isGuest ? undefined : session.localRoot,
				});
			}

			case "set_session_pinned": {
				const sessionId = command.sessionId.trim();
				if (!sessionId) return error(id, "set_session_pinned", "Session id cannot be empty");
				const pinned = await setSessionPinned(sessionId, command.pinned);
				return success(id, "set_session_pinned", { pinned });
			}

			case "get_chat_config": {
				if (!isChatSession(session.sessionManager)) return error(id, "get_chat_config", "Not a chat session");
				return success(id, "get_chat_config", chatConfig(session.sessionManager, session.settings));
			}

			case "set_chat_config": {
				if (!isChatSession(session.sessionManager)) return error(id, "set_chat_config", "Not a chat session");
				try {
					return success(id, "set_chat_config", await session.saveChatConfig(command.config));
				} catch (err) {
					return error(id, "set_chat_config", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_context_breakdown": {
				const breakdown = computeSessionContextCategories(session);
				if (!breakdown) {
					return error(
						id,
						"get_context_breakdown",
						"Context usage is unavailable: no model is selected or its context window is unknown",
					);
				}
				return success(id, "get_context_breakdown", breakdown);
			}

			case "get_session_lease": {
				const { sessionIds } = command;
				if (!Array.isArray(sessionIds) || !sessionIds.every(sessionId => typeof sessionId === "string")) {
					return error(id, "get_session_lease", "sessionIds must be an array of strings");
				}
				return success(id, "get_session_lease", await probeSessionLeasesAsync(sessionIds));
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "get_branch_messages": {
				const messages = session.getUserMessagesForBranching();
				return success(id, "get_branch_messages", { messages });
			}

			case "get_config_warnings": {
				return success(id, "get_config_warnings", { warnings: [...session.configWarnings] });
			}

			case "get_advisor_status": {
				const overview = session.getAdvisorStatusOverview();
				return success(id, "get_advisor_status", {
					configured: overview.configured,
					advisors: overview.advisors.map(({ name, status, yielded }) => ({ name, status, yielded })),
					cost: session.getAdvisorCost(),
					usingSubscription: session.isAdvisorUsingSubscription(),
				});
			}

			case "list_reset_credits": {
				const accounts = toResetSelectorAccounts(await session.listResetCredits()).map(account => ({
					label: account.label,
					provider: account.provider,
					providerLabel: account.providerLabel,
					availableCount: account.availableCount,
					redeemableCount: account.redeemableCount,
					target: account.target,
					active: account.active,
					error: account.error,
					unavailableReason: account.unavailableReason,
					expiresAt: account.expiresAt,
					...(account.creditLine ? { creditLine: account.creditLine } : {}),
					...(account.creditLines?.length ? { creditLines: account.creditLines } : {}),
				}));
				return success(id, "list_reset_credits", { accounts });
			}

			case "redeem_reset_credit": {
				const outcome = await session.redeemResetCredit(command.target);
				return success(id, "redeem_reset_credit", {
					ok: outcome.ok,
					code: outcome.code,
					message: describeRedeemOutcome(outcome, command.label),
				});
			}

			case "get_session_tree": {
				return success(id, "get_session_tree", buildRpcSessionTree(session));
			}

			// Independent new session from a history node (Codex-style "open in
			// new window from here"); does NOT switch the attached session.
			case "fork_from": {
				try {
					return success(id, "fork_from", await applyRpcForkFrom(session, command.entryId));
				} catch (err) {
					return error(id, "fork_from", err instanceof Error ? err.message : String(err));
				}
			}

			// Move the active leaf in place (TUI tree-selector Enter parity).
			case "switch_leaf": {
				if (session.isStreaming) {
					return error(id, "switch_leaf", "Session is busy (streaming)", "busy");
				}
				try {
					await btw.close();
					const result = await applyRpcSwitchLeaf(session, command, rpcUiContext);
					if (!result.cancelled && !result.aborted && !result.reopenAsk) {
						const flush = persistRpcLeaf(session);
						if (flush) await flush;
						preciseModeController.restore("leaf");
					}
					askReanswerAwaitingResumeLeafId = result.askReanswerCommitted ? result.activeLeafId : undefined;
					if (!result.cancelled) {
						await reconcilePlanAfterSwitch();
						syncPreciseModeFromSession();
					}
					return success(id, "switch_leaf", result);
				} catch (err) {
					askReanswerAwaitingResumeLeafId = undefined;
					if (err instanceof SessionBusyError) return error(id, "switch_leaf", err.message, "busy");
					return error(id, "switch_leaf", err instanceof Error ? err.message : String(err));
				}
			}

			case "resume_after_ask_reanswer": {
				const activeLeafId = session.sessionManager.getLeafId() ?? undefined;
				if (!askReanswerAwaitingResumeLeafId || activeLeafId !== askReanswerAwaitingResumeLeafId) {
					return error(
						id,
						"resume_after_ask_reanswer",
						"No committed ask re-answer is awaiting resume",
						"invalid_state",
					);
				}
				askReanswerAwaitingResumeLeafId = undefined;
				session.resumeAfterAskReanswer();
				return success(id, "resume_after_ask_reanswer");
			}

			case "get_themes": {
				const themes = await getAvailableThemesWithPaths();
				return success(id, "get_themes", { themes });
			}

			case "get_theme_colors": {
				try {
					const colors = await getResolvedThemeColors(command.name);
					return success(id, "get_theme_colors", {
						name: command.name,
						colors,
					});
				} catch (err) {
					return error(id, "get_theme_colors", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_transcript": {
				attachDesktopMesh();
				// Full display history (all messages on the active branch), NOT the
				// LLM context window that get_messages returns.
				const { messages, entryIds } = getCachedTranscriptMessages();
				return success(id, "get_transcript", {
					messages: readColdTransiently(() => attachRpcTranscriptEntryIds(messages, entryIds)),
				});
			}

			// =================================================================
			// Workspace directories (TUI /dirs /add-dir /remove-dir /move parity)
			// =================================================================

			case "get_directories": {
				return success(id, "get_directories", buildRpcWorkspaceDirectories(session));
			}

			case "add_directory": {
				try {
					return success(id, "add_directory", await applyRpcAddDirectory(session, command.path));
				} catch (err) {
					return workspaceError(id, "add_directory", err);
				}
			}

			case "remove_directory": {
				try {
					return success(id, "remove_directory", await applyRpcRemoveDirectory(session, command.path));
				} catch (err) {
					return workspaceError(id, "remove_directory", err);
				}
			}

			case "move_session": {
				try {
					const result = await applyRpcMoveSession(session, command.path, {
						applyCwdChange: async newCwd => {
							await rebindRpcSessionCwd(session, newCwd, () => runReloadPluginsNow({ asyncMcpReload: true }));
							attachDesktopMesh();
						},
					});
					attachDesktopMesh();
					emitSessionInfoUpdate();
					return success(id, "move_session", result);
				} catch (err) {
					attachDesktopMesh();
					return workspaceError(id, "move_session", err);
				}
			}

			// =================================================================
			// Git worktrees (GUI tab × worktree binding; plan/20 in the GUI repo)
			// =================================================================

			case "get_git_changes":
				return success(id, "get_git_changes", await getRpcGitChanges(session.sessionManager.getCwd()));
			case "get_git_diff":
				return success(id, "get_git_diff", await getRpcGitDiff(session.sessionManager.getCwd(), command.path));
			case "get_git_status": {
				return success(id, "get_git_status", await buildRpcGitStatus(session));
			}

			case "worktree_create": {
				try {
					return success(
						id,
						"worktree_create",
						await createRpcWorktree(session, {
							name: command.name,
							baseCwd: command.baseCwd,
							baseRef: command.baseRef,
						}),
					);
				} catch (err) {
					return worktreeError(id, "worktree_create", err);
				}
			}

			case "worktree_remove": {
				try {
					return success(
						id,
						"worktree_remove",
						await removeRpcWorktree(session, {
							path: command.path,
							force: command.force,
						}),
					);
				} catch (err) {
					return worktreeError(id, "worktree_remove", err);
				}
			}

			// =================================================================
			// Pull requests (GUI PR Center; plan/21 in the GUI repo)
			// =================================================================

			case "pr_repo": {
				return success(id, "pr_repo", await buildRpcPrRepo(session));
			}

			case "pr_list": {
				try {
					return success(
						id,
						"pr_list",
						await buildRpcPrList(session, {
							state: command.state,
							limit: command.limit,
						}),
					);
				} catch (err) {
					return prError(id, "pr_list", err);
				}
			}

			case "pr_get": {
				try {
					return success(id, "pr_get", await buildRpcPrDetail(session, { number: command.number }));
				} catch (err) {
					return prError(id, "pr_get", err);
				}
			}

			case "pr_diff": {
				try {
					return success(
						id,
						"pr_diff",
						await buildRpcPrFileDiff(session, {
							number: command.number,
							path: command.path,
						}),
					);
				} catch (err) {
					return prError(id, "pr_diff", err);
				}
			}

			case "pr_draft": {
				try {
					return success(
						id,
						"pr_draft",
						await buildRpcPrDraft(session, {
							base: command.base,
							head: command.head,
						}),
					);
				} catch (err) {
					return prError(id, "pr_draft", err);
				}
			}

			case "pr_create": {
				try {
					return success(
						id,
						"pr_create",
						await createRpcPr(session, {
							title: command.title,
							body: command.body,
							base: command.base,
							head: command.head,
							draft: command.draft,
						}),
					);
				} catch (err) {
					return prError(id, "pr_create", err);
				}
			}

			case "pr_checkout": {
				try {
					return success(id, "pr_checkout", await checkoutRpcPr(session, { number: command.number }));
				} catch (err) {
					return prError(id, "pr_checkout", err);
				}
			}

			// Foreign session import (Claude/Codex → OMP copy). Both run in the
			// background (dispatchRpcInputFrame) — listing scans the source,
			// importing converts a whole transcript.
			case "list_foreign_sessions": {
				try {
					return success(id, "list_foreign_sessions", {
						sessions: await buildRpcForeignSessionList(command.source),
					});
				} catch (err) {
					return error(
						id,
						"list_foreign_sessions",
						err instanceof Error ? err.message : String(err),
						"source_unavailable",
					);
				}
			}

			case "import_foreign_session": {
				try {
					return success(
						id,
						"import_foreign_session",
						await applyRpcImportForeignSession(session, command.source, command.foreignId),
					);
				} catch (err) {
					// Same source-outage failure class as list_foreign_sessions.
					return error(
						id,
						"import_foreign_session",
						err instanceof Error ? err.message : String(err),
						"source_unavailable",
					);
				}
			}

			case "transcribe_audio": {
				// GUI mic dictation: the host ships a canonical 16 kHz mono PCM16
				// WAV buffer (the STT pipeline's native rate — see the wire type).
				try {
					const { samples, sampleRate } = decodeVoiceWav(Buffer.from(command.audioBase64, "base64"));
					if (sampleRate !== 16_000) {
						return error(
							id,
							"transcribe_audio",
							`Unsupported sample rate ${sampleRate} Hz — transcribe_audio expects 16 kHz mono PCM16 WAV`,
						);
					}
					if (samples.length === 0) return success(id, "transcribe_audio", { text: "" });
					// Same resolution as the TUI stt-controller: stale/legacy keys
					// fall back to the SoTA default rather than failing.
					const pool = roleCandidatePool("dictation", session.settings, session.modelRegistry);
					const selectedId = resolveRoleChain("dictation", session.settings, pool)[0]?.model.id;
					const modelKey = resolveSttModelSpec(selectedId).key;
					const language = cfgSttLanguage.get(session.settings);
					const text = await sttClient.transcribe(modelKey, samples, {
						language: language || undefined,
					});
					return success(id, "transcribe_audio", { text });
				} catch (err: unknown) {
					return error(id, "transcribe_audio", err instanceof Error ? err.message : String(err));
				}
			}

			case "synthesize_speech": {
				// GUI speech output: synthesize to an in-memory WAV buffer instead
				// of device playback. Model/voice resolution mirrors the TUI
				// vocalizer (local model + `speech.voice` override).
				try {
					const text = command.text.trim();
					if (!text)
						return success(id, "synthesize_speech", {
							audioBase64: "",
							mimeType: "audio/wav",
						});
					const voice = cfgSpeechVoice.get(session.settings) || DEFAULT_TTS_VOICE;
					const modelKey = resolveLocalSpeechModelId({
						settings: session.settings,
						registry: session.modelRegistry,
					});
					const audio = await ttsClient.synthesize(modelKey, text, { voice });
					if (!audio) {
						return error(
							id,
							"synthesize_speech",
							"Local TTS model is unavailable — download it from the TUI speech settings first",
							"tts_unavailable",
						);
					}
					const wav = encodeWav(audio.pcm, audio.sampleRate);
					return success(id, "synthesize_speech", {
						audioBase64: Buffer.from(wav).toString("base64"),
						mimeType: "audio/wav",
					});
				} catch (err: unknown) {
					return error(id, "synthesize_speech", err instanceof Error ? err.message : String(err));
				}
			}

			case "debug": {
				try {
					const debugSession = {
						cwd: session.sessionManager.getCwd(),
						hasUI: true,
						settings: session.settings,
					} as ToolSession;
					const result = await new DebugTool(debugSession).execute(Snowflake.next() as string, command.params);
					return success(id, "debug", {
						content: result.content,
						details: result.details,
					});
				} catch (err: unknown) {
					return error(id, "debug", err instanceof Error ? err.message : String(err));
				}
			}

			case "collab_start": {
				try {
					return success(id, "collab_start", await collabController.start(command.relayUrl));
				} catch (err: unknown) {
					return error(id, "collab_start", err instanceof Error ? err.message : String(err));
				}
			}

			case "collab_join": {
				try {
					const result = await withSessionChange(async () => collabController.join(command.link));
					syncPreciseModeFromSession();
					attachDesktopMesh();
					return success(id, "collab_join", result);
				} catch (err: unknown) {
					return error(id, "collab_join", err instanceof Error ? err.message : String(err));
				}
			}

			case "collab_leave": {
				try {
					const result = await withSessionChange(async () => collabController.leave());
					attachDesktopMesh();
					return success(id, "collab_leave", result);
				} catch (err: unknown) {
					return error(id, "collab_leave", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_collab_state": {
				return success(id, "get_collab_state", collabController.state);
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "get_copy_targets": {
				return success(id, "get_copy_targets", {
					targets: buildCopyTargets(session),
				});
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				const currentPath = session.sessionFile ? path.resolve(session.sessionFile) : undefined;
				const targetPath = command.sessionPath ? path.resolve(command.sessionPath) : undefined;
				const renamingCurrent = targetPath === undefined || targetPath === currentPath;
				if (renamingCurrent && (session.isStreaming || session.isCompacting)) {
					return error(id, "set_session_name", "Cannot rename a session while it is running");
				}
				const applied = renamingCurrent
					? await session.setSessionName(name, "user")
					: await SessionManager.renameStoredSession(targetPath, name);
				if (!applied) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				return success(id, "set_session_name");
			}

			case "set_entry_label": {
				// TUI tree-selector Shift+L parity: set/clear a label on any entry.
				const entryId = command.entryId.trim();
				if (!entryId) {
					return error(id, "set_entry_label", "Entry id cannot be empty");
				}
				const label = typeof command.label === "string" && command.label.trim() ? command.label.trim() : undefined;
				try {
					session.sessionManager.appendLabelChange(entryId, label);
				} catch (cause) {
					return error(id, "set_entry_label", cause instanceof Error ? cause.message : String(cause));
				}
				return success(id, "set_entry_label");
			}

			case "handoff": {
				if (command.local) {
					if (command.customInstructions)
						return error(id, "handoff", "Local handoff does not take custom instructions");
					const manager = session.sessionManager;
					const savedPath = await saveLocalHandoff(manager.getBranchView(), manager.getCwd(), manager);
					return success(id, "handoff", savedPath ? { savedPath } : null);
				}
				await session.compact(command.customInstructions, { mode: "handoff" });
				await reconcilePlanAfterSwitch();
				attachDesktopMesh();
				return success(id, "handoff", {});
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", {
					messages: attachRpcMessageEntryIds(session.messages, session.sessionManager.getBranch()),
				});
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting || isSessionChanging())
					return error(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const { sessionId, leafId, messages } = getCachedMessagesForPaging();
				try {
					return success(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId,
								leafId,
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit, tail: command.tail },
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_messages_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			case "get_transcript_page": {
				if (isSessionChanging())
					return error(id, "get_transcript_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				attachDesktopMesh();
				// Always serve committed entries via paging (including during streaming and
				// async compaction) so clients never fall back to a monolithic get_transcript.
				// Mid-page commits or rewrites are caught by cursor snapshot validation (stale_cursor).
				const { sessionId, leafId, bodyRevision, messages, entryIds } = getCachedTranscriptMessages();
				try {
					return success(
						id,
						"get_transcript_page",
						pageRpcMessages(
							messages,
							{
								sessionId,
								leafId,
								messageCount: messages.length,
								bodyRevision,
							},
							{
								cursor: command.cursor,
								limit: command.limit,
								tail: command.tail,
								afterEntryId: command.afterEntryId,
								expectedSessionId: command.expectedSessionId,
								expectedBodyRevision: command.expectedBodyRevision,
								entryIds,
							},
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_transcript_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			// =================================================================
			// Login
			// =================================================================

			case "get_login_providers": {
				// Every GUI tab owns a separate sidecar/AuthStorage snapshot. Reload
				// before projecting auth state so a login/logout in another tab is
				// visible without restarting this sidecar.
				await session.modelRegistry.authStorage.credentials.reload();
				const providers = getOAuthProviders()
					.filter(provider => isLoginListed(provider, session.modelRegistry.authStorage.credentials))
					.map(provider => {
						const logo = providerLogo(provider.id);
						return {
							id: provider.id,
							name: provider.name,
							available: provider.available,
							authenticated:
								session.modelRegistry.authStorage.keys.source(provider.storeCredentialsAs ?? provider.id) !==
								undefined,
							...(provider.loginGroup ? { loginGroup: provider.loginGroup } : {}),
							...(provider.storeCredentialsAs ? { storeCredentialsAs: provider.storeCredentialsAs } : {}),
							...(logo ? { logo } : {}),
						};
					});
				return success(id, "get_login_providers", { providers });
			}

			case "login": {
				const knownProvider = getOAuthProviders().find(p => p.id === command.providerId);
				if (!knownProvider) {
					return error(id, "login", `Unknown login provider: ${command.providerId}`);
				}
				const uiCtx = new RpcExtensionUIContext(pendingExtensionRequests, output);
				// A host that dismisses the authorization URL or a login prompt cancels
				// the login: the provider stops waiting on its callback and open prompts close.
				const cancel = new AbortController();
				let promptTimedOut = false;
				const dialogOptions = {
					timeout: 600_000,
					signal: cancel.signal,
					onTimeout: () => {
						promptTimedOut = true;
					},
				};
				const promptClosed = (): LoginCancelledError => {
					if (promptTimedOut) return new LoginCancelledError("Login prompt timed out");
					cancel.abort(new LoginCancelledError());
					return new LoginCancelledError();
				};
				// Closes the authorization-URL dialogs the host has not answered once the login ends.
				const loginDone = new AbortController();
				let authUrlId: string | undefined;
				let authEmitted = false;
				try {
					await session.modelRegistry.authStorage.oauth.login(command.providerId, {
						signal: cancel.signal,
						onAuth: info => {
							authEmitted = true;
							authUrlId = requestRpcOpenUrl(pendingExtensionRequests, output, info, {
								signal: loginDone.signal,
								onDismiss: reason => cancel.abort(reason ?? new LoginCancelledError()),
							});
						},
						// Paste-code providers also accept the code by hand while the browser
						// step is pending. The prompt names its URL dialog so hosts can show
						// both together, and it closes when the browser callback wins.
						...(PASTE_CODE_LOGIN_PROVIDERS.has(command.providerId)
							? {
									onManualCodeInput: async (signal?: AbortSignal) => {
										const value = await requestRpcDialog<string | undefined>(
											pendingExtensionRequests,
											output,
											{
												...dialogOptions,
												signal: signal ? AbortSignal.any([cancel.signal, signal]) : cancel.signal,
											},
											undefined,
											{
												method: "input",
												title: "Paste the authorization code (or full redirect URL):",
												...(authUrlId ? { authCodeFor: authUrlId } : {}),
											},
											response => parseValueDialogResponse(response, dialogOptions),
										);
										if (value !== undefined) return value;
										// The callback race already settled (the browser signed in first); this answer is moot.
										if (signal?.aborted && !cancel.signal.aborted) throw new LoginCancelledError();
										throw promptClosed();
									},
								}
							: {}),
						onProgress: message => {
							uiCtx.notify(message, "info");
						},
						// GUI consumers render input/select dialogs, so every prompt
						// in a login flow — including pre-auth ones like region
						// selection or a custom base URL — is satisfiable. Prompts
						// carrying `options` render as a picker and return the
						// 1-based index the provider's parsing expects. A dismissed
						// dialog is a cancel, not an empty answer — an empty string
						// would silently take the prompt's default branch.
						onPrompt: async prompt => {
							if (prompt.options?.length) {
								const picked = await uiCtx.select(prompt.message, prompt.options, dialogOptions);
								if (picked === undefined) throw promptClosed();
								return String(prompt.options.indexOf(picked) + 1);
							}
							if (prompt.secret) {
								throw new OAuthError(
									`Provider '${command.providerId}' requires secret input, ` +
										"which is not supported in RPC mode. Use the terminal UI to log in.",
									{ kind: "configuration", provider: command.providerId },
								);
							}
							// RPC hosts can render pre-auth prompts and associate post-auth
							// prompts with the URL that awaits the user's response.
							const value = await requestRpcInput(
								pendingExtensionRequests,
								output,
								prompt.message,
								prompt.placeholder,
								dialogOptions,
								{
									...(authEmitted && authUrlId ? { loginPromptFor: authUrlId } : {}),
									...(prompt.allowEmpty ? { allowEmpty: true } : {}),
								},
							);
							if (value === undefined) throw promptClosed();
							return value;
						},
					});
					await session.refreshAfterLogin(command.providerId);
					emitModelCatalogUpdate(undefined, true);
					return success(id, "login", { providerId: command.providerId });
				} catch (err: unknown) {
					// After a host cancel, whichever rejection reaches here first is the cancel.
					if (cancel.signal.aborted) {
						return error(id, "login", new LoginCancelledError().message, "login_cancelled");
					}
					return error(id, "login", err instanceof Error ? err.message : String(err));
				} finally {
					loginDone.abort();
				}
			}

			case "set_api_key": {
				// The key is a secret: it is never echoed in an error or a log line.
				if (typeof command.providerId !== "string" || typeof command.apiKey !== "string") {
					return error(id, "set_api_key", "providerId and apiKey must be strings");
				}
				const apiKey = command.apiKey.trim();
				if (!apiKey) return error(id, "set_api_key", "apiKey must not be empty");
				const knownProvider = getOAuthProviders().find(p => p.id === command.providerId);
				if (!knownProvider) {
					return error(id, "set_api_key", `Unknown login provider: ${command.providerId}`);
				}
				// Same row a prompted login would store, so logout, discovery and key
				// resolution treat both the same way.
				const storeAs = knownProvider.storeCredentialsAs ?? knownProvider.id;
				await session.modelRegistry.authStorage.credentials.upsert(storeAs, {
					type: "api_key",
					key: apiKey,
					source: "login",
				});
				// The key is stored from here on. A model refresh that fails (network,
				// rate limit) must not report the save as failed: the host would retry
				// and store the same key a second time.
				try {
					await session.refreshAfterLogin(command.providerId);
				} catch (err: unknown) {
					logger.warn("set_api_key: model refresh after storing the key failed", {
						provider: storeAs,
						error: toError(err).message,
					});
				}
				emitModelCatalogUpdate(undefined, true);
				return success(id, "set_api_key", { providerId: command.providerId });
			}

			case "get_logout_accounts": {
				// An absent provider would list every provider's credentials.
				if (typeof command.providerId !== "string") {
					return error(id, "get_logout_accounts", "providerId must be a string");
				}
				const accounts = await listLogoutAccounts(
					session.modelRegistry.authStorage,
					command.providerId,
					session.sessionId,
				);
				return success(id, "get_logout_accounts", { accounts });
			}

			case "logout": {
				if (
					command.action !== undefined &&
					command.action !== "disconnect" &&
					command.action !== "sign-out-local"
				) {
					return error(id, "logout", "Unknown logout action");
				}
				if (typeof command.providerId !== "string" || !Number.isInteger(command.credentialId)) {
					return error(id, "logout", "providerId must be a string and credentialId an integer");
				}
				const { removed, remainingSource, signOutError } = await logoutCredential(
					session,
					command.providerId,
					command.credentialId,
					command.action,
				);
				if (!removed) {
					return error(id, "logout", `Credential ${command.credentialId} is not stored for ${command.providerId}`);
				}
				emitModelCatalogUpdate(undefined, true);
				return success(id, "logout", { remainingSource, ...(signOutError === undefined ? {} : { signOutError }) });
			}

			// =================================================================
			// Side questions (/btw)
			// =================================================================

			case "btw": {
				const record = await btw.ask(
					command.question,
					command.recordId,
					typeof command.inject === "boolean" ? command.inject : cfgBtwInject.get(session.settings),
					command.images,
					{
						ephemeral: command.ephemeral === true,
						...(typeof command.maxReadRounds === "number" ? { maxReadRounds: command.maxReadRounds } : {}),
					},
				);
				return success(id, "btw", { record });
			}

			case "btw_aside": {
				if (collabController.isGuest || !session.isStreaming) {
					return success(id, "btw_aside", { accepted: false });
				}
				const result = await btw.askWhileWorking(command.question, command.images);
				return success(id, "btw_aside", result);
			}

			case "btw_cancel":
				return success(id, "btw_cancel", {
					cancelled: btw.cancel(command.recordId),
				});

			case "btw_inject":
				return success(id, "btw_inject", await btw.inject(command.recordId));

			case "btw_steer":
				return success(id, "btw_steer", await btw.steer(command.recordId));

			case "get_btw_history":
				return success(id, "get_btw_history", { records: await btw.history() });

			case "composer_prediction_request":
				composerPrediction.request();
				return success(id, "composer_prediction_request");

			case "composer_prediction_feedback": {
				const { action, rank } = command;
				if (action !== "shown" && action !== "accepted" && action !== "dismissed") {
					return error(id, "composer_prediction_feedback", 'action must be "shown", "accepted" or "dismissed"');
				}
				if (rank !== undefined && !(Number.isInteger(rank) && rank >= 0)) {
					return error(id, "composer_prediction_feedback", "rank must be a non-negative integer");
				}
				composerPrediction.feedback(action, rank);
				return success(id, "composer_prediction_feedback");
			}

			case "abort_compaction":
				// Only compaction stops here; a live turn beside a background handoff keeps streaming.
				return success(id, "abort_compaction", { aborted: applyRpcAbortCompaction(session) });

			// =================================================================
			// Extension Features (usage / settings / providers)
			// =================================================================

			case "get_usage": {
				try {
					const result = await buildRpcUsageResult(session, command.force === true);
					return success(id, "get_usage", result);
				} catch (err: unknown) {
					return error(id, "get_usage", err instanceof Error ? err.message : String(err));
				}
			}

			case "review_foreign_config":
				return success(
					id,
					command.type,
					await reviewForeignConfig(
						[session.settings.getGlobalSettings(), session.settings.getProjectSettings()],
						command.choices,
					),
				);
			case "get_workspace_presets": {
				const settings =
					command.cwd === session.sessionManager.getCwd()
						? session.settings
						: await Settings.loadReadOnly({ cwd: command.cwd });
				return success(id, command.type, { names: getModelPresetNames(settings) });
			}
			case "get_gitlab_diff_slice": {
				if (!gitlab.available()) return error(id, command.type, "GitLab is unavailable");
				const url = parseInternalUrl(command.url);
				if (url.protocol !== "mr:") return error(id, command.type, "Expected a GitLab merge request");
				const resource = parseMrUrl(url);
				if (resource.kind !== "diff" || resource.mode !== "slice")
					return error(id, command.type, "Expected a single file diff");
				const diff = await new MrProtocolHandler().resolve(url, {
					cwd: session.sessionManager.getCwd(),
					settings: session.settings,
					signal: AbortSignal.timeout(25_000),
				});
				return success(id, command.type, { text: diff.content });
			}
			case "get_mention_candidates": {
				attachDesktopMesh();
				mentionRequest?.abort();
				const controller = new AbortController();
				mentionRequest = controller;
				const sessionId = session.sessionManager.getSessionId();
				if (!mentionEngine || mentionSessionId !== sessionId) {
					mentionSessionId = sessionId;
					mentionEngine = new UnifiedMentionEngine({
						getBasePath: () => session.sessionManager.getCwd(),
						additionalRoots: () => session.sessionManager.getAdditionalDirectories(),
						getCurrentSessionId: () => sessionId,
						models: {
							source: createModelBrowserSource(session.settings),
							registry: session.modelRegistry,
							scopedModels: () => session.scopedModels.map(entry => entry.model),
						},
						secrets: {
							isEnabled: () => isSecretsPasteEnabled(cfgSecretsEnabled.get(session.settings)),
							listPersisted: async () => (await session.userSecretStore).listMeta(),
							listSessionEphemeral: () =>
								session.obfuscator
									?.getNamedSecrets()
									.flatMap(entry =>
										entry.ephemeral && entry.n !== undefined ? [{ id: entry.id, n: entry.n }] : [],
									) ?? [],
						},
					});
				}
				const token = command.token;
				if (!token.startsWith("@") || token.length > 1024) return success(id, command.type, { items: [] });
				const snapshot = await mentionEngine.queryAsync(
					[token],
					0,
					token.length,
					controller.signal,
					undefined,
					orynMentionLock(token, command.lock),
				);
				return success(id, command.type, {
					items:
						snapshot?.items.map(item => ({
							value:
								item.insertText +
								(item.appendSpace === false || item.isDirectory || item.isNamespaceShortcut ? "" : " "),
							label: item.label,
							description: item.description,
							group: item.category,
						})) ?? [],
				});
			}
			case "get_internal_url_candidates": {
				if (collabController.isGuest) {
					return success(id, command.type, { prefix: "", items: [] });
				}
				internalUrlRequest?.abort();
				internalUrlRequest = undefined;
				const token = typeof command.token === "string" ? command.token : "";
				if (!token || token.length > 1024) {
					return success(id, command.type, { prefix: "", items: [] });
				}
				const controller = new AbortController();
				internalUrlRequest = controller;
				try {
					const suggestions = await getInternalUrlSuggestions(
						token,
						session.sessionManager.getCwd(),
						controller.signal,
						() => ({
							cwd: session.sessionManager.getCwd(),
							sessionFile: session.sessionFile,
							sessionId: session.sessionManager.getSessionId(),
							activeRepoRoot: session.activeRepoRoot,
						}),
					);
					if (controller.signal.aborted) {
						return success(id, command.type, { prefix: "", items: [] });
					}
					return success(id, command.type, {
						prefix: suggestions?.prefix ?? "",
						items:
							suggestions?.items.map(item => ({
								value: `${item.value} `,
								label: item.label,
								...(item.description ? { description: item.description } : {}),
							})) ?? [],
					});
				} catch (err: unknown) {
					if (controller.signal.aborted) {
						return success(id, command.type, { prefix: "", items: [] });
					}
					throw err;
				} finally {
					if (internalUrlRequest === controller) internalUrlRequest = undefined;
				}
			}
			case "get_atom_refs": {
				const secrets = session.describeSecretWireReferences();
				const refs = collectWireReferences(session.messages, session.modelMentions, secrets);
				return success(id, "get_atom_refs", { refs });
			}
			case "get_secrets": {
				const mode = cfgSecretsEnabled.get(session.settings);
				const enabled = isSecretsPasteEnabled(mode);
				const named = session.obfuscator?.getNamedSecrets() ?? [];
				const activeIds = new Set(named.map(entry => entry.id));
				const ephemeral = named.flatMap(entry =>
					entry.ephemeral && entry.n !== undefined ? [{ id: entry.id, n: entry.n }] : [],
				);
				try {
					const store = await session.userSecretStore;
					const saved = store.listMeta().map(meta => ({
						...meta,
						active: activeIds.has(meta.id),
					}));
					return success(id, "get_secrets", {
						mode,
						enabled,
						encrypted: store.encrypted,
						saved,
						ephemeral,
					});
				} catch (err: unknown) {
					return error(id, "get_secrets", err instanceof Error ? err.message : String(err));
				}
			}
			case "save_secret": {
				const mode = cfgSecretsEnabled.get(session.settings);
				if (!isSecretsPasteEnabled(mode)) {
					return error(
						id,
						"save_secret",
						"Secret protection is disabled. Change secrets.enabled to save a secret.",
					);
				}
				const value = typeof command.value === "string" ? command.value : "";
				if (!value) return error(id, "save_secret", "A secret value cannot be empty.");
				if (command.name !== undefined && typeof command.name !== "string") {
					return error(id, "save_secret", "Invalid or unsafe secret name.");
				}
				const ephemeral = command.ephemeral === true;
				try {
					const activeIds = new Set((session.obfuscator?.getNamedSecrets() ?? []).map(entry => entry.id));
					let secretId: string;
					if (ephemeral && !command.name?.trim()) {
						secretId = generateEphemeralSecretId(activeIds);
					} else {
						const rawName = command.name?.trim() ?? "";
						const normalized = normalizeSecretId(rawName);
						if (!normalized || isUnsafeSecretName(rawName, "")) {
							return error(id, "save_secret", "Invalid or unsafe secret name.");
						}
						if (normalized === normalizeSecretId(value) || isUnsafeSecretName(rawName, value)) {
							return error(
								id,
								"save_secret",
								"The secret name resembles a secret value. Choose a different name.",
							);
						}
						secretId = normalized;
					}
					let encrypted = false;
					if (!ephemeral) {
						const store = await session.userSecretStore;
						if (store.has(secretId) && !command.overwrite && store.get(secretId) !== value) {
							return error(id, "save_secret", `A secret named "${secretId}" already exists.`);
						}
						store.set(secretId, value);
						encrypted = store.encrypted;
						mentionEngine?.invalidateSecrets();
					}
					const registered = await session.registerNamedSecret(secretId, value, { ephemeral });
					mentionEngine?.invalidateSecrets();
					return success(id, "save_secret", {
						id: registered.id,
						ephemeral,
						...(registered.n !== undefined ? { n: registered.n } : {}),
						encrypted,
						ref: `@s:${registered.id}`,
					});
				} catch (err: unknown) {
					return error(id, "save_secret", err instanceof Error ? err.message : String(err));
				}
			}
			case "delete_secret": {
				if (typeof command.name !== "string") {
					return error(id, "delete_secret", "Invalid or unsafe secret name.");
				}
				const rawName = command.name.trim();
				const secretId = normalizeSecretId(rawName);
				if (!secretId || isUnsafeSecretName(rawName, "")) {
					return error(id, "delete_secret", "Invalid or unsafe secret name.");
				}
				const deletedSession = session.obfuscator?.removeNamedSecret(secretId) ?? false;
				let deletedPersisted = false;
				let storeError: unknown;
				try {
					const store = await session.userSecretStore;
					deletedPersisted = store.delete(secretId);
				} catch (err: unknown) {
					storeError = err;
				}
				if (deletedSession || deletedPersisted) {
					mentionEngine?.invalidateSecrets();
				}
				if (storeError !== undefined && !deletedSession) {
					return error(id, "delete_secret", storeError instanceof Error ? storeError.message : String(storeError));
				}
				return success(id, "delete_secret", {
					deleted: deletedPersisted || deletedSession,
					id: secretId,
				});
			}
			case "get_settings_schema": {
				const result = buildRpcSettingsSchema(session.settings);
				return success(id, "get_settings_schema", result);
			}

			case "get_settings": {
				const paths = command.paths ?? orderedSettings().map(setting => setting.id);
				const values: Record<string, unknown> = {};
				const provenance: Record<string, RpcSettingProvenance> = {};
				for (const path of paths) {
					const setting = lookupSetting(path);
					if (!setting) continue;
					values[path] = setting.get(session.settings);
					provenance[path] = session.settings.getProvenanceDetails(setting);
				}
				return success(id, "get_settings", {
					values,
					provenance,
					advisorEnabled: session.isAdvisorEnabled(),
					advisorActive: session.isAdvisorActive(),
				});
			}

			case "set_setting": {
				const setting = lookupSetting(command.path);
				if (!setting) return error(id, "set_setting", `Unknown setting path: ${command.path}`);
				const runtimeOnly = command.scope === "runtime";
				try {
					if (runtimeOnly) {
						if (command.value === undefined) {
							setting.clearOverride(session.settings);
							rpcRuntimeOverriddenPaths.delete(command.path);
						} else {
							validateRpcSettingValue(command.path, command.value);
							setting.override(session.settings, command.value as never);
							rpcRuntimeOverriddenPaths.add(command.path);
						}
					} else {
						if (command.value === undefined) {
							setting.unset(session.settings);
							await session.settings.flush();
						} else {
							validateRpcSettingValue(command.path, command.value);
							setting.set(session.settings, command.value as never);
							await session.settings.flush();
							await acknowledgeDefaultIfTracked(session.settings, setting);
						}
					}
					const effectiveValue = setting.get(session.settings);
					const advisorEnabled = command.path === "advisor.enabled" ? session.isAdvisorEnabled() : undefined;
					const advisorActive = command.path === "advisor.enabled" ? session.isAdvisorActive() : undefined;
					output({
						type: "config_update",
						model: session.model,
						thinkingLevel: session.thinkingLevel,
						...(runtimeOnly ? { scope: "runtime" as const } : {}),
					});
					return success(id, "set_setting", {
						path: command.path,
						value: effectiveValue,
						savedValue: command.value,
						provenance: session.settings.getProvenanceDetails(setting),
						...(advisorEnabled === undefined ? {} : { advisorEnabled, advisorActive }),
					});
				} catch (err: unknown) {
					return error(id, "set_setting", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_providers": {
				try {
					const catalog = await refreshModelCatalog(command.forceRefresh === true);
					const result = { ...buildRpcProvidersResult(session, catalog.models), ...catalog };
					return success(id, "get_providers", result);
				} catch (err: unknown) {
					return error(id, "get_providers", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_plan_mode": {
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_plan_mode", "enabled must be a boolean");
				}
				if (collabController.isGuest) {
					return error(id, "set_plan_mode", "Plan mode can only be changed by the collaboration host.");
				}
				const result = await setPlanModeUnified(command.enabled);
				if (!result.ok) {
					return error(id, "set_plan_mode", result.message, result.code);
				}
				return success(id, "set_plan_mode", {
					enabled: result.state?.enabled ?? false,
					planFilePath: result.state?.planFilePath,
				});
			}

			case "plan_approval": {
				if (collabController.isGuest) {
					return error(id, "plan_approval", "Plan approval can only be submitted by the collaboration host.");
				}
				try {
					const result = await planApprovalController.resolve(command);
					return success(id, "plan_approval", result);
				} catch (err: unknown) {
					return error(id, "plan_approval", err instanceof Error ? err.message : String(err));
				}
			}

			// =================================================================
			// Session Modes (vibe / goal / loop)
			// =================================================================

			case "get_precise_mode":
				return success(id, command.type, { enabled: preciseModeController.enabled });

			case "set_precise_mode": {
				if (command.enabled === true && session.restrictToolNames) {
					return error(
						id,
						command.type,
						"Precise mode is unavailable in a tool-free (chat) session.",
						"mode_unavailable_in_chat",
					);
				}
				try {
					return success(id, command.type, await preciseModeController.setEnabled(command.enabled));
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "get_vibe_mode": {
				return success(id, "get_vibe_mode", {
					enabled: vibeModeController.enabled,
				});
			}

			case "set_vibe_mode": {
				if (command.enabled && session.restrictToolNames) {
					return error(
						id,
						"set_vibe_mode",
						"Vibe mode is unavailable in a tool-free (chat) session.",
						"mode_unavailable_in_chat",
					);
				}
				if (command.enabled && session.getPreciseModeState()?.enabled) {
					return error(id, "set_vibe_mode", "Exit precise mode first.");
				}
				try {
					return success(id, "set_vibe_mode", await vibeModeController.setEnabled(command.enabled));
				} catch (err: unknown) {
					return error(id, "set_vibe_mode", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_goal": {
				return success(id, "get_goal", goalModeController.state);
			}

			case "guided_goal": {
				if (session.restrictToolNames) {
					return error(
						id,
						"guided_goal",
						"Goal mode is unavailable in a tool-free (chat) session.",
						"mode_unavailable_in_chat",
					);
				}
				if (session.getPreciseModeState()?.enabled) {
					return error(id, "guided_goal", "Exit precise mode first.");
				}
				try {
					return success(id, "guided_goal", await goalModeController.startGuidedInterview(command.initial));
				} catch (err: unknown) {
					return error(id, "guided_goal", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_agents_paused": {
				if (command.enabled) {
					agentPauseGate.pause();
					return success(id, "set_agents_paused", {
						paused: true,
						pausedAt: agentPauseGate.pausedAt,
					});
				}
				const heldMs = agentPauseGate.resume();
				return success(id, "set_agents_paused", { paused: false, heldMs });
			}

			case "btw_branch": {
				if (!btw.hasCompleted) {
					return error(id, "btw_branch", "No completed /btw answer is available to branch.");
				}
				if (session.isBusyForSnapshot) {
					return error(id, "btw_branch", new SessionBusyError("branch /btw").message, "session_busy");
				}
				await stopDictationForSessionChange();
				await goalController.beginSessionChange();
				let result: { cancelled: boolean; sessionFile: string | undefined } | undefined;
				try {
					result = await btw.branch();
				} catch (err: unknown) {
					if (err instanceof SessionBusyError) return error(id, "btw_branch", err.message, "session_busy");
					return error(id, "btw_branch", err instanceof Error ? err.message : String(err));
				} finally {
					await goalController.endSessionChange({ detachedRun: false });
					await goalController.settled();
				}
				if (!result.cancelled) {
					inputGate.commitSessionChange(command);
					promptResults.abortOpen();
					planModelController.reset();
					subagentRegistry?.clear();
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
					emitSessionInfoUpdate();
					planApprovalController.syncArmed();
					syncPreciseModeFromSession();
				}
				return success(id, "btw_branch", result);
			}

			case "tan": {
				try {
					return success(id, "tan", await startRpcTan(session, command.work, subagentEventBus));
				} catch (err: unknown) {
					return error(id, "tan", err instanceof Error ? err.message : String(err));
				}
			}

			case "omfg": {
				try {
					return success(id, "omfg", await runRpcOmfg(session, rpcUiContext, command.complaint));
				} catch (err: unknown) {
					return error(id, "omfg", err instanceof Error ? err.message : String(err));
				}
			}
			case "set_goal": {
				if (session.restrictToolNames) {
					return error(
						id,
						"set_goal",
						"Goal mode is unavailable in a tool-free (chat) session.",
						"mode_unavailable_in_chat",
					);
				}
				try {
					return success(id, "set_goal", await goalModeController.setGoal(command));
				} catch (err: unknown) {
					return error(id, "set_goal", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_loop_mode": {
				return success(id, "get_loop_mode", projectRpcLoopModeState());
			}

			case "set_loop_mode": {
				if (command.enabled && session.restrictToolNames) {
					return error(
						id,
						"set_loop_mode",
						"Loop mode is unavailable in a tool-free (chat) session.",
						"mode_unavailable_in_chat",
					);
				}
				try {
					if (!command.enabled) {
						loopController.command("off");
						return success(id, "set_loop_mode", projectRpcLoopModeState());
					}
					const rawArgs = command.args?.trim() ?? "";
					const wasEnabled = loopController.enabled;
					let configuredGen: number | undefined;
					const releaseSettle = settleWatcher.hold();
					try {
						const result = loopController.configure(rawArgs, { queued: true });
						if ("error" in result) throw new Error(result.error);
						configuredGen = loopController.generation;
						if (result.prompt) {
							const promptText = result.prompt;
							const transcriptId = session.sessionManager.getSessionId();
							const loopGen = configuredGen;
							const isLoopStillCurrent = (): boolean =>
								loopController.enabled &&
								loopController.generation === loopGen &&
								session.sessionManager.getSessionId() === transcriptId;
							const invocation = resolveRpcSkillInvocation(session, promptText);
							if (invocation) {
								const built = await buildRpcSkillPrompt(session, invocation, isLoopStillCurrent);
								if (built !== "cancelled" && isLoopStillCurrent()) {
									let wasAdmitted = false;
									const admitted = Promise.withResolvers<void>();
									// Oryn：循环的第一轮也是一条受理的输入，停止按钮靠回合标识认它（oryn-turn.ts）
									orynTurns.admitted();
									const run = loopController
										.capture(promptText, (onPromptReachedAgent, giveBack) =>
											runRpcSkillCommand(
												session,
												invocation,
												"followUp",
												built,
												() => {
													wasAdmitted = true;
													onPromptReachedAgent();
													admitted.resolve();
												},
												undefined,
												queued => promptResults.watchQueued(queued, giveBack),
											),
										)
										.finally(() => orynTurns.settle());
									try {
										await Promise.race([admitted.promise, run]);
									} catch (dispatchError) {
										if (!(dispatchError instanceof PromptDroppedError)) throw dispatchError;
									}
									if (wasAdmitted) {
										void run.catch(dispatchError => {
											if (dispatchError instanceof PromptDroppedError) return;
											logger.warn("Loop skill prompt failed", { error: String(dispatchError) });
										});
									}
								}
							} else {
								let wasAdmitted = false;
								const admitted = Promise.withResolvers<void>();
								orynTurns.admitted();
								const run = loopController
									.capture(promptText, (onPromptReachedAgent, giveBack) =>
										session.prompt(promptText, {
											streamingBehavior: "followUp",
											onPromptAdmitted: () => {
												wasAdmitted = true;
												admitted.resolve();
											},
											onPromptReachedAgent,
											onPromptQueued: queued => promptResults.watchQueued(queued, giveBack),
											throwOnDrop: true,
										}),
									)
									.finally(() => orynTurns.settle());
								try {
									await Promise.race([admitted.promise, run]);
								} catch (dispatchError) {
									if (!(dispatchError instanceof PromptDroppedError)) throw dispatchError;
								}
								if (wasAdmitted) {
									void run.catch(dispatchError => {
										if (dispatchError instanceof PromptDroppedError) return;
										logger.warn("Loop prompt failed", { error: String(dispatchError) });
									});
								}
							}
						}
					} catch (setupError) {
						if (!wasEnabled && loopController.enabled && loopController.generation === configuredGen) {
							loopController.command("off");
						}
						throw setupError;
					} finally {
						releaseSettle();
					}
					return success(id, "set_loop_mode", projectRpcLoopModeState());
				} catch (err: unknown) {
					return error(id, "set_loop_mode", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_plan_mode": {
				const state = session.getPlanModeState();
				return success(id, "get_plan_mode", {
					enabled: state?.enabled ?? false,
					planFilePath: state?.planFilePath,
				});
			}

			case "cancel_pending_cold_compaction": {
				return success(id, "cancel_pending_cold_compaction", {
					cancelled: session.cancelPendingColdCompaction(),
				});
			}

			case "search_select_query": {
				if (typeof command.requestId !== "string" || !command.requestId) {
					return error(id, "search_select_query", "requestId must be a non-empty string");
				}
				if (typeof command.query !== "string") {
					return error(id, "search_select_query", "query must be a string");
				}
				if (command.cursor !== undefined && typeof command.cursor !== "string") {
					return error(id, "search_select_query", "cursor must be a string");
				}
				try {
					const result = await rpcUiContext.querySearchSelect(command.requestId, command.query, command.cursor);
					return success(id, "search_select_query", result);
				} catch (err: unknown) {
					return error(id, "search_select_query", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_model_roles": {
				return success(
					id,
					"get_model_roles",
					buildRpcModelRoles(session.settings, session.modelRegistry, {
						deduplicatePools: command.deduplicatePools === true,
					}),
				);
			}

			case "set_model_role": {
				try {
					const roleValue = rpcModelRoleValue(
						command.role,
						command.modelId,
						command.thinkingLevel,
						session.settings,
						session.modelRegistry,
					);
					const activePreset = sessionModelPresetInEffect(session.settings);
					const storage = cfgModelRoleStorage.get(session.settings);
					let savedToPreset: string | undefined;
					let savedToSession = false;
					if (activePreset || storage === "session") {
						editSessionModelRole(session.settings, session, command.role, roleValue);
						savedToPreset = activePreset?.preset;
						savedToSession = savedToPreset === undefined;
					} else if (storage === "project") {
						if (roleValue === undefined) session.settings.clearProjectModelRole(command.role);
						else session.settings.setProjectModelRole(command.role, roleValue);
					} else {
						session.settings.setModelRole(command.role, roleValue);
					}
					await session.settings.flush();
					await planModelController.onRoleConfigChanged();
					output({
						type: "config_update",
						model: session.model,
						thinkingLevel: session.thinkingLevel,
					});
					return success(id, "set_model_role", {
						role: command.role,
						modelId: roleValue ?? null,
						...(savedToPreset ? { savedToPreset } : {}),
						...(savedToSession ? { savedToSession: true } : {}),
					});
				} catch (err: unknown) {
					return error(id, "set_model_role", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_model_presets": {
				return success(id, "get_model_presets", buildRpcModelPresets(session.settings));
			}

			case "apply_model_preset": {
				if (collabController.isGuest) {
					return error(id, "apply_model_preset", "Model presets can only be changed by the collaboration host.");
				}
				if (typeof command.name !== "string" || !command.name.trim()) {
					return error(id, "apply_model_preset", "Preset name must be a non-empty string");
				}
				try {
					const result = await applyModelPreset(session.settings, session, command.name);
					if (result.kind === "switched" || result.kind === "failed") {
						await session.settings.flush();
						output({
							type: "config_update",
							model: session.model,
							thinkingLevel: session.thinkingLevel,
						});
					}
					return success(id, "apply_model_preset", {
						kind: result.kind,
						message: formatModelPresetSwitch(command.name, result),
						activeModelPreset: buildRpcActiveModelPreset(session.settings),
						defaultModelPreset: cfgModelPreset.get(session.settings) ?? null,
					});
				} catch (err: unknown) {
					return error(id, "apply_model_preset", err instanceof Error ? err.message : String(err));
				}
			}

			case "save_model_preset": {
				if (typeof command.name !== "string" || !command.name.trim()) {
					return error(id, "save_model_preset", "Preset name must be a non-empty string");
				}
				try {
					const outcome = saveSessionModelPreset(session.settings, session, command.name);
					await session.settings.flush();
					output({
						type: "config_update",
						model: session.model,
						thinkingLevel: session.thinkingLevel,
					});
					return success(id, "save_model_preset", {
						name: command.name,
						message: outcome.message,
						shadowed: outcome.shadowed,
						activeModelPreset: buildRpcActiveModelPreset(session.settings),
						defaultModelPreset: cfgModelPreset.get(session.settings) ?? null,
					});
				} catch (err: unknown) {
					return error(id, "save_model_preset", err instanceof Error ? err.message : String(err));
				}
			}

			case "clear_model_preset": {
				if (collabController.isGuest) {
					return error(id, "clear_model_preset", "Model presets can only be changed by the collaboration host.");
				}
				try {
					const result = await applyModelPreset(session.settings, session, undefined);
					if (result.kind === "switched" || result.kind === "failed") {
						await session.settings.flush();
						output({
							type: "config_update",
							model: session.model,
							thinkingLevel: session.thinkingLevel,
						});
					}
					return success(id, "clear_model_preset", {
						kind: result.kind,
						message: formatModelPresetSwitch(undefined, result),
						activeModelPreset: buildRpcActiveModelPreset(session.settings),
						defaultModelPreset: cfgModelPreset.get(session.settings) ?? null,
					});
				} catch (err: unknown) {
					return error(id, "clear_model_preset", err instanceof Error ? err.message : String(err));
				}
			}

			case "delete_model_preset": {
				if (typeof command.name !== "string" || !command.name.trim()) {
					return error(id, "delete_model_preset", "Preset name must be a non-empty string");
				}
				try {
					const result = deleteModelPreset(session.settings, command.name);
					if (result !== "missing") {
						await session.settings.flush();
						output({
							type: "config_update",
							model: session.model,
							thinkingLevel: session.thinkingLevel,
						});
					}
					return success(id, "delete_model_preset", {
						result,
						activeModelPreset: buildRpcActiveModelPreset(session.settings),
						defaultModelPreset: cfgModelPreset.get(session.settings) ?? null,
					});
				} catch (err: unknown) {
					return error(id, "delete_model_preset", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_model_role_metadata": {
				return success(id, "get_model_role_metadata", buildRpcModelRoleMetadata(session.settings));
			}

			// =================================================================
			// Domain Inspection (skills / hooks / mcp / plugins / templates / memory)
			// =================================================================

			case "get_agent_definitions": {
				try {
					const result = await buildRpcAgentDefinitions(session);
					return success(id, "get_agent_definitions", result);
				} catch (err: unknown) {
					return error(id, "get_agent_definitions", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_skills": {
				try {
					const result = await buildRpcSkillsResult(session);
					return success(id, "get_skills", result);
				} catch (err: unknown) {
					return error(id, "get_skills", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_skill_detail": {
				try {
					return success(id, "get_skill_detail", await buildRpcSkillDetail(session, command.name));
				} catch (err: unknown) {
					return error(id, "get_skill_detail", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_hooks": {
				try {
					if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
					const result = await buildRpcHooksResult(session);
					return success(id, "get_hooks", result);
				} catch (err: unknown) {
					return error(id, "get_hooks", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_mcp_servers": {
				try {
					await session.startPendingMCPDiscovery();
					const result = await buildRpcMcpServersResult(session);
					return success(id, "get_mcp_servers", result);
				} catch (err: unknown) {
					return error(id, "get_mcp_servers", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_plugins": {
				try {
					const result = await buildRpcPluginsResult(session);
					return success(id, "get_plugins", result);
				} catch (err: unknown) {
					return error(id, "get_plugins", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_marketplaces": {
				try {
					const result = await buildRpcMarketplacesResult(session);
					return success(id, "get_marketplaces", result);
				} catch (err: unknown) {
					return error(id, "get_marketplaces", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_prompt_templates": {
				try {
					const result = buildRpcPromptTemplatesResult(session);
					return success(id, "get_prompt_templates", result);
				} catch (err: unknown) {
					return error(id, "get_prompt_templates", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_memory_overview": {
				try {
					return success(id, "get_memory_overview", await buildRpcMemoryOverview(session, command.cwd));
				} catch (err: unknown) {
					return error(id, "get_memory_overview", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_memory_activity": {
				try {
					return success(id, "get_memory_activity", buildRpcMemoryActivity(session, command.cwd));
				} catch (err: unknown) {
					return error(id, "get_memory_activity", err instanceof Error ? err.message : String(err));
				}
			}

			case "edit_memory": {
				try {
					return success(id, "edit_memory", await applyRpcMemoryEdit(session, command.edit, command.cwd));
				} catch (err: unknown) {
					return error(id, "edit_memory", err instanceof Error ? err.message : String(err));
				}
			}

			case "update_memory": {
				try {
					const result = await applyRpcMemoryUpdate(session, command.cwd, command.minIdleMinutes);
					return success(id, "update_memory", result);
				} catch (err: unknown) {
					return error(id, "update_memory", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_memory_report": {
				try {
					const result = await buildRpcMemoryReport(session);
					return success(id, "get_memory_report", result);
				} catch (err: unknown) {
					return error(id, "get_memory_report", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_security_dashboard": {
				try {
					return success(id, "get_security_dashboard", await buildRpcSecurityDashboard(session));
				} catch (err: unknown) {
					return error(id, "get_security_dashboard", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_security_scan": {
				try {
					return success(id, "get_security_scan", await buildRpcSecurityScan(session, command.scanId));
				} catch (err: unknown) {
					return error(id, "get_security_scan", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_ssh_hosts": {
				try {
					return success(id, "get_ssh_hosts", await buildRpcSshHosts(session));
				} catch (err: unknown) {
					return error(id, "get_ssh_hosts", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_omp_update": {
				try {
					return success(id, "get_omp_update", await buildRpcOmpUpdate());
				} catch (err: unknown) {
					return error(id, "get_omp_update", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_context_report": {
				if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
				return success(id, "get_context_report", buildRpcContextReport(session));
			}

			case "get_active_tools": {
				if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
				return success(id, "get_active_tools", buildRpcActiveTools(session));
			}

			case "preview_share_session": {
				try {
					return success(id, "preview_share_session", previewRpcShareSession(session));
				} catch (err: unknown) {
					return error(id, "preview_share_session", err instanceof Error ? err.message : String(err));
				}
			}

			case "share_session": {
				try {
					return success(id, "share_session", await shareRpcSession(session, command.snapshotId));
				} catch (err: unknown) {
					return error(id, "share_session", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_jobs": {
				return success(id, "get_jobs", buildRpcJobs(session));
			}
			case "inspect_job_output": {
				const output = readRpcJobOutput(session, command.jobId, command.streamId);
				if (!output) return error(id, command.type, "Background job no longer available");
				return success(id, command.type, output);
			}
			case "cancel_job": {
				if (collabController.isGuest) {
					return error(id, command.type, "Only the collaboration host can cancel background jobs.");
				}
				if (typeof command.jobId !== "string" || !command.jobId.trim()) {
					return error(id, command.type, "cancel_job requires a jobId");
				}
				return success(id, command.type, { cancelled: session.cancelTreeAsyncJob(command.jobId) });
			}

			case "oryn_cancel_job": {
				try {
					return success(id, "oryn_cancel_job", handleOrynCancelJob(session, command));
				} catch (err) {
					return error(id, "oryn_cancel_job", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_tool_defs": {
				try {
					return success(id, "oryn_tool_defs", orynToolExec.defs(command));
				} catch (err) {
					return error(id, "oryn_tool_defs", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_tool_call": {
				try {
					return success(id, "oryn_tool_call", await orynToolExec.call(command));
				} catch (err) {
					return error(id, "oryn_tool_call", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_tool_cancel": {
				try {
					return success(id, "oryn_tool_cancel", orynToolExec.cancel(command));
				} catch (err) {
					return error(id, "oryn_tool_cancel", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_register_secret": {
				try {
					return success(id, "oryn_register_secret", await handleOrynRegisterSecret(session, command));
				} catch (err) {
					return error(id, "oryn_register_secret", err instanceof Error ? err.message : String(err));
				}
			}

			case "oryn_unregister_secret": {
				try {
					return success(id, "oryn_unregister_secret", handleOrynUnregisterSecret(session, command));
				} catch (err) {
					return error(id, "oryn_unregister_secret", err instanceof Error ? err.message : String(err));
				}
			}

			// =================================================================
			// Domain Actions (mutating)
			// =================================================================

			case "set_skill_enabled": {
				try {
					const result = await applyRpcSkillEnabled(session, command.name, command.enabled);
					await session.refreshSkills();
					return success(id, "set_skill_enabled", result);
				} catch (err: unknown) {
					return error(id, "set_skill_enabled", err instanceof Error ? err.message : String(err));
				}
			}

			case "manage_skill": {
				try {
					const result = await applyRpcManageSkill(
						session,
						command.action,
						command.name,
						command.description,
						command.body,
					);
					await session.refreshSkills();
					return success(id, "manage_skill", result);
				} catch (err: unknown) {
					return error(id, "manage_skill", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_hook_enabled": {
				try {
					const result = await applyRpcHookEnabled(session, command.hookId, command.enabled);
					return success(id, "set_hook_enabled", result);
				} catch (err: unknown) {
					return error(id, "set_hook_enabled", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_plugin_enabled": {
				try {
					const result = await serializePluginReload(async () => {
						const mutation = await applyRpcPluginEnabled(
							session,
							command.pluginId,
							command.enabled,
							command.scope,
						);
						await runReloadPluginsNow();
						return mutation;
					});
					return success(id, "set_plugin_enabled", result);
				} catch (err: unknown) {
					return error(id, "set_plugin_enabled", err instanceof Error ? err.message : String(err));
				}
			}

			case "mcp_action": {
				try {
					await session.startPendingMCPDiscovery();
					const result = await applyRpcMcpAction(session, command.name, command.action, command.scope);
					return success(id, "mcp_action", result);
				} catch (err: unknown) {
					return error(id, "mcp_action", err instanceof Error ? err.message : String(err));
				}
			}

			case "security_start": {
				try {
					return success(id, "security_start", await startRpcSecurityScan(session, command.target));
				} catch (err: unknown) {
					return error(id, "security_start", err instanceof Error ? err.message : String(err));
				}
			}

			case "security_cancel": {
				try {
					return success(id, "security_cancel", await cancelRpcSecurityScan(session, command.operationId));
				} catch (err: unknown) {
					return error(id, "security_cancel", err instanceof Error ? err.message : String(err));
				}
			}

			case "security_validate": {
				try {
					const prompt = await buildRpcSecurityValidationPrompt(session, command.scanId, command.findingId);
					const trackedPrompt = extensionUserMessageTracker.watchPrompt(() =>
						session.prompt(prompt, { streamingBehavior: "followUp" }),
					);
					void trackedPrompt.prompt.catch(cause => {
						const promptError = cause instanceof Error ? cause : new Error(String(cause));
						output(error(id, "security_validate", promptError.message));
					});
					return success(id, "security_validate", { accepted: true });
				} catch (err: unknown) {
					return error(id, "security_validate", err instanceof Error ? err.message : String(err));
				}
			}

			case "security_set_disposition": {
				try {
					return success(
						id,
						"security_set_disposition",
						await setRpcSecurityDisposition(
							session,
							command.scanId,
							command.findingId,
							command.status,
							command.rationale,
						),
					);
				} catch (err: unknown) {
					return error(id, "security_set_disposition", err instanceof Error ? err.message : String(err));
				}
			}

			case "ssh_manage": {
				try {
					return success(
						id,
						"ssh_manage",
						await manageRpcSshHost(
							session,
							command.action,
							command.scope,
							command.name,
							command.previousName,
							command.previousScope,
							command.host,
						),
					);
				} catch (err: unknown) {
					return error(id, "ssh_manage", err instanceof Error ? err.message : String(err));
				}
			}

			case "ssh_test": {
				return success(id, "ssh_test", await testRpcSshHost(command.host.name, command.host));
			}

			// =================================================================
			// C1 management surfaces (MCP add/test/reauth, marketplace, plugins)
			// =================================================================

			case "mcp_add": {
				try {
					const result = await applyRpcMcpAdd(session, command.name, command.config, command.scope);
					return success(id, "mcp_add", result);
				} catch (err: unknown) {
					return error(id, "mcp_add", err instanceof Error ? err.message : String(err));
				}
			}

			case "mcp_update": {
				try {
					const result = await applyRpcMcpUpdate(
						session,
						command.name,
						command.config,
						command.scope,
						command.targetName,
					);
					return success(id, "mcp_update", result);
				} catch (err: unknown) {
					return error(id, "mcp_update", err instanceof Error ? err.message : String(err));
				}
			}

			case "mcp_test": {
				// Background-dispatched (dispatchRpcInputFrame). Every outcome —
				// including argument and probe failures — rides the result shape.
				const result = await applyRpcMcpTest(session, command.name, command.config);
				return success(id, "mcp_test", result);
			}

			case "mcp_reauth": {
				// Background-dispatched (dispatchRpcInputFrame) so
				// mcp_reauth_cancel can overtake the browser login wait.
				try {
					const result = await applyRpcMcpReauth(session, command.name, rpcMcpOAuthUi);
					return success(id, "mcp_reauth", result);
				} catch (err: unknown) {
					if (err instanceof RpcMcpReauthBusyError) {
						return error(id, "mcp_reauth", err.message, err.code);
					}
					return error(id, "mcp_reauth", err instanceof Error ? err.message : String(err));
				}
			}

			case "mcp_reauth_cancel": {
				return success(id, "mcp_reauth_cancel", applyRpcMcpReauthCancel(command.name));
			}

			case "marketplace_action": {
				try {
					const result =
						command.action === "list_available"
							? await applyRpcMarketplaceAction(session, command)
							: await serializePluginReload(async () => {
									const mutation = await applyRpcMarketplaceAction(session, command);
									if (mutation.ok) await runReloadPluginsNow();
									return mutation;
								});
					return success(id, "marketplace_action", result);
				} catch (err: unknown) {
					return error(id, "marketplace_action", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_gui_themes": {
				try {
					const result = await buildRpcGuiThemes(session);
					return success(id, "get_gui_themes", result);
				} catch (err: unknown) {
					return error(id, "get_gui_themes", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_plugin_detail": {
				try {
					const detail = await buildRpcPluginDetail(session, command.pluginId, command.scope);
					return success(id, "get_plugin_detail", detail);
				} catch (err: unknown) {
					return error(id, "get_plugin_detail", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_plugin_features": {
				const result = await serializePluginReload(async () => {
					const mutation = await applyRpcSetPluginFeatures(
						session,
						command.pluginId,
						command.features,
						command.scope,
					);
					if (mutation.ok) await runReloadPluginsNow();
					return mutation;
				});
				return success(id, "set_plugin_features", result);
			}

			case "set_plugin_setting": {
				const result = await serializePluginReload(async () => {
					const mutation = await applyRpcSetPluginSetting(
						session,
						command.pluginId,
						command.key,
						command.value,
						command.scope,
					);
					if (mutation.ok) await runReloadPluginsNow();
					return mutation;
				});
				return success(id, "set_plugin_setting", result);
			}

			case "delete_plugin_setting": {
				const result = await serializePluginReload(async () => {
					const mutation = await applyRpcDeletePluginSetting(
						session,
						command.pluginId,
						command.key,
						command.scope,
					);
					if (mutation.ok) await runReloadPluginsNow();
					return mutation;
				});
				return success(id, "delete_plugin_setting", result);
			}

			// =================================================================
			// Word prediction
			// =================================================================

			case "predict_word": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word", INVALID_TEXT_CURSOR_ERROR);
				}
				try {
					const method = cfgSpellingAutocomplete.get(session.settings);
					const suffix = await wordPredictor.predict(method, command.text, command.cursor);
					return success(id, "predict_word", { suffix });
				} catch (err: unknown) {
					return error(id, "predict_word", err instanceof Error ? err.message : String(err));
				}
			}

			case "predict_word_feedback": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word_feedback", INVALID_TEXT_CURSOR_ERROR);
				}
				if (typeof command.suggestion !== "string" || typeof command.accepted !== "boolean") {
					return error(id, "predict_word_feedback", "suggestion must be a string and accepted a boolean");
				}
				const method = cfgSpellingAutocomplete.get(session.settings);
				if (method !== "off") {
					const query = wordQueryAt(command.text, command.cursor);
					if (query) {
						textPredictionBackend(method).feedback(
							query.before,
							query.prefix,
							command.suggestion,
							command.accepted,
						);
					}
				}
				return success(id, "predict_word_feedback");
			}

			case "get_scheduled_prompts": {
				return success(id, "get_scheduled_prompts", {
					prompts: [...session.scheduledPrompts.prompts],
				});
			}

			case "schedule_prompt": {
				const text = typeof command.text === "string" ? command.text.trim() : "";
				if (!text) return error(id, "schedule_prompt", "Prompt text must not be empty");
				let dueAt: number;
				if (typeof command.when === "string" && command.when.trim()) {
					const resolved = await resolveScheduleWhen(command.when, Date.now(), () =>
						session.resolveRateLimitResetAt(),
					);
					if ("kind" in resolved) return error(id, "schedule_prompt", resolved.message, resolved.kind);
					dueAt = resolved.dueAt;
				} else if (
					typeof command.dueAt === "number" &&
					Number.isFinite(command.dueAt) &&
					command.dueAt > Date.now()
				) {
					dueAt = command.dueAt;
				} else {
					return error(
						id,
						"schedule_prompt",
						"Specify either a valid `when` expression or a future `dueAt` timestamp",
					);
				}
				const prompt = session.scheduledPrompts.add(text, dueAt);
				return success(id, "schedule_prompt", { prompt });
			}

			case "cancel_scheduled_prompt": {
				if (command.all === true) {
					const cancelled = session.scheduledPrompts.cancelAll();
					return success(id, "cancel_scheduled_prompt", { cancelled });
				}
				if (typeof command.promptId !== "number" || !Number.isInteger(command.promptId)) {
					return error(id, "cancel_scheduled_prompt", "Specify `promptId` (integer) or `all: true`");
				}
				const cancelled = session.scheduledPrompts.cancel(command.promptId) ? 1 : 0;
				return success(id, "cancel_scheduled_prompt", { cancelled });
			}

			default: {
				const exhaustive: never = command;
				const unknownCommand = exhaustive as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const COMMANDS_REQUIRING_DEFERRED_EXTENSIONS: ReadonlySet<RpcCommand["type"]> = new Set<RpcCommand["type"]>([
		"bash",
		"btw",
		"clear_context",
		"collab_join",
		"collab_leave",
		"compact",
		"eval",
		"handoff",
		"navigate_tree",
		"omfg",
		"switch_leaf",
		"tan",
	]);

	const handleCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		try {
			if (!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)) {
				if (COMMANDS_REQUIRING_DEFERRED_EXTENSIONS.has(command.type) && session.hasPendingDeferredExtensions) {
					await session.loadDeferredExtensions();
				}
				return await handleCommandImpl(command);
			}
			return await withSessionChange(async () => {
				if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
				return handleCommandImpl(command);
			});
		} finally {
			composerPredictor.sync();
			orynIdleMaintenance?.afterCommand();
		}
	};

	// Deferred shutdown (pi.shutdown() from an extension) must not kill the
	// process while a background-dispatched bash/eval still owes the client its
	// response frame. The coordinator drains tracked tasks before exiting and
	// re-checks the request as each task settles.
	const shutdownCoordinator = new RpcShutdownCoordinator({
		isShutdownRequested: () => startupSucceeded && shutdownState.requested,
		performShutdown: async () => {
			// Route through the idempotent session.dispose() so the browser
			// reaper (releaseTabsForOwner) and other bounded teardown run before
			// the process exits. dispose() also emits `session_shutdown`, so we
			// must NOT emit it separately here or the event fires twice. Skipping
			// dispose left OMP-owned Chromium alive after RPC shutdown (#5643).
			await Promise.all([liveBridge.stop(), collabController.dispose()]);
			await disposeAndExit();
		},
	});

	// Use a resolving gate (including failure) so startup without any queued
	// commands cannot leave an unobserved rejected promise. Background commands
	// still bypass the serial tail, but cannot enter their handlers before init.
	const startup = Promise.withResolvers<Error | undefined>();
	let startupSucceeded = false;
	const dispatchFrameDeps: RpcInputFrameDeps = {
		handleCommand: async command => {
			if (command.type !== "search_select_query") {
				const failure = await startup.promise;
				if (failure) throw failure;
			}
			return orynCommandDedupe.run(command, () => handleCommand(command));
		},
		output,
		errorResponse: error,
		trackBackgroundTask: task => shutdownCoordinator.track(task),
		pendingExtensionRequests,
		onHostToolResult: frame => hostToolBridge.handleResult(frame),
		onHostToolUpdate: frame => hostToolBridge.handleUpdate(frame),
		onHostUriResult: frame => hostUriBridge.handleResult(frame),
	};

	const inputDispatcher = new RpcInputDispatcher({
		deps: dispatchFrameDeps,
		afterSerialCommand: () => shutdownCoordinator.checkShutdownRequested(),
		acceptInput: command => {
			inputGate.accept(command);
			if (
				!collabController.state.readOnly &&
				(command.type === "abort" ||
					command.type === "abort_and_restore_queue" ||
					command.type === "abort_and_prompt")
			) {
				abortBuiltinCommands("RPC command aborted by host");
			}
		},
	});

	// Start the sole reader BEFORE session_start. UI/host side channels must
	// remain live even while startup awaits a dialog. Malformed lines remain
	// recoverable; EOF immediately closes bridges, including future UI requests.
	const inputAbort = new AbortController();
	let inputFailure: Error | undefined;
	let startupPending = true;
	const inputTask = readRpcInputFrames(
		input,
		parsed => {
			// Commands wait for startup, but the ask-dialog opt-in is served at once, like a dialog answer:
			// a client may wait for it before answering the dialog session_start awaits.
			if (startupPending && isRecord(parsed) && parsed.type === "set_ask_dialog")
				output(setAskDialog(parsed as RpcCommand & { type: "set_ask_dialog" }));
			else inputDispatcher.dispatch(parsed);
		},
		message => output(error(undefined, "parse", message)),
		inputAbort.signal,
	)
		.catch(err => {
			inputFailure = err instanceof Error ? err : new Error(String(err));
			output(error(undefined, "input", inputFailure.message));
		})
		.finally(() => {
			pendingExtensionRequests.rejectAll("RPC client disconnected before extension UI response completed");
			hostToolBridge.close("RPC client disconnected before host tool execution completed");
			hostUriBridge.clear("RPC client disconnected before host URI request completed");
		});

	let startupFailure: Error | undefined;
	try {
		await initialize();
		if (inputFailure) throw inputFailure;
		// Exactly one truthful ready, in v1, before queued negotiation/commands.
		output({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			supportsBashExcludeFromContext: true,
		});
		startupSucceeded = true;
		options.onReady?.();
		deferredMeshTimer = setImmediate(() => {
			deferredMeshTimer = undefined;
			if (!session.isDisposed && !shutdownState.requested) {
				try {
					attachDesktopMesh();
				} catch (meshError) {
					logger.warn("Deferred RPC mesh attach failed", { error: String(meshError) });
				}
			}
		});
		if (session.hasPendingDeferredExtensions) {
			void session
				.loadDeferredExtensions()
				.then(async () => {
					if (!session.isDisposed && !shutdownState.requested) {
						await emitAvailableCommandsUpdate({ useWarmFileCommands: !hasExtraExtensionRoots() });
					}
				})
				.catch(deferredError => {
					logger.warn("Deferred RPC extension loading failed", { error: String(deferredError) });
				});
		} else if (hasExtraExtensionRoots()) {
			void emitAvailableCommandsUpdate({ useWarmFileCommands: false }).catch(refreshError => {
				logger.warn("Deferred RPC slash command refresh failed", { error: String(refreshError) });
			});
		}
	} catch (err) {
		startupFailure = err instanceof Error ? err : new Error(String(err));
		output(error(undefined, "startup", startupFailure.message));
		inputAbort.abort();
	} finally {
		startupPending = false;
		// Failed startup rejects accepted work through normal correlated responses,
		// not through a rejected reader task or a permanently closed command gate.
		startup.resolve(startupFailure);
	}

	await inputTask;
	rpcUiContext.disposePanels();
	hostDictation.cancel();
	dictationBridge.dispose();
	await liveBridge.stop();
	await inputDispatcher.drain();
	// A backgrounded builtin (e.g. a /mcp reauth browser wait) must not park
	// the drain: tear it down now that the client is gone.
	abortBuiltinCommands("RPC client disconnected");
	if (session.isBackgroundCompacting) session.abortCompaction("RPC client disconnected");
	await shutdownCoordinator.drain();
	subagentRegistry?.dispose();
	await Promise.all([liveBridge.stop(), collabController.dispose()]);
	// Dispose the main session before exiting so the browser reaper and other
	// bounded teardown run on the stdin-EOF path too (#5643). Idempotent: a
	// prior pi.shutdown() through the coordinator makes this await settle
	// immediately. Returned rather than awaited: `runRpcMode` is typed
	// `Promise<never>`, and only returning the `Promise<never>` keeps this end
	// point unreachable for the compiler.
	return disposeAndExit(startupFailure || inputFailure ? 1 : 0);
}
