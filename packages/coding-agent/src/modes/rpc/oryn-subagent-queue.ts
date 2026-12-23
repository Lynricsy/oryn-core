/**
 * Oryn：子 agent 的排队消息（`steer_subagent` 发出、它还没读到的）查询与撤回。主会话有 `get_queue` / `queue_remove`，子 agent 有自己的
 * 会话和队列，那两条命令看不到它。
 *
 * 撤回只认宿主在 `steer_subagent` 上给的 `orynMessageId`：正文相同的几条、展开过模板的、重新编码过的图片都对不上原文；队列里的
 * `s1`、`s2` 又是每个会话从头数的，子 agent 复活或同名重建之后指的就是另一条。标识记着它进了哪个会话，换了会话即找不到，不会误删。
 *
 * 撤回之后宿主可能去掉几张图再补发。子 agent id 会重复，所以每个会话另有一个随机的实例标识：撤回的结果带着原来的与此刻的实例，补发时
 * 在 `steer_subagent` 上带回 `orynInstance`，不是同一个会话就拒收，旧会话的内容不会进到新会话里。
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
	/** 收下它的会话与它的实例标识。弱引用：这里不让结束了的会话和读过的图留在内存里。 */
	session?: WeakRef<AgentSessionHandle>;
	instance?: string;
	/** 队列里的那条；没有排队、直接开了一轮的没有。 */
	message?: WeakRef<AgentMessage>;
	/** 受理的结果，值是拒绝的原因。 */
	settled: Promise<string | undefined>;
	/** 撤回之后留着的内容，供应答丢失时再问；过期、超出条数或会话换了就丢掉。 */
	removed?: Pick<Removed, "text" | "images">;
	/** 撤回过（内容可能已经丢掉）。 */
	withdrawn?: true;
}

/** 记得的插话条数：撤回发生在发出之后不久，更早的早已读完。 */
const CAPACITY = 512;
/** 撤回的内容里有主人刚打过码的图：最多留这么多条、这么久。 */
const CONTENT_CAPACITY = 32;
const CONTENT_TTL_MS = 10 * 60_000;

/** 带了 `orynInstance` 的插话要去的会话已经不在时的拒绝原因与错误码。 */
export const ORYN_SUBAGENT_CHANGED = "The subagent session this message belongs to is gone; nothing was sent.";
export const ORYN_SUBAGENT_CHANGED_CODE = "subagent_changed";

const instances = new WeakMap<AgentSessionHandle, string>();

/** 这个会话的实例标识：每个会话对象随机一个，复活、同名重建、Core 重启之后都不同。 */
export function orynSubagentInstance(session: AgentSessionHandle): string {
	let instance = instances.get(session);
	if (!instance) instances.set(session, (instance = crypto.randomUUID()));
	return instance;
}

/** 这个子 agent 此刻的会话；不在运行、不归这个主会话（换过会话）的没有。 */
function liveSession(registry: Registry, subagentId: string): AgentSession | undefined {
	const session = resolveOwnedLiveSubagent(registry, subagentId)?.session;
	return session && isLocalAgentSession(session) ? session : undefined;
}

/** 宿主标识过的插话，按先后。 */
export class OrynSubagentSteers {
	readonly #steers = new Map<string, Steer>();
	/** 还留着被撤内容的，按先后。 */
	readonly #kept = new Set<Steer>();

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
				steer.session = new WeakRef(session);
				steer.instance = orynSubagentInstance(session);
				const message = queued.at(-1);
				if (message) steer.message = new WeakRef(message);
			});
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
		if (failure !== undefined) this.#steers.delete(messageId);
		resolve(failure);
		return failure;
	}

	/**
	 * 撤回一条。`removed`：模型不会读到，重复撤回仍是它；内容只在原来的会话还在运行时带回，换了会话、过期之后不带。`taken`：已经或正在
	 * 交给模型；`unknown`：没有这条，或收下它的会话已经结束。还在受理的（正在处理图片）等它有结果再判断。
	 */
	async remove(registry: Registry, subagentId: unknown, messageId: unknown): Promise<RpcSubagentQueueRemoveResult> {
		if (typeof subagentId !== "string" || !subagentId) throw new Error("`subagentId` must be a non-empty string.");
		if (typeof messageId !== "string" || !messageId) throw new Error("`messageId` must be a non-empty string.");
		const steer = this.#steers.get(messageId);
		if (steer?.subagentId !== subagentId) return { status: "unknown" };
		if ((await steer.settled) !== undefined) return { status: "unknown" };
		const session = liveSession(registry, subagentId);
		if (steer.withdrawn) return this.#removed(steer, session);
		if (!session || session !== steer.session?.deref()) return { status: "unknown" };
		const message = steer.message?.deref();
		if (!message) return { status: "taken" };
		const id = session.agent.queueEntryId(message);
		const { steering, followUp } = session.listQueuedMessages();
		const entry = [...steering, ...followUp].find(queued => queued.id === id);
		if (!entry || !session.removeQueuedMessageById(entry.id)) return { status: "taken" };
		steer.withdrawn = true;
		steer.removed = { text: entry.text, ...(entry.images && { images: entry.images }) };
		this.#kept.add(steer);
		if (this.#kept.size > CONTENT_CAPACITY) this.#forget(this.#kept.values().next().value!);
		setTimeout(() => this.#forget(steer), CONTENT_TTL_MS).unref();
		return this.#removed(steer, session);
	}

	#removed(steer: Steer, session: AgentSession | undefined): Removed {
		const currentInstance = session ? orynSubagentInstance(session) : null;
		if (currentInstance !== steer.instance) this.#forget(steer);
		return { status: "removed", instance: steer.instance!, currentInstance, ...steer.removed };
	}

	#forget(steer: Steer): void {
		steer.removed = undefined;
		this.#kept.delete(steer);
	}

	/** 子 agent 还没读到的用户消息，形状与 `get_queue` 相同。子 agent 不在运行时抛出，不当成空队列。 */
	list(registry: Registry, subagentId: unknown): RpcSubagentQueueResult {
		if (typeof subagentId !== "string" || !subagentId) throw new Error("`subagentId` must be a non-empty string.");
		const session = liveSession(registry, subagentId);
		if (!session) throw new Error(`Subagent not running: ${subagentId}`);
		const named = new Map<string, string>();
		for (const [messageId, steer] of this.#steers) {
			const message = steer.session?.deref() === session ? steer.message?.deref() : undefined;
			const id = message && session.agent.queueEntryId(message);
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
