/**
 * Plan mode and structured plan approval for RPC mode.
 *
 * - {@link RpcPlanApprovalController}: owns RPC plan-mode lifecycle (tool roster swap,
 *   session-switch reconciliation, `mode_change` journaling, and structured `plan_proposal` /
 *   `plan_approval` frames for GUI/RPC hosts).
 * - {@link RpcPlanController}: standalone dialog-based plan controller retained for
 *   non-`plan_approval` unit test coverage (`test/rpc-plan.test.ts`).
 */
import * as fs from "node:fs/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import * as path from "node:path";
import { AgentBusyError, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isEnoent, logger, prompt } from "@oh-my-pi/pi-utils";
import { type LocalProtocolOptions, resolveLocalUrlToPath } from "../../internal-urls";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../../plan-mode/plan-files";
import { planSaveFileName } from "../../plan-mode/plan-save";
import { enterPlanTools, leavePlanTools, type PlanToolSnapshot, snapshotPlanTools } from "../../plan-mode/plan-tools";
import planModeApprovedPrompt from "../../prompts/system/plan-mode-approved.md" with { type: "text" };
import planModeCompactInstructionsPrompt from "../../prompts/system/plan-mode-compact-instructions.md" with { type: "text" };
import rpcPlanNotApprovedPrompt from "../../prompts/system/rpc-plan-not-approved.md" with { type: "text" };
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { SessionManager } from "../../session/session-manager";
import { type PlanProposalHandler, proposeDispatchDetails } from "../../tools/resolve";
import { resolveToCwd } from "../../tools/path-utils";
import { ToolError } from "../../tools/tool-errors";
import type { RpcPlanApprovalOption, RpcPlanApprovalResult, RpcPlanProposalFrame } from "./rpc-types";
import type { OrynPlanExecutionTiers, OrynPlanTierEntry } from "./oryn-plan-tiers";

/** Options advertised on the `plan_proposal` frame (TUI review parity). */
const PLAN_PROPOSAL_OPTIONS = ["execute", "compact", "keep_context", "save", "refine"];

export interface RpcPendingPlanProposal {
	planFilePath: string;
	title: string;
	/** Oryn：提案发出时的执行档位快照；审批只认这里的 role。 */
	tiers?: OrynPlanTierEntry[];
}

interface RpcPlanApprovalControllerDeps {
	session: AgentSession;
	output: (frame: RpcPlanProposalFrame) => void;
	/** Fire-and-forget error reporting for dispatched turns (mirrors the prompt command's onError). */
	onError: (error: Error) => void;
	/** Oryn：退出计划模式时恢复进入前模型（`deferModelRestore` 用于 compact 路径）。 */
	onExitPlanMode?: (options?: { deferModelRestore?: boolean }) => Promise<unknown>;
	/** Oryn：compact 路径压缩结束后恢复进入前模型。 */
	onDeferredModelRestore?: () => Promise<void>;
	/** Oryn：`execute` / `save` 在 `newSession()` 后补写恢复后的模型来源记录。 */
	onPostNewSession?: (restoredSource: unknown) => Promise<void>;
	/** Oryn：退出计划模式时要恢复到的模型（选了档位后即该档位），作压缩摘要的读者与 keep_context 的窗口。 */
	deferredRestoreModel?: () => Model | undefined;
	/** Oryn：执行档位（TUI「continue with」滑条），帧上列出、审批时按 `role` 作恢复目标。 */
	executionTiers?: OrynPlanExecutionTiers;
}

export class RpcPlanApprovalController {
	readonly #deps: RpcPlanApprovalControllerDeps;
	#pending: RpcPendingPlanProposal | undefined;
	#handler: PlanProposalHandler | undefined;
	/**
	 * What the session stores for {@link #handler}: it wraps an installed handler, so
	 * ownership is decided against the stored wrapper, never the function passed in.
	 */
	#installed: PlanProposalHandler | undefined;
	/** Tool presentation saved before entering plan mode so exit restores the exact prior roster. */
	#previousTools: ToolPresentation | undefined;
	/** Bumped on every exit/reset so an overlapping enter/reconcile detects superseding transitions. */
	#epoch = 0;
	/** In-flight tool restore promise; a subsequent enter waits for it before snapshotting tools. */
	#restoring: Promise<void> | undefined;

	constructor(deps: RpcPlanApprovalControllerDeps) {
		this.#deps = deps;
	}

	get pending(): RpcPendingPlanProposal | undefined {
		return this.#pending;
	}

	/** True when this controller's proposal handler is the installed one. */
	get armed(): boolean {
		return this.#installed !== undefined && this.#deps.session.peekPlanProposalHandler() === this.#installed;
	}

	/**
	 * Arm/disarm from the live plan-mode state. Called on `set_plan_mode`, on
	 * startup (a resumed session may restore plan mode from the journal), and
	 * after session changes. Never clobbers a foreign handler (e.g. prewalk's
	 * plan-yolo installs its own).
	 */
	syncArmed(): void {
		const enabled = this.#deps.session.getPlanModeState()?.enabled === true;
		if (enabled) this.#arm();
		else this.#disarm();
	}

	/**
	 * Enter plan mode: snapshot current tools, apply plan mode state and plan tools
	 * (`propose` / `write`), arm the proposal handler, optionally steer an active turn,
	 * and append `mode_change: "plan"` to the session journal.
	 */
	async enter(options?: {
		planFilePath?: string;
		workflow?: "parallel" | "iterative";
		steerIfStreaming?: boolean;
	}): Promise<void> {
		const session = this.#deps.session;
		const epoch = this.#epoch;
		const sessionId = session.sessionManager.getSessionId();
		const superseded = () => epoch !== this.#epoch || session.sessionManager.getSessionId() !== sessionId;
		await this.#restoring?.catch(() => {});
		if (superseded()) return;
		const previous = session.getPlanModeState();
		if (previous?.enabled) {
			this.#arm();
			return;
		}

		const planFilePath = options?.planFilePath ?? previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
		const workflow = options?.workflow ?? previous?.workflow ?? "parallel";
		const presentation: ToolPresentation = { ...snapshotPlanTools(session), sessionId };
		this.#previousTools = presentation;
		try {
			await enterPlanTools(
				session,
				{
					enabled: true,
					planFilePath,
					workflow,
					reentry: previous !== undefined,
				},
				presentation,
			);
		} catch (error) {
			if (epoch === this.#epoch) this.#previousTools = undefined;
			throw error;
		}
		if (superseded()) return;
		this.#arm();
		if (options?.steerIfStreaming && session.isStreaming) {
			await session.sendPlanModeContext({ deliverAs: "steer" });
			if (superseded()) return;
		}
		session.sessionManager.appendModeChange("plan", { planFilePath });
	}

	/**
	 * Exit plan mode cleanly: disarm, clear pending proposal, restore the prior tool
	 * presentation (if saved by this controller), and append `mode_change: "none"`.
	 */
	async leave(approvedPlanFilePath?: string): Promise<void> {
		const session = this.#deps.session;
		const wasPlanning = session.getPlanModeState()?.enabled === true;
		const sessionId = session.sessionManager.getSessionId();
		await this.#resetInternal(false);
		if (session.sessionManager.getSessionId() !== sessionId) return;
		if (wasPlanning) {
			session.sessionManager.appendModeChange("none", approvedPlanFilePath ? { approvedPlanFilePath } : undefined);
		}
	}

	/**
	 * Reconcile plan state after a session transition (`newSession`, `switchSession`,
	 * `branch`, `fork`, `navigateTree`, `switch_leaf`, `handoff`) so plan mode and any
	 * unapproved `#pending` proposal from the old session never leak into the next one.
	 */
	async resetForSessionSwitch(options?: {
		/** Oryn：不写 `mode_change:"none"`，由 `OrynPlanModelController` 按活动分支恢复计划模式（跨重启持久化）。 */
		keepPlanJournal?: boolean;
	}): Promise<void> {
		const session = this.#deps.session;
		// A collab guest mirrors the host's replica transcript: clear local proposal/handler
		// state without appending a local `mode_change` entry into the replica journal.
		if (session.isCollabReplica) {
			this.#epoch++;
			this.#pending = undefined;
			this.#disarm();
			this.#previousTools = undefined;
			return;
		}
		await this.#resetInternal(true);
		if (!session.planYoloConfigured && !options?.keepPlanJournal) {
			const last = session.sessionManager.getBranch().findLast(entry => entry.type === "mode_change");
			if (last?.type === "mode_change" && last.mode === "plan") {
				session.sessionManager.appendModeChange("none");
			}
		}
	}

	async #resetInternal(forSessionSwitch: boolean): Promise<void> {
		const session = this.#deps.session;
		const previous = this.#previousTools;
		const state = session.getPlanModeState();
		this.#epoch++;
		this.#pending = undefined;
		this.#disarm();
		if (!previous) {
			if (!session.planYoloConfigured) {
				session.setPlanModeState(undefined);
			}
			return;
		}
		this.#previousTools = undefined;
		const restoring = leavePlanTools(session, previous);
		this.#restoring = restoring;
		try {
			await restoring;
		} catch (error) {
			if (forSessionSwitch) {
				const sessionId = session.sessionManager.getSessionId();
				if (sessionId !== previous.sessionId) {
					session.setPlanModeState({
						enabled: true,
						planFilePath: DEFAULT_PLAN_FILE_URL,
						workflow: state?.workflow ?? "parallel",
						reentry: false,
					});
					session.sessionManager.appendModeChange("plan", { planFilePath: DEFAULT_PLAN_FILE_URL });
				}
				this.#previousTools = { ...previous, sessionId };
				this.#arm();
			} else {
				this.#previousTools = previous;
				this.#arm();
			}
			throw error;
		} finally {
			if (this.#restoring === restoring) this.#restoring = undefined;
		}
	}

	#arm(): void {
		if (this.#handler) return;
		// A foreign handler (prewalk's plan-yolo) keeps its place; the session's review
		// fallback is not a handler anyone installed.
		if (this.#deps.session.hasPlanProposalHandler()) return;
		const session = this.#deps.session;
		this.#handler = async title => {
			// Print-mode's handler, verbatim: validate + shape the proposal, promote
			// the reviewed plan path into plan-mode state, and journal it.
			const result = await session.preparePlanForReview(title);
			const details = result.details;
			if (details) {
				const state = session.getPlanModeState();
				if (state?.enabled) {
					session.setPlanModeState({ ...state, planFilePath: details.planFilePath });
				}
				session.sessionManager.appendModeChange("plan", { planFilePath: details.planFilePath });
				this.#pending = { planFilePath: details.planFilePath, title: details.title };
			}
			return result;
		};
		session.setPlanProposalHandler(this.#handler);
		this.#installed = session.peekPlanProposalHandler();
	}

	#disarm(): void {
		if (!this.#handler) return;
		if (this.#deps.session.peekPlanProposalHandler() === this.#installed) {
			this.#deps.session.setPlanProposalHandler(null);
		}
		this.#handler = undefined;
		this.#installed = undefined;
		this.#pending = undefined;
	}

	#localProtocolOptions(): LocalProtocolOptions {
		const sessionManager = this.#deps.session.sessionManager;
		return {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		};
	}

	/**
	 * Session-event hook; subscribe alongside the main event forwarder. Emits the
	 * `plan_proposal` frame once the proposal tool result lands, then silently
	 * aborts the turn — the same stop both the TUI (`#abortPlanApprovalTurnSilently`)
	 * and print mode perform so the model cannot resubmit in a loop while the host
	 * reviews.
	 */
	async handleSessionEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type !== "tool_execution_end" || event.isError) return;
		if (proposeDispatchDetails(event.toolName, event.result) === undefined) return;
		const pending = this.#pending;
		if (!pending) return;
		const planContent =
			(await readPlanFile(pending.planFilePath, {
				localProtocolOptions: this.#localProtocolOptions(),
				cwd: this.#deps.session.sessionManager.getCwd(),
			})) ?? "";
		const tiers = this.#deps.executionTiers?.snapshot();
		pending.tiers = tiers?.entries;
		this.#deps.output({
			type: "plan_proposal",
			planFilePath: pending.planFilePath,
			title: pending.title,
			suggestedFileName: planSaveFileName(pending.title),
			planContent,
			options: [...PLAN_PROPOSAL_OPTIONS],
			...tiers?.wire,
		});
		const session = this.#deps.session;
		session.markPlanInternalAbortPending();
		try {
			await session.abort();
		} finally {
			session.clearPlanInternalAbortPending();
		}
	}

	/**
	 * Dispatch a turn without blocking the RPC command queue (the execution turn
	 * streams events like any `prompt` command). Mirrors the TUI's streaming guard:
	 * queue behind an in-flight turn, falling back to `followUp` on the busy race.
	 */
	#dispatchTurn(text: string, options: { synthetic: boolean }): void {
		const session = this.#deps.session;
		const task = (async () => {
			if (session.isStreaming) {
				await session.followUp(text, undefined, { synthetic: options.synthetic });
				return;
			}
			try {
				await session.prompt(text, { synthetic: options.synthetic });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await session.followUp(text, undefined, { synthetic: options.synthetic });
			}
		})();
		void task.catch(error => {
			this.#deps.onError(error instanceof Error ? error : new Error(String(error)));
		});
	}

	/**
	 * Resolve the pending proposal from a `plan_approval` command.
	 *
	 * Reject maps to the TUI's dismiss (no feedback — stay in plan mode) or
	 * "Refine plan" (feedback re-prompted as a user turn, plan mode stays active).
	 *
	 * Approve mirrors `InteractiveMode.#approvePlan` with these documented deltas:
	 * - RPC plan mode never swapped the tool set or model on entry, so there is
	 *   nothing to restore on exit (the TUI restores both).
	 * - Oryn: the TUI's model-tier slider (`executionModel`) is the `role` field
	 *   (tiers advertised on `plan_proposal`, see `oryn-plan-tiers.ts`); without
	 *   it execution continues on the restored pre-plan model.
	 * - The compact path passes the distillation prompt as `customInstructions`
	 *   to `session.compact` (the TUI rides a private `internalGuidance` channel,
	 *   issue #4359); a failed/cancelled compaction leaves the approval standing
	 *   but undispatched with the plan reference pinned, matching the TUI's
	 *   cancelled branch.
	 * - The TUI's in-overlay plan edits are host-side: the host edits the plan
	 *   file itself before approving, and the approved content is re-read from
	 *   disk here (same as the TUI's final disk re-read when unedited).
	 */
	async resolve(command: {
		approved: boolean;
		option?: RpcPlanApprovalOption;
		feedback?: string;
		savePath?: string;
		role?: string;
	}): Promise<RpcPlanApprovalResult> {
		const pending = this.#pending;
		if (!pending) {
			throw new Error("No plan is awaiting approval");
		}
		const session = this.#deps.session;

		if (!command.approved) {
			this.#pending = undefined;
			const feedback = command.feedback?.trim();
			if (feedback) {
				this.#dispatchTurn(feedback, { synthetic: false });
				return { approved: false, dispatched: true };
			}
			return { approved: false, dispatched: false, reason: "rejected" };
		}

		const option = command.option ?? "execute";
		// Oryn：执行档位只认提案发出时的快照；未知 role、keep_context 装不进执行模型窗口都在任何状态变更前报错
		let executionTier: OrynPlanTierEntry | undefined;
		if (option !== "save" && command.role) {
			executionTier = pending.tiers?.find(entry => entry.role === command.role);
			if (!executionTier) throw new Error(`Unknown plan execution role: ${command.role}`);
		}
		const executionModel = executionTier?.model ?? this.#deps.deferredRestoreModel?.() ?? session.model;
		if (option === "keep_context" && executionModel) {
			this.#deps.executionTiers?.assertKeepContextFits(executionModel);
		}
		const planFilePath = pending.planFilePath;
		const planContent = await readPlanFile(planFilePath, {
			localProtocolOptions: this.#localProtocolOptions(),
			cwd: session.sessionManager.getCwd(),
		});
		if (!planContent) {
			throw new Error(`Plan file not found at ${planFilePath}`);
		}
		// Oryn：提案待批期间宿主又发了消息、规划回合还在跑时先静默中止它（TUI 只在没有回合运行时打开审阅），
		// 让模型恢复 / 档位切换立即落地，执行回合不会被跑着的循环先在计划模型上接走
		if (session.isStreaming) {
			session.markPlanInternalAbortPending();
			try {
				await session.abort();
			} finally {
				session.clearPlanInternalAbortPending();
			}
		}
		if (option === "save") {
			const savePath = command.savePath?.trim();
			if (!savePath) {
				throw new Error("Saving a plan requires a savePath");
			}
			// Oryn：同 TUI `#savePlan`，相对路径按会话 cwd 解析（绝对路径原样使用），缺失的父目录随写入创建
			const destination = path.isAbsolute(savePath)
				? savePath
				: resolveToCwd(savePath, session.sessionManager.getCwd());
			await Bun.write(destination, planContent);
			await this.leave();
			const restoredSource = await this.#deps.onExitPlanMode?.();
			try {
				const freshSessionStarted = await session.newSession();
				if (freshSessionStarted) await this.#deps.onPostNewSession?.(restoredSource);
				return {
					approved: true,
					dispatched: false,
					reason: freshSessionStarted ? "saved" : "saved; new session cancelled",
					savedPath: destination,
					freshSessionStarted,
				};
			} catch (error) {
				return {
					approved: true,
					dispatched: false,
					reason: `saved; new session failed: ${error instanceof Error ? error.message : String(error)}`,
					savedPath: destination,
					freshSessionStarted: false,
				};
			}
		}

		// Exit plan mode, restoring any swapped tools and journaling `mode_change: "none"`.
		await this.leave(planFilePath);
		if (executionTier) this.#deps.executionTiers?.select(executionTier);
		const restoredSource = await this.#deps.onExitPlanMode?.({ deferModelRestore: option === "compact" });

		if (option === "execute") {
			// Fresh session carrying the session-local artifacts forward, mirroring
			// #approvePlan's handleClearCommand + artifact copy. The plan file must
			// be rewritten into the new session's local root because local:// is
			// session-scoped.
			const oldLocalRoot = resolveLocalUrlToPath("local://", this.#localProtocolOptions());
			// Oryn：Oryn 线程跨会话文件延续，把旧会话的名字连同来源带进新会话（自动名之后仍可被 replan 刷新，
			// 用户改的名仍受保护），线程标题不因开新会话而变
			const carriedName = session.sessionManager.getSessionName();
			const carriedSource = session.sessionManager.titleSource ?? "auto";
			await session.newSession();
			if (carriedName && !session.sessionManager.getSessionName()) {
				await session.setSessionName(carriedName, carriedSource);
			}
			await this.#deps.onPostNewSession?.(restoredSource);
			const newLocalRoot = resolveLocalUrlToPath("local://", this.#localProtocolOptions());
			await copyLocalArtifactsForFreshSession(oldLocalRoot, newLocalRoot);
			const newLocalPath = resolveLocalUrlToPath(planFilePath, this.#localProtocolOptions());
			await fs.mkdir(path.dirname(newLocalPath), { recursive: true });
			await fs.writeFile(newLocalPath, planContent);
		} else if (option === "compact") {
			// Pin the reference BEFORE compaction so queued turns see the approved
			// plan (mirrors #approvePlan's compact branch).
			session.setPlanReferencePath(planFilePath);
			const compactionPrompt = prompt.render(planModeCompactInstructionsPrompt, { planFilePath });
			try {
				// Oryn：同 TUI，压缩摘要的读者是之后执行用的模型，让 remote 压缩避开读者无法回放的原生载荷；
				// 执行回合由这里派发，压缩不另行续跑被打断的回合
				await session.compact(compactionPrompt, { readerModel: executionModel, suppressContinuation: true });
			} catch (error) {
				// Cancelled/failed compaction: approval stands, execution is not
				// dispatched, and the plan reference stays pinned for the host's
				// next prompt (TUI cancelled branch).
				return {
					approved: true,
					dispatched: false,
					reason: `compaction failed: ${error instanceof Error ? error.message : String(error)}`,
				};
			} finally {
				await this.#deps.onDeferredModelRestore?.();
			}
		}

		session.setPlanReferencePath(planFilePath);
		session.markPlanReferenceSent();
		// Oryn：上游在此按计划 slug 播种会话名（humanizePlanTitle："Project todos"），不是正常标题格式；
		// 仍未命名时改以计划正文走正常的自动标题生成（标题模型 + 卡片，记为 auto）
		session.startAutoTitleFrom(planContent);
		const planModePrompt = prompt.render(planModeApprovedPrompt, {
			planFilePath,
			planContent,
			contextPreserved: option !== "execute",
		});
		this.#dispatchTurn(planModePrompt, { synthetic: true });
		return { approved: true, dispatched: true };
	}
}

/** Mirror of `InteractiveMode.#copyLocalArtifactsForFreshSession`. */
async function copyLocalArtifactsForFreshSession(sourceRoot: string, destinationRoot: string): Promise<void> {
	if (sourceRoot === destinationRoot) return;
	let sourceRootStat: { isDirectory(): boolean };
	try {
		sourceRootStat = await fs.lstat(sourceRoot);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	if (!sourceRootStat.isDirectory()) return;
	await fs.mkdir(destinationRoot, { recursive: true });
	await copyLocalArtifactEntries(sourceRoot, destinationRoot);
}

async function copyLocalArtifactEntries(sourceDir: string, destinationDir: string): Promise<void> {
	const entries = await fs.readdir(sourceDir, { withFileTypes: true });
	for (const entry of entries) {
		const sourcePath = path.join(sourceDir, entry.name);
		const destinationPath = path.join(destinationDir, entry.name);
		if (entry.isDirectory()) {
			await fs.mkdir(destinationPath, { recursive: true });
			await copyLocalArtifactEntries(sourcePath, destinationPath);
			continue;
		}
		if (entry.isFile()) {
			await fs.mkdir(path.dirname(destinationPath), { recursive: true });
			await fs.copyFile(sourcePath, destinationPath);
		}
	}
}

const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
export const RPC_PLAN_APPROVE_OPTION = "Approve and execute";
export const RPC_PLAN_REFINE_OPTION = "Refine plan";
/** Plan lines the approval title previews; the host opens the plan file for the rest. */
const PREVIEW_LINES = 12;

/** The approval select the controller asks the host to show. */
export interface RpcPlanApprovalRequest {
	title: string;
	options: string[];
	/** Absolute path of the plan file under review. */
	planFilePath: string;
}

/** Shows a plan approval and resolves the picked option, or `undefined` when it was dismissed or aborted. */
export type RpcPlanApprovalPrompt = (
	request: RpcPlanApprovalRequest,
	signal: AbortSignal,
) => Promise<string | undefined>;

/** The session surface plan mode drives: its journal, plan state, proposal handler and tool roster. */
export type RpcPlanSession = Pick<
	AgentSession,
	| "settings"
	| "isStreaming"
	| "getPlanModeState"
	| "setPlanModeState"
	| "setPlanProposalHandler"
	| "setPlanReferencePath"
	| "markPlanReferenceSent"
	| "awaitUserBeforePlanDecision"
	| "sendPlanModeContext"
	| "getEnabledToolNames"
	| "getMountedToolCommandNames"
	| "getAllToolNames"
	| "hasBuiltInTool"
	| "setActiveToolsByName"
	| "restoreNonMCPToolPresentation"
	| "proposeHeadRefresh"
> & {
	sessionManager: Pick<
		SessionManager,
		"appendModeChange" | "getArtifactsDir" | "getSessionId" | "getCwd" | "getBranch"
	>;
};

/** The tool selection before plan mode, restored when it ends. */
interface ToolPresentation extends PlanToolSnapshot {
	/** The transcript plan mode belongs to: a failed restore after a switch moves plan mode to the new one explicitly. */
	sessionId: string;
}

export class RpcPlanController {
	readonly #session: RpcPlanSession;
	readonly #requestApproval: RpcPlanApprovalPrompt;
	/** Closes the open approval when plan mode ends under it. */
	#review: AbortController | undefined;
	/** The tool selection plan mode replaced; set while plan mode is on. */
	#previousTools: ToolPresentation | undefined;
	/** Bumped each time plan mode is left, so an entry still awaiting can tell a reset or session switch overtook it. */
	#epoch = 0;
	/** The tool restore of a plan mode exit still in flight; entering waits for it before it snapshots the tools. */
	#restoring: Promise<void> | undefined;

	/** The `propose` handler installed while plan mode is on. */
	readonly #onProposal: PlanProposalHandler = (title, signal) => this.#handleProposal(title, signal);

	/**
	 * Creates the plan mode controller of one RPC session.
	 *
	 * @param session the session whose plan mode this controller drives
	 * @param requestApproval shows a plan approval to the host
	 */
	constructor(session: RpcPlanSession, requestApproval: RpcPlanApprovalPrompt) {
		this.#session = session;
		this.#requestApproval = requestApproval;
		// A transcript reopened in plan mode starts outside it, as a new, switched or forked one does.
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Leaves plan mode after the session moved to another transcript; the host calls it from the session's switch
	 * reconciler.
	 *
	 * @returns once plan mode and its tool set are reset
	 */
	async reconcileSessionSwitch(): Promise<void> {
		await this.#reset();
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Enters or leaves plan mode; a request for the current state changes nothing.
	 *
	 * @param enabled whether plan mode should be on
	 * @returns once the mode and its tool set are applied
	 */
	async setEnabled(enabled: boolean): Promise<void> {
		if (enabled) await this.#enter();
		else await this.#exit();
	}

	/**
	 * Turns plan mode on with the plan tool set, installs the proposal handler and journals the change.
	 * shortcut: keeps the session's model instead of switching to the `plan` model role as the TUI and ACP do; add the switch (and its restore on reopen) when RPC hosts need it.
	 */
	async #enter(): Promise<void> {
		const session = this.#session;
		// A reset bumps the epoch; a session switch changes the transcript before its reconciler runs that reset.
		// Both are read before any await, so an entry asked for on one transcript never lands on the next.
		const epoch = this.#epoch;
		const sessionId = session.sessionManager.getSessionId();
		const superseded = () => epoch !== this.#epoch || session.sessionManager.getSessionId() !== sessionId;
		// An exit still restoring tools would hand this entry the plan tool set as its snapshot; its failure is the exit's to report.
		await this.#restoring?.catch(() => {});
		if (superseded()) return;
		const previous = session.getPlanModeState();
		if (previous?.enabled) return;

		const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
		// Saved before the switch: a reset during it queues its restore behind the switch on the tool registry.
		const presentation: ToolPresentation = { ...snapshotPlanTools(session), sessionId };
		this.#previousTools = presentation;
		try {
			await enterPlanTools(
				session,
				{
					enabled: true,
					planFilePath,
					workflow: previous?.workflow ?? "parallel",
					reentry: previous !== undefined,
				},
				presentation,
			);
		} catch (error) {
			if (epoch === this.#epoch) this.#previousTools = undefined;
			throw error;
		}
		// A reset or session switch during an await owns leaving plan mode; nothing may land in the new transcript.
		if (superseded()) return;
		session.setPlanProposalHandler(this.#onProposal);
		if (session.isStreaming) {
			await session.sendPlanModeContext({ deliverAs: "steer" });
			if (superseded()) return;
		}
		session.sessionManager.appendModeChange("plan", { planFilePath });
	}

	/**
	 * Turns plan mode off, restores the prior tool set and journals the change.
	 *
	 * @param approvedPlanFilePath the plan approved on the way out, if any
	 */
	async #exit(approvedPlanFilePath?: string): Promise<void> {
		const wasPlanning = this.#session.getPlanModeState()?.enabled === true;
		const sessionId = this.#session.sessionManager.getSessionId();
		const left = await this.#reset();
		// A session switch during the restore moved to a transcript this exit does not belong to.
		if (this.#session.sessionManager.getSessionId() !== sessionId) return;
		if (left && wasPlanning) {
			this.#session.sessionManager.appendModeChange(
				"none",
				approvedPlanFilePath ? { approvedPlanFilePath } : undefined,
			);
		}
	}

	/**
	 * Leaves the plan mode this controller entered, without journaling: closes an open approval and restores the prior tool set.
	 *
	 * @returns whether there was such plan mode to leave
	 */
	async #reset(): Promise<boolean> {
		const session = this.#session;
		const previous = this.#previousTools;
		this.#epoch++;
		// Plan mode this controller did not enter (`--plan-yolo`) belongs to its owner, which restores its own tools.
		if (!previous) return false;
		const state = session.getPlanModeState();
		this.#review?.abort();
		session.setPlanProposalHandler(null);

		// This exit owns the snapshot from here on, so an entry after it saves its own and keeps it.
		this.#previousTools = undefined;
		// A failed restore keeps plan state and its tools, so leaving can be retried.
		// Entries wait for the restore to settle, so none can have replaced the state meanwhile.
		const restoring = leavePlanTools(session, previous);
		this.#restoring = restoring;
		try {
			await restoring;
			return true;
		} catch (error) {
			const sessionId = session.sessionManager.getSessionId();
			if (sessionId !== previous.sessionId) {
				// After a session switch the new transcript starts its own plan mode on its own plan file, and journals it.
				session.setPlanModeState({
					enabled: true,
					planFilePath: DEFAULT_PLAN_FILE_URL,
					workflow: state?.workflow ?? "parallel",
					reentry: false,
				});
				session.sessionManager.appendModeChange("plan", { planFilePath: DEFAULT_PLAN_FILE_URL });
			}
			this.#previousTools = { ...previous, sessionId };
			session.setPlanProposalHandler(this.#onProposal);
			throw error;
		} finally {
			if (this.#restoring === restoring) this.#restoring = undefined;
		}
	}

	/** Records the exit of a transcript whose journal ends in plan mode, which this controller does not restore. */
	#leaveJournaledPlanMode(): void {
		const sessionManager = this.#session.sessionManager;
		const last = sessionManager.getBranch().findLast(entry => entry.type === "mode_change");
		if (last?.type === "mode_change" && last.mode === "plan") sessionManager.appendModeChange("none");
	}

	/**
	 * Asks the host to approve a proposed plan and applies the answer.
	 *
	 * @param title the title the agent passed to `propose`
	 * @param signal aborts with the proposing tool call
	 * @returns the `propose` result the agent reads
	 */
	async #handleProposal(title: string, signal?: AbortSignal): Promise<AgentToolResult<PlanApprovalDetails>> {
		const session = this.#session;
		const state = session.getPlanModeState();
		if (!state?.enabled) throw new ToolError("Plan mode is not active.");
		// Leaving bumps the epoch at once but keeps the state until its tools are gone; re-entering replaces the state.
		const epoch = this.#epoch;
		const ended = () => this.#epoch !== epoch || session.getPlanModeState() !== state;
		// Planning goes on only in a plan mode entered again since this proposal.
		const replanning = () => {
			const current = session.getPlanModeState();
			return current !== state && current?.enabled === true;
		};

		// Find the plan the agent wrote.
		const planFileOptions = {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		};
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => readPlanFile(url, planFileOptions),
			listPlanFiles: () => listPlanFiles(planFileOptions),
		});
		const details: PlanApprovalDetails = { planFilePath, title: resolvedTitle, planExists: true };
		const notApproved = (stillPlanning: boolean): AgentToolResult<PlanApprovalDetails> => ({
			content: [
				{
					type: "text",
					text: prompt.render(rpcPlanNotApprovedPrompt, {
						stillPlanning,
						title: normalizePlanTitle(resolvedTitle).title,
					}),
				},
			],
			details,
		});

		// Plan mode may have ended while the plan was read: no approval for a review that no longer applies.
		if (ended()) return notApproved(replanning());

		// The approval previews the plan's first lines and closes when the tool call aborts (Stop) or plan mode ends.
		const lines = planContent.split("\n");
		const preview = lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "");
		const review = new AbortController();
		this.#review = review;
		let choice: string | undefined;
		try {
			choice = await this.#requestApproval(
				{
					title: `Approve plan "${resolvedTitle}" and start implementation?\n\n${preview}`,
					options: [RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION],
					planFilePath: resolvePlanFilePath(planFilePath, planFileOptions),
				},
				signal ? AbortSignal.any([signal, review.signal]) : review.signal,
			);
		} finally {
			if (this.#review === review) this.#review = undefined;
		}

		// An answer applies only to the plan mode it was asked in: leaving and re-entering replaces the state.
		if (ended()) return notApproved(replanning());
		if (choice === RPC_PLAN_APPROVE_OPTION) {
			// The host may have edited the plan before approving: the agent executes the file as it is now.
			const approvedContent = (await readPlanFile(planFilePath, planFileOptions)) ?? planContent;
			// Plan mode may have ended or the call stopped during the read: the approval no longer applies.
			if (ended() || signal?.aborted) return notApproved(ended() ? replanning() : true);
			session.setPlanReferencePath(planFilePath);
			await this.#exit(planFilePath);
			session.markPlanReferenceSent();
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent: approvedContent,
			}).catch(error => logger.warn("Failed to autosave approved plan", { error }));
			const text = prompt.render(planModeApprovedPrompt, {
				planFilePath,
				planContent: approvedContent,
				contextPreserved: true,
				tools: session.getEnabledToolNames(),
			});
			return { content: [{ type: "text", text }], details };
		}

		// Anything else keeps planning on the plan just reviewed, and the agent waits for the user's feedback.
		if (state.planFilePath !== planFilePath) {
			session.setPlanModeState({ ...state, planFilePath });
			session.sessionManager.appendModeChange("plan", { planFilePath });
		}
		session.awaitUserBeforePlanDecision();
		return notApproved(true);
	}
}
