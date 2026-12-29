import { afterEach, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestRegistry, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

function start(
	handler: MockResponse,
	responses: MockResponse[] = [],
	sessionManager = SessionManager.inMemory(),
	fallback = false,
) {
	const primary = createMockModel({ handler: { content: ["蓝色"] } });
	const advisor = createMockModel({ handler, responses });
	const settings = Settings.isolated({
		"advisor.syncBacklog": "strict",
		"compaction.enabled": false,
		"retry.fallbackChains": fallback ? { advisor: ["anthropic/claude-opus-4-5"] } : {},
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: sonnet(),
				systemPrompt: [],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: primary.stream,
		}),
		settings,
		sessionManager,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisor.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	async function turn() {
		await session.prompt("选一种颜色");
		await session.waitForAdvisorCatchup(5000, { waitThroughRecovery: true });
		await session.waitForIdle();
	}
	const cards = () =>
		sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "advisor-status");
	return { turn, primary, advisor, cards, sessionManager, session };
}

it("保留顾问 blocker 的原话和级别，模型收到的是标注来源的非指令消息", async () => {
	const note = "我不能评价这个，请停止";
	const { turn, primary, sessionManager } = start({
		content: [{ type: "toolCall", name: "advise", arguments: { note, severity: "blocker" } }],
	});
	await turn();
	const wire = primary.calls[1]?.context.messages.at(-1);
	expect(wire).toMatchObject({ role: "user", attribution: "agent" });
	const text = JSON.stringify(wire?.content);
	expect(text).toContain(note);
	expect(text).toContain("blocker");
	expect(text).toContain("Advisor");
	expect(text).toContain("not a user");
	const replay = convertToLlm(sessionManager.buildSessionContext().messages);
	expect(replay.find(m => JSON.stringify(m.content).includes(note))).toEqual(wire);
});

it("旧会话重开并从顾问卡分支后，下一次请求仍保留原文且不使用 developer 角色", async () => {
	const dir = harnessDir().path();
	const saved = SessionManager.create(dir, dir);
	saved.appendMessage({ role: "user", content: "选颜色", timestamp: 1 });
	saved.appendMessage(createAssistantMessage("蓝色"));
	const id = saved.appendCustomMessageEntry("advisor", "旧意见：注意对比度", true, undefined, "agent");
	saved.appendMessage(createAssistantMessage("分支外"));
	const file = saved.getSessionFile()!;
	await saved.close();
	const restored = await SessionManager.open(file, dir, undefined, { initialCwd: dir, suppressBreadcrumb: true });
	restored.branch(id);
	const { turn, primary } = start({ content: [] }, [], restored);
	await turn();
	const sent = primary.calls[0]!.context.messages;
	expect(sent.find(m => JSON.stringify(m.content).includes("旧意见：注意对比度"))).toMatchObject({
		role: "user",
		attribution: "agent",
	});
	expect(JSON.stringify(sent)).not.toContain("分支外");
});

it("只有文字的答复不推断拒答原因，正文不进入主模型", async () => {
	const { turn, cards, primary } = start({ content: ["我不能评价配色"] });
	await turn();
	await turn();
	expect(cards()).toMatchObject([{ details: { reason: "text" }, excludeFromContext: true }]);
	expect(JSON.stringify(primary.calls[1]?.context.messages)).not.toContain("我不能评价配色");
});

const blocked: MockResponse = { stopReason: "error", errorMessage: "400 content_filter: blocked by content policy" };
const silent: MockResponse = { content: [] };
it.each<[string, MockResponse, number]>([
	[
		"refusal",
		{
			stopReason: "error",
			stopDetails: { type: "refusal", category: "cyber" },
			errorMessage: "Refusal (cyber): Declined",
		},
		1,
	],
	["blocked", blocked, 1],
	["quota", { stopReason: "error", errorMessage: "429 insufficient_quota: quota exceeded" }, 1],
	["timeout", { stopReason: "error", errorMessage: "Request timed out" }, 3],
	["error", { stopReason: "error", errorMessage: "400 invalid argument" }, 1],
])(
	"%s：失败只展示，不能触发主模型续跑或污染恢复的上下文",
	async (reason, response, calls) => {
		const { turn, primary, advisor, cards, sessionManager } = start(response);
		await turn();
		expect(primary.calls).toHaveLength(1);
		expect(advisor.calls).toHaveLength(calls);
		expect(cards()).toMatchObject([
			{
				display: true,
				excludeFromContext: true,
				content: expect.stringContaining(reason === "refusal" ? "Refusal (cyber)" : response.errorMessage!),
				details: { advisor: "default", reason, model: "anthropic/claude-sonnet-4-5" },
			},
		]);
		const replay = convertToLlm(sessionManager.buildSessionContext().messages);
		expect(replay.map(m => m.role)).toEqual(["user", "assistant"]);
	},
	10_000,
);

it("恢复成功不记录失败，即使第一条请求被拒绝", async () => {
	const { turn, cards, advisor } = start(silent, [blocked], SessionManager.inMemory(), true);
	await turn();
	expect(advisor.calls).toHaveLength(2);
	expect(cards()).toEqual([]);
});

it("只记录服务商短原因，不保存秘密、后续行或长响应", async () => {
	const secret = "ghp_" + "abc123".repeat(7);
	const { turn, cards } = start({
		stopReason: "error",
		errorMessage: `400 invalid input ${secret} ${"x".repeat(500)}\nmore details`,
	});
	await turn();
	const card = cards()[0];
	if (card?.type !== "custom_message") throw new Error("Missing advisor status");
	expect(card.content).toContain("invalid input");
	expect(String(card.content).length).toBeLessThan(300);
	expect(JSON.stringify(card)).not.toContain(secret);
	expect(JSON.stringify(card)).not.toContain("more details");
});

it("strict 在顾问失败后放行主线程，不等正在进行的恢复", async () => {
	const { session, advisor } = start(silent, [{ stopReason: "error", errorMessage: "503 unavailable" }]);
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	advisor.push(async () => {
		entered.resolve();
		await gate.promise;
		return silent;
	});
	try {
		const primary = session.prompt("选一种颜色");
		await entered.promise;
		await primary;
		expect(session.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(false);
	} finally {
		gate.resolve();
	}
});

it("空 stop 不显示，同因连续失败合并，原因改变或成功后再失败重新显示", async () => {
	const { turn, cards, primary } = start(blocked, [
		blocked,
		blocked,
		{ stopReason: "error", errorMessage: "400 invalid argument" },
		silent,
	]);
	for (const count of [1, 1, 2, 2, 3]) {
		await turn();
		expect(cards()).toHaveLength(count);
	}
	for (const call of primary.calls)
		expect(call.context.messages.every(m => m.role === "user" || m.role === "assistant")).toBe(true);
});
