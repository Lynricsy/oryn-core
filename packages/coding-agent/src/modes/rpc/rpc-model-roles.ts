import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import { formatModelSelectorValue, MAX_THINKING_SUFFIX_OPTIONS, parseModelString } from "../../config/model-selector";
import { roleThinkingLevels } from "../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { ModelBrowserRegistry } from "../view-model/overlays/model-browser";
import {
	getModelPreset,
	getModelPresetNames,
	sessionModelPresetInEffect,
	unsavedModelPresetWarning,
} from "../../config/model-presets";
import { cfgModelPreset, cfgModelRoleStorage, hasSessionModelPresetEdits } from "../../config/model-settings";
import { getKnownRoleIds, getRoleInfo, type RoleInfo, roleCandidatePool } from "../../config/model-roles";
import type { Settings } from "../../config/settings";
import type {
	RpcActiveModelPreset,
	RpcModelPresetEntry,
	RpcModelPresetsResult,
	RpcModelRoleCandidate,
	RpcModelRoleMetadataResult,
	RpcModelRoleSelection,
	RpcModelRolesResult,
} from "./rpc-types";

/** Both RPC views use canonical role discovery and configured presentation metadata. */
export function buildRpcModelRoleMetadata(settings: Settings): RpcModelRoleMetadataResult {
	return {
		roles: getKnownRoleIds(settings).map(id => {
			const { name, tag, color, hidden, section } = getRoleInfo(id, settings);
			return { id, name, tag, color, hidden, section };
		}),
	};
}

export function buildRpcActiveModelPreset(settings: Settings): RpcActiveModelPreset | null {
	const current = sessionModelPresetInEffect(settings);
	if (!current?.preset) return null;
	const hasUnsavedEdits = hasSessionModelPresetEdits(current);
	const exists = settings.getOwnedModelPreset(current.preset) !== undefined;
	const warning = unsavedModelPresetWarning(settings);
	return {
		name: current.preset,
		hasUnsavedEdits,
		exists,
		...(warning ? { warning } : {}),
	};
}

export function buildRpcModelPresets(settings: Settings): RpcModelPresetsResult {
	const presets: RpcModelPresetEntry[] = [];
	for (const name of getModelPresetNames(settings)) {
		const owned = settings.getOwnedModelPreset(name);
		if (!owned) continue;
		const lookup = getModelPreset(settings, name);
		if (lookup.kind === "found") {
			presets.push({
				name,
				modelRoles: { ...lookup.preset.modelRoles },
				...(lookup.preset.defaultThinkingLevel !== undefined
					? { defaultThinkingLevel: lookup.preset.defaultThinkingLevel }
					: {}),
				source: owned.source,
			});
		} else if (lookup.kind === "invalid") {
			presets.push({
				name,
				modelRoles: {},
				source: owned.source,
				invalid: lookup.reason,
			});
		}
	}
	return {
		presets,
		active: buildRpcActiveModelPreset(settings),
		defaultPreset: cfgModelPreset.get(settings) ?? null,
	};
}

/** Do not use the session's chat-only catalog for role assignment. */
export function buildRpcModelRoles(
	settings: Settings,
	registry: ModelBrowserRegistry,
	options?: { deduplicatePools?: boolean },
): RpcModelRolesResult {
	const deduplicatePools = options?.deduplicatePools === true;
	const current = sessionModelPresetInEffect(settings);
	// Query the catalog once and pre-project candidate descriptors once per model so 16+ roles do not
	// repeat `getAvailable("all")`, `modelKind`, and `roleThinkingLevels` across the entire catalog.
	const allModels = registry.getAvailable("all");
	const projectedByModel = new Map<Model, RpcModelRoleCandidate>();
	const projectCandidate = (candidate: Model): RpcModelRoleCandidate => {
		let projected = projectedByModel.get(candidate);
		if (!projected) {
			projected = {
				provider: candidate.provider,
				id: candidate.id,
				name: candidate.name,
				kind: modelKind(candidate),
				thinkingLevels: roleThinkingLevels(candidate),
			};
			projectedByModel.set(candidate, projected);
		}
		return projected;
	};
	const poolByAccepts = new Map<
		RoleInfo["accepts"],
		{ poolId: string; pool: Model[]; candidates: RpcModelRoleCandidate[] }
	>();
	const candidatePools: Record<string, RpcModelRoleCandidate[]> = {};
	let nextPoolIndex = 0;

	return {
		roles: getKnownRoleIds(settings).map(id => {
			const { name, tag, color, hidden, section, accepts } = getRoleInfo(id, settings);
			let resolved = poolByAccepts.get(accepts);
			if (!resolved) {
				const poolId = `pool_${nextPoolIndex++}`;
				const pool = allModels.filter(accepts);
				const candidates = pool.map(projectCandidate);
				resolved = { poolId, pool, candidates };
				poolByAccepts.set(accepts, resolved);
				if (deduplicatePools) candidatePools[poolId] = candidates;
			}
			const model = settings.getModelRole(id);
			return {
				id,
				name,
				tag,
				color,
				hidden,
				section,
				model,
				selected: model ? selectedCandidate(model, resolved.pool) : undefined,
				source: settings.getModelRoleProvenance(id),
				...(deduplicatePools
					? { candidatePool: resolved.poolId, candidates: [] }
					: { candidates: resolved.candidates }),
			};
		}),
		...(deduplicatePools ? { candidatePools } : {}),
		activeModelPreset: buildRpcActiveModelPreset(settings),
		defaultModelPreset: cfgModelPreset.get(settings) ?? null,
		modelRoleStorage: cfgModelRoleStorage.get(settings),
		hasSessionRoleEdits: Boolean(current && !current.preset && hasSessionModelPresetEdits(current)),
	};
}

/**
 * The candidate a role value names, with its `:level` suffix split off. A
 * literal id wins over the suffix split, as in `resolveModelFromString`.
 */
function selectedCandidate(value: string, pool: Model[]): RpcModelRoleSelection | undefined {
	const exact = pool.find(model => `${model.provider}/${model.id}` === value);
	if (exact) return { provider: exact.provider, id: exact.id };
	const parsed = parseModelString(value, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => pool.some(model => model.provider === provider && model.id === id),
	});
	if (!parsed?.thinkingLevel) return undefined;
	const model = pool.find(candidate => candidate.provider === parsed.provider && candidate.id === parsed.id);
	return model ? { provider: model.provider, id: model.id, thinkingLevel: parsed.thinkingLevel } : undefined;
}

/**
 * Role value `set_model_role` persists: `modelId` with `thinkingLevel` as its
 * `:level` suffix. A level is accepted only for a role candidate that offers
 * it, so a role never stores a level its model cannot apply.
 */
export function rpcModelRoleValue(
	role: string,
	modelId: string | null,
	thinkingLevel: ConfiguredThinkingLevel | undefined,
	settings: Settings,
	registry: ModelBrowserRegistry,
): string | undefined {
	if (modelId === null) return undefined;
	if (thinkingLevel === undefined || thinkingLevel === ThinkingLevel.Inherit) return modelId;
	const model = roleCandidatePool(role, settings, registry).find(
		candidate => `${candidate.provider}/${candidate.id}` === modelId,
	);
	if (!model) throw new Error(`${modelId} is not a model the ${role} role accepts`);
	if (!roleThinkingLevels(model).includes(thinkingLevel)) {
		throw new Error(`${modelId} does not support thinking level ${thinkingLevel}`);
	}
	return formatModelSelectorValue(modelId, thinkingLevel);
}
