import { type } from "@oh-my-pi/omptype";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MediaContext } from "./media-context";
import { generateImageMedia, IMAGE_ASPECT_RATIOS, IMAGE_SIZES, type ImageDetails } from "./media-image";
import { ToolError } from "./tool-errors";

const reference = type({
	"path?": type("string").describe("local input image path"),
	"data?": type("string").describe("base64 image data"),
	"mime_type?": type("string").describe("mime type"),
	"+": "reject",
});

const parameters = type({
	subject: type("string").describe("main subject; describe each input image's role for edits"),
	"action?": type("string").describe("what the subject is doing"),
	"scene?": type("string").describe("location or environment"),
	"composition?": type("string").describe("camera angle and framing"),
	"lighting?": type("string").describe("lighting setup"),
	"style?": type("string").describe("artistic style"),
	"text?": type("string").describe("text to render"),
	"changes?": type("string[]").describe("edits to make"),
	"aspect_ratio?": type.enumerated(...IMAGE_ASPECT_RATIOS),
	"image_size?": type.enumerated(...IMAGE_SIZES),
	"input?": reference.array().describe("input images"),
	"model?": type("string").describe("image model selector for this request"),
	"+": "reject",
});

/** 只供显式白名单使用：Oryn 全局助手不能运行 eval。 */
export const restrictedImageTool = {
	name: "generate_image",
	label: "GenerateImage",
	strict: false,
	approval: "write",
	description: "Generates or edits images with the configured image-model role and saves them under TMPDIR.",
	parameters,
	async execute(_toolCallId, params, _onUpdate, ctx: MediaContext, signal?: AbortSignal) {
		// 不透传 output_path 等任意媒体选项，也不接受远程参考图。
		const images = params.input?.map(({ path, data, mime_type }) => {
			if (path && /^https?:\/\//i.test(path)) throw new ToolError("Use a local input image path or base64 data.");
			return { path, data, mime_type };
		});
		return generateImageMedia(
			{
				subject: params.subject,
				action: params.action,
				scene: params.scene,
				composition: params.composition,
				lighting: params.lighting,
				style: params.style,
				text: params.text,
				changes: params.changes,
				aspect_ratio: params.aspect_ratio,
				image_size: params.image_size,
				model: params.model,
				images,
				call_id: crypto.randomUUID(),
			},
			ctx,
			signal,
		);
	},
} satisfies CustomTool<typeof parameters, ImageDetails>;
