/**
 * Contract: a guest prompt that arrives while the host agent is streaming is
 * steered AND becomes visible as a queued message. The host sends the guest text
 * as `queueChipText` on the queued custom message; the session derives
 * `queuedMessageCount` from the agent-core queue for host and guest UI state.
 */
import { afterEach, expect, it } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { RpcCollabController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-collab";
import { cleanupCollab, hostFixture, onCleanup, startHost } from "../helpers/ucodingagen12";
import { FakeWebSocket, installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

const RELAY_URL = "ws://localhost:8788";

afterEach(cleanupCollab);

interface CapturedPrompt {
	details?: { from?: string };
	options?: { streamingBehavior?: string; queueChipText?: string };
}

function createRpcHost(output: (event: object) => void = () => {}): RpcCollabController {
	const { ctx } = hostFixture();
	const session = Object.assign(ctx.session, {
		settings: ctx.settings,
		sessionManager: ctx.sessionManager,
		getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }),
		// Hosting runs the turns here, so the session must never be marked as a guest's replica.
		setCollabReplica: (replica: boolean) => expect(replica).toBe(false),
	});
	const controller = new RpcCollabController({
		session,
		output,
		notify: () => {},
		select: async () => undefined,
		edit: async () => undefined,
	});
	onCleanup(() => controller.dispose());
	return controller;
}

async function joinAsGuest(
	link: string,
	name: string,
): Promise<{ socket: CollabSocket; nextFrame(): Promise<CollabFrame> }> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const key = await importRoomKey(parsed.key);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
	onCleanup(() => socket.close());
	const queue: CollabFrame[] = [];
	const waiters: ((frame: CollabFrame) => void)[] = [];
	socket.onFrame = frame => {
		if (frame.t === "snapshot-chunk") return;
		const waiter = waiters.shift();
		if (waiter) waiter(frame);
		else queue.push(frame);
	};
	socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name, writeToken });
	socket.connect();
	const nextFrame = (): Promise<CollabFrame> => {
		const queued = queue.shift();
		if (queued) return Promise.resolve(queued);
		const { promise, resolve } = Promise.withResolvers<CollabFrame>();
		waiters.push(resolve);
		return promise;
	};
	return { socket, nextFrame };
}

it("welcomes a read-only guest to an RPC-hosted room with the host's context usage", async () => {
	installInMemoryRelay();
	const controller = createRpcHost();
	const room = await controller.start(RELAY_URL);
	if (!room.viewLink) throw new Error("RPC host did not provide a view link");
	const guest = await joinAsGuest(room.viewLink, "reader");
	expect(await guest.nextFrame()).toMatchObject({
		t: "welcome",
		readOnly: true,
		state: { contextUsage: { tokens: 250, contextWindow: 1000, percent: 25 } },
	});
});

it("publishes the end of an RPC-hosted room and welcomes guests to its replacement", async () => {
	installInMemoryRelay();
	let hostWs: FakeWebSocket | null = null;
	class CapturingWebSocket extends FakeWebSocket {
		constructor(url: string) {
			super(url);
			if (this.role === "host") hostWs = this;
		}
	}
	globalThis.WebSocket = CapturingWebSocket as unknown as typeof WebSocket;

	const ended = Promise.withResolvers<object>();
	let hosting = false;
	const controller = createRpcHost(event => {
		if (!hosting || !("type" in event) || event.type !== "collab_state") return;
		ended.resolve(event);
	});
	const original = await controller.start(RELAY_URL);
	hosting = true;
	if (!hostWs) throw new Error("Relay has no host connection");
	(hostWs as FakeWebSocket).closeFatal();
	expect(await ended.promise).toMatchObject({ state: { role: null } });
	expect(controller.state.role).toBeNull();
	const replacement = await controller.start(RELAY_URL);
	if (!replacement.viewLink) throw new Error("Replacement room did not provide a view link");
	expect(replacement.viewLink).not.toBe(original.viewLink);
	const guest = await joinAsGuest(replacement.viewLink, "reader");
	expect(await guest.nextFrame()).toMatchObject({ t: "welcome", readOnly: true });
});

it("registers the steer as a queued message and reports it to guests via state", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompts: CapturedPrompt[] = [];
	// A host whose agent is mid-turn; queued steers count toward `queuedMessageCount`.
	Object.defineProperties(ctx.session, {
		isStreaming: { value: true },
		queuedMessageCount: { get: () => prompts.filter(prompt => prompt.options?.queueChipText).length },
	});
	Object.assign(ctx, { updatePendingMessagesDisplay: () => {} });
	ctx.session.promptCustomMessage = async (message, options) => {
		prompts.push({ details: message.details as CapturedPrompt["details"], options });
		return true;
	};
	const guest = (await startHost(ctx)).join("writer", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

	guest.socket.send({ t: "prompt", text: "steer the host" });
	await waitFor(() => prompts.length > 0, "the host never prompted the session");
	expect(prompts).toEqual([
		{ details: { from: "writer" }, options: { streamingBehavior: "steer", queueChipText: "steer the host" } },
	]);
	// The queued steer must reach guests through state.queuedMessageCount — that
	// field drives the web composer's "queued ×N" badge.
	await waitFor(
		() => guest.frames.some(frame => frame.t === "state" && frame.state.queuedMessageCount === 1),
		"guests never saw the queued steer",
	);
});
