import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { lookup as lookupSetting } from "../src/config/registry";
import { validateRpcSettingValue } from "../src/modes/rpc/rpc-extensions";

test("global saves preserve explicit runtime false and report both configured layers", () => {
	const settings = Settings.isolated({ "hideThinkingBlock": false });
	const hideThinkingBlock = lookupSetting("hideThinkingBlock");
	if (!hideThinkingBlock) throw new Error("hideThinkingBlock is not registered");
	hideThinkingBlock.set(settings, true);
	expect(hideThinkingBlock.get(settings)).toBe(false);
	expect(hideThinkingBlock.provenance(settings)).toBe("runtime");
	expect(settings.getProvenanceDetails(hideThinkingBlock)).toMatchObject({
		layers: ["global", "runtime"],
		globalValue: true,
	});
	hideThinkingBlock.clearOverride(settings);
	expect(hideThinkingBlock.get(settings)).toBe(true);
	expect(hideThinkingBlock.provenance(settings)).toBe("global");
	expect(settings.getProvenanceDetails(hideThinkingBlock)).toMatchObject({ layers: ["global"], globalValue: true });
});

test("RPC rejects malformed booleans, unsupported enums, non-finite numbers and inherited paths before saving", () => {
	expect(() => validateRpcSettingValue("hideThinkingBlock", "false")).toThrow("expected a boolean");
	expect(() => validateRpcSettingValue("tools.approvalMode", "unknown")).toThrow("expected one of");
	expect(() => validateRpcSettingValue("setupVersion", Number.NaN)).toThrow("expected a number");
	expect(() => validateRpcSettingValue("__proto__", {})).toThrow("Unknown setting");
	const settings = Settings.isolated();
	const hideThinkingBlock = lookupSetting("hideThinkingBlock");
	if (!hideThinkingBlock) throw new Error("hideThinkingBlock is not registered");
	validateRpcSettingValue("hideThinkingBlock", true);
	hideThinkingBlock.set(settings, true);
	expect(hideThinkingBlock.get(settings)).toBe(true);
});
