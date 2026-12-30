/**
 * Data builders for extension-feature RPC commands (usage, settings, providers).
 * Keeps rpc-mode.ts switch cases thin; all projection logic lives here.
 */

import { type Model, resolveUsedFraction, type UsageReport } from "@oh-my-pi/pi-ai";
import { dedupeUsageReports } from "@oh-my-pi/pi-ai/auth/usage-report";
import { listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders, isLoginListed } from "@oh-my-pi/pi-ai/oauth";
import { authPolicyFor, loginIdForScope, providerDisplayName, providerLogo } from "@oh-my-pi/pi-catalog/compat/auth";
import { SETTING_TABS, type SettingTab, TAB_GROUPS } from "../../config/settings-defs";
import { liveDeviceSettingOptions } from "../../live/devices";
import { loginDeadline } from "../../session/login-expiry";
import { noticeAccountLabel } from "../../session/reset-expiry";
import { collapseSharedUsageReports } from "../../session/usage-display";
import type { UsageAccountIdentity } from "../../slash-commands/helpers/usage-accounts";

const TAB_LABELS: Record<SettingTab, string> = {
	appearance: "Appearance",
	model: "Model",
	interaction: "Interaction",
	context: "Context",
	memory: "Memory",
	files: "Files",
	shell: "Shell",
	tools: "Tools",
	tasks: "Tasks",
	providers: "Providers",
};
import { orderedSettings } from "../../config/all-settings";
import { cfgDisabledProviders, usageRefreshIntervalMs } from "../../config/model-settings";
import { lookup as lookupSetting } from "../../config/registry";
import type { Settings } from "../../config/settings";
import type { AgentSession } from "../../session/agent-session";
import type {
	RpcProviderInfo,
	RpcProviderLoginExpiry,
	RpcSettingEntry,
	RpcSettingsSchemaResult,
	RpcUsageLimit,
	RpcUsageReport,
	RpcUsageResult,
	RpcUsageSessionStats,
} from "./rpc-types";

// ============================================================================
// Usage
// ============================================================================

function mapUsageLimit(limit: UsageReport["limits"][number]): RpcUsageLimit {
	const fraction = resolveUsedFraction(limit);
	return {
		id: limit.id,
		label: limit.label,
		usedFraction: fraction,
		used: limit.amount.used,
		limit: limit.amount.limit,
		...(limit.amount.remaining !== undefined ? { remaining: limit.amount.remaining } : {}),
		unit: limit.amount.unit,
		remainingFraction: limit.amount.remainingFraction,
		windowLabel: limit.window?.label,
		resetsAt: limit.window?.resetsAt,
		status: limit.status,
		...(limit.modelUsages?.length ? { modelUsages: limit.modelUsages } : {}),
		notes: limit.notes,
	};
}

function mapUsageReport(report: UsageReport, accountLabel?: string): RpcUsageReport {
	const metadata = report.metadata as Record<string, unknown> | undefined;
	const subscriptionPlan =
		typeof metadata?.subscriptionPlan === "string" && metadata.subscriptionPlan.trim().length > 0
			? metadata.subscriptionPlan.trim()
			: undefined;
	return {
		provider: report.provider,
		fetchedAt: report.fetchedAt,
		limits: report.limits.map(mapUsageLimit),
		notes: report.notes,
		// Same identity order the CLI `/usage` dashboard labels accounts with.
		account:
			accountLabel ??
			(metadata?.email as string | undefined) ??
			(metadata?.accountId as string | undefined) ??
			(metadata?.orgName as string | undefined),
		resetCreditsAvailable: report.resetCredits?.availableCount,
		...(report.credits ? { credits: report.credits } : {}),
		...(subscriptionPlan ? { metadata: { subscriptionPlan } } : {}),
	};
}

function canonicalUsageProvider(report: UsageReport): UsageReport {
	const provider = authPolicyFor(report.provider)?.id ?? authPolicyFor(report.provider.toLowerCase())?.id;
	return provider && provider !== report.provider ? { ...report, provider } : report;
}

/** Build the structured usage result: provider reports + local session tallies. */
export async function buildRpcUsageResult(session: AgentSession, force = false): Promise<RpcUsageResult> {
	const reports: RpcUsageReport[] = [];
	try {
		if (force || (session.settings && usageRefreshIntervalMs(session.settings) === null)) {
			await session.modelRegistry?.authStorage?.usage?.invalidate?.();
		}
		const fetched = await session.fetchUsageReports();
		// Combine route reports while account and organization IDs are still
		// available. Collapse shared limits afterwards, including across routes.
		const raw = fetched ? collapseSharedUsageReports(dedupeUsageReports(fetched.map(canonicalUsageProvider))) : null;
		if (raw && raw.length > 0) {
			const currentProvider = session.model?.provider;
			const authStorage = session.modelRegistry.authStorage;
			for (const report of raw) {
				const metadata = report.metadata as Record<string, unknown> | undefined;
				const ownAccount = metadata?.email ?? metadata?.accountId ?? metadata?.orgName;
				// A report that knows its own account keeps it: stamping every row
				// with the session's identity labelled all accounts as one (#72).
				const identity =
					ownAccount == null && report.provider === currentProvider
						? authStorage.oauth.identity(report.provider, session.sessionId)
						: undefined;
				reports.push(mapUsageReport(report, identity?.email ?? identity?.accountId));
			}
		}
	} catch {
		// Provider usage fetch is best-effort; local stats always available.
	}

	const stats = session.sessionManager.getUsageStatistics();
	const orchestrationTokens = stats.orchestrationInput + stats.orchestrationOutput + stats.orchestrationCacheRead;
	const sessionStats: RpcUsageSessionStats = {
		input: stats.input,
		output: stats.output,
		cacheRead: stats.cacheRead,
		cacheWrite: stats.cacheWrite,
		totalTokens: stats.totalTokens,
		orchestrationTokens,
		premiumRequests: stats.premiumRequests,
		cost: stats.cost,
	};

	return { reports, session: sessionStats };
}

// ============================================================================
// Settings
// ============================================================================

/** Project the registry into a GUI-consumable settings schema. */
export function buildRpcSettingsSchema(settings: Settings): RpcSettingsSchemaResult {
	const entries: RpcSettingEntry[] = [];
	let runtimeOptions: Map<string, RpcSettingEntry["options"]> | undefined;
	const getRuntimeOptions = (id: string): RpcSettingEntry["options"] => {
		if (!runtimeOptions) {
			runtimeOptions = new Map(
				liveDeviceSettingOptions().map(([settingId, opts]) => [
					settingId,
					opts.map(option => ({
						value: option.value,
						label: option.label,
						description: option.description,
					})),
				]),
			);
		}
		return runtimeOptions.get(id);
	};

	for (const setting of orderedSettings()) {
		const ui = setting.ui;
		let options: RpcSettingEntry["options"];
		if (setting.enumValues) options = setting.enumValues.map(value => ({ value, label: value }));
		if (ui?.options && Array.isArray(ui.options)) {
			options = ui.options.map(option => ({
				value: option.value,
				label: option.label,
				description: option.description,
			}));
		} else if (ui?.options === "runtime") {
			options = getRuntimeOptions(setting.id);
		}

		entries.push({
			path: setting.id,
			type: setting.type as RpcSettingEntry["type"],
			value: setting.get(settings),
			provenance: settings.getProvenanceDetails(setting),
			default: setting.default,
			label: ui?.label ?? setting.id,
			description: ui?.description,
			tab: ui?.tab,
			group: ui?.group,
			options,
			secret: setting.isCredential,
			advanced: !ui,
			condition: ui?.condition,
			ordered: ui?.ordered === true ? true : undefined,
			tuiOnly: setting.tuiOnly ? true : undefined,
			restartRequired: setting.restartRequired ? true : undefined,
		});
	}

	const tabs = SETTING_TABS.map(tab => ({
		id: tab,
		label: TAB_LABELS[tab],
		groups: [...TAB_GROUPS[tab]],
	}));

	return { entries, tabs };
}

// ============================================================================
// Providers
// ============================================================================

const LOGIN_EXPIRY_DAY_MS = 24 * 3_600_000;
const LOGIN_EXPIRY_WARN_DAYS = 3;

function resolveProviderLoginExpiry(
	accounts: readonly UsageAccountIdentity[] | undefined,
	nowMs: number,
): RpcProviderLoginExpiry | undefined {
	if (!accounts || accounts.length === 0) return undefined;
	let earliest: RpcProviderLoginExpiry | undefined;
	for (const account of accounts) {
		const deadline = loginDeadline(account);
		if (!deadline) continue;
		const remainingMs = deadline.endsAtMs - nowMs;
		const daysLeft = remainingMs <= 0 ? 0 : Math.ceil(remainingMs / LOGIN_EXPIRY_DAY_MS);
		if (remainingMs > 0 && daysLeft > LOGIN_EXPIRY_WARN_DAYS) continue;
		if (earliest && deadline.endsAtMs >= earliest.endsAtMs) continue;
		const accountLabel = noticeAccountLabel(account);
		const loginId = loginIdForScope(account.provider, account.scope);
		earliest = {
			endsAtMs: deadline.endsAtMs,
			remainingMs,
			daysLeft,
			tokenBound: deadline.tokenBound,
			stated: deadline.stated,
			...(accountLabel ? { accountLabel } : {}),
			...(loginId ? { loginId } : {}),
		};
	}
	return earliest;
}

/** Enumerate configured providers with auth state and model counts. */
export function buildRpcProvidersResult(
	session: AgentSession,
	precomputedModels?: readonly Model[],
	nowMs = Date.now(),
): { providers: RpcProviderInfo[] } {
	const authStorage = session.modelRegistry.authStorage;
	const loginProviders = getOAuthProviders().filter(provider => isLoginListed(provider, authStorage.credentials));
	const loginIds = new Set(loginProviders.map(provider => provider.id));
	// A provider that reads an API key from the environment takes one pasted in, too.
	const apiKeyProviders = new Set(listProvidersWithEnvKey());
	const loginNameById = new Map(loginProviders.map(provider => [provider.id, provider.name]));
	const loginById = new Map(loginProviders.map(provider => [provider.id, provider]));
	const loginOrderById = new Map(loginProviders.map((provider, index) => [provider.id, index]));

	// Count models per provider from the available catalog.
	const models = precomputedModels ?? session.getAvailableModels();
	const modelCountByProvider = new Map<string, number>();
	for (const model of models) {
		modelCountByProvider.set(model.provider, (modelCountByProvider.get(model.provider) ?? 0) + 1);
	}

	// Collect all provider ids: those with models + registered login flows + those with auth.
	const providerIds = new Set<string>([...modelCountByProvider.keys(), ...loginIds]);
	const oauthAccountsByProvider = new Map<string, UsageAccountIdentity[]>();

	// Also include providers that have stored credentials but no models yet.
	try {
		for (const cred of authStorage.credentials.list()) {
			providerIds.add(cred.provider);
			if (cred.disabledCause || cred.credential?.type !== "oauth") continue;
			const oauth = cred.credential;
			const list = oauthAccountsByProvider.get(cred.provider) ?? [];
			list.push({
				provider: cred.provider,
				type: "oauth",
				email: oauth.email,
				accountId: oauth.accountId,
				projectId: oauth.projectId,
				enterpriseUrl: oauth.enterpriseUrl,
				orgId: oauth.orgId,
				orgName: oauth.orgName,
				authorizedAt: oauth.authorizedAt,
				refreshExpires: oauth.refreshExpires,
				expires: oauth.expires,
				scope: oauth.scope,
			});
			oauthAccountsByProvider.set(cred.provider, list);
		}
	} catch {
		// listStoredCredentials may not be available on all store implementations.
	}

	const disabledProviders = new Set(cfgDisabledProviders.get(session.settings));

	const providers: RpcProviderInfo[] = [];
	for (const id of providerIds) {
		const loginMeta = loginById.get(id);
		const credentialId = loginMeta?.storeCredentialsAs ?? id;
		const authenticated = authStorage.keys.source(credentialId) !== undefined;
		const identity = authenticated ? authStorage.oauth.identity(credentialId, session.sessionId) : undefined;
		const loginAvailable = loginIds.has(id);
		const apiKeyLogin = loginAvailable && (apiKeyProviders.has(id) || apiKeyProviders.has(credentialId));

		// Determine auth kind.
		let authKind: RpcProviderInfo["authKind"];
		if (authenticated) {
			if (identity) authKind = "oauth";
			else authKind = "apikey";
		}

		let loginExpiry: RpcProviderLoginExpiry | undefined;
		try {
			loginExpiry = resolveProviderLoginExpiry(oauthAccountsByProvider.get(credentialId), nowMs);
		} catch {
			// Login expiry metadata is best-effort; never fail provider listing.
		}

		const logo = providerLogo(id) ?? (credentialId !== id ? providerLogo(credentialId) : undefined);
		const planMaxInFlight =
			authPolicyFor(id)?.maxInFlight ?? (credentialId !== id ? authPolicyFor(credentialId)?.maxInFlight : undefined);
		providers.push({
			id,
			name: loginNameById.get(id) ?? providerDisplayName(id),
			authenticated,
			authKind,
			account: identity?.email ?? identity?.accountId,
			...(loginExpiry ? { loginExpiry } : {}),
			loginAvailable,
			apiKeyLogin,
			disabled: disabledProviders.has(id) || disabledProviders.has(credentialId),
			baseUrl:
				session.modelRegistry.getProviderBaseUrl(id) ??
				(credentialId !== id ? session.modelRegistry.getProviderBaseUrl(credentialId) : undefined),
			...(planMaxInFlight !== undefined ? { planMaxInFlight } : {}),
			...(logo ? { logo } : {}),
			...(loginMeta?.loginGroup ? { loginGroup: loginMeta.loginGroup } : {}),
			...(loginMeta?.storeCredentialsAs ? { storeCredentialsAs: loginMeta.storeCredentialsAs } : {}),
			modelCount: modelCountByProvider.get(id) ?? modelCountByProvider.get(credentialId) ?? 0,
		});
	}

	// Sort: authenticated first (by model count desc), then unauthenticated login providers
	// in curated catalog login order (Stencil #1, matching `/login`), then remaining providers by model count desc.
	providers.sort((a, b) => {
		if (a.authenticated !== b.authenticated) return a.authenticated ? -1 : 1;
		if (!a.authenticated) {
			const orderA = loginOrderById.get(a.id);
			const orderB = loginOrderById.get(b.id);
			if (orderA !== undefined && orderB !== undefined) return orderA - orderB;
			if (orderA !== undefined) return -1;
			if (orderB !== undefined) return 1;
		}
		return b.modelCount - a.modelCount;
	});

	return { providers };
}

/** Validate the public RPC boundary before a malformed value can reach persistent settings. */
export function validateRpcSettingValue(path: string, value: unknown): void {
	const setting = lookupSetting(path);
	if (!setting) throw new Error(`Unknown setting path: ${path}`);
	setting.assertWritable(value);
}
