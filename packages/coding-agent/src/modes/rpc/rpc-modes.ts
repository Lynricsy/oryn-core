/**
 * Session-mode helpers for RPC mode (vibe mode controller + goal state projection).
 *
 * Goal and loop modes are owned by the unified upstream controllers
 * (`RpcGoalController` in `rpc-goal.ts` and `RpcLoopController` in `rpc-loop.ts`).
 */
import { formatModelString } from "../../config/model-resolver";
import type { GoalModeState } from "../../goals/state";
import type { AgentSession } from "../../session/agent-session";
import { type VibeOwnerScope, type VibeParentSession, VibeSessionRegistry } from "../../vibe/runtime";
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
			if (session.getPreciseModeState()?.enabled) {
				throw new Error("Exit precise mode first.");
			}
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
// Goal mode projection
// ============================================================================

export interface RpcSetGoalCommand {
	objective?: string;
	tokenBudget?: number | null;
	action?: "pause" | "resume" | "drop";
}

export function projectRpcGoalState(state: GoalModeState | undefined): RpcGoalState {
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
