/**
 * Oryn：`conflict://*` 不用同一份内容跨仓库批量解决冲突。
 *
 * Oryn 的线程可以同时打开主仓库与关联仓库（`~/workspace/linked/<挂载名>`），
 * 两边的冲突登记在同一个会话里。`conflict://*` 用一份内容（如 `@ours`）改写全部冲突时，
 * 「ours」在两个仓库里往往是不同的取舍，于是要求逐编号处理。
 */
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ConflictEntry } from "./conflict-region";
import { ToolError } from "./tool-errors";

/** 已登记的冲突分属多个 git 仓库（子模块单独算）时抛 {@link ToolError}；不在任何仓库里的条目不计。 */
export function assertSingleWorktree(entries: readonly ConflictEntry[]): void {
	const byRoot = new Map<string, number[]>();
	const rootOfDir = new Map<string, string | undefined>();
	for (const entry of entries) {
		const dir = path.dirname(entry.absolutePath);
		let root = rootOfDir.get(dir);
		if (!rootOfDir.has(dir)) {
			root = vcs.git(dir)?.info().repoRoot;
			rootOfDir.set(dir, root);
		}
		if (root === undefined) continue;
		const ids = byRoot.get(root);
		if (ids) ids.push(entry.id);
		else byRoot.set(root, [entry.id]);
	}
	if (byRoot.size <= 1) return;
	const lines = [...byRoot].map(([root, ids]) => `${root}: ${ids.map(id => `#${id}`).join(" ")}`);
	throw new ToolError(
		[
			`conflict://* with one content for every block would rewrite conflicts in ${byRoot.size} repositories. Resolve them per id:`,
			...lines,
			"Write conflict://* with one `<id>: @ours|@theirs|@base` line per block, or write conflict://<id> one at a time.",
		].join("\n"),
	);
}
