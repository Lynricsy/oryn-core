/**
 * Oryn：RPC 输出积压的记账与大应答限额（`RpcOutputWriter`）。
 *
 * 输出积压超过 `maxSpoolBytes` 时写入器只能判失败、进程随之退出，回合与全部子 agent 一起中断。积压的大头是查询的应答：
 * 大会话的 `get_subagent_messages` 一份几十 MB，叠上几份就超。应答放不下时改回一条失败应答，只影响那一条命令；
 * 并按来源记下积压，真的超限时能看出是谁写的。
 */

import { MAX_RPC_FRAME_BYTES } from "./rpc-frame";

/** 应答因积压被放弃时的错误码。 */
export const ORYN_OUTPUT_BACKLOGGED = "output_backlogged";

/**
 * `bytes` 字节的应答能否写出。大应答最多用到上限的四分之三，余下的留给事件帧；默认上限 128 MiB 时单份最大的
 * 应答（64 MiB 逻辑帧，分块后约 87 MiB）在没有积压时仍放得下。单帧以内的小应答不受限：多半是命令的受理回执，
 * 报成失败会让客户端以为命令没有执行。
 */
export function orynResponseFits(bytes: number, undelivered: number, maxSpoolBytes: number): boolean {
	return bytes <= MAX_RPC_FRAME_BYTES || undelivered + bytes <= maxSpoolBytes * 0.75;
}

/** 放不下的应答改回的失败应答。 */
export function orynBackloggedResponse(
	response: { id?: unknown; command: string },
	bytes: number,
	undelivered: number,
): object {
	return {
		id: response.id,
		type: "response",
		command: response.command,
		success: false,
		error: `RPC response of ${bytes} bytes dropped: ${undelivered} bytes of output are still undelivered. Retry later.`,
		code: ORYN_OUTPUT_BACKLOGGED,
	};
}

/** 本次积压按来源（帧类型，应答为 `response:<命令>`）累计的字节数；积压排空后清零。 */
export class OrynOutputLedger {
	readonly #bytes = new Map<string, number>();

	add(source: string, bytes: number): void {
		this.#bytes.set(source, (this.#bytes.get(source) ?? 0) + bytes);
	}

	clear(): void {
		this.#bytes.clear();
	}

	/** 写得最多的几个来源，如 `response:get_tree=1048576, message_update=2048`。 */
	summary(): string {
		return [...this.#bytes]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([source, bytes]) => `${source}=${bytes}`)
			.join(", ");
	}
}
