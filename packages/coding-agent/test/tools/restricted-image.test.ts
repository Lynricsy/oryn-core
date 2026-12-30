import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "bun:test";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { restrictedImageTool } from "@oh-my-pi/pi-coding-agent/tools/restricted-image";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

describe("Oryn restricted image generation", () => {
	const assistantTools = ["read", "write", "web_search", "generate_image"];
	const spaceTools = ["todo", "generate_image", "web_search", "read"];

	async function startSpace(kit: LeanSessionKit) {
		const cwd = kit.dir.path();
		await Bun.write(
			kit.dir.join("config.yml"),
			"media:\n  enabled: true\ngenerate_image:\n  enabled: false\nread:\n  remoteOnly: true\nmodelRoles:\n  image: deepinfra/test-image\n",
		);
		const settings = await Settings.loadReadOnly({ cwd, agentDir: cwd });
		const session = await kit.start({ restrictToolNames: true, toolNames: spaceTools, settings });
		const tool = session.agent.state.tools.find(tool => tool.name === "generate_image");
		if (!tool) throw new Error("Missing Space image tool");
		return { session, tool };
	}

	it("allows the assistant to generate images without granting eval or bash", async () => {
		await using kit = new LeanSessionKit();
		const session = await kit.start({ restrictToolNames: true, toolNames: assistantTools });
		expect(session.getActiveToolNames().toSorted()).toEqual(assistantTools.toSorted());
		expect(session.getToolCommandEntries()).toEqual([]);
		const tool = session.agent.state.tools.find(tool => tool.name === "generate_image");
		if (!tool) throw new Error("Missing assistant image tool");
		expect(toolWireSchema(tool).properties).toHaveProperty("input");
	});

	it("keeps Space image generation text-only when read is limited to web pages", async () => {
		await using kit = new LeanSessionKit();
		const { session, tool } = await startSpace(kit);
		expect(session.getActiveToolNames().toSorted()).toEqual(spaceTools.toSorted());
		expect(session.getToolCommandEntries()).toEqual([]);
		const fields = toolWireSchema(tool).properties;
		expect(fields).toHaveProperty("subject");
		expect(fields).not.toHaveProperty("input");
		expect(fields).not.toHaveProperty("changes");
		expect(fields).not.toHaveProperty("output_path");
	});

	it("rejects forged Space arguments before loading references or contacting an image provider", async () => {
		await using kit = new LeanSessionKit();
		const { tool } = await startSpace(kit);
		for (const forbidden of [
			{ input: [{ path: "source.png" }] },
			{ input: [{ path: "https://example.invalid/ref.png" }] },
			{ input: [{ data: "YWJj", mime_type: "image/png" }] },
			{ images: [{ url: "https://example.invalid/ref.png" }] },
			{ output_path: kit.dir.join("outside.png") },
			{ call_id: "../untrusted" },
		]) {
			const args = validateAgentToolArguments(tool, {
				type: "toolCall",
				id: "generate",
				name: tool.name,
				arguments: { subject: "A garden", ...forbidden },
			});
			await expect(tool.execute("generate", args)).rejects.toThrow("text-only");
		}
	});

	it.each([
		{ lane: "ordinary session", restrictToolNames: false, toolNames: undefined, media: true },
		{ lane: "ordinary explicit list", restrictToolNames: false, toolNames: assistantTools, media: true },
		{ lane: "no tools", restrictToolNames: true, toolNames: [], media: true },
		{ lane: "todo only", restrictToolNames: true, toolNames: ["todo"], media: true },
		{ lane: "disabled media", restrictToolNames: true, toolNames: assistantTools, media: false },
	])("does not register generate_image for $lane", async ({ restrictToolNames, toolNames, media }) => {
		await using kit = new LeanSessionKit();
		const session = await kit.start({
			restrictToolNames,
			toolNames: toolNames?.slice(),
			settings: Settings.isolated({ "media.enabled": media }),
		});
		expect(session.getAllToolNames()).not.toContain("generate_image");
		expect(session.getToolCommandEntries().map(entry => entry.name)).not.toContain("generate_image");
	});

	it("does not fetch remote references through the local path field", async () => {
		await using kit = new LeanSessionKit();
		const params = { subject: "Edit", input: [{ path: "https://example.invalid/ref.png" }] };
		const ctx: MediaContext = {
			sessionManager: SessionManager.inMemory(kit.dir.path()),
			modelRegistry: kit.modelRegistry,
			model: undefined,
			fetch: async () => {
				throw new Error("Unexpected fetch");
			},
		};
		const tool = restrictedImageTool(true, Settings.isolated());
		await expect(tool.execute("edit", params, undefined, ctx)).rejects.toThrow("local input image");
	});

	function useImageModel(kit: LeanSessionKit) {
		const model = buildModel({
			provider: "deepinfra",
			id: "test-image",
			name: "Test Image",
			kind: "image",
			api: "openai-images",
			baseUrl: "https://deepinfra.example/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		});
		kit.modelRegistry.getAvailable = () => [model];
		return encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
	}

	it("returns the generated image inline and journals its usage in the Space session", async () => {
		await using kit = new LeanSessionKit("restricted-image-", { keys: ["deepinfra"] });
		const png = useImageModel(kit).toBase64();
		const { session, tool } = await startSpace(kit);
		using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((url, init) => {
				expect(String(url)).toBe("https://deepinfra.example/v1/images/generations");
				const body = JSON.parse(String(init?.body));
				expect(body.prompt).toBe("A garden. Watercolor.");
				expect(body).not.toHaveProperty("images");
				return Response.json({
					data: [{ b64_json: png, media_type: "image/png" }],
					usage: { input_tokens: 5, output_tokens: 100 },
				});
			}),
		);
		const result = await tool.execute("../untrusted", { subject: "A garden", style: "Watercolor" });
		const file: string = result.details.imagePaths[0];
		try {
			expect(file).toStartWith(`${os.tmpdir()}${path.sep}`);
			expect(result.content).toContainEqual({ type: "image", data: png, mimeType: "image/png" });
			expect(session.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
				{ purpose: "image-gen", model: "test-image", usage: { input: 5, output: 100 } },
			]);
		} finally {
			await fs.unlink(file);
			await fs.rmdir(path.dirname(file));
		}
	});

	it("edits a local reference and returns the saved image without accepting a caller's destination", async () => {
		await using kit = new LeanSessionKit("restricted-image-", { keys: ["deepinfra"] });
		const png = useImageModel(kit);
		await Bun.write(kit.dir.join("source.png"), png);
		const ctx: MediaContext = {
			sessionManager: SessionManager.inMemory(kit.dir.path()),
			modelRegistry: kit.modelRegistry,
			model: undefined,
			fetch: async (url, init) => {
				expect(String(url)).toBe("https://deepinfra.example/v1/images/edits");
				expect(JSON.parse(String(init?.body))).toMatchObject({
					prompt: "A garden.\n\nChanges:\n- Add roses",
					images: [{ image_url: `data:image/png;base64,${png.toBase64()}` }],
				});
				return Response.json({ data: [{ b64_json: png.toBase64(), media_type: "image/png" }] });
			},
		};
		const params = {
			subject: "A garden",
			changes: ["Add roses"],
			input: [{ path: "source.png" }],
			output_path: kit.dir.join("outside.png"),
		};
		const tool = restrictedImageTool(true, Settings.isolated({ modelRoles: { image: "deepinfra/test-image" } }));
		expect(tool.parameters.allows(params)).toBe(false);
		// SDK 直接调用不经过参数校验，也只能保存到 TMPDIR。
		const result = await tool.execute("../untrusted", params, undefined, ctx);
		const [file] = result.details.imagePaths;
		if (!file) throw new Error("Missing saved image");
		try {
			expect(file).toStartWith(`${os.tmpdir()}${path.sep}`);
			expect(await Bun.file(params.output_path).exists()).toBe(false);
			expect((await Bun.file(file).bytes()).toBase64()).toBe(png.toBase64());
			expect(result.content).toEqual([
				{ type: "text", text: expect.stringContaining(file) },
				{ type: "image", data: png.toBase64(), mimeType: "image/png" },
			]);
		} finally {
			await fs.unlink(file);
			await fs.rmdir(path.dirname(file));
		}
	});
});
