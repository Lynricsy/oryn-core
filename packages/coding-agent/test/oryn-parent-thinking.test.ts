/**
 * Oryn：子 agent 模型选择器的 `:parent` 后缀让子 agent 以派它出来的 agent 的思考等级运行。
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { bundledModel, fakeModelRegistry, selectorOf, spawnWith, taskAgent } from "./helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

const sonnet = () => bundledModel("anthropic", "claude-sonnet-4-5");

async function spawnedThinkingLevel(role: string, modelOverride?: string | string[], effort?: "lo" | "hi") {
	const settings = Settings.isolated({});
	settings.setModelRole("task", role);
	const { forwarded } = await spawnWith({
		agent: { ...taskAgent, model: ["@task"] },
		modelOverride,
		settings,
		modelRegistry: fakeModelRegistry(sonnet()),
		thinkingLevel: AUTO_THINKING,
		parentThinkingLevel: ThinkingLevel.High,
		effort,
	});
	return forwarded?.thinkingLevel;
}

describe("oryn :parent thinking selector", () => {
	const selector = selectorOf(sonnet());

	it("runs the child at the parent's level when the role value carries the suffix", async () => {
		expect(await spawnedThinkingLevel(`${selector}:parent`)).toBe(ThinkingLevel.High);
	});

	it("replaces the level the expanded role value names when the override carries the suffix", async () => {
		expect(await spawnedThinkingLevel(`${selector}:low`, "@task:parent")).toBe(ThinkingLevel.High);
	});

	it("keeps the agent's own `auto` without the suffix", async () => {
		expect(await spawnedThinkingLevel(selector)).toBe(AUTO_THINKING);
	});

	it("lets only the entry the child resolves to decide", async () => {
		expect(await spawnedThinkingLevel(selector, ["mock/missing:parent", selector])).toBe(AUTO_THINKING);
	});

	it("decides by the first entry for the same model listed with and without the suffix", async () => {
		expect(await spawnedThinkingLevel(selector, [selector, `${selector}:parent`])).toBe(AUTO_THINKING);
		expect(await spawnedThinkingLevel(selector, [`${selector}:parent`, selector])).toBe(ThinkingLevel.High);
	});

	it("still yields to a caller's effort hint", async () => {
		expect(await spawnedThinkingLevel(`${selector}:parent`, undefined, "lo")).toBe(
			await spawnedThinkingLevel(selector, undefined, "lo"),
		);
	});
});
