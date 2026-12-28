import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildRpcModelRoles, rpcModelRoleValue } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-roles";
import type { ModelBrowserRegistry } from "../src/modes/view-model/overlays/model-browser";
import { AUTO_THINKING } from "../src/thinking/levels";

function chatModel(id: string, reasoning: boolean, thinking?: Model["thinking"]): Model {
	return { provider: "acme", id, name: id, reasoning, thinking } as unknown as Model;
}

const thinker = chatModel("thinker", true, { mode: "effort", efforts: [Effort.Low, Effort.High] });
const plain = chatModel("plain", false);
const draft = chatModel("draft", true, { mode: "effort", efforts: [Effort.Low], unverified: true });
// A literal id that ends in a thinking level: the suffix belongs to the id.
const literalMax = chatModel("router:max", true, { mode: "effort", efforts: [Effort.Low] });
const models = [thinker, plain, draft, literalMax];

const registry: ModelBrowserRegistry = {
	getError: () => undefined,
	getAvailable: () => models,
	getAll: () => models,
};

function role(settings: Settings, id: string) {
	const entry = buildRpcModelRoles(settings, registry).roles.find(candidate => candidate.id === id);
	if (!entry) throw new Error(`role ${id} missing`);
	return entry;
}

describe("get_model_roles", () => {
	test("offers each candidate the thinking levels a role assignment can apply", () => {
		const levels = Object.fromEntries(
			role(Settings.isolated(), "default").candidates.map(candidate => [candidate.id, candidate.thinkingLevels]),
		);

		expect(levels).toEqual({
			thinker: [ThinkingLevel.Inherit, ThinkingLevel.Off, AUTO_THINKING, Effort.Low, Effort.High],
			plain: [],
			draft: [ThinkingLevel.Inherit, ThinkingLevel.Off, Effort.Low],
			"router:max": [ThinkingLevel.Inherit, ThinkingLevel.Off, AUTO_THINKING, Effort.Low],
		});
	});

	test("selects the candidate a suffixed role value names and reports its level", () => {
		const settings = Settings.isolated({
			modelRoles: { default: "acme/thinker:high", smol: "acme/router:max", slow: "acme/thinker,acme/plain" },
		});

		expect(role(settings, "default").selected).toEqual({
			provider: "acme",
			id: "thinker",
			thinkingLevel: Effort.High,
		});
		expect(role(settings, "smol").selected).toEqual({ provider: "acme", id: "router:max" });
		// A fallback chain names no single candidate.
		expect(role(settings, "slow").selected).toBeUndefined();
	});

	test("queries getAvailable('all') only once across all roles", () => {
		let availableCalls = 0;
		const countingRegistry: ModelBrowserRegistry = {
			getError: () => undefined,
			getAvailable: scope => {
				if (scope === "all") availableCalls++;
				return models;
			},
			getAll: () => models,
		};
		const result = buildRpcModelRoles(Settings.isolated(), countingRegistry);
		expect(result.roles.length).toBeGreaterThanOrEqual(16);
		expect(availableCalls).toBe(1);

		const deduped = buildRpcModelRoles(Settings.isolated(), countingRegistry, { deduplicatePools: true });
		expect(Object.keys(deduped.candidatePools ?? {}).length).toBeGreaterThan(0);
		expect(Object.keys(deduped.candidatePools ?? {}).length).toBeLessThan(deduped.roles.length);
		for (const entry of deduped.roles) {
			expect(entry.candidates).toEqual([]);
			expect(entry.candidatePool).toBeDefined();
			expect(deduped.candidatePools?.[entry.candidatePool!]).toBeDefined();
		}
		expect(JSON.stringify(deduped).length).toBeLessThan(JSON.stringify(result).length);
	});
});

describe("set_model_role", () => {
	test("stores a chosen level as the selector suffix and reads it back", () => {
		const settings = Settings.isolated();
		const value = rpcModelRoleValue("smol", "acme/thinker", Effort.High, settings, registry);
		settings.setModelRole("smol", value);

		expect(value).toBe("acme/thinker:high");
		expect(role(settings, "smol").selected).toEqual({ provider: "acme", id: "thinker", thinkingLevel: Effort.High });
		expect(rpcModelRoleValue("smol", "acme/thinker", ThinkingLevel.Inherit, settings, registry)).toBe("acme/thinker");
	});

	test("rejects a level the model cannot apply instead of storing it", () => {
		const settings = Settings.isolated();

		expect(() => rpcModelRoleValue("smol", "acme/thinker", Effort.XHigh, settings, registry)).toThrow(
			"acme/thinker does not support thinking level xhigh",
		);
		expect(() => rpcModelRoleValue("smol", "acme/plain", ThinkingLevel.Off, settings, registry)).toThrow(
			"acme/plain does not support thinking level off",
		);
		expect(() => rpcModelRoleValue("smol", "other/missing", Effort.Low, settings, registry)).toThrow(
			"other/missing is not a model the smol role accepts",
		);
	});

	test("reports effective provenance and storage mode for session-only role edits and named presets", () => {
		const settings = Settings.isolated({
			modelRoleStorage: "session",
			modelPresets: {
				fast: { modelRoles: { default: "acme/thinker:low" } },
			},
		});
		settings.setSessionModelPreset({ roles: { smol: "acme/thinker:low" } });

		const sessionOnly = buildRpcModelRoles(settings, registry);
		expect(sessionOnly.modelRoleStorage).toBe("session");
		expect(sessionOnly.hasSessionRoleEdits).toBe(true);
		expect(sessionOnly.activeModelPreset).toBeNull();
		expect(sessionOnly.roles.find(entry => entry.id === "smol")?.source).toBe("runtime");

		settings.setSessionModelPreset({ preset: "fast" });
		const namedPreset = buildRpcModelRoles(settings, registry);
		expect(namedPreset.activeModelPreset?.name).toBe("fast");
		expect(namedPreset.roles.find(entry => entry.id === "default")?.source).toBe("runtime");
	});
});
