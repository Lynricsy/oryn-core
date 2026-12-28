import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $ } from "bun";
import { getRpcGitChanges, getRpcGitDiff } from "../src/modes/rpc/rpc-git-diff";

test("repository diff reports final contents, renames, binary, deletion and untracked files in the active checkout", async () => {
	const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-diff-"));
	const root = await fs.realpath(temporary);
	try {
		expect((await getRpcGitChanges(root)).isRepo).toBe(false);
		await $`git init -b main`.cwd(root).quiet();
		await Bun.write(path.join(root, "new.txt"), "new\n");
		expect((await getRpcGitDiff(root, "new.txt")).diff).toContain("+new");
		for (const name of ["a.txt", "delete.txt", "rename.txt"]) await Bun.write(path.join(root, name), "original\n");
		await $`git add .`.cwd(root).quiet();
		await $`git -c user.name=Test -c user.email=test@example.test commit -m initial`.cwd(root).quiet();
		await Bun.write(path.join(root, "a.txt"), "staged\n");
		await $`git add a.txt`.cwd(root).quiet();
		await Bun.write(path.join(root, "a.txt"), "original\n");
		expect((await getRpcGitChanges(root)).files.map(file => file.path)).not.toContain("a.txt");
		await expect(getRpcGitDiff(root, "a.txt")).rejects.toThrow("no longer");
		await Bun.write(path.join(root, "a.txt"), "final\n");
		await fs.rm(path.join(root, "delete.txt"));
		await $`git mv rename.txt renamed.txt`.cwd(root).quiet();
		await Bun.write(path.join(root, "image.bin"), new Uint8Array([0, 255, 1]));
		await Bun.write(path.join(root, "space name.txt"), "untracked\n");
		const changes = await getRpcGitChanges(root);
		expect(changes.files.map(file => file.path).sort()).toEqual([
			"a.txt",
			"delete.txt",
			"image.bin",
			"renamed.txt",
			"space name.txt",
		]);
		expect(changes.files.find(file => file.path === "renamed.txt")?.oldPath).toBe("rename.txt");
		const diff = await getRpcGitDiff(root, "a.txt");
		expect(diff.diff).toContain("-original");
		expect(diff.diff).toContain("+final");
		expect(diff.diff).not.toContain("staged");
		expect((await getRpcGitDiff(root, "delete.txt")).diff).toContain("-original");
		expect((await getRpcGitDiff(root, "image.bin")).kind).toBe("binary");
		expect((await getRpcGitDiff(root, "space name.txt")).diff).toContain("+untracked");
		expect((await getRpcGitDiff(root, "renamed.txt")).diff).toContain("rename");
		await fs.symlink(os.tmpdir(), path.join(root, "outside"));
		expect((await getRpcGitDiff(root, "outside")).kind).toBe("symlink");
		await expect(getRpcGitDiff(root, "../outside")).rejects.toThrow("Invalid");
		await expect(getRpcGitDiff(root, "new.txt")).rejects.toThrow("no longer");
		const worktree = path.join(root, "linked");
		await $`git worktree add -b linked ${worktree}`.cwd(root).quiet();
		await Bun.write(path.join(worktree, "a.txt"), "linked-only\n");
		expect((await getRpcGitDiff(worktree, "a.txt")).diff).toContain("+linked-only");
		expect((await getRpcGitChanges(worktree)).root).toBe(worktree);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("repository diff reads files in a checkout opened through a symlinked path", async () => {
	const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-diff-link-"));
	const real = path.join(await fs.realpath(temporary), "real");
	const linked = path.join(await fs.realpath(temporary), "linked");
	try {
		await fs.mkdir(real);
		await fs.symlink(real, linked);
		await $`git init -b main`.cwd(real).quiet();
		await Bun.write(path.join(real, "a.txt"), "original\n");
		await $`git add .`.cwd(real).quiet();
		await $`git -c user.name=Test -c user.email=test@example.test commit -m initial`.cwd(real).quiet();
		await Bun.write(path.join(real, "a.txt"), "final\n");
		const diff = await getRpcGitDiff(linked, "a.txt");
		expect(diff.diff).toContain("-original");
		expect(diff.diff).toContain("+final");
	} finally {
		await fs.rm(temporary, { recursive: true, force: true });
	}
});

test("skips repo.changedFiles for unambiguous single-sided changes and avoids double literal pathspecs on ambiguous entries", async () => {
	const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-diff-fast-"));
	const root = await fs.realpath(temporary);
	try {
		await $`git init -b main`.cwd(root).quiet();
		await Bun.write(path.join(root, "a.txt"), "one\n");
		await Bun.write(path.join(root, "b.txt"), "two\n");
		await $`git add .`.cwd(root).quiet();
		await $`git -c user.name=Test -c user.email=test@example.test commit -m initial`.cwd(root).quiet();

		// Unambiguous unstaged edit (` M`) + untracked file (`??`): changedFiles must not be called.
		await Bun.write(path.join(root, "a.txt"), "one-edited\n");
		await Bun.write(path.join(root, "untracked.txt"), "hi\n");
		const repo = vcs.git(root);
		if (!repo) throw new Error("Expected git repo");
		const gitSpy = spyOn(vcs, "git").mockReturnValue(repo);
		const changedSpy = spyOn(repo, "changedFiles");
		try {
			const changes = await getRpcGitChanges(root);
			expect(changes.files.map(file => file.path).sort()).toEqual(["a.txt", "untracked.txt"]);
			expect(changedSpy).toHaveBeenCalledTimes(0);

			const diff = await getRpcGitDiff(root, "a.txt");
			expect(diff.diff).toContain("+one-edited");
			expect(changedSpy).toHaveBeenCalledTimes(0);

			// Ambiguous entry (`MM` on b.txt that cancels back to HEAD): changedFiles runs with `{ base }` only (no `files` pathspec).
			await Bun.write(path.join(root, "b.txt"), "two-staged\n");
			await $`git add b.txt`.cwd(root).quiet();
			await Bun.write(path.join(root, "b.txt"), "two\n");
			const afterAmbiguous = await getRpcGitChanges(root);
			expect(afterAmbiguous.files.map(file => file.path).sort()).toEqual(["a.txt", "untracked.txt"]);
			expect(afterAmbiguous.base).toBeString();
			expect(changedSpy).toHaveBeenCalledTimes(1);
			expect(changedSpy.mock.calls[0]?.[0]).toEqual({ base: afterAmbiguous.base ?? undefined });

			// getRpcGitDiff on cancelled-out ambiguous entry also queries changedFiles({ base }) without `files`.
			await expect(getRpcGitDiff(root, "b.txt")).rejects.toThrow("no longer");
			expect(changedSpy).toHaveBeenCalledTimes(2);
			expect(changedSpy.mock.calls[1]?.[0]).toEqual({ base: afterAmbiguous.base ?? undefined });

			// Ambiguous entry (`MM`) with real net change is reported and diffed cleanly.
			await Bun.write(path.join(root, "b.txt"), "two-final\n");
			const withNetChange = await getRpcGitChanges(root);
			expect(withNetChange.files.map(file => file.path).sort()).toEqual(["a.txt", "b.txt", "untracked.txt"]);
			const netDiff = await getRpcGitDiff(root, "b.txt");
			expect(netDiff.diff).toContain("+two-final");
		} finally {
			changedSpy.mockRestore();
			gitSpy.mockRestore();
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
