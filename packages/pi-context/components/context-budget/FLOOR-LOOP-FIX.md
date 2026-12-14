# Floor-bound offload loop — diagnosis & fix plan

**Status:** APPLIED (2026-09-02) — handler restructure A/B′/D landed in index.ts; `tsc --noEmit` 0; vitest 226/226 (12 new floor-guard boundary tests). Live verification (§5.4) still pending — needs a real long tool-heavy session.
**Last updated:** 2026-10-08, review round — B″ trigger discriminator fixed (§7), suite 311/311.

---

## 1. Symptom (user report)

In a long, tool-heavy session the extension enters an endless mitigation cycle and pi appears stuck:

```
[budget-manager] Deficit identified: 26207 tokens over target limit. Processing clearance...
[context-budget] ⚠️ layer 1 (tool-truncate) activated: over mitigation target line — stubbing eligible tool results (~5749 tokens saved)
[budget-manager] Target line not achieved via secondary reductions. Launching Layer 4 core offload...
[context-budget] ⚠️ layer 4 (kernel-offload) activated: wave 1 — deficit not cleared by L1/L2 (~1636 tokens saved)
[context-budget] Layer 4 wave 1: archived 4 turns in 2 block(s) (~1636 tokens), deficit now 18822
[context-budget] ⚠ anti-loop guard: 3 consecutive non-converging offload passes — suppressing new Layer-4 launches for 90s. Deficit still ~18822 tokens; ...
⠋ Working... (forever)
```

The numbers are internally consistent (`26207 − 5749 − 1636 = 18822`) — the estimator is fine. The problem is structural, not arithmetic noise.

## 2. Root cause

**The mitigation target line can sit BELOW this session's un-trimmable floor.** Part of every prompt is exempt from trimming by design:

- L1/L4 protect the recent window (last N units — **no token cap on the L4 side**), pinned head units, and recall-hot turns;
- system prompt + Living Manifest + tool schemas ride along in provider usage but are never part of the message view we can trim.

In long sessions on small-window models that floor alone exceeds `mitigationTargetLine` (~45% of effective capacity). The deficit is then **mathematically unreachable**: no number of offload waves will ever clear it, and nothing external rescues us — pi-native compaction is OFF by design in the pi-stack (this extension *replaces* it), so even `recommendCompaction` bypass can't fire.

What happens on every context event after that:

1. L1 re-stubs the same fat tool results (~5.7k) and logs an activation — stubs are per-call, they never persist into `workingMessages`, so this repeats forever;
2. L4 launches a wave that archives whatever sliver is still archivable (~1.6k → shrinking to ~0 as protected/archived sets exhaust);
3. deficit stays positive (≈ 18–26 k) → 3 non-converging passes → anti-loop guard suppresses for **90 s**… then re-arms and repeats the identical cycle;
4. net effect: perpetual ledger reads + log churn, "Working…" spinner never settles = user-visible infinite loop / stuck session.

The manager has no concept of a **terminal floor-bound state**. Its anti-loop guard only *delays* launches (min gap 20 s, cooldown 90 s after `maxStallStreak: 3` stalls — see `ANTI_LOOP_DEFAULTS`, mitigation-throttle.ts:30); it never concludes "nothing left to do here".

## 3. What we're trying to achieve

Three coordinated changes in the context-event handler (`index.ts`), plus one last-resort tier:

### A — Floor-aware achievable line
Measure the deficit against what this call can *actually* reach, not just the configured target:

```
achievableLine = max(targetLine, protectedTokens + overheadEstimate) + hysteresis(2% of capacity, min 256)
dynamicDeficit = adjustedTokens − achievableLine      (clamped ≥ 0)
```

- `protectedTokens` — union of what L1 and L4 will honor this call (`recentProtectedIds(...)` for both keepRecent values + pinned head units + recall-hot ids), estimated with the same estimator as the deficit driver so both sides are commensurable.
- `overheadEstimate` — per-session `OverheadTracker`: provider usage − message-view tokens, decayed (so a post-/compact drop isn't masked) and hard-capped at 25% of capacity (drift can never swallow it).

**Effect:** when the floor ≥ target line, deficit converges to its true minimum → L4 launches stop instead of looping. Cheap L1/L2 trims still run every call — that's the safety contract; skipping stubs re-exposes raw fat results and reintroduces the documented NORMAL-state oscillation.

### B′ — Floor-bound terminal state (one-shot logs, quiet while bound)
Session-keyed map `floorBounds: Map<sessionId, { residual }>` in index.ts:

- **Entry:** no progress this call + deficit ≤ 0 → one ⚖️ "floor-bound" warn line; L1/L2 activation logging goes quiet (guarded by `alreadyBound`); further launches suppressed.
- **Re-engagement** ("real growth always wins", same contract as the throttle's own bypass): launch allowed again if hard overflow is in flight, or floor-aware deficit ≥ `deepeningFactor` (1.25) × entry residual; release when usage drops back under the configured target line (`rawDeficit === 0`) → one "floor released" info line and normal clearance resumes. Any successful archive also releases — archivable content reappeared.

### D — Hard-overflow de-protection tier (last resort, makes A/B′ safe)
`budget-manager.ts` pre-request evaluation now returns `hardOverflow: boolean` (`utilization >= criticalUp`). When the prompt threatens **actual capacity** (not just the target line):

- L1's protected set shrinks to the current unit only;
- L4 archives beyond keepRecent down to `HARD_OVERFLOW_KEEP_RECENT = 2` units (CONFIG, index.ts:125);
- one 🚨 warn per episode (`hardOverflowLogged` map), cleared on recovery.

Full fidelity stays in the ledger — everything archived is retrievable via `budget.recall`. This guarantees forward progress under real capacity pressure; A/B′ only pause launches against *target-line* deficit, never against hard overflow.

### Expected behavior after fix

| State | Behavior |
|---|---|
| Under target line (healthy) | Nothing fires — identical to today |
| Over target, floor < line (normal long session) | L1/L2 + L4 waves as today until deficit clears; then normal operation resumes |
| Floor ≥ target line (the reported bug) | One ⚖️ "floor-bound" warn per episode, **no further L4 launches**, silent re-stubbing keeps the view tamed; session continues working with a large-but-safe prompt. Re-engages on ×1.25 deepening or release below target line |
| Hard overflow (≥ critical line) | One 🚨 "hard overflow" warn, de-protection tier archives oldest units down to keepRecent=2 → real progress until the prompt falls back under the critical line; then logs clear and normal protection resumes |

## 4. Implementation status

All changes applied and verified (`tsc --noEmit` exit 0, `npx vitest run` 226/226 — checked 2026-09-02):

| File | Change | State |
|---|---|---|
| `floor-guard.ts` | `achievableLine()`, `floorHysteresisTokens()`, `OverheadTracker` class — pure arithmetic, no I/O | ✅ done |
| `floor-guard.ts` (follow-up) | `record()` now honors its own contract: a **non-positive** provider−view gap decays instead of being treated as evidence of zero overhead (a fat per-call re-clone would have zeroed the estimate every call) | ✅ done |
| `budget-manager.ts` | pre-request evaluation returns `hardOverflow: boolean` | ✅ done |
| `index.ts` scaffolding | imports, `CONFIG.HARD_OVERFLOW_KEEP_RECENT = 2`, session maps `overheadTrackers` / `floorBounds` / `hardOverflowLogged`, `protectedFloorTokens()` helper | ✅ done |
| `index.ts` handler restructure A/B′/D | rawDeficit split; floor math (A) after the protected-set build; B′ release leg before the gate, re-engage leg after the floor math, post-work entry/release update after the L4 block; L1/L2 activation logging quiet while bound; L4 gate skips while bound; `l4KeepRecent` swap (D: L1 keeps current unit only, pin dropped; L4 keeps `HARD_OVERFLOW_KEEP_RECENT`) | ✅ done |
| `index.ts` overhead observation | `overheadObs.record(providerTokens, post-mitigation view)` at handler end — both sides then describe a real request shape (provider anchors the last request; the post-trim view is what this request looks like), so the gap is a clean overhead signal in exactly the trim-heavy sessions the bug hits | ✅ done |
| `tests/floor-guard.test.ts` (**new**) | boundary tests: floor < line, floor > line (incident shape), exact boundary, negative-input clamp, hysteresis 2%/256-min, OverheadTracker evidence/decay/cap/noise-floor/reset | ✅ 12/12 |

Implementation notes (beyond the drafted plan):
- the old per-entry `Deficit identified` log moved AFTER the B′ re-engage leg and is quiet while bound (it fired every call in the loop);
- `hardOverflowLogged` bookkeeping sits outside the deficit block, so an episode flag clears even on calls that skip mitigation entirely (otherwise the next episode's 🚨 would be swallowed);
- the whole mitigation block was re-indented to consistent tab depth while restructuring (the region had drifted into mixed depths).

> Note: git status also shows `config.ts`, `layer-kernel-offload.ts`, `tests/ledger-cache.test.ts` modified — some of these **predate this session** (working tree was already in flight). Not part of the breakage question; just don't be surprised when reviewing diffs.

## 5. Verification checklist

1. ~~Apply the handler restructure~~ — done (hand-applied + python line-splice for the re-indent; no scripted anchor errors, file verified by re-read).
2. `npx tsc --noEmit` — **exit 0** ✅
3. `npx vitest run` — **226/226 pass** (incl. 12 new `tests/floor-guard.test.ts` boundary tests) ✅
4. Live verification — **PENDING**: reproduce a long tool-heavy session; expected log signatures: exactly **one** "⚖️ floor-bound" warn per bound episode, zero L4 wave lines while bound, 🚨 only near actual capacity limits, "floor released" on recovery, "re-engaging" on ×1.25 deepening or hard overflow.

## 6. Why the existing anti-loop guard can't fix this alone (rejected alternative)

Tightening `ANTI_LOOP_DEFAULTS` (longer cooldowns, lower stall streak) would reduce log churn but:
- still retries an unreachable deficit forever after each expiry — same loop, slower;
- gives no user-visible explanation of *why* the session is large and safe;
- doesn't handle hard overflow at all.

The fix must change **what** we measure (A), recognize a terminal state (B′), and keep a guaranteed escape hatch for real capacity pressure (D). The throttle stays as-is — it's still correct for its job (throttling genuine L4 pass cadence); the floor logic sits *above* it.

## 7. B″ — Pre-compact flush + rate-limited programmatic compaction (`autoCompact`)

Floor-bound is terminal for the offload layers, so the last escape was manual `/compact`. B″ automates that escape **on bound entry only, and only the floor-above-line flavor** (`shouldAutoCompactOnEntry` in floor-guard.ts = `floorBoundEntry` + `floorAboveTargetLine`): one relaxed Layer-4 wave first pushes everything still eligible into the ledger **verbatim** (fidelity), then `ctx.compact()` lets pi rewrite its own session storage so the projection stays lean. The *L1-converged-alone* flavor of bound entry (floor < line, deficit tamed by per-call stubs — the designed normal long-session steady state) deliberately does **not** fire: pi's `compact()` aborts the in-flight turn without retrying it (manual-compaction semantics, verified against pi 1.0.4 source), and killing a healthy turn to fix an already-tamed prompt is a bad trade. Regression-pinned in `tests/floor-guard.test.ts`.

- **Gate:** `auto-compact-gate.ts` — per-session, 10-min cooldown (exceeds worst-case compact duration → doubles as in-flight guard; pi exposes no `isCompacting()`) + max 3 rewrites per process lifetime, then hand-off to manual `/compact`. `recordFiring()` precedes the call so a failed compact consumes its slot — no tight failure-retry loop.
- **Ships DISABLED** (`autoCompact.enabled: false` default) pending end-to-end verification in a live floor-bound session (house style: new layers opt-in until verified). Flag-off / older pi without `ctx.compact` (one-shot boot warn now fires — index.ts `autoCompactHostMissingLogged`) / gate-denied all degrade exactly to the B′ behavior above — flush and compact are coupled under one gate, there is no "flush-only" mode that would alter steady-state trimming.
- **Fidelity triple-cover:** (1) verbatim ledger rows from the pre-compact flush (`budget.recall` returns full content), (2) progress-buffer's deterministic `CompactionResult` on `session_before_compact` — pi skips its lossy LLM summary entirely, (3) discarded messages archived to `<sessionFile>.archive.jsonl`.
- **Lifecycle:** `session_compact` clears `floorBounds` + the one-shot suppressed flag (fires for manual `/compact` too — correct there as well); `session_compact_failed` retains bound state (loop fuel is still there) and now logs pi's actual `errorMessage` field. The B′ release-leg test counts only **wave** archives (`l4WaveTurns`) so a flush-only call enters rather than releases bound state.
- **No re-created compaction race:** the trigger fires on floor-bound entry — a state derived from usage vs our own target line that pi's (disabled) thresholds never see; with `compaction.enabled: false` untouched, pi itself initiates no compact.

Status 2026-10-07: implemented + unit-green (`auto-compact-gate.test.ts` 7/7, config-drift parity 6/6, full suite 299/299, `tsc --noEmit` clean). Live floor-bound e2e verification PENDING — see plan §Verification step 4.
Status 2026-10-08 (review round): trigger discriminator fixed (floor-above-line only — the old condition also fired on normal L1-converged sessions, which would have aborted healthy turns up to 3× per process); abort-without-retry semantics documented; `session_compact_failed` reads `errorMessage`; missing-`ctx.compact` boot warn added; `log.ts` sink env-gated (`PI_STACK_CB_LOG=1`). Suite 311/311, `tsc --noEmit` clean. Live e2e still PENDING.
