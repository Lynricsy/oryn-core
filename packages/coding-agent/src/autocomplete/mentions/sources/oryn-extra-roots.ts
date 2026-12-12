/**
 * Oryn：`@` 文件提及也搜索会话的额外工作区根。
 *
 * Oryn 线程挂载的关联仓库（`~/workspace/linked/<挂载名>`）经 `workspace.additionalDirectories`
 * 进入会话，但它们不在 cwd 之下，`fuzzyFind` 只扫 cwd 时搜不到。这里对每个额外根跑同样的模糊搜索，
 * 候选以 `<根目录名>/<根内相对路径>` 展示，插入相对 cwd 的路径。
 */
import * as path from "node:path";
import { fuzzyFind } from "@oh-my-pi/pi-natives";
import { subsequenceMatch } from "../../tokens";

/** 额外根里的一条命中。 */
export interface ExtraRootMatch {
	/** 展示用路径：`<根目录名>/<根内相对路径>`。 */
	readonly shownPath: string;
	/** 相对 cwd 的路径（POSIX 分隔符），用来生成插入文本。 */
	readonly relativePath: string;
	readonly isDirectory: boolean;
}

/** 查询的第一段（`oryn-core/src/x` 的 `oryn-core`）等于某个额外根的目录名时返回该根；同名时取第一个。 */
export function matchExtraRoot(head: string, roots: readonly string[]): string | undefined {
	if (!head) return undefined;
	return roots.find(root => path.basename(root) === head);
}

/** 在每个额外根里按主搜索相同的参数跑 `fuzzyFind`，按根的顺序合并，至多 `limit` 条。 */
export async function searchExtraRoots(options: {
	readonly roots: readonly string[];
	readonly base: string;
	readonly query: string;
	readonly limit: number;
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
}): Promise<ExtraRootMatch[]> {
	const { roots, base, query, limit, timeoutMs, signal } = options;
	if (roots.length === 0 || limit <= 0) return [];
	const results = await Promise.all(
		roots.map(root =>
			fuzzyFind({
				query,
				path: root,
				maxResults: 60,
				hidden: true,
				gitignore: true,
				cache: true,
				timeoutMs,
				signal,
			}).catch(() => ({ matches: [] as Array<{ path: string; isDirectory: boolean }> })),
		),
	);
	const lowerQuery = query.toLowerCase();
	const matches: ExtraRootMatch[] = [];
	for (let i = 0; i < roots.length; i++) {
		const root = roots[i]!;
		const rootName = path.basename(root);
		for (const entry of results[i]!.matches) {
			const rawPath = entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
			const normalized = rawPath.replaceAll("\\", "/");
			if (/(^|\/)\.git(\/|$)/.test(normalized)) continue;
			if (lowerQuery && !subsequenceMatch(lowerQuery, normalized.toLowerCase())) continue;
			matches.push({
				shownPath: `${rootName}/${normalized}`,
				relativePath: path.relative(base, path.join(root, rawPath)).replaceAll("\\", "/"),
				isDirectory: entry.isDirectory,
			});
			if (matches.length >= limit) return matches;
		}
	}
	return matches;
}
