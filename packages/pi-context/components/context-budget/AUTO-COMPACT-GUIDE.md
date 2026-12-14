# Auto-Compact (B″) — Feature Guide

**Feature:** rate-limited programmatic compaction as the automatic escape from floor-bound state.
**Companion doc:** `FLOOR-LOOP-FIX.md` (full diagnosis, A/B′/D design rationale). This guide covers the problem end-to-end and where things stand.
**Last updated:** 2026-10-08 — review round: trigger discriminator fixed (§2), abort semantics documented (§2), host-missing boot warn added (§6.4), log sink env-gated (§4). Unit-green; **live e2e verification still pending**.

---

## 1. The Problem

### Symptom

In long, tool-heavy sessions the extension enters an endless mitigation cycle and pi appears stuck ("Working…" forever):

```
[budget-manager] Deficit identified: 26207 tokens over target limit...
⚠️ layer 1 (tool-truncate) activated (~5749 saved)
Target line not achieved via secondary reductions. Launching Layer 4 core offload...
Layer 4 wave 1: archived 4 turns (~1636 saved), deficit now 18822
⚠ anti-loop guard: 3 consecutive non-converging passes — suppressing for 90s... [repeats]
```

### Root cause

The mitigation target line can sit **below the session's un-trimmable floor**. Part of every prompt is exempt from trimming by design (protected recent window, pinned head units, recall-hot turns; plus system prompt + manifest + tool schemas that ride in provider usage but are never part of our trimmable view). In long sessions on small-window models that floor alone exceeds the target line (~45% of effective capacity), so the deficit is **mathematically unreachable** — no number of offload waves clears it.

The pre-existing anti-loop guard only *delays* Layer-4 launches (90 s cooldown); it never concludes "nothing left to do here", so the identical cycle repeats forever: perpetual ledger reads, log churn, stuck spinner. And there was **no escape**: pi-native compaction is OFF by design in this stack (the extension replaces it), so even a `recommendCompaction` bypass can't fire. The only exit was manual `/compact`.

## 2. The Approach

The fix has two halves: stop the loop, then provide an automatic escape when the bound state genuinely needs one.

### Half 1 — Make floor-bound terminal (A + B′ + D)

- **A · Floor-aware achievable line.** Measure deficit against what this call can *actually* reach: `achievableLine = max(targetLine, protectedTokens + overheadEstimate) + hysteresis`. When the floor ≥ target line, the deficit converges to its true minimum and L4 launches stop.
- **B′ · Terminal bound state.** One ⚖️ "floor-bound" warn per episode; activation logging goes quiet while bound; further launches suppressed. Re-engages on ×1.25 deepening or hard overflow; releases when usage drops back under the target line (or any successful archive).
- **D · Hard-overflow de-protection tier.** When utilization threatens *actual capacity* (`≥ criticalUp`), protection shrinks to keepRecent=2 so real progress is guaranteed — A/B′ only pause against target-line deficit, never against hard overflow.

### Half 2 — B″: automatic escape (this feature)

Floor-bound is terminal for the offload layers, so on **bound entry** the gate may fire one programmatic compaction — but only the flavor where the floor itself is the problem (`floorBoundEntry` **and** `floorAboveTargetLine`, see `shouldAutoCompactOnEntry` in floor-guard.ts):

1. Handler detects bound-entry conditions **with the un-trimmable floor at/above the target line** → ⚖️ one-shot warn. The *other* entry flavor — floor below the line, deficit already tamed by per-call L1 stubbing (the designed normal steady state of a long tool-heavy session) — enters bound state quietly but **never fires**: pi's `compact()` aborts the in-flight turn without retrying it (manual-compaction semantics, `willRetry=false`), and killing a healthy turn to fix an already-tamed prompt is a bad trade. Regression-pinned in `tests/floor-guard.test.ts`.
2. `AutoCompactGate.evaluate()` checks limits — **max-per-session cap first**, then cooldown (see §3). If denied, behavior degrades exactly to B′ (quiet, safe, large prompt).
3. `recordFiring()` is called **before** the compact — a failed compaction consumes its slot, so failures can only retry after the full cooldown and never tight-loop against a broken path.
4. A relaxed Layer-4 wave archives everything still eligible into the ledger **verbatim first** (fidelity before any lossy rewrite).
5. `ctx.compact()` lets pi rewrite its own session storage; the progress buffer supplies a deterministic `CompactionResult` on `session_before_compact`, so pi's lossy LLM summary is skipped entirely.

**User-visible cost of one firing (verified against pi 1.0.4 source; updated 2026-10-09):** `ctx.compact()` routes to pi's manual-compaction path, which *"aborts the current agent operation first"* and *"never retries or continues the interrupted agent turn"* — in pi itself. The `session_compact` handler now **auto-continues** (bare `pi.sendUserMessage`, no `deliverAs`): gate escapes always resume; manual `/compact` resumes when it interrupted a live turn (detected by `agent_end` recency < 10 s — the abort's own `agent_end` lands < 1 s before `session_compact` on the deterministic no-LLM path). The response being generated is killed and then re-issued as "Continue the interrupted work…" — no user re-prompt. The §2 discriminator still matters: idle compacts (last `agent_end` older than the window) do NOT auto-continue, by design.

### Fidelity triple-cover

1. Verbatim ledger rows from the pre-compact flush — `budget.recall` returns full content post-compaction.
2. Deterministic compaction result (no LLM summarization of discarded turns).
3. Discarded messages archived to `<sessionFile>.archive.jsonl`.

### Lifecycle & race safety

- `session_compact` clears bound state + the one-shot suppressed flag (also correct for manual `/compact`).
- `session_compact_failed` **retains** bound state — the loop fuel is still there. (Field fix 2026-10-08: pi sends `errorMessage`, not `error` — the warn now prints the actual error.)
- The B′ release leg counts only *wave* archives, so a flush-only call enters rather than releases bound state.
- No re-created compaction race: pi's own auto-compaction stays disabled; our trigger fires on floor-bound entry — a usage-vs-target-line condition pi never sees.

## 3. The Gate (exact contract)

`auto-compact-gate.ts` — one `AutoCompactGate` per sessionId, pure, injectable clock:

| Limit | Default | Purpose |
|---|---|---|
| `cooldownMs` | **10 min** | Min wall-clock gap between firings; sized to exceed worst-case compact duration so it doubles as the in-flight guard (pi exposes no `isCompacting()`) |
| `maxPerSession` | **3** | Hard cap on storage rewrites per process lifetime — beyond it a human decides (`/compact`). A pi restart grants fresh budget, consistent with other per-session state |

**Fire condition (2026-10-09):** floor-bound entry AND floor ≥ target line AND **current utilization ≥ `triggerUtilization`** — the budget-manager's pressure gate. Without it, large-window sessions hit floor-bound entry at ~45% utilization (protected recent window + pinned head + system/manifest/tools overhead sitting above the 45% target line) and compacted far too early: on a 128K window that meant storage rewrites at ~50–60K tokens, burning scarce per-session fire budget before real capacity pressure ever arrived — which is exactly why marathon sessions ended with manual `/compact` as the only escape when the model looped.

Evaluation order: permanent constraint (cap) first, near-term (cooldown) second. First firing is always allowed.

## 4. Configuration & current state

- Config surface under `autoCompact`: `enabled` (ships **false** — house style: new layers opt-in until verified live), plus gate tunables (`cooldownMs`, `maxPerSession`) and the utilization gate line `triggerUtilization` (2026-10-09). It is deliberately **not** a static default/example key — at load time it resolves to `thresholds.critical` when unset, so auto-compact follows your budget-manager lines automatically; set it explicitly only to decouple the fire line from critical. Invalid values (non-finite, ≤ 0, > 1) warn and fall back to critical.
- **Runtime toggles (2026-10-09):** `/no-compact` pauses B″ auto-compaction for the current session; `/compact-on` resumes it. In-memory only — a pi restart reverts to `autoCompact.enabled`. Manual `/compact` is never gated by them (it stays the escape hatch in both states), and floor-bound (B′) behavior continues as usual while paused: pausing just means "stay bound, don't compact".
- **Current deployment:** enabled in `~/.config/pi_context/config.json`. Flag-off, missing `ctx.compact` (now with a one-shot boot warn, §6.4), or gate-denied all degrade identically to B′ behavior.
- **Wiring verified (re-checked 2026-10-08 against pi 1.0.4):** installed `@earendil-works/pi-coding-agent` exposes a real implementation — type surface at `dist/core/extensions/types.d.ts:250` (`compact(options?: CompactOptions)`; the path moved from the older build this was first verified against — §6.4's risk already materialized once, hence the boot warn). Runtime: `ctx.compact` → `agent-session.compact()` (manual path — aborts the turn, no retry).
- **Observability:** the `budget:` footer line now counts compactions and shows the gate budget — `cmp:N·auto F/C` (N = session compaction entries, manual `/compact` **and** auto-compact both land one; F/C = gate firings consumed vs cap; a trailing ⏸ marks `/no-compact` pause state; the `·auto` segment appears only while `autoCompact.enabled`). Ticks immediately on `session_compact` — important because the abort's own next LLM call now comes from the auto-continue re-issue (see §3/§5 notes; it is conditional, not guaranteed). `log.ts` is an **env-gated file sink** (`PI_STACK_CB_LOG=1` → all lines to `/tmp/context-budget.log`, ISO timestamps) for tailing transitions in real time without polluting /tmp on every vitest run. No-op by default; full removal: `mv log.ts.bak-nosink log.ts`.

## 5. Verification status

| Check | Status |
|---|---|
| `tsc --noEmit` (context-budget) | ✅ clean |
| Unit suite (incl. gate 7/7, config-drift parity 6/6) | ✅ **311/311** |
| Floor-guard boundary tests (24, incl. 12 pinning the B″ discriminator + the L1-converged regression) | ✅ green |
| `ctx.compact` wiring in installed pi build (1.0.4) | ✅ verified statically (type + runtime path — manual-compaction semantics documented) |
| **Live floor-bound e2e: ⚖️ → 🧹 flush → compact complete, usage drops** | ❌ **PENDING — never observed a real firing yet** |

### Observation rig (ready, unexecuted)

```bash
env PI_STACK_CB_LOG=1 pi              # any shell incl. fish
tail -f /tmp/context-budget.log       # terminal 2
# start fresh pi session; run tool-heavy work until floor-bound entry
```

Expected signature per episode: exactly one ⚖️ line → `🧹 pre-compact flush: archived N turns … launching programmatic compaction` → `🧹 auto-compact complete`; re-binds show `(cooldown)` / `(max-per-session)` suppressions; post-firing, `budget.recall` must return pre-compaction content. **Also verify explicitly (updated 2026-10-09):** the user-visible effect at fire time — the in-flight turn aborts (pi manual-compaction semantics; a "This operation was aborted" error banner may flash — cosmetic) and is then **auto-continued** by the `session_compact` handler (look for `↻ auto-continue issued after compaction` in the log sink and the "Continue the interrupted work…" user message in the transcript); the aborted user message stays in the session; and that normal long sessions that L1 alone tames produce the ⚖️ line but **no** flush/compact.

**Post-hoc forensics (used 2026-10-08):** `archive.jsonl` reason says `manual` for BOTH `/compact` and B″ (ctx.compact routes to pi's manual path) — the distinguishing artifact is the **ledger**: a B″ firing writes its flush burst into `~/.local/state/pi_stack/offload/<session-hash>.jsonl` in the *same second* as the compaction entry's timestamp; a manual `/compact` leaves no adjacent burst. Applied to the one compaction observed in the wild so far (2026-10-07T13:24:47Z, 105,979 tokensBefore): nearest bursts were −299s/+574s → **manual /compact, not B″**. The checklist item stays open.

## 6. Unresolved issues (honest list)

1. **No live firing has ever been observed.** Everything is unit-green and statically verified, but the actual event chain in a real floor-bound session — flush → compact → usage recovery → recall fidelity — remains unproven end-to-end. This feature ships enabled in your config on the strength of tests alone; that's the single biggest open risk. (The 2026-10-08 review additionally proved, from pi 1.0.4 source, that a firing aborts the in-flight turn without retry — now documented in §2 and the e2e checklist above.)
2. **Behavioral loop class is out of scope by design.** Demonstrated live this very session: a model repeating already-completed tool calls *after* compaction (re-grepping verified work). Context-pressure loops are what B″ stops; agent-behavior repetition is orthogonal and unaddressed — firing compaction mid-loop would make amnesia worse. Proposed mechanical guard (near-identical repeated-tool-call detector → hard interrupt) was specced in conversation but **not built**. Related sub-gap: *conclusion fidelity across compression* — verdicts get gisted away leaving task names, which invites re-execution; currently mitigated only by the operational pattern of writing terminal conclusions into progress notes. Note: the pre-review trigger would have fired on normal sessions too (extra amnesia fuel) — fixed 2026-10-08, but it's one more reason the detector matters.
3. **Operational boundary after the cap.** Beyond 3 firings per process lifetime (or during a 10-min cooldown), bound state persists with only L1/L2 trims taming the view — the escape reverts to manual `/compact`. Deliberate, but it means "automatic" is really "up to three times".
4. **pi-build dependency.** Wiring was verified against one specific installed build and has already survived one layout change (types path moved in 1.0.4). Degradation is graceful (falls back to B′) and now **visible**: a one-shot process-wide warn fires the first time `autoCompact.enabled` meets a pi build without `ctx.compact` (index.ts `autoCompactHostMissingLogged`).
5. **Working-tree loose ends.** `log.ts` sink is now env-gated (`PI_STACK_CB_LOG=1`) — safe to commit; full removal remains `mv log.ts.bak-nosink log.ts`. `FLOOR-LOOP-FIX.md` also notes pre-existing in-flight changes to `config.ts`, `layer-kernel-offload.ts`, and `tests/ledger-cache.test.ts` that predate this fix session — review before committing.
6. **The over-target-but-archivable band has no automatic relief (observed live 2026-10-08).** A 131k-window session reached ~81% utilization with L4 waves still archiving steadily (ledger bursts up to 5 min before the user's manual `/compact` "to recover the session", 105,979 tokensBefore). That state is *not* floor-bound — archivable content existed — so B″ correctly stays out (firing there would abort a healthy turn; that's the exact false-positive class the discriminator now excludes). But it means: between the target line (~45%) and critical, a session can drift to 80%+ with slow-moving waves and the only relief remains manual. If manual recovery in that band recurs, the right feature is *not* widening B″'s trigger — it's either a soft footer hint ("consider /compact") or an idle-deferred compaction (no abort cost). Parked until the pattern is confirmed.
