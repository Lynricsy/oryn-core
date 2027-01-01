import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { analyzeBashApproval, type ApprovalSimpleCommand } from "@oh-my-pi/pi-natives";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { commandBasename, unwrapLauncherIndex } from "./bash-approval-policy";
import { extractFlatShellCommandSegments, lexShellCommand } from "./shell-tokenize";

interface Scope {
	home: string;
	cwd: string;
	root?: string;
	commandCwd?: string;
	local?: boolean;
}

// 只消费原生解析器给出的简单命令、参数与通配位置，不把命令正文或脚本当成参数。
function simpleCommands(command: string): { simple?: ApprovalSimpleCommand; continuesOnFailure?: boolean }[] {
	const analysis = analyzeBashApproval(command, "bash");
	if (!analysis.valid) return [];
	if (analysis.single) return [{ simple: analysis.single }];
	if (analysis.andChain) return analysis.andChain;
	return extractFlatShellCommandSegments(command).map(segment => ({
		simple: analyzeBashApproval(segment.text, "bash").single,
		continuesOnFailure: segment.continuesOnFailure,
	}));
}

function canEnter(dir: string): boolean {
	try {
		return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		return false;
	}
}

function operand(
	simple: ApprovalSimpleCommand,
	index: number,
	home: string,
	cwd: string | undefined,
): string | undefined {
	let arg = simple.argv[index];
	if (!arg) return undefined;
	// 原生 argv 保留带展开的词的引号；区分 "$HOME"、单引号和转义的字面量。
	if (!simple.expansionFree || arg.startsWith("~")) {
		const word = lexShellCommand(simple.withoutAssignsText).filter(token => token.kind === "word")[index];
		if (!word) return undefined;
		arg = word.value;
		if (word.raw.startsWith("~") && (arg === "~" || arg.startsWith("~/"))) arg = home + arg.slice(1);
		if (!word.literal) {
			const slash = arg.indexOf("/");
			const prefix = slash < 0 ? arg : arg.slice(0, slash);
			const base =
				prefix === "$HOME" || prefix === `\${HOME}`
					? home
					: prefix === "$PWD" || prefix === `\${PWD}`
						? cwd
						: undefined;
			if (!base) return undefined;
			arg = base + arg.slice(prefix.length);
		}
	}
	if (arg.includes("$") || arg.includes("`") || arg.includes("{") || arg.includes("://")) return undefined;
	if (simple.globWordIndices.includes(index)) {
		if (arg === "*") arg = ".";
		else if (arg.endsWith("/*")) arg = arg.slice(0, -1);
		else return undefined;
	}
	if (arg.includes("*") || arg.includes("?") || arg.includes("[")) return undefined;
	if (!cwd && !path.isAbsolute(arg)) return undefined;
	return path.resolve(cwd ?? home, arg);
}

const outputs: Record<string, true> = {
	node_modules: true,
	dist: true,
	build: true,
	target: true,
	out: true,
	".next": true,
	tmp: true,
};

/** 工作树和当前 Git 根都是线程工作目录本身或其祖先；不搜索其他位置的仓库。 */
export function deletionTargets(command: string, scope: Scope): { known: string[]; inspect: string[] } {
	const known = new Set<string>();
	const inspect = new Set<string>();
	const workspace = path.join(scope.home, "workspace");
	const linked = path.join(workspace, "linked");
	let cwd: string | undefined = scope.commandCwd ?? scope.cwd;
	for (const { simple, continuesOnFailure } of simpleCommands(command)) {
		if (!simple) {
			cwd = undefined;
			continue;
		}
		const { argv } = simple;
		const start = unwrapLauncherIndex(argv);
		if (start === "reject" || !argv[start]) continue;
		const name = commandBasename(argv[start]);
		if (name === "cd" || name === "pushd") {
			const index = argv[start + 1] === "--" ? start + 2 : start + 1;
			const next: string | undefined =
				index === argv.length && name === "cd"
					? scope.home
					: argv[index] === "-"
						? undefined
						: operand(simple, index, scope.home, cwd);
			// && 失败会短路。分号和换行仍执行后句；电脑的目录不在本机，不能拿宿主目录代替。
			if (!scope.local || !continuesOnFailure || !next || canEnter(next)) cwd = next;
			continue;
		}
		if (name !== "rm") continue;
		let recursive = false;
		let options = true;
		const targets: string[] = [];
		for (let i = start + 1; i < argv.length; i++) {
			const arg = argv[i]!;
			if (options && arg.startsWith("-")) {
				if (arg === "--") options = false;
				else if (arg === "--help" || arg === "--version") {
					recursive = false;
					break;
				} else if (arg === "--recursive" || (!arg.startsWith("--") && (arg.includes("r") || arg.includes("R"))))
					recursive = true;
				continue;
			}
			const target = operand(simple, i, scope.home, cwd);
			if (target) targets.push(target);
		}
		if (!recursive) continue;
		for (const target of targets) {
			const parent = path.dirname(target);
			if (
				target === linked ||
				parent === linked ||
				target === path.join(workspace, "repo") ||
				[workspace, scope.cwd, scope.root].some(
					root =>
						root && (target === root || root.startsWith(target.endsWith(path.sep) ? target : target + path.sep)),
				)
			) {
				known.add(target);
			} else if (parent === workspace && !Object.hasOwn(outputs, path.basename(target)))
				inspect.add(path.basename(target));
		}
	}
	return { known: [...known], inspect: [...inspect] };
}

/** 只允许工作区下一层的目录名。只看 .git 的类型，不读取内容，也不跟随目录链接。 */
export async function inspectWorkspaceRepos(
	home: string,
	names: string[],
	allowed: (marker: string) => boolean,
): Promise<boolean[]> {
	const results: boolean[] = [];
	const workspace = path.join(home, "workspace");
	for (const name of names) {
		if (!name || name === "." || name === ".." || path.basename(name) !== name)
			throw new Error("Invalid workspace directory");
		const dir = path.join(workspace, name);
		if (dir === os.tmpdir()) {
			results.push(false);
			continue;
		}
		const marker = path.join(dir, ".git");
		if (!allowed(marker)) throw new Error("Workspace inspection not allowed");
		try {
			if (!(await fs.promises.lstat(dir)).isDirectory()) {
				results.push(false);
				continue;
			}
			const stat = await fs.promises.lstat(marker);
			results.push(stat.isDirectory() || stat.isFile());
		} catch (err) {
			if (!isEnoent(err)) throw err;
			results.push(false);
		}
	}
	return results;
}

export const probeComputerRepos = Symbol("probeComputerRepos");
export const localTerminalDirectory = Symbol("localTerminalDirectory");

/** 电脑的命令在 Linux 客体的家目录执行，而不是在主会话沙箱中执行。 */
export async function workspaceDeletion(
	tool: {
		name: string;
		label?: string;
		[probeComputerRepos]?: (names: string[], signal: AbortSignal) => Promise<boolean[]>;
		[localTerminalDirectory]?: (id: string) => string | undefined;
	},
	args: unknown,
	cwd: string,
	signal: AbortSignal | undefined,
	allowed: (marker: string) => boolean,
): Promise<string | undefined> {
	if (!isRecord(args) || typeof args.command !== "string") return undefined;
	const computer = tool.name === "computer_bash";
	const home = computer ? "/home/user" : os.homedir();
	let commandCwd = cwd;
	if (tool.name === "terminal") {
		if (args.action === "exec" && typeof args.id === "string") {
			const local = tool[localTerminalDirectory]?.(args.id);
			if (!local) return undefined;
			commandCwd = local;
		} else if (args.action === "run") {
			if (typeof args.cwd === "string") commandCwd = path.resolve(cwd, args.cwd);
		} else return undefined;
	}
	const { known, inspect } = deletionTargets(
		args.command,
		computer ? { home, cwd: home } : { home, cwd, commandCwd, root: process.env.ORYN_RUNNER_WORKDIR, local: true },
	);
	let uncertain = false;
	if (inspect.length) {
		try {
			let found: boolean[];
			if (computer) {
				if (
					!tool[probeComputerRepos] ||
					!inspect.every(name => allowed(path.join(home, "workspace", name, ".git")))
				)
					throw new Error("Computer read not allowed");
				const deadline = AbortSignal.timeout(5000);
				found = await tool[probeComputerRepos](inspect, signal ? AbortSignal.any([signal, deadline]) : deadline);
			} else found = await inspectWorkspaceRepos(home, inspect, allowed);
			for (const [i, name] of inspect.entries()) if (found[i]) known.push(path.join(home, "workspace", name));
		} catch {
			signal?.throwIfAborted();
			uncertain = true;
			for (const name of inspect) known.push(path.join(home, "workspace", name));
		}
	}
	if (!known.length) return undefined;
	const dirs = known.map(dir => JSON.stringify(dir)).join(", ");
	const prefix = "computer_bash · ";
	const id = tool.label?.startsWith(prefix) ? tool.label.slice(prefix.length) : undefined;
	if (process.env.ORYN_LANGUAGE === "en") {
		const machine = !computer
			? `Runner (${os.hostname()})`
			: id === "shared"
				? "the shared computer"
				: id
					? `computer ${id}`
					: "this assistant’s computer";
		return `Delete ${dirs} on ${machine}? Oryn has no backup.${uncertain ? " Could not verify whether this is a repository." : ""}`;
	}
	const machine = !computer
		? `Runner（${os.hostname()}）`
		: id === "shared"
			? "共享电脑"
			: id
				? `独立电脑（${id}）`
				: "当前助手的电脑";
	return `要删除${machine}上的 ${dirs} 吗？Oryn 没有备份。${uncertain ? "没能确认这是不是仓库。" : ""}`;
}
