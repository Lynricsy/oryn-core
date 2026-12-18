/**
 * Oryn：带 API key 的搜索 provider（Parallel、Exa）改用 `models.yml` 里该 provider 的 `baseUrl`。
 *
 * 上游把这两家的 REST 端点写死成官方地址。Oryn 只能把 provider 的 `baseUrl` 改写到出站代理
 * （`http://<代理>/llm/<provider>`），由代理把占位符 `oryn-ph-…` 换成真实 key；地址写死时请求绕过代理，
 * 全局助手的沙箱只拿得到占位符，key 无从注入。
 *
 * `baseUrl` 按官方源站理解：官方端点的路径与查询原样接在它后面。没有配置时仍用官方端点，与上游相同。
 * 匿名 MCP 不经这里：它不带 key，也就没有要由代理注入的凭据。
 */
import type { ModelRegistry } from "../../../config/model-registry";

/** provider 在 `models.yml` 里配置的 `baseUrl`（去掉末尾 `/`）；没有配置时为 `undefined`。 */
export function orynSearchBaseUrl(registry: ModelRegistry | undefined, provider: string): string | undefined {
	const base = registry?.getProviderBaseUrl(provider)?.trim();
	return base ? base.replace(/\/+$/, "") : undefined;
}

/** 把官方端点的路径与查询接到 `baseUrl` 上；`baseUrl` 为空时返回官方端点。 */
export function orynSearchEndpoint(officialUrl: string, baseUrl: string | undefined): string {
	if (!baseUrl) return officialUrl;
	const url = new URL(officialUrl);
	return `${baseUrl}${url.pathname}${url.search}`;
}
