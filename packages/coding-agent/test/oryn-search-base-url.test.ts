import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ExaProvider, resetExaSearchThrottleForTest } from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import { ParallelProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/parallel";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// Oryn 把 provider 的 baseUrl 改写到出站代理，key 是占位符：搜索请求必须发往配置的 baseUrl，
// 并带着 models.yml 里的 apiKey，代理才能把真实 key 注入。
const proxy = "http://127.0.0.1:7811/llm";
const savedEnv = { PARALLEL_API_KEY: process.env.PARALLEL_API_KEY, EXA_API_KEY: process.env.EXA_API_KEY };

let tempDir: string;
let authStorage: AuthStorage;

beforeEach(async () => {
	delete process.env.PARALLEL_API_KEY;
	delete process.env.EXA_API_KEY;
	tempDir = path.join(os.tmpdir(), `oryn-search-base-url-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
	authStorage = await AuthStorage.create(":memory:");
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "exa.searchDelayMs": 0 } });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetExaSearchThrottleForTest();
	resetSettingsForTest();
	authStorage.close();
	removeSyncWithRetries(tempDir);
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function registryWith(providers: Record<string, unknown>): ModelRegistry {
	const modelsPath = path.join(tempDir, "models.json");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
	return new ModelRegistry(authStorage, modelsPath, {
		fetch: () => Promise.reject(new Error("network disabled in oryn search base url test")),
	});
}

function capture(body: object) {
	const fetch = vi.fn<FetchImpl>(async () => Response.json(body));
	return {
		fetch,
		request() {
			const [url, init] = fetch.mock.calls[0]!;
			return { url: String(url), key: new Headers(init?.headers).get("x-api-key") };
		},
	};
}

async function search(provider: ParallelProvider | ExaProvider, modelRegistry: ModelRegistry, fetch: FetchImpl) {
	const model = modelRegistry.find("web", provider.id);
	if (!model) throw new Error(`Expected bundled web/${provider.id} model`);
	return provider.search({ query: "query", systemPrompt: "", authStorage, model, modelRegistry, fetch });
}

describe("search providers honor the configured provider baseUrl", () => {
	const cases = [
		{
			name: "Parallel",
			provider: () => new ParallelProvider(),
			key: "parallel",
			reply: { search_id: "s", results: [] },
			official: "https://api.parallel.ai/v1/search",
			proxied: `${proxy}/parallel/v1/search`,
		},
		{
			name: "Exa",
			provider: () => new ExaProvider(),
			key: "exa",
			reply: { requestId: "r", results: [] },
			official: "https://api.exa.ai/search",
			proxied: `${proxy}/exa/search`,
		},
	];

	it.each(cases)("$name posts to the configured baseUrl with the models.yml key", async c => {
		const registry = registryWith({ [c.key]: { baseUrl: `${proxy}/${c.key}/`, apiKey: "oryn-ph-sec1" } });
		const f = capture(c.reply);
		await search(c.provider(), registry, f.fetch);
		expect(f.request()).toEqual({ url: c.proxied, key: "oryn-ph-sec1" });
	});

	it.each(cases)("$name keeps the official endpoint without a configured baseUrl", async c => {
		const registry = registryWith({ [c.key]: { apiKey: "literal-key" } });
		const f = capture(c.reply);
		await search(c.provider(), registry, f.fetch);
		expect(f.request()).toEqual({ url: c.official, key: "literal-key" });
	});
});
