import { describe, expect, it } from "bun:test";
import { UnifiedMentionEngine } from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/engine";
import {
	MATCH_TIER,
	type MentionCategoryId,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
} from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/types";
import { orynMentionLock } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-mention-lock";

/** 每个类别都对任何查询给出一条强匹配候选，记录收到的查询。 */
function source(id: MentionCategoryId, seen: MentionQuery[]): MentionSource {
	return {
		id,
		label: id,
		querySync(query) {
			seen.push(query);
			const item = {
				value: `${id}-app`,
				label: `${id}-app`,
				category: id,
				tier: MATCH_TIER.Strong,
				insertText: `@${id}-app`,
				pickerItem: { id: `${id}-app`, label: `${id}-app` },
			} as unknown as MentionItem;
			return { category: id, items: [item], bestTier: MATCH_TIER.Strong, total: 1, available: true };
		},
	};
}

async function candidates(token: string, lock?: unknown): Promise<MentionCategoryId[]> {
	const seen: MentionQuery[] = [];
	const engine = new UnifiedMentionEngine({
		getBasePath: () => "/",
		getCurrentSessionId: () => undefined,
		sources: [source("files", seen), source("models", seen), source("chat", seen)],
	} as unknown as ConstructorParameters<typeof UnifiedMentionEngine>[0]);
	const snapshot = await engine.queryAsync(
		[token],
		0,
		token.length,
		undefined,
		undefined,
		orynMentionLock(token, lock),
	);
	return [...new Set(snapshot?.items.map(item => item.category) ?? [])];
}

describe("get_mention_candidates lock", () => {
	it("keeps upstream behavior without lock: bare @ locks files, a query mixes categories", async () => {
		expect(orynMentionLock("@", undefined)).toBe("files");
		expect(orynMentionLock("@app", undefined)).toBeUndefined();
		expect((await candidates("@app")).sort()).toEqual(["chat", "files", "models"]);
	});

	it("restricts a typed query to the locked category", async () => {
		expect(await candidates("@app", "files")).toEqual(["files"]);
		expect(await candidates("@app", "models")).toEqual(["models"]);
		expect(await candidates("@", "chat")).toEqual(["chat"]);
	});

	it.each([["git"], ["FILES"], [""], [1], [null], ["__proto__"]])("rejects lock %p", lock => {
		expect(() => orynMentionLock("@app", lock)).toThrow("lock must be one of");
	});
});
