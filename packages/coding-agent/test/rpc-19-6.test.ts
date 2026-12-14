import { describe, expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { buildRpcActiveModelPreset, buildRpcModelPresets } from "../src/modes/rpc/rpc-model-roles";

describe("RPC 19.6.1 model preset helpers", () => {
	test("buildRpcActiveModelPreset returns null when no session preset is bound", () => {
		const settings = Settings.isolated();
		expect(buildRpcActiveModelPreset(settings)).toBeNull();
	});

	test("buildRpcModelPresets lists saved presets and reflects active session preset", () => {
		const settings = Settings.isolated({
			modelPreset: "work",
			modelPresets: {
				work: { modelRoles: { default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-haiku-4-5" } },
				fast: { modelRoles: { default: "openai/gpt-5-mini" } },
			},
		});
		settings.setSessionModelPreset({ preset: "work" });

		const active = buildRpcActiveModelPreset(settings);
		expect(active).not.toBeNull();
		expect(active?.name).toBe("work");
		expect(active?.hasUnsavedEdits).toBe(false);
		expect(active?.exists).toBe(true);

		const result = buildRpcModelPresets(settings);
		expect(result.defaultPreset).toBe("work");
		expect(result.active?.name).toBe("work");
		expect(result.presets.map(p => p.name)).toEqual(["fast", "work"]);
		expect(result.presets.find(p => p.name === "work")?.modelRoles.default).toBe("anthropic/claude-sonnet-4-5");
	});
});
