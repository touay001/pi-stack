# tok-per-sec — context/throughput widget for prime & pi

One status line, rendered below the input editor (in prime: directly under the
agents/model summary line):

```
12.1s 134.9 tok/s (avg 59.9)  ⟳1  13k/33k 39.4% ▓▓▓▓░░░░░░  ●
```

- **elapsed** — wall-clock duration of the window the current tok/s was
  measured over (`8.4s`, or `1m04s` past a minute): the speed figure's
  denominator, shown inline.
- **tok/s (avg)** — generation speed, wall-clock between `turn_start` /
  `message_end`; average accumulates across the session (tool-time gaps
  included — average < last is normal, not a bug).
- **⟳N** — compaction count, bold purple. A tick means everything older than
  that point now lives behind the `recall` tool.
- **13k/33k 39.4% ▓▓▓░░** — context used / window / percent from
  `ctx.getContextUsage()` (`usage.tokens` is authoritative; percent×window is
  the fallback), threshold-colored green/orange/red like pi, plus the 10-bar
  gauge from `context-gauge.ts`. Format deliberately mirrors prime's summary
  line (`13k (39%)`) so the two lines can never look contradictory.
- **● LED** — stopReason of the branch's last assistant message: green =
  clean EOS, amber = truncated/aborted, red = error, dim = mid-task or none.

## Why a widget (the prime constraints)

Verified against the prime-agent 0.7.1 bundle — this is why the obvious
approaches don't work in prime mode:

| Channel | In prime | Reason |
|---|---|---|
| `setFooter()` | **no-op** | The daemon extension binding stubs it out |
| `setStatus()` | invisible | Feeds a `FooterComponent` prime renders empty by design |
| summary-line middle | unreachable | `SubagentSummaryLine.renderInfoLine()` = left + padding + right, no hook |
| `setWidget(string[])` | ✅ | The only display channel crossing the daemon→TUI RPC bridge |

`setWidget(key, lines, { placement: "belowEditor" })` lands in prime's dock
between the summary line and the (empty) footer slot — the closest native
position to "in the footer". The bridge drops factory functions but preserves
ANSI escapes in forwarded string lines, which is why the widget colors itself.

## Colors in daemon mode

Prime runs extensions in a daemon worker where `ctx.ui.theme` is absent (and
accessing it can throw). `RAW_THEME` maps the theme tokens this widget needs
onto standard SGR codes — accent is prime's own stat-line purple (`38;5;97`).
When a real theme is available (plain pi TUI), it wins.

The LED is `●` (U+25CF), not `⬤` (U+2B24): many terminal fonts render U+2B24
through a fallback face that **ignores SGR color**, leaving the LED uncolored.
U+25CF colorizes reliably.

## History

- **setFooter version** (merged full `↑↓ R W CH% $` stats into pi's real
  footer) — preserved in git history (the parked `.bak` copy was swept in the
  2026-08-29 debris pass; recover via `git log --diff-filter=D -- '*footer-version*'`).
  Works in plain pi; useless in prime (see table above).
- **Prime-native rewrite** — source was lost in a bad save; recovered intact
  from jiti's compile cache (`/tmp/jiti/extensions-tok-per-sec.81500f74.mjs`),
  with two fixes: the `fmtTokens` top scale (typo divided by 1e9 → `G`;
  restored pi's `M`) and a guard so a missing `getContextUsage()` cannot kill
  the whole line.

## Testing

`tmp/toks-widget-test.mjs` (run with `node`, jiti-resolves like pi's loader;
19 assertions): placement, string[] publish, ANSI survival, RAW_THEME
fallback, real-theme preference, ⟳/stopReason derivation from session
entries, `usage.tokens` formatting, LED colors, missing-`setWidget`
tolerance. Full-suite load check: `tmp/` sibling harness `load-all` pattern —
all extensions must register without duplicates.

Loaded automatically from `~/.pi/agent/extensions/` (single `.ts` file,
type-only pi imports, hand-written schemas — see the file header).
