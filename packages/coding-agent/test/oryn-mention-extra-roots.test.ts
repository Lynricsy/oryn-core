import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { type MentionItem, UnifiedMentionEngine } from "../src/autocomplete/mentions";

let tempDir: string;
let repoA: string;
let repoB: string;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "oryn-mention-roots-")));
	repoA = path.join(tempDir, "A");
	repoB = path.join(tempDir, "B");
	await fs.mkdir(path.join(repoA, "bx"), { recursive: true });
	await fs.mkdir(path.join(repoB, "src"), { recursive: true });
	await Bun.write(path.join(repoA, "bx", "only-in-a.ts"), "export {};\n");
	await Bun.write(path.join(repoB, "src", "only-in-b.ts"), "export {};\n");
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

async function fileItems(token: string, additionalRoots?: () => readonly string[]): Promise<MentionItem[]> {
	const engine = new UnifiedMentionEngine({ getBasePath: () => repoA, additionalRoots });
	const snapshot = await engine.queryAsync([token], 0, token.length, AbortSignal.timeout(10_000));
	return (snapshot?.items ?? []).filter(item => item.category === "files");
}

describe("@ file mentions over additional workspace roots", () => {
	it("finds files in an additional root, inserted relative to cwd", async () => {
		const items = await fileItems("@only-in-b", () => [repoB]);
		const hit = items.find(item => item.label === "B/src/only-in-b.ts");
		expect(hit).toBeDefined();
		expect(hit!.insertText).toBe("@../B/src/only-in-b.ts");
	});

	it("searches only the named root when the query starts with its directory name", async () => {
		const items = await fileItems("@B/only", () => [repoB]);
		expect(items.length).toBeGreaterThan(0);
		for (const item of items) expect(item.insertText.startsWith("@../B/")).toBe(true);
		expect(items.some(item => item.label === "B/src/only-in-b.ts")).toBe(true);
	});

	it("does not search outside cwd without additional roots", async () => {
		const items = await fileItems("@only-in-b");
		expect(items.some(item => item.insertText.includes("only-in-b"))).toBe(false);
	});
});
