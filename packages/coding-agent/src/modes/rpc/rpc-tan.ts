import { MCPManager } from "../../mcp/manager";
import type { AgentSession } from "../../session/agent-session";
import { TanCommandController } from "../controllers/tan-command-controller";
import type { EventBus } from "../../utils/event-bus";
import type { InteractiveModeContext } from "../types";

/** Start the existing /tan engine without constructing a terminal UI; `subagentEventBus` carries its progress to the client. */
export async function startRpcTan(
	session: AgentSession,
	work: string,
	subagentEventBus?: EventBus,
): Promise<{ jobId: string }> {
	let diagnostic = "Unable to dispatch background tan.";
	const context = {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		mcpManager: MCPManager.instance(),
		subagentEventBus,
		showStatus: (message: string) => {
			diagnostic = message;
		},
		showError: (message: string) => {
			diagnostic = message;
		},
		// The RPC client rehydrates after the command response; no terminal
		// transcript exists to rebuild in the sidecar process.
		rebuildChatFromMessages: () => {},
		dispatchTangent: () => ({
			start: () => {},
			[Symbol.dispose]: () => {},
		}),
	} as unknown as InteractiveModeContext;
	const jobId = await new TanCommandController(context).start(work);
	if (!jobId) throw new Error(diagnostic);
	return { jobId };
}
