import { describe, expect, it } from "bun:test";
import { OrynCommandDedupe } from "@oh-my-pi/pi-coding-agent/modes/rpc/oryn-command-dedupe";
import type { RpcResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";

/** 命令帧：`orynKey` 可以是任意值，用来覆盖无效键。 */
function cmd(id: string, orynKey?: unknown): { id: string } {
	const command = orynKey === undefined ? { id } : { id, orynKey };
	return command;
}

/** 每次执行给出带序号的应答，便于区分是不是同一次执行的结果。 */
function counter() {
	let calls = 0;
	const execute = async (): Promise<RpcResponse> => {
		calls++;
		return { id: "orig", type: "response", command: "bash", success: false, error: `run-${calls}` };
	};
	return { execute, calls: () => calls };
}

describe("OrynCommandDedupe", () => {
	it("同一个键先后两次只执行一次，第二次换成自己的 id", async () => {
		const dedupe = new OrynCommandDedupe();
		const c = counter();
		const first = await dedupe.run(cmd("first", "key-0001"), c.execute);
		const second = await dedupe.run(cmd("second", "key-0001"), c.execute);
		expect(c.calls()).toBe(1);
		expect(second.id).toBe("second");
		expect(second).toEqual({ ...first, id: "second" });
	});

	it("第一次还没结束时来第二次：只执行一次，两个都兑现", async () => {
		const dedupe = new OrynCommandDedupe();
		const gate = Promise.withResolvers<void>();
		const c = counter();
		const execute = async (): Promise<RpcResponse> => {
			await gate.promise;
			return c.execute();
		};
		const a = dedupe.run(cmd("a", "key-0002"), execute);
		const b = dedupe.run(cmd("b", "key-0002"), execute);
		gate.resolve();
		const [ra, rb] = await Promise.all([a, b]);
		expect(c.calls()).toBe(1);
		expect(rb.id).toBe("b");
		expect(rb).toEqual({ ...ra, id: "b" });
	});

	it("没有键、键不是字符串、键为空串时每次都执行", async () => {
		const dedupe = new OrynCommandDedupe();
		const c = counter();
		await dedupe.run(cmd("1"), c.execute);
		await dedupe.run(cmd("2"), c.execute);
		await dedupe.run(cmd("3", 42), c.execute);
		await dedupe.run(cmd("4", 42), c.execute);
		await dedupe.run(cmd("5", ""), c.execute);
		await dedupe.run(cmd("6", ""), c.execute);
		expect(c.calls()).toBe(6);
	});

	it("execute 拒绝时 run 拒绝，同一键再来重新执行", async () => {
		const dedupe = new OrynCommandDedupe();
		const failure = new Error("boom");
		await expect(dedupe.run(cmd("x", "key-0004"), () => Promise.reject(failure))).rejects.toBe(failure);
		const c = counter();
		await dedupe.run(cmd("y", "key-0004"), c.execute);
		expect(c.calls()).toBe(1);
	});

	it("超过容量时淘汰最早插入的键", async () => {
		const dedupe = new OrynCommandDedupe(2);
		const c = counter();
		for (const key of ["key-aaaa", "key-bbbb", "key-cccc"]) await dedupe.run(cmd(key, key), c.execute);
		expect(c.calls()).toBe(3);
		await dedupe.run(cmd("again", "key-aaaa"), c.execute);
		expect(c.calls()).toBe(4);
	});
});
