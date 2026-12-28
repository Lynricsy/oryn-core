import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcBtwController, type RpcBtwOutputFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import { buildRpcCommandArgCompletions } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-completions";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

function makeFakeBtwSession(
	dir: string,
	hooks?: { onEnsureOnDisk?: () => Promise<void>; onPrompt?: (text: string) => void },
) {
	const model = {
		id: "test-model",
		name: "Test Model",
		provider: "test",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as unknown as Model;
	const settings = Settings.isolated({});
	const session = {
		model,
		settings,
		messages: [],
		systemPrompt: "You are a test model.",
		sessionManager: {
			getSessionId: () => "sess-1",
			getLeafId: () => "leaf-1",
			getArtifactsDir: () => dir,
			ensureOnDisk: async () => {
				if (hooks?.onEnsureOnDisk) await hooks.onEnsureOnDisk();
			},
		},
		prompt: async (text: string) => {
			hooks?.onPrompt?.(text);
		},
		branchFromBtw: async () => ({ cancelled: false, sessionFile: undefined }),
	};
	return session as unknown as ConstructorParameters<typeof RpcBtwController>[0];
}

describe("RPC upstream sync regressions", () => {
	it("completes /dose presets and off for models supporting neuron doses", async () => {
		const model = {
			id: "dosed-model",
			provider: "test",
			compat: { dosePresets: { cheese: "L43N1087+1", calm: "L12N34-0.5" } },
		} as unknown as Model;

		const initial = await buildRpcCommandArgCompletions(process.cwd(), "dose", "", model);
		expect(initial?.map(item => item.label)).toEqual(["cheese", "calm", "off"]);

		const secondToken = await buildRpcCommandArgCompletions(process.cwd(), "dose", "cheese ca", model);
		expect(secondToken?.map(item => item.value)).toEqual(["cheese calm "]);
	});

	it("registers /dose in builtin slash commands with allowArgs", () => {
		const doseCommand = BUILTIN_SLASH_COMMANDS_INTERNAL.find(cmd => cmd.name === "dose");
		expect(doseCommand).toBeDefined();
		expect(doseCommand?.allowArgs).toBe(true);
	});

	it("cancelling an aside while starting emits cancelled status and never steers main with the cancelled message", async () => {
		using dir = TempDir.createSync("omp-rpc-btw-cancel-start-");
		const gate = Promise.withResolvers<void>();
		const frames: RpcBtwOutputFrame[] = [];
		const steered: string[] = [];
		const session = makeFakeBtwSession(dir.path(), {
			onEnsureOnDisk: () => gate.promise,
			onPrompt: text => steered.push(text),
		});
		const controller = new RpcBtwController(session, frame => frames.push(frame));

		const pending = controller.askWhileWorking("cancel me before start");
		await Bun.sleep(15);
		expect(controller.cancel()).toBe(true);
		gate.resolve();

		const result = await pending;
		expect(result.accepted).toBe(true);
		expect(steered).toEqual([]);
		expect(frames.some(frame => frame.type === "btw_aside" && frame.aside.status === "cancelled")).toBe(true);
		await controller.close();
	});

	it("parameterless cancel prioritizes explicit /btw over an in-flight aside", async () => {
		using dir = TempDir.createSync("omp-rpc-btw-cancel-priority-");
		const btwGate = Promise.withResolvers<void>();
		const asideGate = Promise.withResolvers<void>();
		let ensureCount = 0;
		const frames: RpcBtwOutputFrame[] = [];
		const session = makeFakeBtwSession(dir.path(), {
			onEnsureOnDisk: () => {
				ensureCount += 1;
				return ensureCount === 1 ? asideGate.promise : btwGate.promise;
			},
		});
		const controller = new RpcBtwController(session, frame => frames.push(frame));

		const asidePending = controller.askWhileWorking("aside question");
		await Bun.sleep(15);
		const btwPending = controller.ask("explicit btw question").catch(err => err as Error);
		await Bun.sleep(15);

		// First parameterless cancel must only cancel explicit /btw, leaving aside untouched.
		expect(controller.cancel()).toBe(true);
		btwGate.resolve();
		const btwResult = await btwPending;
		expect(btwResult).toBeInstanceOf(Error);
		expect(frames.some(frame => frame.type === "btw_aside" && frame.aside.status === "cancelled")).toBe(false);

		// Second parameterless cancel now targets the aside.
		expect(controller.cancel()).toBe(true);
		asideGate.resolve();
		await asidePending;
		expect(frames.some(frame => frame.type === "btw_aside" && frame.aside.status === "cancelled")).toBe(true);
		await controller.close();
	});
});
