/**
 * Oryn：子 agent 的排队消息（`steer_subagent` 发出、它还没读到的）查询与撤回。主会话有 `get_queue` / `queue_remove`，子 agent 有自己的
 * 会话和队列，那两条命令看不到它。
 *
 * 撤回只认宿主在 `steer_subagent` 上给的 `orynMessageId`：正文相同的几条、展开过模板的、重新编码过的图片都对不上原文；队列里的
 * `s1`、`s2` 又是每个会话从头数的，子 agent 复活或同名重建之后指的就是另一条。标识记着它进了哪个会话，换了会话即找不到，不会误删。
 *
 * 查找与移走在同一个事件循环里完成，与模型取走二选一：要么离开队列、模型读不到，要么已经被取走、什么都不改。取走之后那一轮若在消息
 * 落进转录之前被中止，Core 会把它放回队列，可以再撤一次。
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "../../session/agent-session";
import { type AgentSessionHandle, isLocalAgentSession } from "../../session/agent-session-handle";
import { type RpcSubagentRegistry, resolveOwnedLiveSubagent } from "./rpc-subagents";
import type { RpcQueuedMessage, RpcSubagentQueueRemoveResult, RpcSubagentQueueResult } from "./rpc-types";

type Registry = Pick<RpcSubagentRegistry, "getReportedSubagent">;
type Removed = Extract<RpcSubagentQueueRemoveResult, { status: "removed" }>;

interface Steer {
	subagentId: string;
	/** 收下它的会话。 */
	session?: AgentSessionHandle;
	/** 队列里的那条；没有排队、直接开了一轮的没有。 */
	message?: AgentMessage;
	/** 受理的结果，值是拒绝的原因。 */
	settled: Promise<string | undefined>;
	removed?: Removed;
}

/** 记得的插话条数：撤回发生在发出之后不久，更早的早已读完。 */
const CAPACITY = 512;

/** 这个子 agent 此刻的会话；不在运行、不归这个主会话（换过会话）的没有。 */
function liveSession(registry: Registry, subagentId: string): AgentSession | undefined {
	const session = resolveOwnedLiveSubagent(registry, subagentId)?.session;
	return session && isLocalAgentSession(session) ? session : undefined;
}

/** 宿主标识过的插话，按先后。 */
export class OrynSubagentSteers {
	readonly #steers = new Map<string, Steer>();

	/** 发一条插话并记住它。同一个标识再来不重复发送，得到同一个结果；上次被拒绝的可以重发。 */
	async send(
		messageId: string | undefined,
		subagentId: string,
		deliver: (
			/** 交给会话时叫一次（`queued` 为空），真的排进队列时带着入队的消息再叫一次。 */
			onAccepted: (session: AgentSessionHandle, queued: readonly AgentMessage[]) => void,
		) => Promise<string | undefined>,
	): Promise<string | undefined> {
		if (!messageId) return deliver(() => {});
		const known = this.#steers.get(messageId);
		if (known) return known.settled;
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		const steer: Steer = { subagentId, settled: promise };
		this.#steers.set(messageId, steer);
		if (this.#steers.size > CAPACITY) this.#steers.delete(this.#steers.keys().next().value!);
		let failure: string | undefined;
		try {
			// 最后一条是插话本身，前面是随它走的隐藏消息
			failure = await deliver((session, queued) => {
				steer.session = session;
				steer.message = queued.at(-1) ?? steer.message;
			});
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
		if (failure !== undefined) this.#steers.delete(messageId);
		resolve(failure);
		return failure;
	}

	/**
	 * 撤回一条。`removed`：模型不会读到，带回被撤的内容，重复撤回结果相同；`taken`：已经或正在交给模型；`unknown`：没有这条，或收下它的
	 * 会话已经结束。还在受理的（正在处理图片）等它有结果再判断。
	 */
	async remove(registry: Registry, subagentId: unknown, messageId: unknown): Promise<RpcSubagentQueueRemoveResult> {
		if (typeof subagentId !== "string" || !subagentId) throw new Error("`subagentId` must be a non-empty string.");
		if (typeof messageId !== "string" || !messageId) throw new Error("`messageId` must be a non-empty string.");
		const steer = this.#steers.get(messageId);
		if (steer?.subagentId !== subagentId) return { status: "unknown" };
		if ((await steer.settled) !== undefined) return { status: "unknown" };
		if (steer.removed) return steer.removed;
		const session = liveSession(registry, subagentId);
		if (!session || session !== steer.session) return { status: "unknown" };
		const { message } = steer;
		if (!message) return { status: "taken" };
		const id = session.agent.queueEntryId(message);
		const { steering, followUp } = session.listQueuedMessages();
		const entry = [...steering, ...followUp].find(queued => queued.id === id);
		if (!entry || !session.removeQueuedMessageById(entry.id)) return { status: "taken" };
		const removed: Removed = { status: "removed", text: entry.text, ...(entry.images && { images: entry.images }) };
		steer.removed = removed;
		return removed;
	}

	/** 子 agent 还没读到的用户消息，形状与 `get_queue` 相同。子 agent 不在运行时抛出，不当成空队列。 */
	list(registry: Registry, subagentId: unknown): RpcSubagentQueueResult {
		if (typeof subagentId !== "string" || !subagentId) throw new Error("`subagentId` must be a non-empty string.");
		const session = liveSession(registry, subagentId);
		if (!session) throw new Error(`Subagent not running: ${subagentId}`);
		const named = new Map<string, string>();
		for (const [messageId, steer] of this.#steers) {
			const id = steer.session === session && steer.message ? session.agent.queueEntryId(steer.message) : undefined;
			if (id !== undefined) named.set(id, messageId);
		}
		const name = (entry: RpcQueuedMessage) => {
			const orynMessageId = named.get(entry.id);
			return orynMessageId ? { ...entry, orynMessageId } : entry;
		};
		const { steering, followUp } = session.listQueuedMessages();
		return { steering: steering.map(name), followUp: followUp.map(name) };
	}
}
