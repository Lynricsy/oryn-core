import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	buildRpcSessionInfoUpdate,
	waitForCompactionAbortBeforeClear,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { resolveRpcSessionWorktree } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-worktree";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { userMessage } from "./helpers/agent-session-8";

const CLI_PATH = path.resolve(import.meta.dir, "../src/cli.ts");

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	}
	return result.stdout.toString().trim();
}

describe("waitForCompactionAbortBeforeClear", () => {
	test("returns immediately without aborting when session is not compacting", async () => {
		let aborted = 0;
		const settled = await waitForCompactionAbortBeforeClear({
			isCompacting: false,
			abortCompaction: () => {
				aborted++;
			},
		});
		expect(settled).toBe(true);
		expect(aborted).toBe(0);
	});

	test("aborts compaction and resolves true as soon as compaction settles", async () => {
		let compacting = true;
		let aborted = 0;
		const settled = await waitForCompactionAbortBeforeClear(
			{
				get isCompacting() {
					return compacting;
				},
				abortCompaction: () => {
					aborted++;
					setTimeout(() => {
						compacting = false;
					}, 20);
				},
			},
			2_000,
		);
		expect(settled).toBe(true);
		expect(aborted).toBe(1);
	});

	test("returns false after timeoutMs instead of spinning forever when compaction stays stuck", async () => {
		let aborted = 0;
		const started = performance.now();
		const settled = await waitForCompactionAbortBeforeClear(
			{
				isCompacting: true,
				abortCompaction: () => {
					aborted++;
				},
			},
			50,
		);
		const elapsedMs = performance.now() - started;
		expect(settled).toBe(false);
		expect(aborted).toBe(1);
		expect(elapsedMs).toBeLessThan(1_000);
	});
});

describe("buildRpcSessionInfoUpdate & resolveRpcSessionWorktree", () => {
	test("normalizes missing title to null and reports cwd, sessionFile, and null worktree outside a linked worktree", async () => {
		await using tmp = await TempDir.create("rpc-info-plain-");
		const dir = await fs.realpath(tmp.path());
		const manager = SessionManager.inMemory(dir);
		try {
			const frame = buildRpcSessionInfoUpdate({
				sessionName: undefined,
				sessionFile: undefined,
				sessionManager: manager,
			});
			expect(frame).toEqual({
				type: "session_info_update",
				title: null,
				sessionId: manager.getSessionId(),
				kind: undefined,
				cwd: dir,
				sessionFile: null,
				worktree: null,
			});
		} finally {
			await manager.close();
		}
	});

	test("includes linked git worktree metadata when session cwd is inside a linked worktree", async () => {
		await using tmp = await TempDir.create("rpc-info-wt-");
		const root = await fs.realpath(tmp.path());
		const repoDir = path.join(root, "repo");
		const worktreeDir = path.join(root, "wt-feature");
		await fs.mkdir(repoDir, { recursive: true });
		git(repoDir, "init", "-q", "-b", "main");
		await Bun.write(path.join(repoDir, "file.txt"), "hello\n");
		git(repoDir, "add", ".");
		git(repoDir, "commit", "-q", "-m", "init");

		const repository = vcs.requireGit(repoDir);
		await repository.createBranch("wt/info-test", "HEAD", false);
		await repository.worktreeAdd(worktreeDir, "wt/info-test", { detach: false, clone: false });
		const resolvedWorktree = await fs.realpath(worktreeDir);

		expect(resolveRpcSessionWorktree(repoDir)).toBeNull();
		expect(resolveRpcSessionWorktree(resolvedWorktree)).toEqual({
			path: resolvedWorktree,
			branch: "wt/info-test",
			baseCwd: repoDir,
		});

		const manager = SessionManager.create(resolvedWorktree, path.join(root, "sessions"));
		try {
			await manager.ensureOnDisk();
			const frame = buildRpcSessionInfoUpdate({
				sessionName: "Feature Work",
				sessionFile: manager.getSessionFile(),
				sessionManager: manager,
			});
			expect(frame).toEqual({
				type: "session_info_update",
				title: "Feature Work",
				sessionId: manager.getSessionId(),
				kind: undefined,
				cwd: resolvedWorktree,
				sessionFile: manager.getSessionFile()!,
				worktree: {
					path: resolvedWorktree,
					branch: "wt/info-test",
					baseCwd: repoDir,
				},
			});
		} finally {
			await manager.close();
		}
	});
});

interface LiveRpcHarness {
	send(frame: object): void;
	request(frame: { id: string; type: string; [key: string]: unknown }): Promise<{
		response: Record<string, unknown>;
		events: Record<string, unknown>[];
	}>;
	close(): Promise<void>;
}

async function startLiveRpc(
	cwd: string,
	agentDir: string,
	extraEnv: Record<string, string> = {},
): Promise<LiveRpcHarness> {
	const child = Bun.spawn([process.execPath, CLI_PATH, "--mode", "rpc", "--no-extensions", "--no-skills"], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			ANTHROPIC_API_KEY: "test-key",
			PI_CODING_AGENT_DIR: agentDir,
			PI_NO_TITLE: "1",
			...extraEnv,
		},
	});
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const readNext = async (): Promise<Record<string, unknown>> => {
		for (;;) {
			const { value, done } = await reader.next();
			if (done) {
				const stderr = await new Response(child.stderr).text();
				throw new Error(`RPC process exited early: ${stderr}`);
			}
			if (isRecord(value)) return value;
		}
	};
	// Drain until `ready`.
	for (;;) {
		const frame = await readNext();
		if (frame.type === "ready") break;
	}
	const send = (frame: object) => {
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		void child.stdin.flush();
	};
	return {
		send,
		async request(frame) {
			send(frame);
			const events: Record<string, unknown>[] = [];
			for (;;) {
				const next = await readNext();
				if (next.type === "response" && next.id === frame.id) {
					return { response: next, events };
				}
				events.push(next);
			}
		},
		async close() {
			child.stdin.end();
			await child.exited;
		},
	};
}

describe("RPC session_info_update relocation & lifecycle (live server)", () => {
	test("emits session_info_update with cwd, sessionFile, worktree, and normalized title on move_session, /move, /session delete, switch_session, and open_session", async () => {
		await using tmp = await TempDir.create("rpc-reloc-live-");
		const root = await fs.realpath(tmp.path());
		const agentDir = path.join(root, "agent");
		const dirA = path.join(root, "proj-a");
		const dirB = path.join(root, "proj-b");
		await Promise.all([
			fs.mkdir(agentDir, { recursive: true }),
			fs.mkdir(dirA, { recursive: true }),
			fs.mkdir(dirB, { recursive: true }),
		]);

		// Seed a same-cwd saved session in dirA to test switch_session.
		const savedSameCwd = SessionManager.create(dirA, SessionManager.getDefaultSessionDir(dirA, agentDir));
		savedSameCwd.appendMessage(userMessage("Saved same-cwd target session"));
		await savedSameCwd.setSessionName("Saved Target", "user");
		await savedSameCwd.ensureOnDisk();
		await savedSameCwd.flush();
		const savedSameFile = savedSameCwd.getSessionFile()!;
		const savedSameId = savedSameCwd.getSessionId();
		await savedSameCwd.close();

		// Seed a separate saved session in an alternate sessionDir (same cwd dirA) to test open_session.
		const altSessionDir = path.join(root, "alt-sessions");
		await fs.mkdir(altSessionDir, { recursive: true });
		const savedOther = SessionManager.create(dirA, altSessionDir);
		savedOther.appendMessage(userMessage("Saved alternate target session"));
		savedOther.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Answered" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await savedOther.setSessionName("Other Target", "user");
		await savedOther.ensureOnDisk();
		await savedOther.flush();
		const savedOtherFile = savedOther.getSessionFile()!;
		const savedOtherId = savedOther.getSessionId();
		await savedOther.close();

		const rpc = await startLiveRpc(dirA, agentDir);
		try {
			const initialState = (await rpc.request({ id: "state-0", type: "get_state" })).response.data as {
				sessionId: string;
				cwd: string;
				sessionFile?: string;
			};
			expect(await fs.realpath(initialState.cwd)).toBe(dirA);

			// 1. move_session RPC emits session_info_update with new cwd and sessionFile.
			const moveRpc = await rpc.request({ id: "move-1", type: "move_session", path: dirB });
			expect(moveRpc.response).toMatchObject({ success: true, data: { cwd: dirB } });
			const moveInfo = moveRpc.events.findLast(event => event.type === "session_info_update");
			expect(moveInfo).toMatchObject({
				type: "session_info_update",
				title: null,
				sessionId: initialState.sessionId,
				cwd: dirB,
				worktree: null,
			});
			expect(typeof moveInfo?.sessionFile).toBe("string");

			// 2. /move builtin emits session_info_update with normalized null title, new cwd, and new sessionFile.
			const slashMove = await rpc.request({ id: "move-2", type: "prompt", message: `/move ${dirA}` });
			expect(slashMove.response).toMatchObject({ success: true, data: { agentInvoked: false } });
			const slashMoveInfo = slashMove.events.findLast(event => event.type === "session_info_update");
			expect(slashMoveInfo).toMatchObject({
				type: "session_info_update",
				title: null,
				sessionId: initialState.sessionId,
				cwd: dirA,
				worktree: null,
			});
			expect(typeof slashMoveInfo?.sessionFile).toBe("string");

			// 3. /session delete emits session_info_update with the fresh session id, null title, cwd, and sessionFile.
			const slashDelete = await rpc.request({ id: "del-1", type: "prompt", message: "/session delete" });
			expect(slashDelete.response).toMatchObject({ success: true });
			const deleteInfo = slashDelete.events.findLast(event => event.type === "session_info_update");
			expect(deleteInfo).toMatchObject({
				type: "session_info_update",
				title: null,
				cwd: dirA,
				worktree: null,
			});
			expect(deleteInfo?.sessionId).not.toBe(initialState.sessionId);
			expect(typeof deleteInfo?.sessionFile).toBe("string");
			expect(deleteInfo?.sessionFile).not.toBe(slashMoveInfo?.sessionFile);

			// 4. switch_session emits session_info_update with target session metadata.
			const switched = await rpc.request({ id: "sw-1", type: "switch_session", sessionPath: savedSameFile });
			expect(switched.response).toMatchObject({ success: true, data: { cancelled: false } });
			const switchInfo = switched.events.findLast(event => event.type === "session_info_update");
			expect(switchInfo).toMatchObject({
				type: "session_info_update",
				title: "Saved Target",
				sessionId: savedSameId,
				cwd: dirA,
				sessionFile: savedSameFile,
				worktree: null,
			});

			// 5. open_session emits session_info_update with target session metadata.
			const opened = await rpc.request({
				id: "open-1",
				type: "open_session",
				sessionDir: altSessionDir,
			});
			expect(opened.response).toMatchObject({ success: true, data: { cancelled: false, resumed: true } });
			const openInfo = opened.events.findLast(event => event.type === "session_info_update");
			expect(openInfo).toMatchObject({
				type: "session_info_update",
				title: "Other Target",
				sessionId: savedOtherId,
				cwd: dirA,
				sessionFile: savedOtherFile,
				worktree: null,
			});
		} finally {
			await rpc.close();
		}
	}, 60_000);

	test("emits session_info_update with linked worktree metadata after /wt", async () => {
		await using tmp = await TempDir.create("rpc-wt-live-");
		const root = await fs.realpath(tmp.path());
		const agentDir = path.join(root, "agent");
		const repoDir = path.join(root, "repo");
		const wtRoot = path.join(root, "wt");
		const hooksDir = path.join(root, "hooks");
		await Promise.all([
			fs.mkdir(agentDir, { recursive: true }),
			fs.mkdir(repoDir, { recursive: true }),
			fs.mkdir(hooksDir, { recursive: true }),
		]);
		await Bun.write(path.join(agentDir, "config.yml"), 'ovnfs:\n  path: "/nonexistent/ovnfs"\n');
		git(repoDir, "init", "-q", "-b", "main");
		git(repoDir, "config", "core.hooksPath", hooksDir);
		await Bun.write(path.join(repoDir, "readme.txt"), "init\n");
		git(repoDir, "add", ".");
		git(repoDir, "commit", "-q", "-m", "init");

		const rpc = await startLiveRpc(repoDir, agentDir, { OMP_WORKTREE_DIR: wtRoot });
		try {
			const wtResult = await rpc.request({ id: "wt-1", type: "prompt", message: "/wt feature/rpc-wt" });
			expect(wtResult.response).toMatchObject({ success: true, data: { agentInvoked: false } });
			const wtInfo = wtResult.events.findLast(event => event.type === "session_info_update");
			if (!wtInfo) throw new Error("Expected session_info_update after /wt");
			expect(wtInfo.title).toBeNull();
			expect(typeof wtInfo.cwd).toBe("string");
			expect((wtInfo.cwd as string).startsWith(wtRoot)).toBe(true);
			expect(typeof wtInfo.sessionFile).toBe("string");
			expect(wtInfo.worktree).toBeDefined();
			const worktree = wtInfo.worktree as { path: string; branch: string; baseCwd: string };
			expect(worktree.path).toBe(wtInfo.cwd as string);
			expect(worktree.branch).toBe("feature/rpc-wt");
			expect(await fs.realpath(worktree.baseCwd)).toBe(repoDir);
		} finally {
			await rpc.close();
		}
	}, 60_000);
});
