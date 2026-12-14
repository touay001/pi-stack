# HANDOFF: Learning Loop extension (pi-stack)

Written 2026-07-09; updated 2026-10-05 after the remaining work was completed.
Read this first, then the two source files.

## What it is

A pi extension that gives the agent durable cross-session lessons ("instincts").
Capture → score/promote → inject into context on every LLM call. Modeled after
how `progress-buffer.ts` works (same repo) — **copy its patterns, don't invent new ones.**

Loop: model calls `learn(action="add", text=...)` → instinct stored with confidence 0.5 →
relevant instincts are re-injected on future sessions when they match the current context →
each hit bumps confidence +0.1 (cap 0.95) → at ≥3 hits it can be `promote`d to global scope.

## State: COMPLETE ✅ (as of 2026-10-05)

| File | Status | Notes |
|---|---|---|
| `learning-core.ts` (152 ln) | ✅ DONE + tested | Pure logic: data model, constants, path helpers, scoring/similarity, render block, atomic store I/O. |
| `tests/learning-core.test.ts` | ✅ 20/20 green | `cd packages/pi-context && npx vitest run components/tests/learning-core.test.ts` |
| `learning-loop.ts` (~290 ln) | ✅ DONE — typechecked + live smoke-tested | Wiring only. See "Fixes applied 2026-10-05" and "How to verify". |
| `tsconfig.typecheck.json` | ✅ NEW | SDK-pinned typecheck harness (see below). |
| root `package.json` | ✅ registered | `learning-loop.ts` is in the pi extensions list. |

## Fixes applied 2026-10-05

1. **Tool `parameters` now a plain literal with `as const`** (progress-buffer's recall-tool
   pattern). The old version used `enum: INSTINCT_KINDS` (a `readonly string[]` variable) and
   no `as const` — that poisoned the whole params inference (`action?: undefined`,
   `.trim` missing on `{}`), ~14 tsc errors. With inline literal enums + `as const`, params
   infer exactly (`action: "add" | "search" | ...` required). `INSTINCT_KINDS` is still used
   at runtime for the kind fallback check.
2. **Context handler now the exact progress-buffer shape**: `event.messages.filter(...)`
   keeps `AgentMessage[]` (the old `(event.messages as unknown[])` widening broke
   `ContextEventResult`), and the injected message is `{role:"custom", customType:
   "pi-stack.learning_loop", content, display:false, timestamp}` — the old code pushed
   `role:"user"` with no customType, so its own defensive strip could never match.

## How to verify (regression harness)

- **Unit tests**: `cd packages/pi-context && npx vitest run components/tests/learning-core.test.ts`
- **Typecheck vs the REAL installed SDK** (pins `@earendil-works/pi-coding-agent` to
  `~/.npm-global/lib/node_modules/...` v1.0.2 via tsconfig `paths` — do NOT
  `npm i` the SDK to get types; a newer npm copy is where the `details`-required trap
  came from):
  `cd packages/pi-context && npx tsc -p tsconfig.typecheck.json`
  Baseline comparison: progress-buffer.ts (5 errors) vs learning-loop.ts (1 error).
  The remaining error class — `AgentToolResult.details` missing — is a known harness
  artifact that progress-buffer's own tools share; not a real bug, leave it at parity
  or fewer. Do not "fix" it by adding `details` to results.

## Smoke test results (live, 2026-10-05)

Run from repo root with `XDG_STATE_HOME=/tmp/<scratch>` (isolates the store — project
scope is keyed by cwd hash) and `pi -p --no-session --model ornith1.5-35b`:

- `add` → file lands at `$XDG_STATE_HOME/pi_stack/learning/projects/<hash>.json`, correct shape.
- near-duplicate `add` → MERGES: hits 1→2, conf 0.5→0.6, no duplicate entry.
- new session, matching prompt → model quoted the injected block verbatim:
  `• [workflow] Run vitest from extensions/pi before committing pi-stack changes (60%)`
  (proves session_start load → context scoring → custom-message → provider payload).
- `promote` without force → correctly refused (`hits=1; needs >=3`); with `text="--force"`
  → moved to `global.json`, removed from project store.
- `forget` → disk count 0.

Gotchas learned:
- **qwen2.5-coder is declared ctx 4096 in ~/.pi/agent/models.json while pi's prompt is
  ~23K tokens** — the model emits one garbage token and stops. Use ornith1.5-35b for
  extension smoke tests.
- **Verify tool outcomes from `--mode json` events or the store file, never from the
  model's prose** — ornith confabulated a "promoted successfully" reply after it had
  actually dropped the `--force` arg and been refused.

## Remaining (optional polish, not blocking)

- Caps already exist in core (`INJECT_MAX_ENTRIES = 3`, `INJECT_CHAR_CAP = 600`,
  `MERGE_SIMILARITY = 0.6`); a cap on total stored instinct count is still open.
- `promote`'s dupe-merge path (`dedupeIntoGlobal`, when a similar global entry already
  exists) has no live-test coverage — only reachable by promoting into a non-empty global
  store; exercise via unit test if touching that code.
- `/learn` TUI command is not drivable from `-p` mode; only its handler logic shares
  `refreshSync()` with the tested tool path.

## Key design decisions (already made — don't relitigate)

- Storage: JSON file per scope (`global` vs `project`, project keyed by cwd hash via
  `storePath()`). No DB.
- Injection style: ephemeral custom message in the `context` event result, `display:false`,
  namespaced `customType` `"pi-stack.learning_loop"` — same mechanism as progress-buffer;
  stripped defensively if it ever persists into messages.
- Scoring is deliberately dumb and cheap: term overlap (`scoreMatch`) + string similarity
  for merge detection (`termSimilarity`, max-containment). No embeddings, no LLM calls in
  the hot path.
- Confidence model: start 0.5, +0.1/hit, cap 0.95; `PROMOTE_HITS = 3` gate for promote;
  `INJECT_MIN_SCORE = 2` for non-promoted injection.

## Anti-loop note for any fresh session

If you need progress-buffer.ts's context-handler shape, it is quoted in full in this
repo's git history of this file's ancestors and at progress-buffer.ts ~line 670: filter
own customType → push `{role:"custom", customType, content, display:false, timestamp}`
→ `return { messages: cleaned }`. You do not need to re-read it more than once.

## Session-Summariser status (2026-10-05)

The companion session-summariser extension is **complete through Phase 4** — all four phases
delivered and verified live:

- `session-summariser.ts` + pure core in `session-summaries-core.ts`
- deterministic task-state summary at shutdown; `[PREV SESSION]` verbatim injection on next start;
  `sessions` tool (list/show/search) for full-fidelity recall of prior sessions
- config-gated LLM executive summary (`~/.config/pi_context/config.json → sessionSummaries.*`),
  auto-detects the loaded model from llama-swap `/v1/models`, graceful skip on any failure;
  `/summarise-session [--llm]`
- live two-session e2e passed (injection + `sessions show` both confirmed); LLM path produced a
  real executive summary via swift-27b; degradation paths verified clean.

Full documentation: **docs/session-summariser.md** (root of the repo). Known limitation:
`pi -p --no-session` leaves task_state empty (progress mirror degrades to `undefined.progress.json`).
