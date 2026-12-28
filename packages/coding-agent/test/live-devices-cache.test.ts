import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { liveDeviceSettingOptions, resetLiveDeviceSettingOptionsCache } from "../src/live/devices";
import { buildRpcSettingsSchema } from "../src/modes/rpc/rpc-extensions";

test("liveDeviceSettingOptions caches OS audio hardware enumeration across repeated get_settings_schema calls", () => {
	resetLiveDeviceSettingOptionsCache();
	const first = liveDeviceSettingOptions({ ttlMs: 30_000 });
	const second = liveDeviceSettingOptions({ ttlMs: 30_000 });
	expect(second).toBe(first);

	const schema = buildRpcSettingsSchema(Settings.isolated());
	expect(schema.entries.some(entry => entry.path === "live.inputDevice")).toBe(true);
	expect(liveDeviceSettingOptions({ ttlMs: 30_000 })).toBe(first);

	resetLiveDeviceSettingOptionsCache();
	const refreshed = liveDeviceSettingOptions({ ttlMs: 30_000 });
	expect(refreshed).not.toBe(first);
});
