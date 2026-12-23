import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcGoalController, type RpcGoalSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";

function createSession(overrides: Record<string, unknown> = {}) {
	let enabledTools = ["read"];
	const setActiveToolsByName = vi.fn(async (names: string[]) => {
		enabledTools = [...names];
	});
	const session = {
		settings: Settings.isolated({ "goal.enabled": true }),
		sessionManager: { getSessionId: () => "session-1" },
		goalRuntime: {},
		getPlanModeState: vi.fn(() => undefined),
		getVibeModeState: vi.fn(() => undefined),
		getPreciseModeState: vi.fn(() => undefined),
		getGoalModeState: vi.fn(() => undefined),
		setGoalModeState: vi.fn(),
		restrictToolNames: false,
		getEnabledToolNames: vi.fn(() => [...enabledTools]),
		setActiveToolsByName,
		sendGoalModeContext: vi.fn(async () => {}),
		getTodoPhases: vi.fn(() => []),
		promptCustomMessage: vi.fn(async () => {}),
		waitForIdle: vi.fn(async () => {}),
		isStreaming: false,
		isRunActive: false,
		isDisposed: false,
		isSessionTransitioning: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		...overrides,
	} as unknown as RpcGoalSession;
	return { session, setActiveToolsByName, getEnabledTools: () => enabledTools };
}

describe("RpcGoalController guided interview", () => {
	it("exposes the goal tool with modeSwitch and renders the guided interview kickoff", async () => {
		const fixture = createSession();
		const controller = new RpcGoalController(fixture.session);

		const kickoff = await controller.startGuided("ship reliable sync", { queued: true });
		expect(kickoff).toContain("ship reliable sync");
		expect(fixture.setActiveToolsByName).toHaveBeenCalledWith(["read", "goal"], { modeSwitch: true });
	});

	it("restores the prior tool set when cancelGuidedStart runs after dispatch failure", async () => {
		const fixture = createSession();
		const controller = new RpcGoalController(fixture.session);

		await controller.startGuided("ship reliable sync", { queued: true });
		expect(fixture.getEnabledTools()).toEqual(["read", "goal"]);

		await controller.cancelGuidedStart();
		expect(fixture.setActiveToolsByName).toHaveBeenNthCalledWith(2, ["read"]);
		expect(fixture.getEnabledTools()).toEqual(["read"]);
	});
});
