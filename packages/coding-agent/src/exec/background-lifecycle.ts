/**
 * What a host does with the jobs its shell commands leave running:
 * - `interactive`: results and failures reach an idle session, and the session's end stops them;
 * - `desktop`: a GUI over RPC. Results reach an idle session, but it parks, restarts and replaces
 *   the agent process under a live conversation, so ending a session never stops a process;
 * - `externalHost`: a script or embedder. Nothing resumes it after the final answer, and it never stops a process.
 */
export type BackgroundLifecycle = "interactive" | "desktop" | "externalHost";

/** Whether a finished job may start a turn of its own, so the agent can end its turn instead of waiting. */
export function resumesForJobs(lifecycle: BackgroundLifecycle | undefined): boolean {
	return lifecycle === "interactive" || lifecycle === "desktop";
}
