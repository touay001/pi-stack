/**
 * Prime Agent extension: tokens-per-second (tok/s) + observability widget.
 *
 * Prime's stat line (← agents/resume  model • level … 4.7k (2%)) is rendered
 * by SubagentSummaryLine, which has no extension hook. setFooter() only
 * controls Prime's empty FooterComponent slot, so it can't display anything.
 * Instead this extension publishes via ctx.ui.setWidget(), which renders a
 * line below the editor — a placement the extension API actually supports.
 *
 * Line layout (ports the pi footer from ~/.pi/agent/extensions/tok-per-sec.ts):
 *
 *   134.9 tok/s (avg 59.9)  ⟳1  37.5%/16k ▓▓▓▓░░░░░░  ⬤
 *
 * Colors: prime runs extensions in a daemon worker — ctx.ui.theme is absent
 * there (and its setWidget only forwards string[], silently dropping factory
 * functions). ANSI escapes DO survive the daemon→TUI bridge, so the line is
 * published as string[] colored via the RAW_THEME shim (standard SGR codes,
 * accent matched to prime's own stat-line purple). If a real theme is ever
 * available (in-process contexts), it is preferred instead.
 *
 * Segments:
 *   tok/s (avg)  generation speed, wall-clock between turn_start/message_end
 *   ⟳N           compaction count — bold accent; the paging meter, a tick
 *                means older material moved behind the recall tool
 *   ctx%/win ▓░  context usage against the (half-window) configured window,
 *                threshold-colored like pi (green/orange/red bands)
 *   ⬤            EOS LED — large circle so it reads at a glance:
 *                green = clean EOS, amber = truncated/aborted, red = error,
 *                dim = mid-task (toolUse) or nothing yet
 *
 * All state (⟳ count, last stopReason) is re-derived from session entries on
 * every publish, so resume/branch switches stay correct without handler
 * state. Republishes on message_end (including output-less error messages),
 * session_compact, and session_start.
 *
 * Loaded automatically from ~/.prime/agent/extensions/.
 */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { renderContextGauge, colorForThreshold } from "./context-gauge";

/**
 * Raw-ANSI theme shim. Prime runs extensions in a daemon worker whose
 * ExtensionUIContext has NO `theme` property (and `ctx.ui.theme` access can
 * even throw in some modes) — so we cannot rely on theme tokens there. The
 * widget is published as a plain string[] (the only form that crosses the
 * daemon→TUI RPC bridge; factory functions are silently dropped by it), and
 * ANSI escapes DO survive that bridge. This shim maps the pi theme tokens we
 * use onto standard SGR colors so renderContextGauge/colorForThreshold work
 * unmodified: dim ≈ prime's muted gray, accent matches prime's own purple
 * (38;5;97, observed in its stat line).
 */
const RAW_THEME: Theme = {
	fg: (token, text) => {
		const open =
			token === "success" ? "\x1b[32m" :
			token === "error" ? "\x1b[31m" :
			token === "warning" ? "\x1b[33m" :
			token === "accent" ? "\x1b[38;5;97m" :
			"\x1b[90m"; // dim / muted / default band
		return text ? `${open}${text}\x1b[0m` : "";
	},
	bold: (text) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

export default function tokPerSec(pi: ExtensionAPI): void {
	let lastTokS = 0;
	let totalOutputTokens = 0;
	let totalGenSeconds = 0;
	let messageCount = 0;
	let turnStart: number | null = null;

	pi.on("turn_start", () => {
		turnStart = Date.now();
	});

	pi.on("message_end", (event, ctx) => {
		const msg = event.message as AssistantMessage;
		if (msg?.role !== "assistant") return;
		// Repaint for every assistant message, including output-less ones
		// (stopReason "error") so the EOS LED reflects failures immediately.
		publish(ctx);

		const output = msg.usage?.output ?? 0;
		if (output === 0) return;

		const end = Date.now();
		const start = turnStart ?? end;
		const elapsedSec = Math.max(0.001, (end - start) / 1000);

		lastTokS = output / elapsedSec;
		totalOutputTokens += output;
		totalGenSeconds += elapsedSec;
		messageCount += 1;
		turnStart = end;

		publish(ctx);
	});

	// A compaction ticks the ⟳ counter — republish right away.
	pi.on("session_compact", (_event, ctx) => publish(ctx));

	// Initial paint + correct values after resume (entries scan).
	pi.on("session_start", (_event, ctx) => publish(ctx));

	/** Build the colored widget line from live state (called at render time). */
	function composeLine(theme: Theme, ctx: ExtensionContext): string {
		// bold() is optional on some themes.
		const bold = (s: string) => (typeof theme.bold === "function" ? theme.bold(s) : s);

		const parts: string[] = [];

		// --- tok/s ---
		if (lastTokS > 0) {
			let tokStr = `${lastTokS.toFixed(1)} tok/s`;
			if (messageCount > 1 && totalGenSeconds > 0) {
				const avg = totalOutputTokens / totalGenSeconds;
				tokStr += ` (avg ${avg.toFixed(1)})`;
			}
			parts.push(theme.fg("dim", tokStr));
		}

		// --- ⟳ compaction count + ctx% + EOS LED, derived from entries ---
		let compactionCount = 0;
		let lastStopReason: string | undefined;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "compaction") compactionCount += 1;
			if (entry.type === "message" && entry.message.role === "assistant") {
				const m = entry.message as AssistantMessage;
				if (m.stopReason) lastStopReason = m.stopReason;
			}
		}
		// Bold + accent (not dim like neighbors): a tick means "recall now
		// owns everything before this point" — it must be glanceable.
		if (compactionCount > 0) parts.push(theme.fg("accent", bold(`⟳${compactionCount}`)));

		// --- Context %/window text + gauge, threshold-colored like pi ---
		const usage = ctx.getContextUsage();
		if (usage && usage.percent !== null) {
			const pct = Math.max(0, Math.min(100, usage.percent));
			const text = `${pct.toFixed(1)}%/${fmtTokens(usage.contextWindow)}`;
			parts.push(colorForThreshold(theme, pct, text));
			// Bar without its own label — the text beside it has the number.
			parts.push(renderContextGauge(theme, usage, { showPercent: false }));
		}

		// --- EOS LED (large circle; color carries the state) ---
		const ledChar = "⬤"; // U+2B24 — visibly larger than ● in most fonts
		const led =
			lastStopReason === "stop"
				? theme.fg("success", bold(ledChar))
				: lastStopReason === "error"
					? theme.fg("error", bold(ledChar))
					: lastStopReason === "length" || lastStopReason === "aborted"
						? theme.fg("warning", bold(ledChar))
						: theme.fg("dim", ledChar);
		parts.push(led);

		return parts.join("  ");
	}

	/**
	 * Publish the widget as a plain string[]. CONSTRAINTS (both verified
	 * against the prime bundle + PTY captures): the daemon→TUI RPC bridge only
	 * forwards string arrays (factory functions are silently dropped), and it
	 * DOES preserve ANSI escapes in those lines. Theme: prefer ctx.ui.theme
	 * when actually present and working (in-process TUI contexts); otherwise
	 * the RAW_THEME shim keeps full coloring in daemon mode.
	 */
	function publish(ctx: ExtensionContext) {
		const setWidget = (
			ctx.ui as { setWidget?: (key: string, content: unknown, options?: unknown) => void } | undefined
		)?.setWidget;
		if (typeof setWidget !== "function") return;

		let theme: Theme = RAW_THEME;
		try {
			const t = (ctx.ui as { theme?: Theme } | undefined)?.theme;
			if (t && typeof t.fg === "function") theme = t;
		} catch {
			/* theme access throws in some modes — shim covers it */
		}

		try {
			setWidget("toks", [composeLine(theme, ctx)], { placement: "belowEditor" });
		} catch {
			/* widget surface unavailable — skip */
		}
	}
}



/** Compact token-count formatting, matching pi's footer (e.g. 16k, 98k). */
function fmtTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 1000000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1000000).toFixed(1)}M`;
}
