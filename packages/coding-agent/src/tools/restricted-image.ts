import { type } from "@oh-my-pi/omptype";
import type { Settings } from "../config/settings";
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

const generationFields = {
	subject: type("string").describe("main subject"),
	"action?": type("string").describe("what the subject is doing"),
	"scene?": type("string").describe("location or environment"),
	"composition?": type("string").describe("camera angle and framing"),
	"lighting?": type("string").describe("lighting setup"),
	"style?": type("string").describe("artistic style"),
	"text?": type("string").describe("text to render"),
	"aspect_ratio?": type.enumerated(...IMAGE_ASPECT_RATIOS),
	"image_size?": type.enumerated(...IMAGE_SIZES),
	"model?": type("string").describe("image model selector for this request"),
} as const;

// 通用参数修复会从封闭 schema 中删掉陌生字段，把编辑请求变成付费文生图。
// 保留原字段交给执行入口拒绝，不把参考图放进文生图工具的参数说明。
const textParameters = type({ ...generationFields, "+": "ignore" });
const textOnly = textParameters.onUndeclaredKey("reject");
const editParameters = type({
	...generationFields,
	subject: type("string").describe("main subject; describe each input image's role for edits"),
	"changes?": type("string[]").describe("edits to make"),
	"input?": reference.array().describe("input images"),
	"+": "reject",
});

/** 自定义工具桥不一定传递设置，使用注册会话的图片模型角色。 */
export function restrictedImageTool(allowRead: boolean, settings: Settings) {
	const parameters = allowRead ? editParameters : textParameters;
	return {
		name: "generate_image",
		label: "GenerateImage",
		strict: false,
		approval: "write",
		description: allowRead
			? "Generates or edits images with the configured image-model role and saves them under TMPDIR."
			: "Generates images from text only with the configured image-model role and returns them inline.",
		parameters,
		async execute(
			_toolCallId,
			params: typeof editParameters.infer,
			_onUpdate,
			ctx: MediaContext,
			signal?: AbortSignal,
		) {
			if (!allowRead && !textOnly.allows(params)) {
				throw new ToolError("Invalid text-only image request. Reference images and output paths are not allowed.");
			}
			const images = allowRead
				? params.input?.map(({ path, data, mime_type }) => {
						if (path && /^https?:\/\//i.test(path)) {
							throw new ToolError("Use a local input image path or base64 data.");
						}
						return { path, data, mime_type };
					})
				: undefined;
			return generateImageMedia(
				{
					subject: params.subject,
					action: params.action,
					scene: params.scene,
					composition: params.composition,
					lighting: params.lighting,
					style: params.style,
					text: params.text,
					changes: allowRead ? params.changes : undefined,
					aspect_ratio: params.aspect_ratio,
					image_size: params.image_size,
					model: params.model,
					images,
					call_id: crypto.randomUUID(),
				},
				{ ...ctx, settings },
				signal,
			);
		},
	} satisfies CustomTool<typeof parameters, ImageDetails>;
}
