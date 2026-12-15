#!/usr/bin/env bun
/**
 * 构建 Oryn orb 内使用的独立 omp 可执行文件。
 *
 * 以 nornzach/oh-my-pi-gui 的 `scripts/build-bundled-omp.ts`（MIT）为蓝本，去掉了 GUI 协议检查、
 * GUI 目录布局与 macOS 签名，只保留：
 *   1. 从本仓库源码构建 natives 原生插件（Oryn Core 改了 crates/natives，见 ORYN.md，不能用 npm 上的官方 leaf 包）：
 *      走上游的本地 cargo 路径（`packages/natives/scripts/build-bindings.ts`，cargo profile 默认 `ci`），
 *      x64 插件由上游构建脚本固定为 x86-64-v2（Core 19.4 起每个平台只有一个 `pi_natives.<平台>.node`）；
 *      只能在目标架构的机器上构建（CI 用 x64 与 arm64 两种 runner，Windows x64 在 Windows runner 上构建）；
 *   2. 生成 stats 前端归档与导出 HTML 的 viewer（viewer 内嵌进二进制，见下方说明）；
 *   3. 调用 `packages/coding-agent/scripts/compile-binary.ts` 的 `compileCodingAgent` 编译单文件二进制；
 *   4. 无论成功与否都还原临时生成物，使仓库保持干净。
 *
 * 用法（仓库根目录）：
 *   bun scripts/oryn/build-agent.ts --target bun-linux-x64-baseline --out dist/omp-linux-x64
 *   bun scripts/oryn/build-agent.ts --target bun-linux-arm64 --out dist/omp-linux-arm64
 *   bun scripts/oryn/build-agent.ts --target bun-windows-x64-baseline --out dist/omp-windows-x64.exe
 * 省略 `--target` 时构建宿主平台；省略 `--out` 时输出到 `dist/omp-<natives 平台标签>`（Windows 上带 `.exe`）。
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { compileCodingAgent } from "../../packages/coding-agent/scripts/compile-binary";
import { resolveLocalHostAddon } from "../host-detect";
import { buildExportViewer } from "../../packages/collab-web/scripts/build-export-viewer";

const repoRoot = path.join(import.meta.dir, "..", "..");
const codingAgentDir = path.join(repoRoot, "packages", "coding-agent");
const nativesDir = path.join(repoRoot, "packages", "natives");
const nativesNativeDir = path.join(nativesDir, "native");

const rootPackage = (await Bun.file(path.join(repoRoot, "package.json")).json()) as { packageManager: string };
const bunRequirement = rootPackage.packageManager.replace(/^bun@/, "");
if (!Bun.semver.satisfies(Bun.version, bunRequirement)) {
	throw new Error(`构建 omp 需要 Bun ${bunRequirement}，当前为 ${Bun.version}`);
}

const args = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
	const i = args.indexOf(flag);
	return i >= 0 ? args[i + 1] : undefined;
};

interface AgentTarget {
	/** Bun --compile 目标；undefined 表示宿主平台。 */
	readonly target?: Bun.Build.CompileTarget;
	/** natives 平台标签，按 `process.platform` 命名，如 linux-x64、win32-x64。 */
	readonly platformTag: string;
}

function resolveTarget(): AgentTarget {
	const targetFlag = argValue("--target");
	if (!targetFlag || targetFlag === `bun-${process.platform}-${process.arch}`) {
		return { platformTag: `${process.platform}-${process.arch}` };
	}
	const match = /^bun-(linux|darwin|windows)-(arm64|x64)(?:-.*)?$/.exec(targetFlag);
	if (!match) {
		throw new Error(
			`不支持的 --target '${targetFlag}'，应为 bun-linux-x64-baseline、bun-linux-arm64 或 bun-windows-x64-baseline 等`,
		);
	}
	// Bun 的目标名用 windows，natives 的平台标签随 process.platform 用 win32（pi_natives.win32-x64.node）。
	const os = match[1] === "windows" ? "win32" : match[1];
	return { target: targetFlag as Bun.Build.CompileTarget, platformTag: `${os}-${match[2]}` };
}

// ---------------------------------------------------------------------------
// natives 原生插件：从源码构建（嵌入步骤读取 packages/natives/native/ 下的 .node 文件）
// ---------------------------------------------------------------------------

async function buildNativeAddon(target: AgentTarget): Promise<void> {
	const hostTag = `${process.platform}-${process.arch}`;
	if (target.platformTag !== hostTag) {
		throw new Error(`natives 只能在目标架构的机器上构建：目标 ${target.platformTag}，本机 ${hostTag}`);
	}
	// 直接调 build-bindings.ts（`bun run build` 的 host 路径就是它），不经 bazel。x64 插件由它固定为
	// x86-64-v2（`-C target-cpu=x86-64-v2`），与 arm64 同样只有一个文件。加载由之后的
	// `--smoke-test` 与 smoke-rpc 验证。
	await runCommand([process.execPath, path.join(nativesDir, "scripts", "build-bindings.ts")], {
		OMP_NATIVE_CARGO_PROFILE: process.env.OMP_NATIVE_CARGO_PROFILE ?? "ci",
	});
	const built = resolveLocalHostAddon({ platform: process.platform, arch: process.arch }).filename;
	if (!(await Bun.file(path.join(nativesNativeDir, built)).exists())) {
		throw new Error(`natives 构建没有产出 ${built}`);
	}
}

async function runCommand(command: string[], env: Record<string, string> = {}): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: repoRoot,
		env: { ...process.env, ...env },
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`命令失败（退出码 ${exitCode}）：${command.join(" ")}`);
}

// ---------------------------------------------------------------------------

const target = resolveTarget();
const [platform, arch] = target.platformTag.split("-") as [string, string];
const exeSuffix = platform === "win32" ? ".exe" : "";
const out = path.resolve(argValue("--out") ?? path.join(repoRoot, "dist", `omp-${target.platformTag}${exeSuffix}`));
await fs.mkdir(path.dirname(out), { recursive: true });

await buildNativeAddon(target);
try {
	await runCommand([process.execPath, "run", "gen:stats"]);
	// 导出 HTML 的 viewer 必须内嵌：上游发布会把它上传到 build.stencil.so/web/omp/<版本>/，二进制只引用 URL；
	// Oryn 不上传，且本仓库生成的哈希与上游不同，不内嵌的话导出的 HTML 打开即报「Could not load the session viewer」。
	const viewer = await buildExportViewer();
	const exportViewer = await Bun.file(path.join(codingAgentDir, "export-assets", viewer.file)).text();
	await compileCodingAgent({
		repoRoot,
		entrypoint: path.join(codingAgentDir, "src", "cli.ts"),
		outfile: out,
		native: { platform, arch },
		...(target.target ? { target: target.target } : {}),
		minifyIdentifiers: true,
		exportViewer,
	});
} finally {
	await runCommand([process.execPath, "run", "gen:stats:reset"]);
}

console.log(`[build-agent] 已构建 omp → ${out}${target.target ? `（目标 ${target.target}）` : ""}`);
