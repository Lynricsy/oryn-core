import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { restrictedImageTool } from "@oh-my-pi/pi-coding-agent/tools/restricted-image";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

describe("Oryn restricted image generation", () => {
	const assistantTools = ["read", "write", "web_search", "generate_image"];

	it("allows the assistant to generate images without granting eval or bash", async () => {
		await using kit = new LeanSessionKit();
		const session = await kit.start({ restrictToolNames: true, toolNames: assistantTools });
		expect(session.getActiveToolNames().toSorted()).toEqual(assistantTools.toSorted());
		expect(session.getToolCommandEntries()).toEqual([]);
	});

	it.each([
		{ lane: "ordinary session", restrictToolNames: false, toolNames: undefined, media: true },
		{ lane: "ordinary explicit list", restrictToolNames: false, toolNames: assistantTools, media: true },
		{ lane: "no tools", restrictToolNames: true, toolNames: [], media: true },
		{ lane: "Space coordinator", restrictToolNames: true, toolNames: ["todo"], media: true },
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
			settings: Settings.isolated(),
			fetch: async () => {
				throw new Error("Unexpected fetch");
			},
		};
		await expect(restrictedImageTool.execute("edit", params, undefined, ctx)).rejects.toThrow("local input image");
	});

	it("edits a local reference and returns the saved image without accepting a caller's destination", async () => {
		await using kit = new LeanSessionKit("restricted-image-", { keys: ["deepinfra"] });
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
		const png = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
		await Bun.write(kit.dir.join("source.png"), png);
		const ctx: MediaContext = {
			sessionManager: SessionManager.inMemory(kit.dir.path()),
			modelRegistry: kit.modelRegistry,
			model: undefined,
			settings: Settings.isolated({ modelRoles: { image: "deepinfra/test-image" } }),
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
		expect(restrictedImageTool.parameters.allows(params)).toBe(false);
		// SDK 直接调用不经过参数校验，也只能保存到 TMPDIR。
		const result = await restrictedImageTool.execute("../untrusted", params, undefined, ctx);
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
