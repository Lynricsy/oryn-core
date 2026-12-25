/**
 * Session-mode controllers for RPC mode (vibe / goal).
 *
 * The TUI owns these modes as fields on `InteractiveMode` and drives them
 * through `handleVibeModeCommand` / `handleGoalModeCommand` /
 * `handleLoopCommand`. None of them have a UI dependency in their session-level
 * mechanics, so each controller here mirrors the TUI path method-for-method
 * against the same `AgentSession` APIs. Deltas vs the TUI are documented per
 * controller.
 */
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { formatModelString } from "../../config/model-resolver";
import type { GoalModeState } from "../../goals/state";
import type { AgentSession } from "../../session/agent-session";
import { type VibeOwnerScope, type VibeParentSession, VibeSessionRegistry } from "../../vibe/runtime";
import type { RpcGoalController } from "./rpc-goal";
import type { RpcGoalState, RpcVibeModeState } from "./rpc-types";

// ============================================================================
// Vibe mode
// ============================================================================

/**
 * Mirror of `InteractiveMode.#enterVibeMode` / `#exitVibeMode`. All mechanics
 * are session-level (tool activation, worker registry, mode journal); the only
 * TUI-only pieces dropped here are status-line widgets.
 */
export class RpcVibeModeController {
	readonly #session: AgentSession;
	#previousTools: string[] | undefined;
	#ownerScope: VibeOwnerScope | undefined;

	constructor(session: AgentSession) {
		this.#session = session;
	}

	get enabled(): boolean {
		return this.#session.getVibeModeState()?.enabled === true;
	}

	#getState(): RpcVibeModeState {
		return { enabled: this.enabled };
	}

	/** Structured VibeParentSession for the worker registry (TUI `#vibeParentSession`). */
	#parentSession(): VibeParentSession {
		const session = this.#session;
		return {
			getAgentId: () => session.getAgentId() ?? null,
			getSessionId: () => session.sessionManager.getSessionId(),
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			sessionManager: session.sessionManager,
			asyncJobManager: session.asyncJobManager,
			settings: session.settings,
			getActiveModelString: () => (session.model ? formatModelString(session.model) : undefined),
		};
	}

	async setEnabled(enabled: boolean): Promise<RpcVibeModeState> {
		if (enabled === this.enabled) return this.#getState();
		if (enabled) {
			const session = this.#session;
			if (session.getPlanModeState()?.enabled) {
				throw new Error("Exit plan mode first.");
			}
			if (session.getPreciseModeState()?.enabled) throw new Error("Exit precise mode first.");
			const goalState = session.getGoalModeState();
			if (goalState?.enabled || (goalState && !goalState.enabled && goalState.goal.status === "paused")) {
				throw new Error("Exit goal mode first.");
			}
			const vibeRegistry = VibeSessionRegistry.global();
			const ownerScope = vibeRegistry.ownerScope(this.#parentSession());
			vibeRegistry.activateScope(ownerScope);
			const previousTools = session.getEnabledToolNames();
			const vibeBaseTools = ["read"];
			if (session.hasBuiltInTool("todo")) vibeBaseTools.push("todo");
			await session.activateVibeTools(vibeBaseTools);
			this.#previousTools = previousTools;
			this.#ownerScope = ownerScope;
			session.setVibeModeState({ enabled: true });
			if (session.isStreaming) {
				await session.sendVibeModeContext({ deliverAs: "steer" });
			}
			session.sessionManager.appendModeChange("vibe");
			return this.#getState();
		}
		const killed = await VibeSessionRegistry.global().killAll(this.#parentSession(), this.#ownerScope);
		await this.#session.deactivateVibeTools(this.#previousTools ?? []);
		this.#session.setVibeModeState(undefined);
		this.#previousTools = undefined;
		this.#ownerScope = undefined;
		return { enabled: false, killedWorkers: killed };
	}
}

// ============================================================================
// Goal mode
// ============================================================================

interface RpcGoalModeControllerDeps {
	session: AgentSession;
	/** 目标状态、goal 工具与自动续跑的唯一归属。 */
	goals: Pick<RpcGoalController, "setGoal" | "startGuided" | "abandonGuided" | "continuationUnblocked">;
	/** Fire-and-forget error reporting for dispatched turns. */
	onError: (error: Error) => void;
}

export interface RpcSetGoalCommand {
	objective?: string;
	tokenBudget?: number | null;
	action?: "pause" | "resume" | "drop";
}

/**
 * Oryn：`get_goal` / `set_goal` / `guided_goal` 的命令层。目标本身交给 `RpcGoalController`，
 * 这里只投影状态、提交首轮与访谈开场，不订阅会话事件：两处各自续跑和收尾会让无进展的目标多跑回合，
 * 并在目标完成后留下 goal 工具。
 */
export class RpcGoalModeController {
	readonly #deps: RpcGoalModeControllerDeps;

	constructor(deps: RpcGoalModeControllerDeps) {
		this.#deps = deps;
	}

	static projectState(state: GoalModeState | undefined): RpcGoalState {
		if (!state?.goal) return { enabled: false };
		return {
			enabled: state.enabled,
			status: state.goal.status,
			objective: state.goal.objective,
			tokenBudget: state.goal.tokenBudget,
			tokensUsed: state.goal.tokensUsed,
			timeUsedSeconds: state.goal.timeUsedSeconds,
			mode: state.mode,
		};
	}

	get state(): RpcGoalState {
		return RpcGoalModeController.projectState(this.#deps.session.getGoalModeState());
	}

	async startGuidedInterview(initial?: string): Promise<{ started: true }> {
		const { session, goals } = this.#deps;
		const objective = initial?.trim() || undefined;
		const kickoff = await goals.startGuided(objective ?? "", { queued: true });
		try {
			if (session.isStreaming) {
				await session.followUp(kickoff, undefined, { synthetic: true });
			} else {
				// Answer once the interview turn is admitted, not when it ends: the
				// whole turn (the user's answers included) ran on the RPC serial tail.
				const admitted = Promise.withResolvers<void>();
				const run = session.prompt(kickoff, {
					synthetic: true,
					throwOnDrop: true,
					onPromptAdmitted: () => admitted.resolve(),
				});
				try {
					await Promise.race([admitted.promise, run]);
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;
					await session.followUp(kickoff, undefined, { synthetic: true });
				}
				run.catch(error => {
					if (error instanceof AgentBusyError) return;
					logger.warn("Guided goal interview turn failed", { error: String(error) });
				});
			}
			// 合成的访谈开场不算用户发言；只在受理后用原始意向走会话的脱敏标题生成流程。
			if (objective) session.startAutoTitleFrom(objective);
			return { started: true };
		} catch (error) {
			await goals.abandonGuided();
			throw error;
		}
	}

	async setGoal(command: RpcSetGoalCommand): Promise<RpcGoalState> {
		const { session, goals, onError } = this.#deps;
		let release: (() => void) | undefined;
		let submitted = false;
		try {
			const { prompt: objective } = await goals.setGoal(command, held => {
				release = held;
			});
			// 设置期间被宿主中止的目标已暂停，不再提交首轮。
			if (objective && this.state.enabled) {
				if (session.isStreaming) {
					// 运行中的回合已收到新目标；它若恰在保留期间结束，那次续跑被扣住，这里补上。
					release?.();
					goals.continuationUnblocked();
				} else {
					submitted = true;
					void session
						.prompt(objective, { streamingBehavior: "followUp", onPromptAdmitted: () => release?.() })
						.catch(error => onError(error instanceof Error ? error : new Error(String(error))))
						.finally(() => release?.());
				}
			}
			return this.state;
		} finally {
			if (!submitted) release?.();
		}
	}
}
