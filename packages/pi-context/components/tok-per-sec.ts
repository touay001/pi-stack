/**
 * tok/s + observability — pi footer & prime widget (one extension, two modes).
 *
 * PI (in-process TUI, ctx.ui.theme present) — replaces the footer with a
 * bracketed layout (user-specified 2026-08-17; statuses moved to line 3
 * 2026-08-23 so extension status text like context-budget's
 * `budget: off:Nt ≈K · recall:N · C:N` stops crowding the stats run — and
 * survives narrow terminals, where the old inline seg2 was dropped on
 * overflow):
 *
 *   [↑20k ↓2.5k R96k CH89.0% 63.4%/33k (auto) ] [80.8 tok/s (avg 71.7)  21k/33k 63.4%  ▓▓▓▓▓▓░░░░  ● ]
 *   ~/Projects/karousel/karousel (master)                                                              ornith1.0-35b-nvfp4
 *   budget: off:14t ≈3k · recall:2 · C:0
 *
 *   seg1  session token stats + context %/(window) + (thinking level when
 *         the model reasons; W/$ only when nonzero — local stacks show
 *         exactly the mock's segments)
 *   seg3  observability: elapsed tok/s (avg) · ⟳N · used/win % · gauge · EOS LED
 *   line2 cwd (~-shortened) + git branch, model name right-aligned
 *   line2 cwd (full path) + git branch, model name right-aligned
 *   line3 extension statuses via footerData, one dim truncated line —
 *         same convention as pi's built-in footer (omitted when empty)
 *
 * PRIME (daemon worker — ctx.ui.theme absent; setFooter is a no-op there) —
 * publishes the same observability segments as a string[] widget below the
 * editor (the only channel crossing the daemon→TUI RPC bridge; factory
 * functions are dropped by it, ANSI escapes survive). Colors via RAW_THEME
 * shim when no real theme exists. See PROGRESS_BUFFER.md for the constraint
 * archaeology.
 *
 * Shared segments (both modes):
 *   tok/s (avg)  generation speed, wall-clock between turn_start/message_end;
 *                prefixed by that wall-clock window's elapsed time (e.g.
 *                `12.4s 29.0 tok/s`), so the speed figure has its denominator
 *   ⟳N           compaction count — bold accent; the paging meter, a tick
 *                means older material moved behind the recall tool
 *   used/win %▓░ context usage, threshold-colored (green/orange/red bands)
 *   ●            EOS LED — green = clean EOS, amber = truncated/aborted,
 *                red = error, dim = mid-task/nothing yet
 *
 * All derived state (⟳ count, last stopReason, token totals) is recomputed
 * from session entries on every render, so resume/branch switches stay
 * correct without handler state.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { renderContextGauge, colorForThreshold } from "./context-gauge.js";
import { healthWatchUrl, startHealthWatch } from "./lib/llama-health.js";
import { isLocalModelProvider, STREAM_ERROR_RE } from "@pi-context/core/lib/local-provider.js";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Raw-ANSI theme shim for daemon mode. Maps the pi theme tokens this widget
 * uses onto standard SGR colors so renderContextGauge/colorForThreshold work
 * unmodified: dim ≈ prime's muted gray, accent = prime's stat-line purple.
 */
const RAW_THEME = {
  fg(token: string, text: string): string {
    const open =
      token === "success" ? "\x1b[32m"
      : token === "error" ? "\x1b[31m"
      : token === "warning" ? "\x1b[33m"
      : token === "accent" ? "\x1b[38;5;97m"
      : "\x1b[90m"; // dim / muted / default band
    return text ? `${open}${text}\x1b[0m` : "";
  },
  bold(text: string): string {
    return `\x1b[1m${text}\x1b[22m`;
  },
} as unknown as Theme;

/** Format token counts for compact display, matching the built-in footer. */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Resolve a possibly-tilde-relative workspace dir to an absolute path.
 *  pi's currentDir can come back as "~" or "~/…"; the footer should show the
 *  full path (matching what the user actually typed / cd'd into), never a
 *  tilde shortcut. Absolute paths pass through unchanged. */
function resolveCwd(cwd: string | undefined): string | undefined {
  if (!cwd || !cwd.trim()) return cwd;
  const home = homedir();
  if (cwd === "~") return home;
  if (cwd.startsWith("~/")) return join(home, cwd.slice(2));
  return cwd; // already absolute
}

/** ANSI-aware visible-width cut; appends a reset so spans can't bleed. */
function truncateVisible(line: string, width: number): string {
  if (width <= 0) return "";
  let visible = 0;
  let cutAt = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\x1b") {
      const m = /\[[0-9;]*m/.exec(line.slice(i + 1));
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    visible += 1;
    if (visible > width) {
      cutAt = i;
      break;
    }
  }
  return cutAt === -1 ? line : `${line.slice(0, cutAt)}\x1b[0m`;
}

/** Session-wide stats accumulated from entries (shared by both layouts). */
interface SessionStats {
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalCost: number;
  latestCacheHitRate: number | undefined;
  compactionCount: number;
  lastStopReason: string | undefined;
}

function scanEntries(ctx: ExtensionContext): SessionStats {
  const s: SessionStats = {
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalCost: 0,
    latestCacheHitRate: undefined,
    compactionCount: 0,
    lastStopReason: undefined,
  };
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "compaction") s.compactionCount += 1;
    if (entry.type === "message" && entry.message.role === "assistant") {
      const m = entry.message as AssistantMessage;
      if (m.stopReason) s.lastStopReason = m.stopReason;
      if (!m.usage) continue;
      s.totalInput += m.usage.input;
      s.totalOutput += m.usage.output;
      s.totalCacheRead += m.usage.cacheRead;
      s.totalCacheWrite += m.usage.cacheWrite;
      s.totalCost += m.usage.cost?.total ?? 0;
      const promptTokens = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
      s.latestCacheHitRate =
        promptTokens > 0 ? (m.usage.cacheRead / promptTokens) * 100 : undefined;
    }
  }
  return s;
}

/** EOS LED — color carries the stopReason of the branch's last message. */
function eosLed(theme: Theme, lastStopReason: string | undefined): string {
  const bold = (x: string) => (typeof theme.bold === "function" ? theme.bold(x) : x);
  const led = "●"; // U+25CF colorizes reliably (fallback faces can ignore SGR)

  return lastStopReason === "stop"
    ? theme.fg("success", bold(led))
    : lastStopReason === "error"
      ? theme.fg("error", bold(led))
      : lastStopReason === "length" || lastStopReason === "aborted"
        ? theme.fg("warning", bold(led))
        : theme.fg("dim", led);

}

export function tokPerSec(pi: ExtensionAPI): void {
  let lastTokS = 0;
  let lastElapsedSec = 0; // window the current tok/s was measured over
  let totalOutputTokens = 0;
  let totalGenSeconds = 0;
  let messageCount = 0;
  let turnStart: number | null = null;
  let refresh: (() => void) | null = null;

  pi.on("turn_start", () => {
    turnStart = Date.now();
  });

  pi.on("message_end", (event, ctx) => {
    const msg = event.message as AssistantMessage;
    if (msg?.role !== "assistant") return;
    // Repaint for every assistant message, including output-less ones
    // (stopReason "error") so the EOS LED reflects failures immediately.
    if (refresh) refresh();
    publish(ctx);

    // llama-swap health watch — a stream-cut error on a local model usually
    // means the server crashed or is swapping (live case 2026-11-06: CUDA
    // crash → "Stream ended without finish_reason" ×3 while llama-swap
    // reloaded). Surface that in the "srv" footer slot instead of leaving
    // three cryptic errors. Single-flight; auto-clears on recovery.
    if (msg.stopReason === "error" && STREAM_ERROR_RE.test(String((msg as any).errorMessage ?? ""))) {
      const url = healthWatchUrl();
      if (url && isLocalModelProvider((ctx as any)?.model)) {
        startHealthWatch({
          url,
          onStatus: (s: string | null) => ctx.ui?.setStatus?.("srv", s ?? ""),
        });
      }
    }

    const output = msg.usage?.output ?? 0;
    if (output === 0) return;

    const end = Date.now();
    const start = turnStart ?? end;
    const elapsedSec = Math.max(0.001, (end - start) / 1000);

    lastTokS = output / elapsedSec;
    lastElapsedSec = elapsedSec;
    totalOutputTokens += output;
    totalGenSeconds += elapsedSec;
    messageCount += 1;
    turnStart = end;

    if (refresh) refresh();
    publish(ctx);
  });

  // A compaction ticks the ⟳ counter — republish right away.
  pi.on("session_compact", (_event, ctx) => {
    // Reset running tok/s accumulators: the session entries have been
    // summarized/discarded, so incremental averages would be skewed by
    // pre-compaction data that no longer exists in ctx.sessionManager.
    lastTokS = 0;
    lastElapsedSec = 0;
    totalOutputTokens = 0;
    totalGenSeconds = 0;
    messageCount = 0;
    turnStart = null;
    if (refresh) refresh();
    publish(ctx);
  });

  // Initial paint + footer installation (or widget publish) after resume.
  pi.on("session_start", (_event, ctx) => publish(ctx));

  /** Compact wall-clock duration for the tok/s window: `8.4s`, `1m04s`. */
  function formatElapsed(sec: number): string {
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    // carry a 60s round-up into the minutes
    return s === 60 ? `${m + 1}m00s` : `${m}m${s.toString().padStart(2, "0")}s`;
  }

  /** tok/s text, shared by both layouts. */
  function tokText(): string {
    if (lastTokS <= 0) return "";
    let t = `${formatElapsed(lastElapsedSec)} ${lastTokS.toFixed(1)} tok/s`;
    if (messageCount > 1 && totalGenSeconds > 0) {
      t += ` (avg ${(totalOutputTokens / totalGenSeconds).toFixed(1)})`;
    }
    return t;
  }

  /**
   * seg3 — the observability run (tok/s · ⟳N · used/win % · gauge · LED).
   * Same content in the pi footer's third bracket and the prime widget line.
   */
  function composeObservability(theme: Theme, ctx: ExtensionContext, stats: SessionStats): string {
    const parts: string[] = [];
    const t = tokText();
    let v = 0;
    if (t) parts.push(theme.fg("dim", t));
    if (stats.compactionCount > 0) {
      const bold = (x: string) => (typeof theme.bold === "function" ? theme.bold(x) : x);
      parts.push(theme.fg("accent", bold(`⟳${stats.compactionCount}`)));
    }
    try {
      const usage = ctx.getContextUsage();
      if (usage && usage.percent !== null && usage.percent !== undefined) {
        const pct = Math.max(0, Math.min(100, usage.percent));
        const used =
          usage.tokens !== null && usage.tokens !== undefined
            ? usage.tokens
            : Math.round((pct / 100) * usage.contextWindow);
            v = used;
        if (used > 0){
          parts.push(colorForThreshold(theme, pct, `${formatTokens(used)}/${formatTokens(usage.contextWindow)} ${pct.toFixed(1)}%`));
          parts.push(renderContextGauge(theme, usage, { showPercent: false }));
        }
      }
    } catch {
      /* usage unavailable in this mode — omit the segment */
    }
    // EOS LED reflects the last assistant message's terminal state. Show it
    // whenever we have live context usage (v > 0) OR when an assistant message
    // has ended (a stop reason is recorded), so failures are reflected even in
    // transients where context-usage is momentarily unavailable — right after a
    // compaction (percent === null) or before any model reading exists.
    const hasLastMessage = stats.lastStopReason != null;
    if (v > 0 || hasLastMessage) {
      parts.push(eosLed(theme, stats.lastStopReason));
    }
    return parts.join("  ");
  }

  /**
   * Pick the display channel:
   *  - pi in-process TUI → custom two-line bracketed footer via setFooter
   *  - prime daemon → string[] widget below the editor
   * Discriminator: a working ctx.ui.theme exists only in the in-process TUI.
   */
  function publish(ctx: ExtensionContext): void {
    let theme: Theme | undefined;
    try {
      const t = (ctx.ui as { theme?: Theme } | undefined)?.theme;
      if (t && typeof t.fg === "function") theme = t;
    } catch {
      /* theme access throws in some modes — widget path handles it */
    }

    const setFooter = (
      ctx.ui as { setFooter?: (f: unknown) => void } | undefined
    )?.setFooter;
    if (theme && typeof setFooter === "function") {
      try {
        setFooter(buildFooterFactory(ctx));
        return;
      } catch {
        /* fall through to widget */
      }
    }

    const setWidget = (ctx.ui as { setWidget?: unknown }).setWidget;
    if (typeof setWidget !== "function") return;
    try {
      (setWidget as (k: string, c: string[], o?: { placement?: string }) => void)(
        "toks",
        [composeObservability(theme ?? RAW_THEME, ctx, scanEntries(ctx))],
        { placement: "belowEditor" }
      );
    } catch {
      /* widget surface unavailable — skip */
    }
  }

  /** Footer component factory for the pi two-line bracketed layout. */
  function buildFooterFactory(ctx: ExtensionContext) {
    return (tui: { requestRender(): void }, theme: Theme, footerData: {
      getGitBranch(): string | null;
      getExtensionStatuses(): ReadonlyMap<string, string>;
    }) => {
      refresh = () => tui.requestRender();
      return {
        invalidate() {},
        dispose() {
          refresh = null;
        },
        render(width: number): string[] {
          const stats = scanEntries(ctx);
          /** Guarded status-map read — empty map when unavailable. */
          const readStatuses = (): ReadonlyMap<string, string> => {
            try {
              return footerData.getExtensionStatuses();
            } catch {
              return new Map();
            }
          };

          // --- seg1: session token stats ---
          const seg1Parts: string[] = [];
          if (stats.totalInput) seg1Parts.push(`↑${formatTokens(stats.totalInput)}`);
          if (stats.totalOutput) seg1Parts.push(`↓${formatTokens(stats.totalOutput)}`);
          if (stats.totalCacheRead) seg1Parts.push(`R${formatTokens(stats.totalCacheRead)}`);
          if (stats.totalCacheWrite) seg1Parts.push(`W${formatTokens(stats.totalCacheWrite)}`);
          if (
            (stats.totalCacheRead > 0 || stats.totalCacheWrite > 0) &&
            stats.latestCacheHitRate !== undefined
          ) {
            seg1Parts.push(`CH${stats.latestCacheHitRate.toFixed(1)}%`);
          }
          if (stats.totalCost) seg1Parts.push(`$${stats.totalCost.toFixed(3)}`);

          // --- line2: cwd + branch, model right-aligned ---
          // Resolve pi's possibly-tilde-relative workspace to an absolute path
          // so the footer shows what the user actually cd'd into. Computed up
          // front so it can be shown even before any tokens have been generated.
          let cwd = resolveCwd(ctx.sessionManager.getCwd());
          const branch = footerData.getGitBranch();
          const left2 = theme.fg("dim", cwd + (branch ? ` (${branch})` : ""));
          const model2 = (ctx as { model?: { id?: string; reasoning?: boolean } }).model;
          const modelName = model2?.id || "no-model";
          // Thinking level appended to the model name (e.g. "qwen3.6… (medium)") —
          // getThinkingLevel lives on the pi API object, not the event ctx.
          const level = model2?.reasoning ? pi.getThinkingLevel() : null;
          const right2 = theme.fg("dim", level ? `${modelName} (${level})` : modelName);

          let line2: string;
          const leftW = stripAnsi(left2).length;
          const rightW = stripAnsi(right2).length;
          if (leftW + 2 + rightW <= width) {
            line2 = left2 + " ".repeat(Math.max(1, width - leftW - rightW)) + right2;
          } else {
            line2 = left2;
          }

          // Idle state — no assistant usage recorded yet: show the workspace/model
          // line so it is always visible (previously nothing rendered until some
          // tokens were generated). seg3's observability gauges stay hidden too.
          if (seg1Parts.length === 0) return [line2];


          // --- seg3: observability run, LED BY the budget status when present
          //     (context-budget publishes `budget: off:Nt · archive≈K · …`
          //     via setStatus; inline it just before the tok/s readout) ---
          const seg3 = (() => {
            const base = composeObservability(theme, ctx, stats);
            const budgetRaw = readStatuses().get("budget");
            if (!budgetRaw) return base;
            const budget = budgetRaw.replace(/^budget:\s*/, "");
            const cleanBudget = budget.replace(/\s+\([^)]+\)\s*$/, "").trim();
            return theme.fg("dim", "| " + cleanBudget + " | ") + base;
            //return theme.fg("dim", "| " + budget) + theme.fg("dim", " |") + base;
          })();

          const bracket = (inner: string) =>
            theme.fg("dim", " ") + inner + theme.fg("dim", " ");

          let line1 = bracket(seg1Parts
            .map((p) => (p.includes("\x1b") ? p : theme.fg("dim", p)))
            .join(theme.fg("dim", " "))) + bracket(seg3);

          // Overflow: line1 too wide → hard-cut ANSI-aware.
          if (stripAnsi(line1).length > width) line1 = truncateVisible(line1, width);

          // --- line3: remaining extension statuses (budget is inlined into
          //     seg3; progress-buffer's ▣ etc. stay here) — one dim line ---
          const lines = [line1, line2];
          const rest = [...readStatuses().entries()]
            .filter(([key]) => key !== "budget")
            .map(([, text]) => text);
          if (rest.length > 0) {
            lines.push(truncateVisible(theme.fg("dim", rest.join("  ")), width));
          }
          return lines;
        },
      };
    };
  }
}
