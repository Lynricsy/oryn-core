/**
 * Oryn：子 agent 模型选择器的 `:parent` 后缀——子 agent 以派它出来的 agent 的思考等级运行。
 *
 * 后缀可以写在选择器本身（`task.agentModelOverrides.task: "@task:parent"`、agent frontmatter 的
 * `model`），也可以写在它展开到的 `modelRoles` 值里（`modelRoles.task: provider/id:parent`）。
 * 写在选择器上的后缀覆盖它展开出的每个模式，并压过角色值自带的 `:level`。
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "../config/model-registry";
import { resolveConfiguredModelPatterns, resolveModelOverride } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** 选择器后缀里代表「继承父 agent 思考等级」的固定字符串。 */
export const PARENT_THINKING_SELECTOR = "parent";

const PARENT_THINKING_SUFFIX = `:${PARENT_THINKING_SELECTOR}`;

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
