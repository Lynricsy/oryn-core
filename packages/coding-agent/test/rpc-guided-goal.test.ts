import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { RpcGoalModeController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-modes";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

function createSession(overrides: Record<string, unknown> = {}) {
	const prompt = vi.fn(async (_message: string, _options?: { synthetic?: boolean }) => true);
	const followUp = vi.fn(async (_message: string, _images?: unknown, _options?: { synthetic?: boolean }) => {});
	let tools = ["read"];
	const setActiveToolsByName = vi.fn(async (names: string[]) => {
		tools = names;
	});
	const session = {
		settings: Settings.isolated({ "goal.enabled": true }),
		getPlanModeState: vi.fn(() => undefined),
		getPreciseModeState: vi.fn(() => undefined),
		startAutoTitleFrom: vi.fn(() => false),
		getVibeModeState: vi.fn(() => undefined),
		getGoalModeState: vi.fn(() => undefined),
		getEnabledToolNames: () => tools,
		sessionManager: { getSessionId: () => "s1" },
		setActiveToolsByName,
		isStreaming: false,
		prompt,
		followUp,
		...overrides,
	} as unknown as AgentSession;
	const controller = new RpcGoalModeController({ session, goals: new RpcGoalController(session), onError: vi.fn() });
	return { controller, prompt, followUp, tools: () => tools };
}

describe("RpcGoalModeController guided interview", () => {
	it("exposes the goal tool and starts a synthetic interview with the rough objective", async () => {
		const fixture = createSession();

		expect(await fixture.controller.startGuidedInterview("ship reliable sync")).toEqual({ started: true });
		expect(fixture.tools()).toEqual(["read", "goal"]);
		expect(fixture.prompt).toHaveBeenCalledTimes(1);
		const [kickoff, options] = fixture.prompt.mock.calls[0] ?? [];
		expect(kickoff).toContain("ship reliable sync");
		expect(options).toMatchObject({ synthetic: true });
		expect(fixture.followUp).not.toHaveBeenCalled();
	});

	it("answers once the interview turn is admitted, without waiting for the turn to end", async () => {
		const turn = Promise.withResolvers<boolean>();
		const prompt = vi.fn(async (_message: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			return turn.promise;
		});
		const fixture = createSession({ prompt });

		expect(await fixture.controller.startGuidedInterview("ship reliable sync")).toEqual({ started: true });
		turn.resolve(true);
	});

	it("restores the prior tool set when the interview cannot be dispatched", async () => {
		let offered: string[] = [];
		const prompt = vi.fn(async () => {
			offered = fixture.tools();
			throw new Error("dispatch failed");
		});
		const fixture = createSession({ prompt });

		await expect(fixture.controller.startGuidedInterview()).rejects.toThrow("dispatch failed");
		expect(offered).toEqual(["read", "goal"]);
		expect(fixture.tools()).toEqual(["read"]);
	});
});
