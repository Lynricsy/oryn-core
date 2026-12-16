/**
 * Oryn：子 agent 模型选择器的 `:parent` 后缀——子 agent 以派它出来的 agent 的思考等级运行。
 *
 * 后缀可以写在选择器本身（`task.agentModelOverrides.task: "@task:parent"`、agent frontmatter 的
 * `model`），也可以写在它展开到的 `modelRoles` 值里（`modelRoles.task: provider/id:parent`）。
 * 写在选择器上的后缀覆盖它展开出的每个模式，并压过角色值自带的 `:level`。
 *
 * 派发前先用 {@link resolveAgentModelSelectionWithParentThinking} 去掉选择器上的后缀再走上游的模型选择，
 * 这样 `@task:parent` 在 `modelRoles.task` 未设置时与 `@task` 一样回退到父会话的模型；选中的模式再带回
 * `:parent`，由执行器按 {@link splitParentThinkingSelection} 识别。
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "../config/model-registry";
import {
	type AgentModelPatternResolutionOptions,
	type AgentModelSelection,
	normalizeModelPatternList,
	resolveConfiguredModelPatterns,
	resolveEffectiveAgentModelSelection,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** 选择器后缀里代表「继承父 agent 思考等级」的固定字符串。 */
export const PARENT_THINKING_SELECTOR = "parent";

const PARENT_THINKING_SUFFIX = `:${PARENT_THINKING_SELECTOR}`;

/** 逐项去掉选择器的 `:parent`；`inherits` 与 `selectors` 逐项对应。 */
function stripSelectorList(value: string | string[] | undefined): { selectors: string[]; inherits: boolean[] } {
	const selectors: string[] = [];
	const inherits: boolean[] = [];
	for (const selector of normalizeModelPatternList(value)) {
		const inherit = selector.endsWith(PARENT_THINKING_SUFFIX);
		selectors.push(inherit ? selector.slice(0, -PARENT_THINKING_SUFFIX.length) : selector);
		inherits.push(inherit);
	}
	return { selectors, inherits };
}

/**
 * 同上游 `resolveAgentModelSelection`，但先去掉覆盖与 agent `model` 上的 `:parent` 再选：角色别名照常展开、
 * 照常识别角色，展开为空时照常回退到父会话模型。选中的来源带后缀时，结果模式逐项带回 `:parent`；
 * 回退到父会话模型时，只要覆盖或 agent `model` 带了后缀就继承。单次调用的 `requestModel` 不认后缀。
 */
export function resolveAgentModelSelectionWithParentThinking(
	options: AgentModelPatternResolutionOptions,
): AgentModelSelection {
	const override = stripSelectorList(options.settingsOverride);
	const agent = stripSelectorList(options.agentModel);
	const { source, patterns } = resolveEffectiveAgentModelSelection({
		...options,
		settingsOverride: override.selectors,
		agentModel: agent.selectors,
	});
	const role = resolveExplicitModelRole(source, options.settings);
	const chosen = source === override.selectors ? override : source === agent.selectors ? agent : undefined;
	if (chosen) {
		if (!chosen.inherits.includes(true)) return { patterns, role };
		const marked = chosen.selectors.flatMap((selector, index) =>
			resolveConfiguredModelPatterns(selector, options.settings).map(pattern =>
				chosen.inherits[index] && !pattern.endsWith(PARENT_THINKING_SUFFIX)
					? `${pattern}${PARENT_THINKING_SUFFIX}`
					: pattern,
			),
		);
		return { patterns: marked, role };
	}
	const fallbackInherits = source === undefined && [...override.inherits, ...agent.inherits].includes(true);
	return {
		patterns: fallbackInherits ? patterns.map(pattern => `${pattern}${PARENT_THINKING_SUFFIX}`) : patterns,
		role,
	};
}

/** 去掉覆盖或 agent `model` 上的 `:parent`，供只关心模型、不关心等级的展示路径使用。 */
export function withoutParentThinking(value: string | string[] | undefined): string[] {
	return stripSelectorList(value).selectors;
}

/** 去掉 `:parent` 后的子 agent 模型选择。 */
export interface ParentThinkingSelection {
	/** 去掉后缀的原始选择器，角色别名不展开（供识别模型角色）。 */
	selectors: string[];
	/** 经 `modelRoles` 展开且去掉后缀的模式，按解析顺序。 */
	patterns: string[];
	/** 与 `patterns` 逐项对应：该位置的模式是否以父 agent 思考等级运行（同一模式可在不同位置各带或不带后缀）。 */
	inheriting: boolean[];
	/**
	 * 每个模式都继承（没有任何展开结果时看每个选择器），子 agent 落到哪个模型都继承，
	 * 包括鉴权回退到父会话模型的情况。
	 */
	allInherit: boolean;
}

/**
 * 找出子 agent 模型选择器上的 `:parent`。没有任何选择器或展开结果带后缀时返回 `undefined`，
 * 调用方保持原选择器不动。
 */
export function splitParentThinkingSelection(
	selectors: readonly string[],
	settings?: Settings,
): ParentThinkingSelection | undefined {
	const stripped: string[] = [];
	const patterns: string[] = [];
	const inheriting: boolean[] = [];
	let anySelectorInherits = false;
	let allSelectorsInherit = selectors.length > 0;
	for (const raw of selectors) {
		const selector = raw.trim();
		const selectorInherits = selector.endsWith(PARENT_THINKING_SUFFIX);
		anySelectorInherits ||= selectorInherits;
		allSelectorsInherit &&= selectorInherits;
		const base = selectorInherits ? selector.slice(0, -PARENT_THINKING_SUFFIX.length) : selector;
		stripped.push(base);
		for (const expanded of resolveConfiguredModelPatterns(base, settings)) {
			const expandedInherits = expanded.endsWith(PARENT_THINKING_SUFFIX);
			const pattern = expandedInherits ? expanded.slice(0, -PARENT_THINKING_SUFFIX.length) : expanded;
			patterns.push(pattern);
			inheriting.push(selectorInherits || expandedInherits);
		}
	}
	if (!anySelectorInherits && !inheriting.includes(true)) return undefined;
	const allInherit = patterns.length > 0 ? !inheriting.includes(false) : allSelectorsInherit;
	return { selectors: stripped, patterns, inheriting, allInherit };
}

/**
 * 子 agent 解析到 `model` 后应继承的父 agent 思考等级；不继承时为 `undefined`。
 * 由第一个能解析到 `model` 的模式决定，因为解析选中的就是它。
 */
export function inheritedParentThinkingLevel(
	selection: ParentThinkingSelection | undefined,
	model: Model<Api> | undefined,
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	settings: Settings | undefined,
	parentThinkingLevel: ConfiguredThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	if (!selection || parentThinkingLevel === undefined) return undefined;
	if (selection.allInherit) return parentThinkingLevel;
	if (!model) return undefined;
	for (const [index, pattern] of selection.patterns.entries()) {
		const candidate = resolveModelOverride([pattern], modelRegistry, settings).model;
		if (candidate && modelsAreEqual(candidate, model)) {
			return selection.inheriting[index] ? parentThinkingLevel : undefined;
		}
	}
	return undefined;
}
