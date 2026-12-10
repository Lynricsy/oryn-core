/**
 * Oryn：`get_mention_candidates{token, lock?}` 的作用域锁定。
 *
 * 上游只在 token 恰为 `@` 时把查询锁到 Files，带查询的 `@app` 会混出模型、会话、git 等各类候选。
 * Oryn Web 的提及调色板有作用域栏（同 TUI 的 Tab 轮换），选中某个作用域后输入的查询只该得到该类候选，
 * 因此命令可带 `lock`（`MentionCategoryId`），作为 `UnifiedMentionEngine.queryAsync` 的 lock 传入，
 * 与 TUI 作用域栏锁定走同一条路径（`parse` 里设 `syntaxLock`）。token 自己写了 `@<namespace>:`
 * 时以 token 为准（引擎原样如此）。不带 `lock` 时行为与上游相同。
 */
import { MENTION_CATEGORY_ORDER, type MentionCategoryId } from "../../autocomplete/mentions/types";

/** `get_mention_candidates.lock` 的取值：引擎认的提及类别（Web 的 Git 作用域对应 `vcs`）。 */
export type OrynMentionLock = MentionCategoryId;

/** 引擎 lock 参数：宿主给的类别，否则沿用上游「裸 `@` 锁 Files」。非法类别报错（输入来自宿主，不能静默放宽）。 */
export function orynMentionLock(token: string, lock: unknown): MentionCategoryId | undefined {
	if (lock === undefined) return token === "@" ? "files" : undefined;
	if (typeof lock !== "string" || !(MENTION_CATEGORY_ORDER as readonly string[]).includes(lock)) {
		throw new Error(`get_mention_candidates lock must be one of: ${MENTION_CATEGORY_ORDER.join(", ")}`);
	}
	return lock as MentionCategoryId;
}
