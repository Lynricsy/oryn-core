import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function git(cwd: string, ...args: string[]): void {
	const proc = Bun.spawnSync(["git", "-c", "protocol.file.allow=always", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test Author",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test Author",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
}

const lines = (...rows: string[]) => [...rows, ""].join("\n");
const conflict = (name: string) =>
	lines(`<<<<<<< HEAD`, `${name}-ours`, "=======", `${name}-theirs`, `>>>>>>> ${name}`, "tail");
const twoConflicts = lines(
	"<<<<<<< HEAD",
	"a-ours",
	"=======",
	"a-theirs",
	">>>>>>> A",
	"middle",
	"<<<<<<< HEAD",
	"b-ours",
	"=======",
	"b-theirs",
	">>>>>>> B",
);

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(part => part.text ?? "").join("\n");
}

let tempDir: string;
let repoA: string;
let repoB: string;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "oryn-conflict-scope-")));
	repoA = path.join(tempDir, "A");
	repoB = path.join(tempDir, "B");
	for (const dir of [repoA, repoB]) {
		await fs.mkdir(dir, { recursive: true });
		git(dir, "init", "-b", "main");
		await Bun.write(path.join(dir, "README.md"), "readme\n");
		git(dir, "add", "README.md");
		git(dir, "commit", "-m", "init");
	}
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

async function setup() {
	const session = {
		cwd: repoA,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	} as unknown as ToolSession;
	const [readTool, writeTool] = await createTools(session, ["read", "write"]);
	if (readTool?.name !== "read" || writeTool?.name !== "write") throw new Error("Missing read/write tools");
	return {
		read: async (target: string) => getText(await readTool.execute("read", { path: target })),
		write: async (target: string, content: string) =>
			getText(await writeTool.execute("write", { path: target, content })),
	};
}

describe("conflict://* across repositories", () => {
	it("rejects one content for blocks in two repositories and leaves both files untouched", async () => {
		const fileA = path.join(repoA, "a.ts");
		const fileB = path.join(repoB, "b.ts");
		await Bun.write(fileA, conflict("a"));
		await Bun.write(fileB, conflict("b"));
		const { read, write } = await setup();
		await read(fileA);
		await read(fileB);

		const error = await write("conflict://*", "@ours").then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("rewrite conflicts in 2 repositories");
		expect(message).toContain(`${repoA}: #1`);
		expect(message).toContain(`${repoB}: #2`);
		expect(await fs.readFile(fileA, "utf8")).toBe(conflict("a"));
		expect(await fs.readFile(fileB, "utf8")).toBe(conflict("b"));
	});

	it("applies per-id directives across repositories", async () => {
		const fileA = path.join(repoA, "a.ts");
		const fileB = path.join(repoB, "b.ts");
		await Bun.write(fileA, conflict("a"));
		await Bun.write(fileB, conflict("b"));
		const { read, write } = await setup();
		await read(fileA);
		await read(fileB);

		await write("conflict://*", "1: @ours\n2: @theirs\n");
		expect(await fs.readFile(fileA, "utf8")).toBe(lines("a-ours", "tail"));
		expect(await fs.readFile(fileB, "utf8")).toBe(lines("b-theirs", "tail"));
	});

	it("resolves every block of a single repository with one content", async () => {
		const fileA = path.join(repoA, "a.ts");
		await Bun.write(fileA, twoConflicts);
		const { read, write } = await setup();
		await read(fileA);

		await write("conflict://*", "@ours");
		expect(await fs.readFile(fileA, "utf8")).toBe(lines("a-ours", "middle", "b-ours"));
	});

	it("treats a submodule as a separate repository", async () => {
		git(repoA, "submodule", "add", repoB, "sub");
		git(repoA, "commit", "-m", "add submodule");
		const fileA = path.join(repoA, "a.ts");
		const fileSub = path.join(repoA, "sub", "s.ts");
		await Bun.write(fileA, conflict("a"));
		await Bun.write(fileSub, conflict("s"));
		const { read, write } = await setup();
		await read(fileA);
		await read(fileSub);

		const error = await write("conflict://*", "@ours").then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain(`${repoA}: #1`);
		expect(message).toContain(`${path.join(repoA, "sub")}: #2`);
		expect(await fs.readFile(fileA, "utf8")).toBe(conflict("a"));
		expect(await fs.readFile(fileSub, "utf8")).toBe(conflict("s"));
	});
});
