import { expect, test } from "bun:test";
import { fireworksNexusModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

/** 以给定 baseUrl 发现一次，返回实际请求的地址与得到的模型。 */
async function discover(baseUrl?: string) {
	const urls: string[] = [];
	const models = await fireworksNexusModelManagerOptions({
		apiKey: "fw",
		baseUrl,
		fetch: async input => {
			urls.push(input instanceof Request ? input.url : String(input));
			return Response.json({
				data: [{ id: "accounts/fireworks/models/glm-5p3", serverless_mode: "standard" }],
			});
		},
	}).fetchDynamicModels!();
	return { urls, models };
}

test("经出站代理时模型列表请求保留代理路径，模型仍发往代理", async () => {
	const proxy = "http://127.0.0.1:7801/llm/fireworks-nexus/inference/v1";
	const { urls, models } = await discover(proxy);
	expect(urls).toEqual(["http://127.0.0.1:7801/llm/fireworks-nexus/v1/serverless/models"]);
	expect(models?.map(m => [m.id, m.baseUrl])).toEqual([["glm-5.3", proxy]]);
});

test("直连官方地址时请求不变", async () => {
	const { urls } = await discover();
	expect(urls).toEqual(["https://api.fireworks.ai/v1/serverless/models"]);
});
