/**
 * Oryn：子 agent 的排队消息（`steer_subagent` 发出、它还没读到的）查询与撤回。主会话有 `get_queue` / `queue_remove`，子 agent 有自己的
 * 会话和队列，那两条命令看不到它。
 *
 * 撤回按稳定的消息 id 进行，与取走在同一个事件循环里二选一：要么消息离开队列、模型读不到，要么已经被取走、什么都不改。取走之后
 * 那一轮若在消息落进转录之前被中止，Core 会把它放回队列，宿主可以重新查询。
 */
import type { AgentSession } from "../../session/agent-session";
import type { RpcGetQueueResult, RpcSubagentQueueRemoveResult } from "./rpc-types";
import { type RpcSubagentRegistry, resolveOwnedLiveSubagent } from "./rpc-subagents";

/**
 * 每个会话给宿主列出过的 id（只在自己的会话里唯一）与它是不是由宿主撤回的。不在队列里、又不是撤回的，宿主一律当作模型可能读到了：
 * 多半是被取走，也可能是子 agent 被中止时清了队列。
 */
const listed = new WeakMap<AgentSession, Map<string, "listed" | "removed">>();

function requireSession(registry: Pick<RpcSubagentRegistry, "getReportedSubagent">, subagentId: unknown): AgentSession {
	if (typeof subagentId !== "string" || subagentId.length === 0)
		throw new Error("`subagentId` must be a non-empty string.");
	const owned = resolveOwnedLiveSubagent(registry, subagentId);
	if (!owned) throw new Error(`Subagent not running: ${subagentId}`);
	return owned.session as AgentSession;
}

function seen(session: AgentSession): Map<string, "listed" | "removed"> {
	const known = listed.get(session);
	if (known) return known;
	const ids = new Map<string, "listed" | "removed">();
	listed.set(session, ids);
	return ids;
}

/** 子 agent 还没读到的用户消息，形状与 `get_queue` 相同。子 agent 不在运行时抛出，不当成空队列。 */
export function orynGetSubagentQueue(
	registry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: unknown,
): RpcGetQueueResult {
	const session = requireSession(registry, subagentId);
	const queue = session.listQueuedMessages();
	const ids = seen(session);
	for (const entry of [...queue.steering, ...queue.followUp]) ids.set(entry.id, "listed");
	return queue;
}

/** 撤回一条：`removed` 模型不会读到（重复撤回同一条结果相同）；`taken` 列出过、已经离开队列；`unknown` 没有列出过这个 id。 */
export function orynSubagentQueueRemove(
	registry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: unknown,
	queueId: unknown,
): RpcSubagentQueueRemoveResult {
	if (typeof queueId !== "string" || queueId.length === 0) throw new Error("`queueId` must be a non-empty string.");
	const session = requireSession(registry, subagentId);
	const ids = seen(session);
	if (session.removeQueuedMessageById(queueId)) {
		ids.set(queueId, "removed");
		return { status: "removed" };
	}
	const known = ids.get(queueId);
	if (known === "removed") return { status: "removed" };
	return { status: known ? "taken" : "unknown" };
}
