/**
 * Oryn 按思考块标记 Anthropic 进度更新（`thinking.display: "updates"`）：
 * 标记跟随请求实际发出的 display，而不是调用方的开关——不支持进度更新的模型回退为
 * `summarized`，它返回的推理摘要不能被界面当成进度更新显示。
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ModelSpec, ThinkingConfig } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { messageEnd, messageStart, thinkingBlock, toolUseBlock } from "./helpers/tai10-anthropic";
import { stubAnthropicCreate } from "./helpers/uai2";

const ADAPTIVE: ThinkingConfig = {
	mode: "anthropic-adaptive",
	efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
};

function claude(id: string) {
	const spec: ModelSpec<"anthropic-messages"> = {
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		thinking: ADAPTIVE,
	};
	return buildModel(spec);
}

async function streamWithUpdatesRequested(id: string) {
	const payloads = stubAnthropicCreate(() => [
		messageStart(),
		...thinkingBlock(0, ""),
		...thinkingBlock(1, "auth.py 里令牌一小时过期，接着看 session.py 有没有刷新。"),
		...toolUseBlock(2, "toolu_1", "read_file", '{"path":"session.py"}'),
		...messageEnd("tool_use"),
	]);
	const message = await streamAnthropic(
		claude(id),
		{ messages: [{ role: "user", content: "登录一小时后失败，查原因。", timestamp: 0 }] },
		{ apiKey: "sk-ant-test", thinkingEnabled: true, thinkingDisplay: "updates" },
	).result();
	const sent = payloads[0]?.thinking as { display?: string } | undefined;
	return { message, display: sent?.display };
}

describe("Anthropic progress-update blocks", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("flags every thinking block of a response requested with updates display", async () => {
		const { message, display } = await streamWithUpdatesRequested("claude-opus-5-5");

		expect(display).toBe("updates");
		const [reasoning, update] = message.content;
		expect(reasoning).toMatchObject({ type: "thinking", thinking: "", progressUpdate: true });
		expect(update).toMatchObject({
			type: "thinking",
			thinking: "auth.py 里令牌一小时过期，接着看 session.py 有没有刷新。",
			progressUpdate: true,
		});
	});

	it("leaves blocks unflagged when the model falls back to summarized display", async () => {
		const { message, display } = await streamWithUpdatesRequested("claude-opus-4-7");

		expect(display).toBe("summarized");
		for (const block of message.content) {
			if (block.type === "thinking") expect(block).not.toHaveProperty("progressUpdate");
		}
	});
});
