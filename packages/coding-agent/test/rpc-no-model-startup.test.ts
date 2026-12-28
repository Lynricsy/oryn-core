import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";
import { discoverAuthStorage } from "../src/sdk";

interface RpcFrame {
	id?: string;
	type: string;
	command?: string;
	success?: boolean;
	models?: Array<{
		provider?: unknown;
		id?: unknown;
	}>;
	data?: {
		refreshPending?: boolean;
		generation?: number;
		models?: Array<{
			provider?: unknown;
			id?: unknown;
		}>;
		providers?: Array<{
			id?: unknown;
			authenticated?: unknown;
			loginAvailable?: unknown;
			modelCount?: unknown;
			oauth?: unknown;
		}>;
	};
}

type RpcProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

const cliPath = path.join(import.meta.dir, "..", "src", "cli.ts");
const packageRoot = path.join(import.meta.dir, "..");

async function stopProcess(process: RpcProcess): Promise<void> {
	try {
		process.stdin.end();
		process.kill("SIGTERM");
	} catch {
		// The process already exited.
	}
	await process.exited;
}

async function readResponse(process: RpcProcess, id: string): Promise<RpcFrame | undefined> {
	const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();
	return readResponseFrom(lines, id);
}

async function readResponseFrom(lines: AsyncIterator<Uint8Array>, id: string): Promise<RpcFrame | undefined> {
	const decoder = new TextDecoder();
	while (true) {
		const next = await lines.next();
		if (next.done) return undefined;
		const frame = JSON.parse(decoder.decode(next.value)) as RpcFrame;
		if (frame.type === "response" && frame.id === id) return frame;
	}
}

async function readFrameTypeFrom(lines: AsyncIterator<Uint8Array>, type: string): Promise<RpcFrame | undefined> {
	const decoder = new TextDecoder();
	while (true) {
		const next = await lines.next();
		if (next.done) return undefined;
		const frame = JSON.parse(decoder.decode(next.value)) as RpcFrame;
		if (frame.type === type) return frame;
	}
}

describe("RPC startup without a configured model", () => {
	test.each(["rpc", "rpc-ui"] as const)(
		"%s serves configuration commands",
		async mode => {
			using agentDir = TempDir.createSync("@omp-rpc-no-model-");
			await Bun.write(
				path.join(agentDir.path(), "settings.json"),
				JSON.stringify({ enabledModels: ["__rpc_startup_without_model__"] }),
			);
			const process = Bun.spawn(["bun", cliPath, "--mode", mode], {
				cwd: packageRoot,
				env: {
					...Bun.env,
					PI_CODING_AGENT_DIR: agentDir.path(),
					PI_NO_PTY: "1",
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});

			try {
				process.stdin.write(`${JSON.stringify({ type: "get_providers", id: "providers" })}\n`);
				await process.stdin.flush();
				const response = await readResponse(process, "providers");
				expect(response).toMatchObject({
					id: "providers",
					type: "response",
					command: "get_providers",
					success: true,
				});
				const providers = response?.data?.providers;
				expect(Array.isArray(providers)).toBe(true);
				expect(providers?.length).toBeGreaterThan(0);
				expect(providers?.every(provider => typeof provider.loginAvailable === "boolean")).toBe(true);
				expect(providers?.every(provider => !("oauth" in provider))).toBe(true);
			} finally {
				await stopProcess(process);
			}
		},
		60_000,
	);
});

describe("RPC model catalog freshness", () => {
	test("pushes a catalog update when bounded discovery completes after the listing response", async () => {
		let modelListCalls = 0;
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/v1/models") return new Response("not found", { status: 404 });
				modelListCalls += 1;
				await Bun.sleep(7_000);
				return Response.json({ data: [{ id: "event-model" }] });
			},
		});
		using agentDir = TempDir.createSync("@omp-rpc-catalog-event-");
		const modelsPath = path.join(agentDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  event-provider:",
				"    api: openai-completions",
				`    baseUrl: http://127.0.0.1:${server.port}/v1`,
				"    auth: none",
				"    models:",
				"      - id: initial-model",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["event-provider/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				// Test processes never reach the network, and this one has to reach the local server.
				PI_TEST_RUNTIME: "0",
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			process.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "warm-list" })}\n`);
			await process.stdin.flush();
			await readResponseFrom(lines, "warm-list");
			await Bun.sleep(20);
			await Bun.write(
				modelsPath,
				[
					"providers:",
					"  event-provider:",
					"    api: openai-completions",
					`    baseUrl: http://127.0.0.1:${server.port}/v1`,
					"    auth: none",
					"    discovery:",
					"      type: openai-models-list",
					"      timeoutMs: 9000",
				].join("\n"),
			);
			process.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "slow-list" })}\n`);
			await process.stdin.flush();
			const response = await readResponseFrom(lines, "slow-list");
			expect(response?.data?.refreshPending).toBe(true);

			const update = await readFrameTypeFrom(lines, "model_catalog_update");
			expect(update?.data).toBeUndefined();
			expect(update?.models).toEqual([expect.objectContaining({ id: "event-model" })]);
			expect(modelListCalls).toBeGreaterThanOrEqual(1);
		} finally {
			await stopProcess(process);
			server.stop(true);
		}
	}, 60_000);

	test("reloads credentials committed by another sidecar process before projecting providers", async () => {
		using agentDir = TempDir.createSync("@omp-rpc-cross-process-auth-");
		await Bun.write(
			path.join(agentDir.path(), "models.yml"),
			[
				"providers:",
				"  shared-provider:",
				"    api: openai-completions",
				"    baseUrl: https://models.example.com/v1",
				"    models:",
				"      - id: shared-model",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["shared-provider/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			process.stdin.write(`${JSON.stringify({ type: "get_providers", id: "before-auth" })}\n`);
			await process.stdin.flush();
			const before = await readResponseFrom(lines, "before-auth");
			expect(before?.data?.providers?.find(provider => provider.id === "shared-provider")).toBeUndefined();

			const writer = await discoverAuthStorage(agentDir.path());
			try {
				await writer.credentials.set("shared-provider", {
					type: "api_key",
					key: "sk-shared-test",
					source: "login",
				});
			} finally {
				writer.close();
			}

			process.stdin.write(`${JSON.stringify({ type: "get_providers", id: "after-auth" })}\n`);
			await process.stdin.flush();
			const after = await readResponseFrom(lines, "after-auth");
			expect(after?.data?.providers?.find(provider => provider.id === "shared-provider")).toMatchObject({
				authenticated: true,
			});
		} finally {
			await stopProcess(process);
		}
	}, 60_000);

	test("model and provider inventories reload models.yml changes without restarting the sidecar", async () => {
		using agentDir = TempDir.createSync("@omp-rpc-model-refresh-");
		const modelsPath = path.join(agentDir.path(), "models.yml");
		const writeModels = (modelId: string) =>
			Bun.write(
				modelsPath,
				[
					"providers:",
					"  hot-provider:",
					"    api: openai-completions",
					"    baseUrl: https://models.example.com/v1",
					"    auth: none",
					"    models:",
					`      - id: ${modelId}`,
				].join("\n"),
			);
		await writeModels("model-a");
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["hot-provider/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			process.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "before" })}\n`);
			await process.stdin.flush();
			const before = await readResponseFrom(lines, "before");
			expect(before?.data?.models).toEqual([expect.objectContaining({ provider: "hot-provider", id: "model-a" })]);

			await Bun.sleep(20);
			await writeModels("model-b");
			process.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "after" })}\n`);
			await process.stdin.flush();
			const after = await readResponseFrom(lines, "after");
			expect(after?.data?.models).toEqual([expect.objectContaining({ provider: "hot-provider", id: "model-b" })]);

			await Bun.sleep(20);
			await Bun.write(modelsPath, "providers: {}\n");
			process.stdin.write(`${JSON.stringify({ type: "get_providers", id: "deleted" })}\n`);
			await process.stdin.flush();
			const deleted = await readResponseFrom(lines, "deleted");
			expect(deleted?.data?.providers?.some(provider => provider.id === "hot-provider")).toBe(false);
		} finally {
			await stopProcess(process);
		}
	}, 60_000);

	test("get_model_picker returns immediately without stalling on slow background discovery when models exist", async () => {
		const releaseDiscovery = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/v1/models") return new Response("not found", { status: 404 });
				await releaseDiscovery.promise;
				return Response.json({ data: [{ id: "slow-discovered-model" }] });
			},
		});
		using agentDir = TempDir.createSync("@omp-rpc-picker-nonblocking-");
		await Bun.write(
			path.join(agentDir.path(), "models.yml"),
			[
				"providers:",
				"  fast-static:",
				"    api: openai-completions",
				"    baseUrl: https://models.example.com/v1",
				"    auth: none",
				"    models:",
				"      - id: instant-model",
				"  slow-discovery:",
				"    api: openai-completions",
				`    baseUrl: http://127.0.0.1:${server.port}/v1`,
				"    auth: none",
				"    discovery:",
				"      type: openai-models-list",
				"      timeoutMs: 15000",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["fast-static/*", "slow-discovery/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				PI_TEST_RUNTIME: "0",
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			const startedAt = Date.now();
			process.stdin.write(`${JSON.stringify({ type: "get_model_picker", id: "instant-picker", query: "" })}\n`);
			await process.stdin.flush();
			const response = await readResponseFrom(lines, "instant-picker");
			const elapsedMs = Date.now() - startedAt;
			expect(response?.success).toBe(true);
			// Must return immediately using the already-available model rather than blocking on slow-discovery.
			expect(elapsedMs).toBeLessThan(3_000);

			// Releasing the slow discovery pushes a live catalog update frame.
			releaseDiscovery.resolve();
			const update = await readFrameTypeFrom(lines, "model_catalog_update");
			expect(update?.models).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "slow-discovered-model" })]),
			);
		} finally {
			releaseDiscovery.resolve();
			await stopProcess(process);
			server.stop(true);
		}
	}, 60_000);

	test("catalog reads run off the serial queue and set_model bounds discovery waits", async () => {
		const releaseDiscovery = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/v1/models") return new Response("not found", { status: 404 });
				await releaseDiscovery.promise;
				return Response.json({ data: [{ id: "slow-discovered-model" }] });
			},
		});
		using agentDir = TempDir.createSync("@omp-rpc-bg-catalog-");
		await Bun.write(
			path.join(agentDir.path(), "models.yml"),
			[
				"providers:",
				"  fast-static:",
				"    api: openai-completions",
				"    baseUrl: https://models.example.com/v1",
				"    auth: none",
				"    models:",
				"      - id: instant-model",
				"  slow-discovery:",
				"    api: openai-completions",
				`    baseUrl: http://127.0.0.1:${server.port}/v1`,
				"    auth: none",
				"    discovery:",
				"      type: openai-models-list",
				"      timeoutMs: 15000",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["fast-static/*", "slow-discovery/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				PI_TEST_RUNTIME: "0",
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			// Kick off a forced catalog refresh (which holds on slow-discovery up to the discovery wait bound)
			// and immediately issue get_state + set_model; neither may wait behind get_available_models.
			const startedAt = Date.now();
			process.stdin.write(
				`${JSON.stringify({ type: "get_available_models", id: "forced-models", forceRefresh: true })}\n`,
			);
			process.stdin.write(`${JSON.stringify({ type: "get_state", id: "concurrent-state" })}\n`);
			process.stdin.write(
				`${JSON.stringify({ type: "set_model", id: "known-model", provider: "fast-static", modelId: "instant-model" })}\n`,
			);
			await process.stdin.flush();

			const decoder = new TextDecoder();
			const seen = new Map<string, { success?: boolean; elapsedMs: number }>();
			while (!seen.has("concurrent-state") || !seen.has("known-model")) {
				const next = await lines.next();
				if (next.done) break;
				let frame: { type?: string; id?: string; success?: boolean };
				try {
					frame = JSON.parse(decoder.decode(next.value)) as { type?: string; id?: string; success?: boolean };
				} catch {
					continue;
				}
				if (frame.type === "response" && frame.id) {
					seen.set(frame.id, { success: frame.success, elapsedMs: Date.now() - startedAt });
				}
			}
			expect(seen.get("concurrent-state")?.success).toBe(true);
			expect(seen.get("known-model")?.success).toBe(true);
			expect(seen.get("concurrent-state")!.elapsedMs).toBeLessThan(3_000);
			expect(seen.get("known-model")!.elapsedMs).toBeLessThan(3_000);

			// An unknown model during slow discovery must still fail within the bounded wait, never 15s.
			const missStart = Date.now();
			process.stdin.write(
				`${JSON.stringify({ type: "set_model", id: "missing-model", provider: "slow-discovery", modelId: "does-not-exist" })}\n`,
			);
			await process.stdin.flush();
			const missResponse = await readResponseFrom(lines, "missing-model");
			const missElapsed = Date.now() - missStart;
			expect(missResponse?.success).toBe(false);
			expect(missElapsed).toBeLessThan(8_000);
		} finally {
			releaseDiscovery.resolve();
			await stopProcess(process);
			server.stop(true);
		}
	}, 60_000);

	test("unforced get_available_models and get_providers share in-flight refresh and return immediately when models exist", async () => {
		let discoveryHits = 0;
		const releaseDiscovery = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/v1/models") return new Response("not found", { status: 404 });
				discoveryHits++;
				await releaseDiscovery.promise;
				return Response.json({ data: [{ id: "shared-discovered-model" }] });
			},
		});
		using agentDir = TempDir.createSync("@omp-rpc-dedup-catalog-");
		await Bun.write(
			path.join(agentDir.path(), "models.yml"),
			[
				"providers:",
				"  fast-static:",
				"    api: openai-completions",
				"    baseUrl: https://models.example.com/v1",
				"    auth: none",
				"    models:",
				"      - id: instant-model",
				"  slow-discovery:",
				"    api: openai-completions",
				`    baseUrl: http://127.0.0.1:${server.port}/v1`,
				"    auth: none",
				"    discovery:",
				"      type: openai-models-list",
				"      timeoutMs: 15000",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["fast-static/*", "slow-discovery/*"] }),
		);
		const process = Bun.spawn(["bun", cliPath, "--mode", "rpc"], {
			cwd: packageRoot,
			env: {
				...Bun.env,
				PI_TEST_RUNTIME: "0",
				PI_CODING_AGENT_DIR: agentDir.path(),
				PI_NO_PTY: "1",
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const lines = readLines(process.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();

		try {
			// Wait for ready first so we measure command latency, not process spawn.
			await readFrameTypeFrom(lines, "ready");
			const startedAt = Date.now();
			process.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "fast-models" })}\n`);
			process.stdin.write(`${JSON.stringify({ type: "get_providers", id: "fast-providers" })}\n`);
			await process.stdin.flush();

			const decoder = new TextDecoder();
			const responses = new Map<string, RpcFrame>();
			while (!responses.has("fast-models") || !responses.has("fast-providers")) {
				const next = await lines.next();
				if (next.done) break;
				const frame = JSON.parse(decoder.decode(next.value)) as RpcFrame;
				if (frame.type === "response" && frame.id) responses.set(frame.id, frame);
			}
			const elapsedMs = Date.now() - startedAt;
			expect(responses.get("fast-models")?.success).toBe(true);
			expect(responses.get("fast-providers")?.success).toBe(true);
			// Must NOT stall for 4,000ms in awaitDiscoveryBounded when static models already exist!
			expect(elapsedMs).toBeLessThan(2_000);
			// A single refresh pass probes + fetches /v1/models (<= 2 hits total, never 2 separate passes = 4 hits).
			expect(discoveryHits).toBeLessThanOrEqual(2);

			releaseDiscovery.resolve();
			const update = await readFrameTypeFrom(lines, "model_catalog_update");
			expect(update?.models).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "shared-discovered-model" })]),
			);
		} finally {
			releaseDiscovery.resolve();
			await stopProcess(process);
			server.stop(true);
		}
	}, 60_000);

	test("rpc-ui defers startup-safe extensions past ready while preserving commands and session_start hooks", async () => {
		using agentDir = TempDir.createSync("@omp-rpc-ui-deferred-ext-");
		const extPath = path.join(agentDir.path(), "extensions", "deferred-probe.ts");
		await Bun.write(
			extPath,
			[
				"export default function (pi) {",
				'  pi.registerCommand("deferred-hello", {',
				'    description: "Deferred probe command",',
				"    handler: async (_args, ctx) => {",
				'      ctx.ui.notify("deferred-ran", "info");',
				"    },",
				"  });",
				'  pi.on("session_start", async (_event, ctx) => {',
				'    ctx.ui.setStatus("deferred-probe", "loaded");',
				"  });",
				"}",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir.path(), "settings.json"),
			JSON.stringify({ enabledModels: ["__rpc_startup_without_model__"] }),
		);

		// Launch 1 records the startup-safe verdict; Launch 2 exercises deferred post-`ready` extension loading.
		for (const pass of [1, 2] as const) {
			const child = Bun.spawn(["bun", cliPath, "--mode", "rpc-ui"], {
				cwd: packageRoot,
				env: {
					...Bun.env,
					PI_CODING_AGENT_DIR: agentDir.path(),
					PI_NO_PTY: "1",
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			const lines = readLines(child.stdout, AbortSignal.timeout(30_000))[Symbol.asyncIterator]();
			try {
				const decoder = new TextDecoder();
				let sawReady = false;
				let statusBeforeReady = false;
				let sawDeferredCommand = false;
				let sawSessionStartStatus = false;
				while (!sawReady || !sawDeferredCommand || !sawSessionStartStatus) {
					const next = await lines.next();
					if (next.done) break;
					const frame = JSON.parse(decoder.decode(next.value)) as {
						type?: string;
						id?: string;
						method?: string;
						statusKey?: string;
						statusText?: string;
						data?: { commands?: Array<{ name?: string }> };
					};
					if (frame.type === "ready") {
						sawReady = true;
						child.stdin.write(`${JSON.stringify({ type: "get_available_commands", id: `cmds-${pass}` })}\n`);
						await child.stdin.flush();
					}
					if (
						frame.type === "extension_ui_request" &&
						frame.method === "setStatus" &&
						frame.statusKey === "deferred-probe"
					) {
						expect(frame.statusText).toBe("loaded");
						sawSessionStartStatus = true;
						if (!sawReady) statusBeforeReady = true;
					}
					if (frame.type === "response" && frame.id === `cmds-${pass}`) {
						sawDeferredCommand = Boolean(frame.data?.commands?.some(cmd => cmd.name === "deferred-hello"));
					}
				}
				expect(sawReady).toBe(true);
				expect(sawDeferredCommand).toBe(true);
				expect(sawSessionStartStatus).toBe(true);
				// Pass 1 loads eagerly and records the startup-safe verdict; Pass 2 defers loading past `ready`!
				expect(statusBeforeReady).toBe(pass === 1);
			} finally {
				await stopProcess(child);
			}
		}
	}, 60_000);
});
