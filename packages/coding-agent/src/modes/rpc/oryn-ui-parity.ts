/**
 * Oryn：RPC 下与 TUI 对齐的几处命令行为（计划模式互斥、取消后台任务）。
 *
 * - 计划模式：TUI `handlePlanModeCommand` 在 goal（含暂停）、vibe 或 precise 开着时拒绝进入，
 *   文案与 RPC `set_vibe_mode` 的同类拒绝一致。
 * - `oryn_cancel_job`：`/jobs kill <id>` 的结构化版本，走同一个按归属限定的
 *   `AgentSession.cancelAsyncJob`。
 */
import type { AgentSession } from "../../session/agent-session";

export type OrynUiParityRpcCommand = { id?: string; type: "oryn_cancel_job"; jobId: string };

export interface OrynCancelJobResult {
	/** 只有本会话拥有、仍在运行的任务才会被取消；其它情况（不存在、已结束、属于子 agent）为 false。 */
	cancelled: boolean;
}

export type OrynUiParityRpcResponse = {
	id?: string;
	type: "response";
	command: "oryn_cancel_job";
	success: true;
	data: OrynCancelJobResult;
};

/** 进入计划模式前的互斥检查；可以进入时返回 `undefined`。 */
export function orynPlanModeConflict(
	session: Pick<AgentSession, "getGoalModeState" | "getVibeModeState" | "getPreciseModeState">,
): string | undefined {
	const goalState = session.getGoalModeState();
	if (goalState?.enabled || goalState?.goal.status === "paused") return "Exit goal mode first.";
	if (session.getVibeModeState()?.enabled) return "Exit vibe mode first.";
	if (session.getPreciseModeState()?.enabled) return "Exit precise mode first.";
	return undefined;
}

/** `oryn_cancel_job`：取消一个本会话拥有的运行中后台任务。 */
export function handleOrynCancelJob(
	session: Pick<AgentSession, "getAsyncJobSnapshot" | "cancelAsyncJob">,
	command: { jobId?: unknown },
): OrynCancelJobResult {
	if (typeof command.jobId !== "string" || !command.jobId.trim()) {
		throw new Error("oryn_cancel_job requires a non-empty jobId");
	}
	if (!session.getAsyncJobSnapshot({ recentLimit: 0 })) {
		throw new Error("Async background jobs are unavailable in this session.");
	}
	return { cancelled: session.cancelAsyncJob(command.jobId) };
}
