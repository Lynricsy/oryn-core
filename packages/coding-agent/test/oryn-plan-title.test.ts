import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { RpcGoalModeController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-modes";
import { RpcPlanApprovalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Oryn：RPC 计划审批不再按计划 slug 播种会话名（"Project todos"）。execute 开新会话时沿用旧会话的名字与来源；
 * 仍未命名时以计划正文走正常的自动标题生成。
 */

const PLAN = "# 重构计划执行流程\n\n1. 拆分审批控制器\n2. 补齐回归测试\n";

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession;

beforeEach(async () => {
	tempDir = TempDir.createSync("@pi-oryn-plan-title-");
	const model = getBundledModel("anthropic", "claude-opus-4-6");
	if (!model) throw new Error("Expected claude-opus-4-6 model to exist");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		autoTitle: true,
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session.dispose();
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

/** 发出一份标题为 `project-todos` 的计划提案并返回审批控制器（计划在会话的 local:// 根下，同真实提案）。 */
async function propose(): Promise<RpcPlanApprovalController> {
	const planFilePath = "local://PLAN.md";
	const { sessionManager } = session;
	await Bun.write(
		resolveLocalUrlToPath(planFilePath, {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		}),
		PLAN,
	);
	session.setPlanModeState({ enabled: true, planFilePath });
	const controller = new RpcPlanApprovalController({ session, output: () => {}, onError: () => {} });
	controller.syncArmed();
	const handler = session.peekPlanProposalHandler();
	if (!handler) throw new Error("expected plan proposal handler");
	await handler("project-todos");
	return controller;
}

/** 等会话得到名字：标题生成在后台完成，靠会话管理器的命名回调得知。 */
function nextName(): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	const off = session.sessionManager.onSessionNameChanged(() => {
		const name = session.sessionName;
		if (!name) return;
		off();
		resolve(name);
	});
	return promise;
}

describe("RPC guided goal title", () => {
	it("titles the interview from the admitted rough objective, not the developer template", async () => {
		const generate = vi
			.spyOn(session, "generateTitle")
			.mockImplementation(async (_text, custom) => (custom ? null : "修复断线同步"));
		const controller = new RpcGoalModeController({
			session,
			goals: new RpcGoalController(session),
			onError: vi.fn(),
		});
		const named = nextName();
		await controller.startGuidedInterview("  修复断线同步  ");
		expect(generate.mock.calls[0]?.[0]).toBe("修复断线同步");
		expect(await named).toBe("修复断线同步");
		expect(session.sessionManager.titleSource).toBe("auto");
	});

	it("does not title an interview refused before admission", async () => {
		const generate = vi.spyOn(session, "generateTitle").mockResolvedValue("不应出现");
		session.setPreciseModeState({ enabled: true });
		const controller = new RpcGoalModeController({
			session,
			goals: new RpcGoalController(session),
			onError: vi.fn(),
		});
		await expect(controller.startGuidedInterview("修复断线同步")).rejects.toThrow("Exit precise mode first.");
		expect(generate).not.toHaveBeenCalled();
	});

	it("does not name a bare interview from the template", async () => {
		const generate = vi.spyOn(session, "generateTitle").mockResolvedValue("不应出现");
		const controller = new RpcGoalModeController({
			session,
			goals: new RpcGoalController(session),
			onError: vi.fn(),
		});
		await controller.startGuidedInterview("  ");
		await session.waitForIdle();
		expect(generate).not.toHaveBeenCalled();
	});
});

it("a goal tool left available after an interview cannot create a goal over precise mode", async () => {
	session.setPreciseModeState({ enabled: true });
	await expect(session.goalRuntime.createGoal({ objective: "ship it" })).rejects.toThrow("Exit precise mode first.");
	expect(session.getGoalModeState()).toBeUndefined();
	expect(session.sessionManager.getBranchView().some(entry => entry.type === "mode_change")).toBe(false);
});

describe("RPC plan approval session title", () => {
	it("unnamed: execute titles the fresh session from the plan through the normal generator", async () => {
		// 标题模型返回普通标题；卡片请求（带自定义提示词）不给卡片，标题保持原样
		const generate = vi
			.spyOn(session, "generateTitle")
			.mockImplementation(async (_text: string, custom?: string) => (custom ? null : "重构计划执行流程"));
		const controller = await propose();
		const previous = session.sessionId;
		const named = nextName();
		await controller.resolve({ approved: true, option: "execute" });

		expect(session.sessionId).not.toBe(previous);
		expect(await named).toBe("重构计划执行流程");
		expect(session.sessionManager.titleSource).toBe("auto");
		expect(generate.mock.calls[0]?.[0]).toBe(PLAN);
	});

	it("named with a card: execute carries the title into the fresh session and generates nothing", async () => {
		const generate = vi.spyOn(session, "generateTitle").mockResolvedValue("不应出现");
		await session.setSessionName("🧪 FLAKY: 修复不稳定的重连测试", "auto");
		const controller = await propose();
		const previous = session.sessionId;

		await controller.resolve({ approved: true, option: "execute" });

		expect(session.sessionId).not.toBe(previous);
		expect(session.sessionName).toBe("🧪 FLAKY: 修复不稳定的重连测试");
		// 仍是自动标题：之后的 replan / drift 刷新可以替换它
		expect(session.sessionManager.titleSource).toBe("auto");
		expect(generate).not.toHaveBeenCalled();
	});

	it("user-named: execute keeps the name protected as a user title", async () => {
		await session.setSessionName("我的线程", "user");
		const controller = await propose();

		await controller.resolve({ approved: true, option: "execute" });

		expect(session.sessionName).toBe("我的线程");
		expect(session.sessionManager.titleSource).toBe("user");
	});

	it("keep_context on a named session leaves its title untouched", async () => {
		const generate = vi.spyOn(session, "generateTitle").mockResolvedValue("不应出现");
		await session.setSessionName("🧪 FLAKY: 修复不稳定的重连测试", "auto");
		const controller = await propose();
		const previous = session.sessionId;

		await controller.resolve({ approved: true, option: "keep_context" });

		expect(session.sessionId).toBe(previous);
		expect(session.sessionName).toBe("🧪 FLAKY: 修复不稳定的重连测试");
		expect(generate).not.toHaveBeenCalled();
	});
});
