/**
 * Pi extension helper: a 10-bar context-usage gauge.
 *
 * Renders a compact progress bar showing how full the active model's context
 * window is, color-coded by threshold so you can spot a near-full context at a
 * glance:
 *
 *   0–50%   green  (theme.fg("success")) — plenty of room
 *   51–75%  orange (theme.fg("warning")) — getting tight
 *   76–100% red    (theme.fg("error"))   — compact soon
 *
 * Example output (32.5%):  ▓▓▓░░░░░░░ 32.5%
 *   ▓ = filled bar (3 of 10), colored by threshold
 *   ░ = empty bar, dimmed
 *
 * This module is intentionally framework-light: it exports ONE pure function
 * and registers no events, no tools, no commands. It is consumed by
 * tok-per-sec.ts, which already owns the footer via ctx.ui.setFooter(). Since
 * setFooter() is a single global slot (last call wins), a second extension
 * calling setFooter() would clobber the tok/s segment — so the gauge is
 * appended inside tok-per-sec.ts's footer render() instead. See that file's
 * `render(width)` for the single insertion point.
 *
 * Refresh cadence: tok-per-sec.ts calls needsFooterRefresh() (which triggers
 * tui.requestRender()) on every message_end, and the footer re-runs render()
 * on every TUI paint. Because this function reads ctx.getContextUsage() fresh
 * each render, the gauge updates automatically after every turn — no event
 * wiring lives in this file.
 *
 * Loaded as a peer of tok-per-sec.ts from ~/.pi/agent/extensions/.
 */
import type { Theme, ContextUsage, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Number of segments in the gauge. Each represents 10% of the context window. */
const TOTAL_BARS = 10;

/** Filled segment character (medium shade). */
const FILLED_CHAR = "▓";
/** Empty segment character (light shade). */
const EMPTY_CHAR = "░";

/**
 * Truecolor SGR sequence for orange (#ff8c00), used for the 51–75% band.
 *
 * Why direct color instead of theme.fg("warning"): the default pi themes define
 * the "warning" token as yellow (#ffff00), but the spec calls for orange here.
 * theme.fg() only accepts theme color tokens, not arbitrary hex, so the middle
 * band is colored directly. All terminals pi targets support 24-bit color (see
 * themes.md "Terminal Compatibility"). Green and red still follow the active
 * theme since those tokens already render as intended.
 */
const ORANGE_OPEN = "\x1b[38;2;255;140;0m";
/** Reset SGR sequence, appended after a direct-color span. */
const ANSI_RESET = "\x1b[0m";

/**
 * Color a string with the threshold color for a given percentage.
 *
 * Thresholds (per spec):
 *   0–50  → green  (theme "success" token)
 *   51–75 → orange (direct truecolor #ff8c00; theme "warning" is yellow)
 *   76+   → red    (theme "error" token)
 *
 * @param theme  Active pi Theme (for green/red tokens).
 * @param pct    Clamped percentage 0–100.
 * @param text   Text to wrap with the band's color.
 */
export function colorForThreshold(theme: Theme, pct: number, text: string): string {
  if (pct <= 50) return theme.fg("success", text);
  if (pct <= 75) return ORANGE_OPEN + text + ANSI_RESET;
  return theme.fg("error", text);
}

/**
 * Render the context-usage gauge as a single ANSI-colored string, ready to be
 * dropped into a footer line (or any other `string[]` render output).
 *
 * Returns something like:
 *   "\x1b[32m▓▓▓\x1b[0m\x1b[90m░░░░░░░\x1b[0m\x1b[90m \x1b[0m\x1b[32m32.5%\x1b[0m"
 * (the exact ANSI codes depend on the active theme's success/dim colors).
 *
 * Nullable inputs are handled gracefully so the footer never throws:
 *   - usage === undefined      → no model / no context window yet
 *   - usage.percent === null   → right after compaction, before next response
 *   In both cases a fully-dim placeholder bar with "?%" is returned.
 *
 * @param theme  Active pi Theme (provides fg(colorToken, text)).
 * @param usage  Current ContextUsage, or undefined.
 * @param opts.showPercent  Set false to render the bar without the trailing
 *   numeric label — for callers that already display the exact percentage as
 *   text beside the bar (tok-per-sec.ts does: "37.5%/16k ▓▓▓░░"). Defaults
 *   true (label included).
 */
export function renderContextGauge(
  theme: Theme,
  usage: ContextUsage | undefined,
  opts?: { showPercent?: boolean },
): string {
  const showPercent = opts?.showPercent !== false;

  // --- Resolve the percentage, guarding every nullable layer ---
  // getContextUsage() returns undefined when there's no model or no context
  // window; .percent is null right after compaction (before the next LLM
  // response gives a fresh usage figure). Either way we can't draw a real bar.
  const rawPercent = usage?.percent;
  if (rawPercent === undefined || rawPercent === null) {
    const emptyBar = EMPTY_CHAR.repeat(TOTAL_BARS);
    return theme.fg("dim", `${emptyBar}${showPercent ? " ?%" : ""}`);
  }

  // Clamp defensively — percent should already be 0–100, but a provider
  // returning a slightly-oversized usage shouldn't blow up the layout.
  const pct = Math.max(0, Math.min(100, rawPercent));

  // --- Bar geometry ---
  // Math.round(32.5 / 10) = 3 filled bars. Edge cases:
  //   pct === 0   → 0 filled (all empty, green since 0 ≤ 50)
  //   pct === 100 → 10 filled (all filled, red)
  const filled = Math.round(pct / TOTAL_BARS);
  const filledBars = FILLED_CHAR.repeat(filled);
  const emptyBars = EMPTY_CHAR.repeat(TOTAL_BARS - filled);

  // --- Coloring ---
  // Filled bars + numeric label share the threshold color; empty bars are dim
  // so the active region reads as the "foreground" against the dim remainder.
  const label = showPercent ? ` ${pct.toFixed(1)}%` : "";

  return (
    colorForThreshold(theme, pct, filledBars) +
    theme.fg("dim", emptyBars) +
    colorForThreshold(theme, pct, label)
  );
}

/**
 * No-op default factory.
 *
 * pi auto-discovers every ~/.pi/agent/extensions/*.ts file and requires each to
 * export a default factory function — otherwise it rejects the file with
 * "Extension does not export a valid factory function". This module is a pure
 * helper (no events/tools/commands of its own): the gauge is driven entirely by
 * tok-per-sec.ts importing renderContextGauge/colorForThreshold. So the factory
 * intentionally registers nothing and does nothing. It exists only to satisfy
 * pi's loader so the named exports stay importable.
 */
export default function contextGauge(_pi: ExtensionAPI): void {
  // Intentionally empty. See JSDoc above.
}
