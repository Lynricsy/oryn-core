/**
 * Oryn：`git://…?repo=<路径>` 读另一个仓库。
 *
 * Oryn 的线程可以在主仓库之外挂载关联仓库（`~/workspace/linked/<挂载名>`），
 * `git://` 缺省读会话所在的仓库；带 `repo` 查询参数时改为从该路径定位仓库。
 * 路径规则：绝对路径原样，`~` 与 `~/…` 展开到家目录，其余相对会话 cwd。
 */
import { resolveToCwd } from "../tools/path-utils";
import { resolveCwd } from "./forge-diff";
import type { InternalUrl, ResolveContext } from "./types";

/** `git://` 要读的仓库所在目录：`repo` 查询参数指定的路径，缺省为会话选中的仓库。 */
export function resolveGitUrlCwd(url: InternalUrl, context: ResolveContext | undefined): string {
	const repo = url.searchParams.get("repo");
	if (!repo) return resolveCwd(context);
	// 显式目标：相对路径以会话 cwd 为基准，而不是会话当前选中的仓库根。
	return resolveToCwd(repo, resolveCwd(context, repo));
}
