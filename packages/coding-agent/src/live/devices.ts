import { listAudioDevices } from "@oh-my-pi/pi-natives";
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { SubmenuOption } from "../config/settings-defs";
import type { HostAudioDevices } from "./routes";
import { cfgLiveInputDevice, cfgLiveOutputDevice } from "./settings";

const NO_DEVICES: HostAudioDevices = { inputs: [], outputs: [] };
const DEFAULT_DEVICE_OPTIONS_TTL_MS = 30_000;

let cachedDeviceOptions: { expiresAt: number; options: [string, SubmenuOption[]][] } | undefined;

export function resetLiveDeviceSettingOptionsCache(): void {
	cachedDeviceOptions = undefined;
}

/** This machine's microphones and speakers; none when the audio backend cannot list them (a headless host). */
export function listHostAudioDevices(): HostAudioDevices {
	try {
		return listAudioDevices();
	} catch (cause) {
		logger.warn("Listing audio devices failed", { error: toError(cause).message });
		return NO_DEVICES;
	}
}

/** The settings panel's `live.inputDevice` / `live.outputDevice` choices: the system default, then each device. */
export function liveDeviceSettingOptions(options?: { ttlMs?: number }): [string, SubmenuOption[]][] {
	const ttlMs = options?.ttlMs ?? DEFAULT_DEVICE_OPTIONS_TTL_MS;
	const now = Date.now();
	if (cachedDeviceOptions && now < cachedDeviceOptions.expiresAt) {
		return cachedDeviceOptions.options;
	}
	const { inputs, outputs } = listHostAudioDevices();
	const choices = (devices: HostAudioDevices["inputs"]): SubmenuOption[] => [
		{ value: "", label: "System default" },
		...devices.map(device => ({ value: device.id, label: device.name })),
	];
	const resolved: [string, SubmenuOption[]][] = [
		[cfgLiveInputDevice.id, choices(inputs)],
		[cfgLiveOutputDevice.id, choices(outputs)],
	];
	if (ttlMs > 0) {
		cachedDeviceOptions = { expiresAt: now + ttlMs, options: resolved };
	}
	return resolved;
}
