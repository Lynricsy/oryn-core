/**
 * Oryn：宿主为会话注册对话密钥（`oryn_register_secret`）。
 *
 * Oryn 控制面加密保存用户在输入框里保护的值，消息帧里只有 `@s:<id>`。写出含引用的消息命令之前，
 * 控制面先写本命令把值交给 Core，等同 TUI 粘贴时的「保存 / 仅本会话」：调 `AgentSession.registerNamedSecret`，
 * 不读写本地密钥库。之后 prompt 正文里的 `@s:<id>` 由 `#prepareUserInput` 解析成密钥原子：
 * 非 ephemeral 的文本引用经 `activateNamedSecret` → `SessionSecrets.activate`，先查本会话已注册的 id，
 * 因此 ephemeral 注册的 `e-xxxxxx` 同样解析成已注册的原子（带 `n` 与 `ephemeral: true`），不会报 Unknown secret。
 *
 * 顺序：本命令不在 `rpc-mode.ts` 的 `BACKGROUND_COMMANDS` 里，走串行队列且应答前已注册完成；
 * `prompt` / `steer` / `follow_up` 也经串行队列启动，所以紧跟在后面的消息一定能解析到它。
 *
 * 幂等：同一 id 以相同的值与 ephemeral 重复注册不变（ephemeral 编号沿用）；值不同则替换。
 * value 不写日志、不进应答、不进错误文本。
 */
import type { AgentSession } from "../../session/agent-session";
import { SECRET_ID_RE } from "../../secrets/id";

export type OrynSecretsRpcCommand = {
	id?: string;
	type: "oryn_register_secret";
	secretId: string;
	value: string;
	ephemeral?: boolean;
};

export interface OrynRegisterSecretResult {
	/** 即请求里的 secretId。 */
	id: string;
	/** ephemeral 密钥在本会话里的编号（界面显示为 `#n`）；命名密钥省略。 */
	n?: number;
}

export type OrynSecretsRpcResponse = {
	id?: string;
	type: "response";
	command: "oryn_register_secret";
	success: true;
	data: OrynRegisterSecretResult;
};

/** `oryn_register_secret`：校验后把值注册进当前会话；secrets 关闭时抛 `Secret protection is disabled`。 */
export async function handleOrynRegisterSecret(
	session: Pick<AgentSession, "registerNamedSecret">,
	command: { secretId?: unknown; value?: unknown; ephemeral?: unknown },
): Promise<OrynRegisterSecretResult> {
	const { secretId, value, ephemeral } = command;
	if (typeof secretId !== "string" || !SECRET_ID_RE.test(secretId)) {
		throw new Error("oryn_register_secret requires a secretId matching ^[a-z0-9][a-z0-9._-]{0,63}$");
	}
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("oryn_register_secret requires a non-empty string value");
	}
	if (ephemeral !== undefined && typeof ephemeral !== "boolean") {
		throw new Error("oryn_register_secret ephemeral must be a boolean");
	}
	const { id, n } = await session.registerNamedSecret(secretId, value, { ephemeral: ephemeral === true });
	return n === undefined ? { id } : { id, n };
}
