import { afterEach, expect, it, vi } from "bun:test";
import { Writable } from "node:stream";
import { orynBackloggedResponse } from "../src/modes/rpc/oryn-output-budget";
import { RpcOutputWriter } from "../src/modes/rpc/rpc-output";

const MIB = 1024 * 1024;

afterEach(() => {
	vi.restoreAllMocks();
});

/** 起初不消费的读端；`resume` 之后全速读完。 */
function stalledReader() {
	const chunks: Buffer[] = [];
	let release: (() => void) | undefined;
	let stalled = true;
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk: Buffer, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			if (stalled) release = () => callback();
			else callback();
		},
	});
	return {
		sink,
		resume() {
			stalled = false;
			release?.();
		},
		/** 已读到的完整帧；积压按 64 KiB 一块送出，末尾可能是半行。 */
		frames: () =>
			Buffer.concat(chunks)
				.toString()
				.split("\n")
				.slice(0, -1)
				.map(line => JSON.parse(line) as Record<string, unknown>),
	};
}

const line = (frame: object) => `${JSON.stringify(frame)}\n`;

function respond(writer: RpcOutputWriter, id: string, bytes: number): void {
	const command = "get_subagent_messages";
	writer.writeResponse(
		[line({ id, type: "response", command, success: true, data: "x".repeat(bytes) })],
		`response:${command}`,
		(size, undelivered) => [line(orynBackloggedResponse({ id, command }, size, undelivered))],
	);
}

it("fails only the response that does not fit and keeps delivering everything else", async () => {
	const reader = stalledReader();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(reader.sink, error => failures.push(error), { maxSpoolBytes: 16 * MIB });
	writer.write([line({ type: "agent_start" })], "agent_start");
	// 上限 16 MiB，大应答最多用 12 MiB：前两份放得下，后三份放不下
	for (const id of ["a", "b", "c", "d", "e"]) respond(writer, id, 5 * MIB);
	// 大应答用不到的余量留给事件与小应答
	writer.write([line({ type: "tool_execution_end", data: "y".repeat(2 * MIB) })], "tool_execution_end");
	respond(writer, "small", 1024);
	expect(failures).toEqual([]);

	reader.resume();
	await writer.close();
	const frames = reader.frames();
	expect(frames.map(frame => frame.id ?? frame.type)).toEqual([
		"agent_start",
		"a",
		"b",
		"c",
		"d",
		"e",
		"tool_execution_end",
		"small",
	]);
	expect(frames.filter(frame => frame.success === true).map(frame => frame.id)).toEqual(["a", "b", "small"]);
	expect(frames.filter(frame => frame.code === "output_backlogged").map(frame => frame.id)).toEqual(["c", "d", "e"]);
});

it("accepts large responses again once the backlog has drained", async () => {
	const reader = stalledReader();
	const writer = new RpcOutputWriter(reader.sink, () => {}, { maxSpoolBytes: 8 * MIB });
	writer.write([line({ type: "agent_start" })], "agent_start");
	respond(writer, "first", 5 * MIB);
	respond(writer, "dropped", 5 * MIB);
	reader.resume();
	while (reader.frames().length < 3) await Bun.sleep(1);
	respond(writer, "second", 5 * MIB);
	await writer.close();
	expect(
		reader
			.frames()
			.filter(frame => frame.success === true)
			.map(frame => frame.id),
	).toEqual(["first", "second"]);
});

it("names what filled the output when events still exceed the limit", () => {
	const reader = stalledReader();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(reader.sink, error => failures.push(error), { maxSpoolBytes: 8 * MIB });
	try {
		writer.write([line({ type: "agent_start" })], "agent_start");
		respond(writer, "a", 3 * MIB);
		writer.write([line({ type: "tool_execution_update", data: "y".repeat(4 * MIB) })], "tool_execution_update");
		writer.write([line({ type: "agent_end", data: "z".repeat(2 * MIB) })], "agent_end");
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toMatch(
			/exceeded by agent_end \(\d+ bytes\); backlog: tool_execution_update=\d+, response:get_subagent_messages=\d+$/,
		);
	} finally {
		reader.sink.destroy();
	}
});
