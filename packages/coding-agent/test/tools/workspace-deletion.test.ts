import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	deletionTargets,
	inspectWorkspaceRepos,
	probeComputerRepos,
	workspaceDeletion,
} from "@oh-my-pi/pi-coding-agent/tools/workspace-deletion";

const home = "/home/user";
const cwd = `${home}/workspace/repo`;
const scope = { home, cwd, root: cwd };

describe("整目录删除审批", () => {
	for (const [command, target] of [
		["rm -rf ~/workspace", "workspace"],
		["rm -rf ~/workspace/repo", "workspace/repo"],
		["rm -rf /home/user/workspace/repo/", "workspace/repo"],
		['rm -rf "$HOME/workspace"', "workspace"],
		["cd ~/workspace && rm -rf *", "workspace"],
		["cd ~/workspace && rm -rf repo", "workspace/repo"],
		["cd .. && rm -rf repo", "workspace/repo"],
		["rm -rf .", "workspace/repo"],
		["rm -rf ../repo", "workspace/repo"],
		["rm -r -f ~/workspace/linked/oryn-core", "workspace/linked/oryn-core"],
		["rm -R -- ~/workspace/linked/*", "workspace/linked"],
		['sudo -u user rm --recursive "$PWD"/*', "workspace/repo"],
		["env X=yes rm -rf dist ~/worksp\\ace/repo", "workspace/repo"],
		[`rm -rf \${HOME}/workspace/repo/*`, "workspace/repo"],
	] as const) {
		test(command, () => {
			expect(deletionTargets(command, scope).known).toEqual([`${home}/${target}`]);
		});
	}

	for (const command of [
		"rm -rf node_modules",
		"rm -rf ~/workspace/repo/web/node_modules ~/.cache/oryn",
		"rm -rf dist build",
		"cd web && rm -rf *",
		"rm -rf ./web/dist",
		"rm -rf ~/workspace/repo/web",
		"echo 'rm -rf ~/workspace'",
		"rm ~/workspace/a.txt",
		"cd /tmp/x && rm -rf *",
		"D=~/workspace; rm -rf $D",
		"find ~/workspace -delete",
		"rm -rf $(git rev-parse --show-toplevel)",
		`python -c "import shutil;shutil.rmtree('/home/user/workspace')"`,
		"bash clean.sh",
		"git clean -fdx",
		"ls | xargs rm -rf",
		"mv ~/workspace /tmp/x",
		"rm -rf ~/src/app ~/src ~/tmp/repo /tmp/repo",
		"rm -rf ~/workspace/dist ~/workspace/build ~/workspace/node_modules",
		"rm -rf ~/workspace/linked/example/web",
		"rm -rf '*' '$HOME/workspace' '~/workspace'",
		"rm -rf ~/workspace/repo/\\*",
		"bash -c 'rm -rf .'",
		"rm -rf ~/workspace/{repo,linked}",
		"(cd ..); rm -rf web",
		"echo ok # rm -rf .",
		"rm --help -rf .",
		"cd $D && rm -rf .",
	]) {
		test(command, () => {
			expect(deletionTargets(command, scope)).toEqual({ known: [], inspect: [] });
		});
	}

	test("只有工作区直属候选目录才需要检查，保留带空格的名字", () => {
		expect(deletionTargets('rm -rf ~/workspace/"my app" ~/workspace/other/web ~/src/app', scope)).toEqual({
			known: [],
			inspect: ["my app"],
		});
	});

	test("只检查目标自身的 .git 文件或目录，不跟随目录链接、向下遍历或执行路径", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-probe-"));
		try {
			const ws = path.join(root, "workspace");
			await fs.mkdir(path.join(ws, "app", ".git"), { recursive: true });
			await fs.mkdir(path.join(ws, "nested", "repo", ".git"), { recursive: true });
			await Bun.write(path.join(ws, "app; echo bad", ".git"), "gitdir: elsewhere");
			await fs.symlink(path.join(ws, "app"), path.join(ws, "link"), "junction");
			expect(
				await inspectWorkspaceRepos(root, ["app", "app; echo bad", "missing", "nested", "link"], () => true),
			).toEqual([true, true, false, false, false]);
			await expect(inspectWorkspaceRepos(root, ["../app"], () => true)).rejects.toThrow("Invalid workspace");
			await expect(inspectWorkspaceRepos(root, ["app"], () => false)).rejects.toThrow("not allowed");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("电脑普通命令、约定位置、外部仓库不发探测；禁止读时未知也不越权", async () => {
		let calls = 0;
		const tool = {
			name: "computer_bash",
			label: "computer_bash · orb_test",
			async [probeComputerRepos]() {
				calls++;
				return [false];
			},
		};
		const check = (command: string, allow = true) =>
			workspaceDeletion(tool, { command }, "/host", undefined, () => allow);
		expect(await check("echo hello")).toBeUndefined();
		expect(await check("rm -rf ~/src/app ~/src ~/workspace/repo/web /tmp/a")).toBeUndefined();
		expect(await check("rm -rf ~/workspace/repo")).toContain("orb_test");
		expect(await check("rm -rf ~/workspace/app", false)).toContain("/home/user/workspace/app");
		expect(calls).toBe(0);
		expect(await check("rm -rf ~/workspace/plain")).toBeUndefined();
		expect(calls).toBe(1);
	});

	test("Runner 切目录失败后分号与换行仍在工作根执行，&& 不执行；成功进入子目录不打断", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "runner-cd-"));
		try {
			await fs.mkdir(path.join(root, "web"));
			const check = (command: string) =>
				workspaceDeletion({ name: "bash" }, { command }, root, undefined, () => true);
			for (const join of ["; ", "\n"]) {
				expect(await check(`cd build${join}rm -rf *`)).toContain(root);
				expect(await check(`cd web${join}rm -rf *`)).toBeUndefined();
				expect(await check(`cd web${join}rm -rf ..`)).toContain(root);
			}
			expect(await check("cd build && rm -rf *")).toBeUndefined();
			expect(await check("cd web && cd missing; rm -rf *")).toBeUndefined();
			expect(await check("cd web; cd missing && rm -rf ..")).toBeUndefined();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("Runner 实际工作根即使位于临时目录，仍保护它、工作树及所有上级", () => {
		const runner = { home, cwd: "/tmp/wt/web", root: "/tmp/wt" };
		expect(deletionTargets("rm -rf . .. /tmp / ~", runner).known).toEqual([
			"/tmp/wt/web",
			"/tmp/wt",
			"/tmp",
			"/",
			home,
		]);
	});
});
