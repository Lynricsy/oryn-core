import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	clampThinkingLevelForModel,
	getSupportedStandardEfforts,
	resolveWireModelId,
} from "@oh-my-pi/pi-catalog/model-thinking";
import {
	applyThinkingCapability,
	readThinkingCapability,
	thinkingCapabilityCacheKey,
	type ThinkingCapability,
	type ThinkingDisableAttempt,
	type ThinkingDisableCapability,
	type ThinkingEnableCapability,
	type ThinkingProbeAttempt,
	type ThinkingProbeFormat,
	writeThinkingCapability,
} from "@oh-my-pi/pi-catalog/thinking-capability";
import { $env, logger, postmortem, withTimeout } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import * as AIError from "./error";
import prompt from "./prompts/thinking-probe.md" with { type: "text" };
import type { Api, Context, FetchImpl, Model, OpenAIReasoningDisableMode, SimpleStreamOptions } from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";

const FOREGROUND_WAIT_MS = 10_000;
const PROBE_TIMEOUT_MS = 45_000;
const PROBE_OUTPUT_TOKENS = 1024;
/** Off-switch probes only need to see whether reasoning starts, which it does before any answer. */
const DISABLE_PROBE_OUTPUT_TOKENS = 128;
const TOGGLE_FORMATS: Partial<Record<ThinkingProbeFormat, true>> = {
	zai: true,
	qwen: true,
	"qwen-chat-template": true,
};
const CHAT_FORMATS: readonly ThinkingProbeFormat[] = [
	"openai",
	"openrouter",
	"zai",
	"qwen",
	"qwen-chat-template",
	"chat-template",
];
/** Off encodings tried after the resolved one, in preference order: top-level effort, engine template kwargs, toggles. */
const DISABLE_CANDIDATES: readonly OpenAIReasoningDisableMode[] = [
	"none-effort",
	"chat-template-thinking-false",
	"qwen-enable-thinking-false",
	"openrouter-enabled-false",
];

type RunRequest<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
) => AssistantMessageEventStream;

interface ProbeFlight {
	controller: AbortController;
	ready: Promise<ThinkingCapability>;
	done: Promise<ThinkingCapability>;
	snapshot: () => ThinkingCapability;
	waiters: number;
}

interface ProbeOptions extends SimpleStreamOptions {
	deadline: AbortSignal;
	/** 只读当前已完成的结果，未返回的请求按无结论处理，不提前写库。 */
	snapshot?: () => ThinkingCapability;
}

const inconclusive = new LRUCache<string, ThinkingCapability>({ max: 1024, ttl: 10 * 60_000 });

const flights = new Map<string, ProbeFlight>();

function isChatCompletions(model: Model<Api>): model is Model<"openai-completions"> {
	return model.api === "openai-completions";
}

/** A known ladder on an unverified host tries the catalog's own dialect first, then the rest. */
function chatBatches(model: Model<Api>): readonly (readonly ThinkingProbeFormat[])[] {
	const resolved = isChatCompletions(model) && !model.thinking?.unverified ? model.compat.thinkingFormat : undefined;
	const first = CHAT_FORMATS.find(format => format === resolved) ?? "openai";
	return [[first], CHAT_FORMATS.filter(format => format !== first)];
}

function formatBatches(model: Model<Api>): readonly (readonly ThinkingProbeFormat[])[] {
	switch (model.api) {
		case "openai-completions":
			return chatBatches(model);
		case "openrouter":
			return $env.PI_OPENROUTER_RESPONSES === "0" ? chatBatches(model) : [["responses"]];
		case "openai-responses":
		case "azure-openai-responses":
			return [["responses"]];
		case "anthropic-messages":
			return [["anthropic-adaptive"], ["anthropic-budget"]];
		case "google-generative-ai":
		case "google-vertex":
			return [["google-level"], ["google-budget"]];
		default:
			return [];
	}
}

function hypothesis(format: ThinkingProbeFormat): ThinkingEnableCapability {
	return {
		checkedAt: Date.now(),
		format,
		efforts: TOGGLE_FORMATS[format] ? [Effort.High] : STANDARD_EFFORTS,
		observed: false,
		attempts: [],
	};
}

interface ProbeOutcome {
	accepted: boolean;
	observed: boolean;
}

/**
 * `"server-error"`: the host answered 500 or 501, a failure on the request itself; an overloaded or
 * unreachable upstream (502-504, 529) is plain inconclusive. Inconclusive alone too; the enable probe
 * counts it as a rejection only beside an accepted plain control, where the thinking fields are the
 * difference.
 */
type ProbeResult = ProbeOutcome | "server-error" | undefined;

/** One small real request; `undefined` when it did not finish (quota, auth, transport, timeout). */
async function probeRequest<TApi extends Api>(
	candidate: Model<TApi>,
	request: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning" | "maxTokens">,
	options: ProbeOptions,
	run: RunRequest<TApi>,
): Promise<ProbeResult> {
	if (options.deadline.aborted) return undefined;
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, options.deadline, ...(options.signal ? [options.signal] : [])]);
	let responseStatus: number | undefined;
	let payloadCount = 0;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const probeFetch: FetchImpl = async (input, init) => {
		// 错误响应可能带用量，不能收到响应头就取消；在发送前拦住适配器的校验重试。
		if (responseStatus !== undefined) throw new Error("Thinking capability probes cannot retry");
		const response = await fetchImpl(input, init);
		responseStatus = response.status;
		if (!response.ok && !options.onThinkingProbeUsage) controller.abort();
		return response;
	};
	const context: Context = { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] };
	try {
		const result = await run(candidate, context, {
			apiKey: options.apiKey,
			credentialId: options.credentialId,
			oauthIdentity: options.oauthIdentity,
			headers: options.headers,
			fetch: probeFetch,
			signal,
			reasoning: request.reasoning,
			disableReasoning: request.disableReasoning,
			maxTokens: request.maxTokens,
			maxHttpAttempts: 1,
			meterThinkingProbe: options.onThinkingProbeUsage !== undefined,
			maxRetryDelayMs: 0,
			maxInFlightRequests: options.maxInFlightRequests,
			beforeDispatch: options.beforeDispatch,
			streamFirstEventTimeoutMs: PROBE_TIMEOUT_MS,
			streamIdleTimeoutMs: PROBE_TIMEOUT_MS,
			cacheRetention: "none",
			statefulResponses: false,
			storeResponses: false,
			preferWebsockets: false,
			acceptEmptyResponse: true,
			loopGuard: { enabled: false },
			onPayload: () => {
				if (++payloadCount > 1) throw new Error("Thinking capability probes cannot retry");
			},
		}).result();
		// 适配器在中断、出错时也可能交回已收到的用量。空白占位值不是免费请求。
		const usage = result.usage;
		if (
			options.onThinkingProbeUsage &&
			(usage.totalTokens > 0 ||
				usage.input > 0 ||
				usage.output > 0 ||
				usage.cacheRead > 0 ||
				usage.cacheWrite > 0 ||
				usage.cost.total > 0 ||
				usage.aiu ||
				usage.credits ||
				usage.premiumRequests)
		) {
			const model = result.upstreamModel ?? resolveWireModelId(candidate, request.reasoning);
			try {
				options.onThinkingProbeUsage(model === result.model ? result : { ...result, model });
			} catch (error) {
				logger.warn("思考探测用量记录失败", { error: String(error) });
			}
		}
		options.signal?.throwIfAborted();
		if (responseStatus === 400 || responseStatus === 422) return { accepted: false, observed: false };
		if (responseStatus === 500 || responseStatus === 501) return "server-error";
		if (result.stopReason === "error" || result.stopReason === "aborted") return undefined;
		const observed =
			(result.usage.reasoningTokens ?? 0) > 0 ||
			result.content.some(
				block => block.type === "thinking" && (block.thinking.length > 0 || Boolean(block.thinkingSignature)),
			);
		return { accepted: true, observed };
	} catch (error) {
		options.signal?.throwIfAborted();
		const status = responseStatus ?? AIError.status(error);
		if (status === 400 || status === 422) return { accepted: false, observed: false };
		if (status === 500 || status === 501) return "server-error";
		return undefined;
	} finally {
		controller.abort();
	}
}

/** `effort` is the ladder tier under test (none for toggles and the plain control); `sent` is the requested level. */
async function probeAttempt<TApi extends Api>(
	model: Model<TApi>,
	format: ThinkingProbeFormat,
	effort: Effort | undefined,
	sent: Effort | undefined,
	options: ProbeOptions,
	run: RunRequest<TApi>,
): Promise<ThinkingProbeAttempt | "server-error" | undefined> {
	// The plain control carries no thinking fields at all, whatever the model's ladder.
	const candidate =
		format === "none"
			? { ...model, reasoning: false, thinking: undefined }
			: applyThinkingCapability(model, { enable: hypothesis(format) });
	const outcome = await probeRequest(candidate, { reasoning: sent, maxTokens: PROBE_OUTPUT_TOKENS }, options, run);
	return outcome === "server-error" || !outcome ? outcome : { format, effort, ...outcome };
}

function ladderComplete(
	format: ThinkingProbeFormat,
	rows: readonly ThinkingProbeAttempt[],
	effortCount: number,
): boolean {
	return rows.length === (TOGGLE_FORMATS[format] ? 1 : effortCount);
}

function capabilityFor(
	format: ThinkingProbeFormat,
	accepted: readonly ThinkingProbeAttempt[],
	attempts: readonly ThinkingProbeAttempt[],
): ThinkingEnableCapability {
	return {
		checkedAt: Date.now(),
		format,
		efforts: TOGGLE_FORMATS[format]
			? [Effort.High]
			: STANDARD_EFFORTS.filter(effort => accepted.some(attempt => attempt.effort === effort)),
		observed: accepted.some(attempt => attempt.observed),
		attempts,
	};
}

interface ProbeSelection {
	/** Present when some format was accepted or the probe settled on plain requests; `partial` when probes were inconclusive. */
	persist: ThinkingEnableCapability | undefined;
	/** Format and efforts for this turn, avoiding rejected probes unless even the plain check was refused. */
	dispatch: ThinkingEnableCapability;
}

interface ProbeJob {
	format: ThinkingProbeFormat;
	effort: Effort | undefined;
	result?: ThinkingProbeAttempt | "server-error";
}

async function probe<TApi extends Api>(
	model: Model<TApi>,
	options: ProbeOptions,
	run: RunRequest<TApi>,
): Promise<ProbeSelection> {
	const batches = formatBatches(model);
	// A known ladder is lineage truth; only an unverified one tries every tier.
	const ladder: readonly Effort[] =
		model.thinking && !model.thinking.unverified ? getSupportedStandardEfforts(model) : STANDARD_EFFORTS;
	const requested = options.reasoning ?? Effort.High;
	const efforts = ladder.includes(requested) ? [requested, ...ladder.filter(effort => effort !== requested)] : ladder;
	// A toggle sends no tier, but the request must still name one the model serves.
	const toggleEffort = ladder.includes(Effort.High) ? Effort.High : (efforts[0] ?? Effort.High);
	const attempts: ThinkingProbeAttempt[] = [];
	// The neutral control distinguishes unsupported thinking from a model or
	// endpoint that cannot serve even a plain request. It shares the first batch.
	for (const [index, formats] of batches.entries()) {
		const jobs: ProbeJob[] = [];
		for (const format of formats) {
			for (const effort of TOGGLE_FORMATS[format] ? [undefined] : efforts) jobs.push({ format, effort });
		}
		if (index === 0) jobs.push({ format: "none", effort: undefined });
		options.snapshot = () => {
			const choice = selectBatch(formats, efforts.length, jobs, attempts.slice());
			const next = batches[index + 1]?.[0];
			return {
				enable: choice?.dispatch ?? (next ? hypothesis(next) : plainSelection(attempts).dispatch),
			};
		};
		await Promise.all(
			jobs.map(async job => {
				const sent = job.format === "none" ? undefined : (job.effort ?? toggleEffort);
				job.result = await probeAttempt(model, job.format, job.effort, sent, options, run);
			}),
		);
		options.signal?.throwIfAborted();
		const selection = selectBatch(formats, efforts.length, jobs, attempts);
		if (selection) return selection;
	}
	const baseline = attempts.find(attempt => attempt.format === "none");
	if (!baseline || baseline.accepted) return plainSelection(attempts, baseline);
	const fallback = batches[0]?.[0] ?? "openai";
	return { persist: undefined, dispatch: { ...hypothesis(fallback), attempts } };
}

function plainSelection(attempts: ThinkingProbeAttempt[], baseline?: ThinkingProbeAttempt): ProbeSelection {
	const capability: ThinkingEnableCapability = {
		checkedAt: Date.now(),
		format: "none",
		efforts: [],
		observed: baseline?.observed ?? false,
		attempts,
	};
	return { persist: baseline ? capability : undefined, dispatch: capability };
}

function selectBatch(
	formats: readonly ThinkingProbeFormat[],
	effortCount: number,
	jobs: readonly ProbeJob[],
	attempts: ThinkingProbeAttempt[],
): ProbeSelection | undefined {
	const probed = new Map<ThinkingProbeFormat, ThinkingProbeAttempt[]>();
	for (const format of formats) probed.set(format, []);
	const rowsOf = (format: ThinkingProbeFormat): readonly ThinkingProbeAttempt[] => probed.get(format) ?? [];
	const plain = jobs.at(-1);
	if (plain?.format === "none" && plain.result && plain.result !== "server-error") attempts.push(plain.result);
	const baseline = attempts.find(attempt => attempt.format === "none");
	const serverErrors: ThinkingProbeAttempt[] = [];
	for (const job of jobs) {
		const result = job.result;
		if (job.format === "none" || !result) continue;
		if (result === "server-error") {
			serverErrors.push({ format: job.format, effort: job.effort, accepted: false, observed: false });
			continue;
		}
		attempts.push(result);
		probed.get(job.format)?.push(result);
	}
	// With the plain control served, a format the host only ever answered with 500/501 fails on its
	// own fields (a relay forwarding unknown fields as SDK kwargs crashes instead of answering 400).
	// A 500/501 beside an accepted tier of the same format stays inconclusive.
	if (baseline?.accepted) {
		for (const rejected of serverErrors) {
			if (rowsOf(rejected.format).some(attempt => attempt.accepted)) continue;
			attempts.push(rejected);
			probed.get(rejected.format)?.push(rejected);
		}
	}
	// A quota, auth, transport, or timeout failure is not a rejection, and it
	// belongs only to the format that failed. A winning format whose own ladder
	// or a preferred format ahead of it did not finish is still proven for its
	// accepted tiers; cache it as partial so later turns retry the inconclusive
	// tiers after a short window instead of reprobing every turn.
	let priorComplete = true;
	for (const format of formats) {
		const rows = rowsOf(format);
		const complete = ladderComplete(format, rows, effortCount);
		const accepted = rows.filter(attempt => attempt.accepted);
		if (accepted.length > 0) {
			const capability = capabilityFor(format, accepted, attempts);
			if (!priorComplete || !complete) capability.partial = true;
			return { persist: capability, dispatch: capability };
		}
		if (!complete) priorComplete = false;
	}
	// No format in this batch was accepted yet. If a format did not finish,
	// stop before later batches and dispatch its first unrejected hypothesis.
	for (const format of formats) {
		const rows = rowsOf(format);
		if (ladderComplete(format, rows, effortCount)) continue;
		const rejected = new Set(
			rows.flatMap(attempt => (!attempt.accepted && attempt.effort !== undefined ? [attempt.effort] : [])),
		);
		if (TOGGLE_FORMATS[format] || rejected.size === 0) {
			return { persist: undefined, dispatch: { ...hypothesis(format), attempts } };
		}
		const usable = STANDARD_EFFORTS.filter(effort => !rejected.has(effort));
		return {
			persist: undefined,
			dispatch: { checkedAt: Date.now(), format, efforts: usable, observed: false, attempts },
		};
	}
	return undefined;
}

/**
 * Send every off encoding at once, the resolved one first; the first in preference order
 * that is accepted with no reasoning observed wins, else `"none"`. An unfinished request
 * ahead of the winner (or anywhere, without one) makes the result partial; `undefined`
 * when nothing finished.
 */
async function probeDisable<TApi extends Api>(
	model: Model<TApi>,
	options: ProbeOptions,
	run: RunRequest<TApi>,
): Promise<ThinkingDisableCapability | undefined> {
	const resolved = isChatCompletions(model) ? model.compat.reasoningDisableMode : undefined;
	const modes = resolved === undefined ? DISABLE_CANDIDATES : [...new Set([resolved, ...DISABLE_CANDIDATES])];
	const outcomes: ProbeResult[] = [];
	options.snapshot = () => ({ disable: selectDisable(modes, outcomes) });
	await Promise.all(
		modes.map(async (mode, index) => {
			outcomes[index] = await probeRequest(
				applyThinkingCapability(model, { disable: { checkedAt: Date.now(), mode, attempts: [] } }),
				{ disableReasoning: true, maxTokens: DISABLE_PROBE_OUTPUT_TOKENS },
				options,
				run,
			);
		}),
	);
	options.signal?.throwIfAborted();
	return selectDisable(modes, outcomes);
}

function selectDisable(
	modes: readonly OpenAIReasoningDisableMode[],
	outcomes: readonly ProbeResult[],
): ThinkingDisableCapability | undefined {
	const attempts: ThinkingDisableAttempt[] = [];
	let winner: OpenAIReasoningDisableMode | undefined;
	let inconclusiveAhead = false;
	let inconclusive = false;
	for (let index = 0; index < modes.length; index++) {
		const mode = modes[index];
		const outcome = outcomes[index];
		if (mode === undefined) continue;
		if (!outcome || outcome === "server-error") {
			inconclusive = true;
			if (winner === undefined) inconclusiveAhead = true;
			continue;
		}
		attempts.push({ mode, ...outcome });
		if (winner === undefined && outcome.accepted && !outcome.observed) winner = mode;
	}
	if (attempts.length === 0) return undefined;
	const partial = winner === undefined ? inconclusive : inconclusiveAhead;
	return { checkedAt: Date.now(), mode: winner ?? "none", attempts, ...(partial && { partial }) };
}

function probeKey(model: Model<Api>, dbPath: string | undefined): string {
	const key = thinkingCapabilityCacheKey(model);
	return JSON.stringify([
		dbPath,
		key ?? [model.provider, model.api, Bun.hash(model.baseUrl).toString(), model.requestModelId ?? model.id],
	]);
}

/** One probe per key across concurrent turns; it is cancelled only when every waiter has gone. */
async function shareProbe(
	key: string,
	options: SimpleStreamOptions,
	model: Model<Api>,
	limit: number | undefined,
	start: (shared: ProbeOptions) => Promise<ThinkingCapability>,
): Promise<ThinkingCapability> {
	const scope = options.thinkingProbeScope;
	options.signal?.throwIfAborted();
	scope?.closed.throwIfAborted();
	const signal = scope
		? AbortSignal.any(options.signal ? [options.signal, scope.signal, scope.closed] : [scope.signal, scope.closed])
		: options.signal;
	if (signal?.aborted) return {};
	let flight = flights.get(key);
	if (!flight || flight.controller.signal.aborted) {
		const controller = new AbortController();
		// 多个并发名额时给正式请求留一个。只有一个名额时不能超卖，十秒后让出。
		const shared: ProbeOptions = {
			...options,
			signal: controller.signal,
			maxInFlightRequests: limit && limit > 1 ? { [model.provider]: limit - 1 } : options.maxInFlightRequests,
			deadline: AbortSignal.timeout(limit === 1 ? FOREGROUND_WAIT_MS : PROBE_TIMEOUT_MS),
		};
		const unregister = postmortem.register("thinking-probe", () => controller.abort(), { exitOnly: true });
		const done = start(shared).finally(() => {
			unregister();
			if (flights.get(key)?.controller === controller) flights.delete(key);
		});
		const elapsed = new Error("Thinking probe wait elapsed");
		const snapshot = () => shared.snapshot?.() ?? {};
		const ready = withTimeout(done, FOREGROUND_WAIT_MS, elapsed).catch(error => {
			if (error !== elapsed) throw error;
			return snapshot();
		});
		flight = { controller, ready, done, snapshot, waiters: 0 };
		flights.set(key, flight);
	}
	// 十秒只放行正式请求，不释放后台订阅。最后一个调用方中断时才取消共用的探测。
	flight.waiters++;
	if (!signal) return flight.ready;
	const detached = Promise.withResolvers<ThinkingCapability>();
	const leave = () => {
		// 同步移除订阅：紧接着的新请求不能加入已经没人使用的旧探测。
		if (--flight.waiters === 0) flight.controller.abort();
		// 调用方自己停止或所属会话失效由 dispatchLearned 把关。仅探测被取消时照常发请求。
		detached.resolve(flight.snapshot());
	};
	signal.addEventListener("abort", leave, { once: true });
	const cleanup = () => signal.removeEventListener("abort", leave);
	void flight.done.then(cleanup, cleanup);
	return Promise.race([flight.ready, detached.promise]);
}

async function learnEnable<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	limit: number | undefined,
): Promise<ThinkingCapability> {
	const dbPath = options.thinkingCapabilityDbPath;
	const cached = readThinkingCapability(model, dbPath);
	if (cached?.enable) return cached;
	const key = probeKey(model, dbPath);
	// 开关的证据各自生效，限流和超时的退避则按端点和模型共用。另一半始终取本次读库的值。
	const previous = inconclusive.get(key);
	if (previous) return { ...cached, enable: previous.enable ?? hypothesis(formatBatches(model)[0]![0]!) };
	return shareProbe(`enable:${key}`, options, model, limit, async shared => {
		const selection = await probe(model, shared, run);
		if (!selection.persist) {
			inconclusive.set(key, { enable: selection.dispatch });
			return { ...cached, enable: selection.dispatch };
		}
		const saved = writeThinkingCapability(model, { enable: selection.persist }, dbPath);
		const enable = saved.enable ?? selection.persist;
		logger.debug("Learned thinking capability", {
			provider: model.provider,
			model: model.id,
			format: enable.format,
			efforts: enable.efforts,
			observed: enable.observed,
			partial: enable.partial === true,
		});
		// A complete half saved by another process outranks this run's partial evidence.
		return enable === selection.persist ? { ...saved, enable: selection.dispatch } : saved;
	});
}

async function learnDisable<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	limit: number | undefined,
): Promise<ThinkingCapability> {
	const dbPath = options.thinkingCapabilityDbPath;
	const cached = readThinkingCapability(model, dbPath);
	if (cached?.disable) return cached;
	const key = probeKey(model, dbPath);
	if (inconclusive.get(key)) return cached ?? {};
	return shareProbe(`disable:${key}`, options, model, limit, async shared => {
		// Probe from the learned dialect, so its own off switch is the first candidate.
		const base = cached?.enable ? applyThinkingCapability(model, { enable: cached.enable }) : model;
		const disable = await probeDisable(base, shared, run);
		if (!disable) {
			inconclusive.set(key, {});
			return cached ?? {};
		}
		const saved = writeThinkingCapability(model, { disable }, dbPath);
		logger.debug("Learned thinking off switch", {
			provider: model.provider,
			model: model.id,
			mode: saved.disable?.mode,
			partial: saved.disable?.partial === true,
		});
		return saved;
	});
}

function dispatchLearned<TApi extends Api>(
	learning: () => Promise<Model<TApi>>,
	context: Context,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const learned = await learning();
			options.signal?.throwIfAborted();
			options.thinkingProbeScope?.closed.throwIfAborted();
			const inner = run(learned, context, {
				...options,
				reasoning: options.disableReasoning
					? options.reasoning
					: clampThinkingLevelForModel(learned, options.reasoning),
			});
			for await (const event of inner) {
				outer.push(event);
				if (outer.done) return;
			}
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

/**
 * Resolve unknown thinking controls before dispatch, keeping probe traffic out of the caller's
 * transcript and session state. An effort request learns the on controls of an unverified
 * ladder or host dialect; an off request on an unverified chat-completions dialect learns
 * which encoding actually stops reasoning. `forceReasoningOff` (external scratchpads,
 * internal summaries) never probes: it applies only what earlier requests learned.
 */
export function withProbedThinking<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	limit?: number,
): AssistantMessageEventStream {
	const closed = options.thinkingProbeScope?.closed;
	if (closed?.aborted) {
		const stream = new AssistantMessageEventStream();
		stream.fail(closed.reason);
		return stream;
	}
	const thinking = model.thinking;
	if (!thinking || model.transport === "pi-native") return run(model, context, options);
	const dbPath = options.thinkingCapabilityDbPath;
	if (options.disableReasoning || options.forceReasoningOff) {
		// Off switches are chat-completions encodings.
		if (!thinking.dialectUnverified || !model.reasoning || model.api !== "openai-completions") {
			return run(model, context, options);
		}
		if (!options.disableReasoning) {
			const cached = readThinkingCapability(model, dbPath);
			return run(cached ? applyThinkingCapability(model, cached) : model, context, options);
		}
		return dispatchLearned(
			async () => applyThinkingCapability(model, await learnDisable(model, options, run, limit)),
			context,
			options,
			run,
		);
	}
	if (
		options.reasoning === undefined ||
		(!thinking.unverified && !thinking.dialectUnverified) ||
		formatBatches(model).length === 0
	) {
		return run(model, context, options);
	}
	// Use a format this run accepted, or the first unrejected one; fall back to
	// the primary hypothesis only if even the plain check was refused.
	return dispatchLearned(
		async () => applyThinkingCapability(model, await learnEnable(model, options, run, limit)),
		context,
		options,
		run,
	);
}
