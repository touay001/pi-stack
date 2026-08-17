/**
 * Pi extension: a `/clear` command to clear the current context.
 *
 * Motivation: pi has no built-in /clear. The closest built-ins are /new
 * (start a new session) and /compact (summarize in place). Users coming from
 * Claude Code, gemini-cli, aichat, etc. expect /clear to wipe context and
 * start fresh — this provides that familiar alias.
 *
 * Semantics: pi has no "wipe current session in place" primitive — the context
 * IS the session history, and the model has no state separate from it. So
 * /clear delegates to ctx.newSession(), starting a brand-new session file.
 * The old session is NOT destroyed: it stays on disk and remains reachable
 * via /resume and /tree. This is exactly what /new does; /clear is an alias
 * with more familiar naming and clearer intent.
 *
 * STALENESS GOTCHA: ctx.newSession() replaces the active session, which
 * INVALIDATES the command's ctx ("This extension ctx is stale after session
 * replacement"). Two consequences:
 *   1. Read anything you need from the old ctx (e.g. counting entries) BEFORE
 *      the newSession() call.
 *   2. Any post-replacement work (notifications etc.) must run inside the
 *      withSession callback, which receives a FRESH ReplacedSessionContext.
 *   The `cancelled` return path is the exception: if newSession() was
 *   cancelled, no replacement happened and the old ctx is still valid.
 *
 * Guard: refuses to run while the agent is streaming (isIdle() === false) to
 * avoid interrupting an in-flight tool call or generation. Tell the user to
 * press Esc first or wait.
 *
 * Usage:
 *   /clear    discard current context and start a new empty session
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";


/** ui.notify can be unavailable in prime's daemon worker — degrade, never throw. */
function safeNotify(ctx: { ui?: { notify?: (m: string, l?: string) => void } }, msg: string, level?: string): void {
  try {
    ctx.ui?.notify?.(msg, level as never);
  } catch {
    console.log(msg);
  }
}
export default function clearCommand(pi: ExtensionAPI): void {
  pi.registerCommand("clear", {
    description: "Clear context — start a new empty session (old session saved)",
    handler: async (_args, ctx) => {
      // Don't interrupt an in-flight generation or tool call. The user can
      // press Esc to abort first, then re-run /clear.
      if (!ctx.isIdle()) {
        safeNotify(ctx, 
          "Agent is busy — press Esc to abort (or wait), then run /clear again",
          "warning",
        );
        return;
      }

      // Count what we're about to leave behind BEFORE newSession() invalidates
      // this ctx. Only message entries are user-facing context; other entry
      // types (tool calls, etc.) are part of those turns.
      let messages = 0;
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "message") messages++;
      }
      const summary =
        messages > 0
          ? `Cleared ${messages} message${messages === 1 ? "" : "s"} — fresh session started`
          : "Fresh session started";

      // Start a fresh session. IMPORTANT: ctx.newSession() replaces the active
      // session, which INVALIDATES this ctx (the error "ctx is stale after
      // session replacement"). All post-replacement work must run inside the
      // withSession callback, which receives a FRESH ReplacedSessionContext.
      // The old session persists on disk for /resume and /tree.
      const result = await ctx.newSession({
        withSession: async (newCtx) => {
          newCtx.ui.notify(summary, "info");
        },
      });

      // User dismissed the new-session confirmation (if any). The old ctx is
      // still valid here because newSession() was cancelled — no replacement
      // happened.
      if (result.cancelled) {
        safeNotify(ctx, "Clear cancelled", "info");
      }
    },
  });
}
