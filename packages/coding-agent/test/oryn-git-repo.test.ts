import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], {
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
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
	}
	return proc.stdout.toString("utf8").trim();
}

async function initRepo(dir: string, subject: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	git(dir, "init", "-b", "main");
	await Bun.write(path.join(dir, "README.md"), `${subject}\n`);
	git(dir, "add", "README.md");
	git(dir, "commit", "-m", subject);
}

let tempDir: string;
let repoA: string;
let repoB: string;
let plainDir: string;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "oryn-git-repo-")));
	repoA = path.join(tempDir, "A");
	repoB = path.join(tempDir, "B");
	plainDir = path.join(tempDir, "plain");
	await initRepo(repoA, "Commit only in A");
	await initRepo(repoB, "Commit only in B");
	await fs.mkdir(plainDir, { recursive: true });
});

afterEach(async () => {
	InternalUrlRouter.resetForTests();
	await removeWithRetries(tempDir);
});

const resolve = (url: string) => InternalUrlRouter.instance().resolve(url, { cwd: repoA });

describe("git://…?repo=", () => {
	it("reads the repository named by an absolute path", async () => {
		const res = await resolve(`git://log?repo=${encodeURIComponent(repoB)}`);
		expect(res.content).toContain("Commit only in B");
		expect(res.content).not.toContain("Commit only in A");
	});

	it("resolves a relative path against the session cwd", async () => {
		const res = await resolve("git://log?repo=../B");
		expect(res.content).toContain("Commit only in B");
		expect(res.content).not.toContain("Commit only in A");
	});

	it("combines with other query parameters", async () => {
		await Bun.write(path.join(repoB, "second.txt"), "x\n");
		git(repoB, "add", "second.txt");
		git(repoB, "commit", "-m", "Second commit in B");
		const res = await resolve(`git://log?limit=1&repo=${encodeURIComponent(repoB)}`);
		expect(res.content).toContain("Second commit in B");
		expect(res.content).not.toContain("Commit only in B");
	});

	it("rejects a directory that is not inside a repository", async () => {
		await expect(resolve(`git://log?repo=${encodeURIComponent(plainDir)}`)).rejects.toThrow(
			"git:// requires a git repository",
		);
	});

	it("keeps reading the session repository without repo", async () => {
		const res = await resolve("git://log");
		expect(res.content).toContain("Commit only in A");
		expect(res.content).not.toContain("Commit only in B");
	});
});
