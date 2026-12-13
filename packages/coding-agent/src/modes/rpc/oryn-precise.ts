import type { AgentSession } from "../../session/agent-session";
import { isEmptySession, listSessions } from "../../session/session-listing";
import { FileSessionStorage } from "../../session/session-storage";
import { readActiveBranchFromFile } from "./oryn-plan-model";
import { orynPlanModeConflict } from "./oryn-ui-parity";

export type OrynPreciseRpcCommand =
	| { id?: string; type: "get_precise_mode" }
	| { id?: string; type: "set_precise_mode"; enabled: boolean };

export type OrynPreciseRpcResponse =
	| { id?: string; type: "response"; command: "get_precise_mode"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "set_precise_mode"; success: true; data: { enabled: boolean } };

/** Oryn 按目录恢复。首条消息前显式切换精确模式也是用户操作，不能像普通启动元数据一样跳过。 */
export async function findRpcResumeFile(dir: string): Promise<string | null> {
	for (const session of await listSessions(dir, new FileSessionStorage())) {
		if (!isEmptySession(session)) return session.path;
		const branch = await readActiveBranchFromFile(session.path);
		if (branch.some(entry => entry.type === "mode_change" && entry.mode === "precise")) return session.path;
	}
	return null;
}

/** 只接管 RPC 的模式切换。纠偏、次数上限和退出时清零均由会话层负责。 */
export class OrynPreciseModeController {
	constructor(
		private readonly session: AgentSession,
		private readonly output: (frame: object) => void,
	) {
		// 还覆盖扩展、loop reset 等不经过 RPC 切换命令的会话变更。
		session.setSessionSwitchReconciler(async () => this.restore());
	}

	get enabled(): boolean {
		return this.session.getPreciseModeState()?.enabled === true;
	}

	#notify(): void {
		this.output({ type: "config_update", model: this.session.model, thinkingLevel: this.session.thinkingLevel });
	}

	/** 只读活动分支，不能把恢复操作再次记入日志。切换会话时旧会话的 goal / plan 可能尚未清除。 */
	restore(scope: "session" | "leaf" = "session"): void {
		const last = this.session.sessionManager.getBranchView().findLast(entry => entry.type === "mode_change");
		// 扩展也能直接切换会话，不能在仍受 vibe 工具集约束时激活精确模式。
		const enabled =
			last?.mode === "precise" && !this.session.restrictToolNames && !this.session.getVibeModeState()?.enabled;
		if (enabled && scope === "leaf" && !this.enabled && this.#conflict()) return;
		const changed = enabled !== this.enabled;
		// 两个开启精准模式的会话之间切换也要清零上一轮的纠偏次数。
		if (this.enabled) this.session.setPreciseModeState(undefined);
		if (enabled) this.session.setPreciseModeState({ enabled: true });
		if (changed) this.#notify();
	}

	#conflict(): string | undefined {
		if (this.session.getPlanModeState()?.enabled) return "Exit plan mode first.";
		return orynPlanModeConflict(this.session);
	}

	async setEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
		if (typeof enabled !== "boolean") throw new Error("set_precise_mode requires boolean enabled");
		if (enabled === this.enabled) return { enabled };
		if (enabled) {
			const conflict = this.#conflict();
			if (conflict) throw new Error(conflict);
		}
		const manager = this.session.sessionManager;
		manager.appendModeChange(enabled ? "precise" : "none");
		// 与日志同步切换，避免落盘期间并发的 goal 工具抢占会话。
		this.session.setPreciseModeState(enabled ? { enabled: true } : undefined);
		await manager.ensureOnDisk();
		await manager.flush();
		this.#notify();
		return { enabled };
	}
}
