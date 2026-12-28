import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { BINARY_SNIFF_BYTES, isEnoent, isProbablyBinaryHeader } from "@oh-my-pi/pi-utils";
import { type GitStatusEntry, parseGitStatus } from "../../utils/git-status";
import type { RpcGitChanges, RpcGitDiff } from "./rpc-types";

const MAX_FILES = 1000;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const MAX_DIFF_CHARS = 200_000;

/**
 * Entries with both staged and unstaged changes (e.g. `MM`, `AD`) can cancel back to HEAD and need
 * a targeted `changedFiles` check against `base`. Single-sided entries (`M `, ` M`, `A `, `D `, ` D`),
 * untracked files (`??`), and renames cannot cancel back to HEAD.
 */
function isAmbiguousNetChange(entry: GitStatusEntry): boolean {
	return entry.oldPath === undefined && entry.index !== " " && entry.index !== "?" && entry.worktree !== " ";
}

export async function getRpcGitChanges(cwd: string): Promise<RpcGitChanges> {
	const repo = vcs.git(cwd);
	if (!repo) return { isRepo: false, root: null, base: null, files: [], truncated: false };
	const [base, status] = await Promise.all([
		repo.headSha().then(sha => sha ?? null),
		repo.statusPorcelain({ untracked: "all", nulTerminated: true }),
	]);
	const parsed = parseGitStatus(status);
	const ambiguous = base ? parsed.filter(isAmbiguousNetChange) : [];
	// Pass `{ base }` without `files`: `crates/vcs/src/git/diff.rs` wraps `options.files`
	// in `literal_pathspec`, so passing `:(literal)...` double-prefixes on reftable repos.
	const ambiguousNet = ambiguous.length > 0 ? new Set(await repo.changedFiles({ base: base! })) : null;
	const files = parsed
		.filter(entry => {
			if (entry.index === "?" || entry.oldPath !== undefined) return true;
			if (!base) return entry.worktree !== "D";
			return !isAmbiguousNetChange(entry) || (ambiguousNet !== null && ambiguousNet.has(entry.path));
		})
		.map(entry => ({
			path: entry.path,
			oldPath: entry.oldPath,
			status: `${entry.index}${entry.worktree}`,
		}));
	return {
		isRepo: true,
		root: repo.info().repoRoot,
		base,
		files: files.slice(0, MAX_FILES),
		truncated: files.length > MAX_FILES,
	};
}

/** Read one authorized changed path; never follow a symlink out of the checkout. */
export async function getRpcGitDiff(cwd: string, filePath: string): Promise<RpcGitDiff> {
	if (!filePath || filePath.includes("\0") || path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) {
		throw new Error("Invalid repository-relative path");
	}
	const repo = vcs.git(cwd);
	if (!repo) throw new Error("This file is no longer in the changed file list. Refresh to continue.");
	const root = repo.info().repoRoot;
	const literalPath = `:(literal)${filePath}`;
	const [base, scopedStatus] = await Promise.all([
		repo.headSha().then(sha => sha ?? null),
		repo.statusPorcelain({ untracked: "all", nulTerminated: true, pathspecs: [literalPath] }),
	]);
	let parsed = parseGitStatus(scopedStatus).find(candidate => candidate.path === filePath);
	// Pathspec-scoped `git status` reports a staged rename (`R  old -> new`) as `A  new` because
	// the deleted `old` path lies outside the pathspec. Re-query tracked-only index status (`untracked: "no"`,
	// which never walks untracked directories on disk) only when `index === "A"` so rename metadata survives.
	if (parsed && parsed.index === "A" && base !== null && parsed.oldPath === undefined) {
		const trackedStatus = await repo.statusPorcelain({ untracked: "no", nulTerminated: true });
		const trackedEntry = parseGitStatus(trackedStatus).find(candidate => candidate.path === filePath);
		if (trackedEntry) parsed = trackedEntry;
	}
	let isNetChange = false;
	if (parsed !== undefined) {
		if (parsed.index === "?" || parsed.oldPath !== undefined) {
			isNetChange = true;
		} else if (!base) {
			isNetChange = parsed.worktree !== "D";
		} else if (!isAmbiguousNetChange(parsed)) {
			isNetChange = true;
		} else {
			// Pass `{ base }` without `files` to avoid double `:(literal)` wrapping on reftable repos.
			const changed = await repo.changedFiles({ base });
			isNetChange = changed.includes(parsed.path);
		}
	}
	if (!isNetChange || !parsed) {
		throw new Error("This file is no longer in the changed file list. Refresh to continue.");
	}
	const entry = {
		path: parsed.path,
		oldPath: parsed.oldPath,
		status: `${parsed.index}${parsed.worktree}`,
	};
	const result: RpcGitDiff = { path: filePath, diff: "", kind: "text", truncated: false };
	const absolute = path.join(root, filePath);
	let exists = true;
	try {
		const stat = await fs.lstat(absolute);
		if (stat.isSymbolicLink()) return { ...result, kind: "symlink" };
		if (stat.isDirectory()) return { ...result, kind: "directory" };
		// Compare real paths on both sides: a checkout opened through a symlinked
		// path (macOS /tmp, /var, a linked projects folder) is still inside itself.
		const [resolved, realRoot] = await Promise.all([fs.realpath(absolute), fs.realpath(root)]);
		if (!resolved.startsWith(`${realRoot}${path.sep}`)) throw new Error("File resolves outside this checkout");
		if (stat.size > MAX_DIFF_BYTES) return { ...result, kind: "large", truncated: true };
	} catch (error) {
		if (!isEnoent(error)) throw error;
		exists = false;
	}
	const current = exists ? Bun.file(absolute) : null;
	if (current && isProbablyBinaryHeader(await current.slice(0, BINARY_SNIFF_BYTES).bytes()))
		return { ...result, kind: "binary" };
	const isNew = !base || entry.status === "??" || entry.status[0] === "A";
	if (!isNew && base) {
		const old = await repo.showBlob(`${base}:${entry.oldPath ?? filePath}`, MAX_DIFF_BYTES);
		if (old.truncated) return { ...result, kind: "large", truncated: true };
		if (isProbablyBinaryHeader(old.data.subarray(0, BINARY_SNIFF_BYTES))) return { ...result, kind: "binary" };
	}
	let diff: string;
	if (isNew) {
		const content = current ? await current.text() : "";
		const lines = content.split("\n");
		if (content.endsWith("\n")) lines.pop();
		diff = content ? `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join("\n")}` : "";
	} else {
		diff = await repo.diffText({
			base: base!,
			files: [filePath, ...(entry.oldPath ? [entry.oldPath] : [])].map(file => `:(literal)${file}`),
			context: 3,
			binary: false,
		});
	}
	// Current native base/worktree diffs omit content-identical renames. Preserve the status metadata.
	if (!diff && entry.oldPath) diff = `rename from ${entry.oldPath}\nrename to ${filePath}`;
	return { ...result, diff: diff.slice(0, MAX_DIFF_CHARS), truncated: diff.length > MAX_DIFF_CHARS };
}
