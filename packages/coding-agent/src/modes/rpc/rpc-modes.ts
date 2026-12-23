import type { LoopLimitRuntime } from "../view-model/status-line/loop";
/**
 * Session-mode controllers for RPC mode (vibe / goal / loop).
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
import { cfgLoopMode } from "../settings";
import type { GoalModeState } from "../../goals/state";
import type { AgentSession } from "../../session/agent-session";
import { type VibeOwnerScope, type VibeParentSession, VibeSessionRegistry } from "../../vibe/runtime";
import { consumeLoopLimitIteration, createLoopLimitRuntime, isLoopDurationExpired, parseLoopArgs } from "../loop-limit";
import type { RpcGoalController } from "./rpc-goal";
import type { RpcGoalState, RpcLoopModeState, RpcLoopModeUpdateFrame, RpcVibeModeState } from "./rpc-types";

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

// ============================================================================
// Loop mode
// ============================================================================

interface RpcLoopModeControllerDeps {
	session: AgentSession;
	output: (frame: RpcLoopModeUpdateFrame) => void;
	onError: (error: Error) => void;
	/** Oryn：每轮提交入口（对应 TUI `submitInteractiveInput`，skill 命令走 skill 派发）；缺省为 `session.prompt`。 */
	submit?: (text: string) => Promise<unknown>;
}

/**
 * RPC counterpart of the TUI loop (`handleLoopCommand` + `#runLoopIteration` +
 * `#submitLoopPromptWhenReady`). Loop state is mode-local in both worlds — the
 * TUI keeps it on `InteractiveMode` fields, never in session state — so holding
 * it here is parity, not a re-implementation gap. Iterations re-submit through
 * `session.prompt` exactly like the TUI's submit flow, honoring the same
 * `loop.mode` action and limit parser.
 *
 * Deltas vs the TUI:
 * - `"reset"` iterations start a fresh session via `session.newSession()`; the
 *   TUI's `handleClearCommand` additionally preps UI/vibe state (vibe+reset is
 *   already rejected in both).
 * - Auto-disable is surfaced as a `loop_mode_update` frame instead of a
 *   status-line toast.
 */
export class RpcLoopModeController {
	readonly #deps: RpcLoopModeControllerDeps;
	#enabled = false;
	#paused = false;
	#prompt: string | undefined;
	#limit: LoopLimitRuntime | undefined;
	#timer: NodeJS.Timeout | undefined;
	/** Oryn: the iteration between its `agent_end` and its prompt being sent; a pause, new prompt or end voids it. */
	#iteration: number | undefined;
	#iterations = 0;

	constructor(deps: RpcLoopModeControllerDeps) {
		this.#deps = deps;
	}

	/** Oryn: identifies the iteration that is decided and has not started its turn. */
	get scheduledKey(): string | undefined {
		return this.#iteration === undefined ? undefined : `loop_mode:${this.#iteration}`;
	}

	get state(): RpcLoopModeState {
		return {
			enabled: this.#enabled,
			state: !this.#enabled ? "off" : this.#paused ? "paused" : this.#prompt ? "running" : "waiting",
			prompt: this.#prompt,
			limit: this.#limit,
		};
	}

	#emit(): void {
		this.#deps.output({ type: "loop_mode_update", state: this.state });
	}

	/** TUI `handleLoopCommand`: toggle, or parse args and (optionally) start the first iteration. */
	setEnabled(enabled: boolean, args?: string): RpcLoopModeState {
		if (!enabled) {
			this.#disable();
			return this.state;
		}
		if (this.#enabled) return this.state;
		const parsed = parseLoopArgs(args ?? "");
		if (typeof parsed === "string") throw new Error(parsed);
		this.#enabled = true;
		this.#paused = false;
		this.#prompt = undefined;
		this.#limit = createLoopLimitRuntime(parsed.limit);
		this.#emit();
		if (parsed.prompt) {
			// The TUI hands the inline prompt back to the dispatcher, whose normal
			// submit flow records it as the loop prompt and runs the first iteration.
			this.onHostPrompt(parsed.prompt);
			this.#dispatchTurn(parsed.prompt);
		}
		return this.state;
	}

	/**
	 * Mirror of the input-controller's `if (loopModeEnabled) setLoopPrompt(text)`:
	 * every host prompt while enabled becomes the loop prompt and un-pauses.
	 */
	onHostPrompt(text: string): void {
		if (!this.#enabled) return;
		if (text !== this.#prompt) this.#iteration = undefined;
		this.#prompt = text;
		this.#paused = false;
		this.#emit();
	}

	/** TUI `pauseLoop`: drop the captured prompt and any pending re-submit; mode stays enabled. */
	pause(): void {
		if (!this.#enabled) return;
		this.#prompt = undefined;
		this.#paused = true;
		this.#iteration = undefined;
		this.#cancelTimer();
		this.#emit();
	}

	#disable(): void {
		const wasEnabled = this.#enabled;
		this.#enabled = false;
		this.#paused = false;
		this.#prompt = undefined;
		this.#limit = undefined;
		this.#iteration = undefined;
		this.#cancelTimer();
		if (wasEnabled) this.#emit();
	}

	#cancelTimer(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	#dispatchTurn(text: string): void {
		const session = this.#deps.session;
		const submit = this.#deps.submit ?? (prompt => session.prompt(prompt, { streamingBehavior: "followUp" }));
		void submit(text).catch(error => this.#deps.onError(error instanceof Error ? error : new Error(String(error))));
	}

	#isAutoSubmitBlocked(): boolean {
		const session = this.#deps.session;
		return session.isStreaming || session.isCompacting || session.hasPostPromptWork;
	}

	/** TUI `#deferLoopAutoSubmit` (800ms), then `#runLoopIteration`. */
	#defer(callback: () => void): void {
		this.#cancelTimer();
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			callback();
		}, 800);
	}

	/** Agent-end hook: TUI schedules `#runLoopIteration(settings.loop.mode, prompt)`. */
	onAgentEnd(): void {
		if (!this.#enabled || !this.#prompt) return;
		const text = this.#prompt;
		this.#iteration = ++this.#iterations;
		this.#defer(() => void this.#runIteration(text));
	}

	async #runIteration(text: string): Promise<void> {
		if (!this.#enabled || this.#prompt !== text) return;
		if (this.#isAutoSubmitBlocked()) {
			this.#defer(() => void this.#runIteration(text));
			return;
		}
		const action = cfgLoopMode.get(this.#deps.session.settings);
		if (action === "reset" && this.#deps.session.getVibeModeState()?.enabled) {
			this.#disable();
			return;
		}
		if (!consumeLoopLimitIteration(this.#limit)) {
			this.#disable();
			return;
		}
		this.#emit();
		try {
			if (action === "compact") {
				await this.#deps.session.compact();
			} else if (action === "reset") {
				await this.#deps.session.newSession();
				this.#deps.session.setPreciseModeState(undefined);
			}
		} catch (error) {
			this.#deps.onError(error instanceof Error ? error : new Error(String(error)));
			this.#disable();
			return;
		}
		this.#submitWhenReady(text);
	}

	/** TUI `#submitLoopPromptWhenReady`. */
	#submitWhenReady(text: string): void {
		if (!this.#enabled || this.#prompt !== text) return;
		if (isLoopDurationExpired(this.#limit)) {
			this.#disable();
			return;
		}
		if (this.#isAutoSubmitBlocked()) {
			this.#defer(() => this.#submitWhenReady(text));
			return;
		}
		this.#iteration = undefined;
		this.#dispatchTurn(text);
	}
}
