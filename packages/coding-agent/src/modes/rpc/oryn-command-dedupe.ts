/**
 * Oryn：按幂等键 `orynKey` 给 RPC 命令去重。
 *
 * Oryn 控制面重启后，浏览器会带同一个 `orynKey` 重发还没收到应答的命令；控制面已经忘了这个键，
 * 命令会再次下发到 Core。Core 进程还在时，这里记住每个键对应的执行（在途与已结束的都留着），
 * 重复的命令不再执行，而是等同一次执行的结果，得到同一份应答（`id` 换成它自己的）。
 * Core 进程也重启时没有任何记录，不去重。
 *
 * 执行被拒绝（抛错）时不记录：同一个键再来按新命令执行。记录按插入先后保留最近
 * {@link ORYN_COMMAND_DEDUPE_CAPACITY} 个键。
 */
import type { RpcResponse } from "./rpc-types";

export const ORYN_COMMAND_KEY_FIELD = "orynKey";
export const ORYN_COMMAND_DEDUPE_CAPACITY = 512;

/** 键长上限：超过的视为无效，不去重也不记录。 */
const MAX_KEY_LENGTH = 128;

export class OrynCommandDedupe {
	readonly #capacity: number;
	readonly #runs = new Map<string, Promise<RpcResponse>>();

	constructor(capacity: number = ORYN_COMMAND_DEDUPE_CAPACITY) {
		this.#capacity = capacity;
	}

	/** 带同一个 orynKey 的命令只执行一次；重复的命令得到同一份应答，`id` 换成它自己的。 */
	async run(command: { id?: string }, execute: () => Promise<RpcResponse>): Promise<RpcResponse> {
		const key = ORYN_COMMAND_KEY_FIELD in command ? command[ORYN_COMMAND_KEY_FIELD] : undefined;
		if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) return execute();

		const known = this.#runs.get(key);
		if (known) {
			const response = await known;
			return { ...response, id: command.id };
		}

		const run = execute();
		this.#runs.set(key, run);
		if (this.#runs.size > this.#capacity) {
			const oldest = this.#runs.keys().next().value;
			if (oldest !== undefined) this.#runs.delete(oldest);
		}
		try {
			return await run;
		} catch (error) {
			if (this.#runs.get(key) === run) this.#runs.delete(key);
			throw error;
		}
	}
}
