import type { ImageContent } from "@oh-my-pi/pi-ai";
import { CollabGuestLink } from "../../collab/guest";
import { CollabHost } from "../../collab/host";
import type { CollabModelControl } from "../../collab/protocol";
import type { ExtensionUIDialogOptions, ExtensionUISelectItem } from "../../extensibility/extensions";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { EventBus } from "../../utils/event-bus";
import { cfgCollabRelayUrl, cfgCollabWebUrl } from "../../collab/settings";
import type { InteractiveModeContext } from "../types";
import type { RpcCollabState, RpcCommand } from "./rpc-types";

/** Read-only collaboration permits inspection and local export, but no session mutation. */
export function isReadOnlyCollabCommand(type: RpcCommand["type"]): boolean {
	return (
		type.startsWith("get_") ||
		type.startsWith("list_") ||
		type.startsWith("preview_") ||
		// Terminals run on this machine and never touch the shared session.
		type.startsWith("terminal_") ||
		[
			"negotiate_protocol",
			"set_host_tools",
			"set_host_uri_schemes",
			"set_subagent_subscription",
			"collab_leave",
			"export_html",
		].includes(type)
	);
}

interface RpcCollabControllerOptions {
	session: AgentSession;
	eventBus?: EventBus;
	output(event: AgentSessionEvent | object): void;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	select(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined>;
	edit(title: string, prefill?: string, dialogOptions?: ExtensionUIDialogOptions): Promise<string | undefined>;
}

interface CollabStatusSegment {
	role: "host" | "guest";
	participantCount: number;
}

function normalizeRelayUrl(value: string): string {
	return value.includes("://") ? value : `wss://${value}`;
}

/** Adapts the collab transport's TUI context seam to RPC events and dialogs. */
export class RpcCollabController {
	readonly #options: RpcCollabControllerOptions;
	readonly #ctx: InteractiveModeContext;
	#host: CollabHost | undefined;
	#guest: CollabGuestLink | undefined;

	constructor(options: RpcCollabControllerOptions) {
		this.#options = options;
		this.#ctx = this.#buildContext();
	}

	get isGuest(): boolean {
		return this.#guest !== undefined && this.#ctx.collabGuest === this.#guest;
	}

	get state(): RpcCollabState {
		const host = this.#host;
		if (host && !host.ending) {
			return {
				role: "host",
				readOnly: false,
				link: host.link,
				viewLink: host.viewLink,
				webLink: host.webLink,
				webViewLink: host.webViewLink,
				participants: host.participants,
			};
		}
		const guest = this.isGuest ? this.#guest : undefined;
		if (guest) {
			return {
				role: "guest",
				readOnly: guest.readOnly,
				participants: guest.state?.participants ?? [],
			};
		}
		return { role: null, readOnly: false, participants: [] };
	}

	async start(relayUrl?: string): Promise<RpcCollabState> {
		if (!this.isGuest) this.#guest = undefined;
		if (this.#guest) throw new Error("Leave the current collab session before hosting");
		if (this.#host?.ending) await this.#retireHost(this.#host);
		if (this.#host) return this.state;
		const configured = relayUrl?.trim() || cfgCollabRelayUrl.get(this.#options.session.settings) || "";
		if (!configured) throw new Error("No relay configured. Set collab.relayUrl or provide a relay URL.");
		const host: CollabHost = new CollabHost(this.#ctx, {
			onEnded: () => {
				if (this.#host === host) this.#publishState();
			},
		});
		await host.start(normalizeRelayUrl(configured), cfgCollabWebUrl.get(this.#options.session.settings) || "");
		this.#host = host;
		this.#ctx.collabHost = host;
		this.#publishState();
		return this.state;
	}

	async join(link: string): Promise<RpcCollabState> {
		if (!this.isGuest) this.#guest = undefined;
		if (this.#host?.ending) await this.#retireHost(this.#host);
		if (this.#host) throw new Error("Stop hosting before joining another collab session");
		if (this.#guest) return this.state;
		const trimmed = link.trim();
		if (!trimmed) throw new Error("A collab link is required");
		const guest = new CollabGuestLink(this.#ctx);
		await guest.join(trimmed);
		this.#guest = guest;
		this.#publishState();
		return this.state;
	}

	async leave(): Promise<RpcCollabState> {
		const guest = this.#guest;
		if (guest) {
			this.#guest = undefined;
			await guest.leave("left");
		}
		const host = this.#host;
		if (host) {
			this.#host = undefined;
			await host.stop("host stopped");
		}
		this.#ctx.setCollabGuest(undefined);
		this.#ctx.collabHost = undefined;
		this.#publishState();
		return this.state;
	}

	sendPrompt(text: string, images?: ImageContent[]): boolean {
		if (!this.isGuest || !this.#guest) return false;
		this.#guest.sendPrompt(text, images);
		return true;
	}

	sendAbort(): boolean {
		if (!this.isGuest || !this.#guest) return false;
		this.#guest.sendAbort();
		return true;
	}

	get guestState() {
		return this.isGuest ? this.#guest?.state : undefined;
	}

	modelControl(control: CollabModelControl) {
		return this.isGuest ? this.#guest?.modelControl(control) : undefined;
	}

	sendRunControl(action: "resume" | "deliver-queue"): boolean {
		if (!this.isGuest || !this.#guest) return false;
		this.#guest.sendRunControl(action);
		return true;
	}

	abortRemoteAgent(agentId: string): boolean {
		if (!this.isGuest || !this.#guest) return false;
		this.#guest.hubRemote.kill(agentId);
		return true;
	}

	reviveRemoteAgent(agentId: string): boolean {
		if (!this.isGuest || !this.#guest) return false;
		this.#guest.hubRemote.revive(agentId);
		return true;
	}

	async dispose(): Promise<void> {
		// Nothing to tear down (and no state change to publish) without a collab session.
		if (!this.#guest && !this.#host) return;
		await this.leave();
	}

	async #retireHost(host: CollabHost): Promise<void> {
		await host.stop("host stopped");
		if (this.#host === host) this.#host = undefined;
	}

	#publishState(restored = false): void {
		this.#options.output({ type: "collab_state", state: this.state, restored });
	}

	#buildContext(): InteractiveModeContext {
		const { session, eventBus } = this.#options;
		const clearable = { clear: () => {}, disposeChildren: () => {} };
		const pendingTools = new Map();
		let joined: CollabGuestLink | undefined;
		const context = {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			eventBus,
			collabHost: undefined,
			get collabGuest() {
				return joined;
			},
			setCollabGuest: (guest: CollabGuestLink | undefined) => {
				joined = guest;
				session.setCollabReplica(guest !== undefined);
			},
			statusLine: {
				setCollabStatus: (_status: CollabStatusSegment | null) => this.#publishState(),
				facts: () => {
					const usage = session.getContextUsage();
					return {
						context: {
							tokens: usage?.tokens ?? 0,
							window: usage?.contextWindow ?? session.model?.contextWindow ?? 0,
						},
					};
				},
				getCachedContextBreakdown: () => session.getContextBreakdown() ?? {},
				invalidate: () => {},
				refresh: () => {},
				resetActiveTime: () => {},
				markActivityStart: () => {},
				markActivityEnd: () => {},
			},
			ui: {
				requestRender: () => {},
				requestComponentRender: () => {},
				setFocus: () => {},
			},
			chatContainer: clearable,
			pendingMessagesContainer: clearable,
			pendingShellContainer: clearable,
			statusContainer: clearable,
			pendingTools,
			clearTransientSessionUi: () => pendingTools.clear(),
			clearWorking: () => {},
			ensureWorkingRow: () => {},
			compactionQueuedMessages: [],
			streamingComponent: undefined,
			streamingMessage: undefined,
			loadingAnimation: undefined,
			autoCompactionLoader: undefined,
			retryLoader: undefined,
			eventController: {
				dispatchMainEvent: async (event: AgentSessionEvent) => {
					this.#options.output(event);
				},
				// Run status, terminal progress, and working rows are the TUI's: the client
				// follows the host's run from the events and `collab_state` it is sent.
				reconcileMainRun: () => {},
				reconcileHostViewActivity: async () => {},
				resetMainRun: () => {},
				takeDisplaceableComponents: () => [],
				resetTranscriptAnchors: () => {},
			},
			showStatus: (message: string) => this.#options.notify(message, "info"),
			showError: (message: string) => this.#options.notify(message, "error"),
			showHookSelector: (
				title: string,
				options: ExtensionUISelectItem[],
				dialogOptions?: ExtensionUIDialogOptions,
			) => this.#options.select(title, options, dialogOptions),
			showHookEditor: (title: string, prefill?: string, dialogOptions?: ExtensionUIDialogOptions) =>
				this.#options.edit(title, prefill, dialogOptions),
			ensureLoadingAnimation: () => {},
			updatePendingMessagesDisplay: () => {},
			syncRunningSubagentBadge: () => {},
			resetObserverRegistry: () => {},
			updateEditorBorderColor: () => {},
			renderInitialMessages: () => this.#publishState(true),
			reloadTodos: async () => {},
			handleResumeSession: async (sessionFile: string) => {
				await session.switchSession(sessionFile);
				this.#publishState(true);
			},
		} as unknown as InteractiveModeContext;
		return context;
	}
}
