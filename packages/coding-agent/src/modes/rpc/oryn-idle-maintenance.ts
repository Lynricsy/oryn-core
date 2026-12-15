/**
 * Oryn：rpc-ui 模式接入会话的空闲维护，只做空闲压缩，不做空闲回顾（回顾要额外请求模型，且 RPC 宿主没有展示它的地方）。
 *
 * 上游只在交互式 TUI 里调用 `enableIdleMaintenance`，rpc-ui 会话因此从不排空闲压缩。Oryn 的 orb 在 agent 与用户都空闲后
 * 会被冻结，冻结期间定时器不走，长档（1h）缓存过期前的那次压缩就做不成；宿主需要知道压缩什么时候到点、是否正在执行，
 * 好在此之前不冻结。计划经两条路径告诉宿主：
 *
 * - `session_settled` 帧带上 `idleMaintenance`：同一帧里既宣布静止又给出计划，宿主不会先看到「可冻结」、后收到计划；
 * - 之后计划再变（取消、到点开始、执行完毕、被阻塞）时推 `oryn_idle_maintenance` 帧；`get_state` 的 `idleMaintenance`
 *   供宿主断线重连后恢复。
 *
 * 是否真的压缩仍由 `compaction.idleEnabled`（Core 19.5 起缺省开）与 `compaction.idleThresholdTokens` 决定。
 */
import type { AgentSession } from "../../session/agent-session";
import type { IdleMaintenancePlan } from "../../session/idle-maintenance";

/** 空闲压缩计划变化时推送的帧（不进生成的 wire schema，与其它 Oryn 专有帧一致）。 */
export interface OrynIdleMaintenanceFrame extends IdleMaintenancePlan {
	type: "oryn_idle_maintenance";
}

/** 等空闲维护判定本段计划的上限：判定只等运行收尾，正常是同一轮事件循环内的事；超时就按当时的计划报。 */
const DECIDE_TIMEOUT_MS = 1_000;

export interface OrynIdleMaintenanceOptions {
	/** 宿主不希望自主工作的状态（例如计划提案待批）。 */
	isBlocked: () => boolean;
	/** 宿主已决定、尚未准入的回合（例如排好的 goal 续跑）。 */
	scheduledTurn: () => boolean;
}

export class OrynIdleMaintenance {
	readonly #session: AgentSession;
	readonly #isBlocked: () => boolean;
	/** 上一条命令处理完时的阻塞状态。 */
	#blocked = false;

	constructor(
		session: AgentSession,
		emit: (frame: OrynIdleMaintenanceFrame) => void,
		options: OrynIdleMaintenanceOptions,
	) {
		this.#session = session;
		this.#isBlocked = options.isBlocked;
		session.enableIdleMaintenance({
			recap: false,
			// 冻结跨过 1h 缓存到期后解冻，旧定时器会立刻触发：那时压缩只能冷读整段前缀，丢掉不做。
			warmOnly: true,
			isBlocked: options.isBlocked,
			scheduledTurn: options.scheduledTurn,
			onPlan: plan => emit({ type: "oryn_idle_maintenance", ...plan }),
		});
	}

	/** `session_settled` 帧要带的字段：先等空闲维护判定完本段计划。 */
	async settledDetails(): Promise<{ idleMaintenance?: IdleMaintenancePlan }> {
		const { promise: timeout, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, DECIDE_TIMEOUT_MS);
		try {
			await Promise.race([this.#session.whenIdleMaintenanceDecided(), timeout]);
		} finally {
			clearTimeout(timer);
		}
		const plan = this.#session.idleMaintenancePlan;
		return plan ? { idleMaintenance: plan } : {};
	}

	/** 每条命令处理完调用：阻塞解除（例如计划提案已答复）时重新排本段欠下的压缩。 */
	afterCommand(): void {
		const blocked = this.#isBlocked();
		if (this.#blocked && !blocked) this.#session.refreshIdleMaintenance();
		this.#blocked = blocked;
	}
}
