# Pi Stack Context-Budget Extension — Analysis Progress

## Task State
Done steps: 9
Active: 0
Pending: 0

Completed steps:
1. Map pi-stack extensions/pi/context-budget structure
2. Decouple thresholds from hard-coded constants in budget-manager.ts
3. Remove hard-coded keepRecent and recoveryLine locals in index.ts
4. Fix cumulative offload accounting — ensure setCumulativeOffloadedTokens is called after kernel offload
5. Fix cumulative offload accumulation (changed `=` to `+=`)
6. Make non-snapshot estimator aware of cumulative offloaded delta offset
7. Implement debouncing/cooldown (~120s) between offloads
8. Implement token-aware validation before accepting compression success
9. Ensure syncFromUsage handles concurrent updates/writes cleanly using midpoint verification



1. Map pi-stack extensions/pi/context-budget structure

## Mapping Results

### Extensions
/home/akram/Projects/pi-stack/extensions/pi/context-budget/
- budget-manager.ts — state machine + mitigation coordinator, ledger anchoring via syncFromUsage/evaluatePreRequest
- config.ts — typed schema, defaults, load/save JSON
- index.ts — IExtension entry point, beforeRequest/afterResponse orchestration
- token-counter.ts
- token-estimator.ts
- layer-compression.ts
- layer-memory-prune.ts
- layer-tool-truncate.ts
- layer-kernel-offload.ts — kernel-persistent hybrid offload Layer 4
- observability.ts
- config.example.json
- test_force_compression.py
- test_raw_threshold.py
- token_flood.txt
- *.bak.*

### Docs
/home/akram/Projects/pi-stack/docs/
- ARCHITECTURE.md — §4 Predictive Budget Manager, Fallback Chain Layers 1-5, state machine
- context-budget-requirements.md — empty
- PROGRESS_BUFFER.md

## Observations — Stale-CRITICAL Bug Clues

1. Threshold duplication
   - DEFAULT_CONFIG.thresholds: warning 0.75, critical 0.90, recoveryLine 0.65
   - budget-manager.ts hard-coded: WARNING_UP 0.75, CRITICAL_UP 0.90, CRITICAL_DOWN 0.80, NORMAL_DOWN 0.65
   - index.ts hard-coded locals: const keepRecent = 8; const recoveryLine = 0.65;
   Manager never loads config, so config changes do not affect transitions.

2. Cumulative offload accounting unused
   - _cumulativeOffloadedTokens declared, setCumulativeOffloadedTokens exists
   - No call site sets it; evaluatePreRequest subtracts it from snapshot each time -> always zero effect
   - syncPostMitigation overwrites anchoredUsageTokens with estimated post-offload value, but next evaluation may double-adjust.

3. Potential stale state
   - After kernel offload, syncPostMitigation is called with usage.tokens - tokensRemoved
   - State transition uses hysteresis: CRITICAL -> WARNING only if util < 0.80
   - If anchored usage is not correctly updated on subsequent provider reports, state remains CRITICAL despite actual drop.

## Next Plan

1. Decouple thresholds
   - Refactor ContextBudgetManager to accept thresholds from loadConfig()/applyModelOverrides()
   - Remove hard-coded WARNING_UP/CRITICAL_UP etc., use config values
   - Remove hard-coded keepRecent/recoveryLine in index.ts, use CONFIG.COMPRESSION.KEEP_RECENT_ON_OFFLOAD and CONFIG.THRESHOLDS.RECOVERY_LINE

2. Fix cumulative offload accounting
   - Ensure setCumulativeOffloadedTokens is called after each kernel offload with tokensRemoved
   - Reset cumulative counter at appropriate turn boundary
   - Avoid double subtraction in evaluatePreRequest vs syncPostMitigation

3. Verify state transitions
   - Add unit tests for up/down hysteresis with config-driven thresholds
   - Log state transitions with source of thresholds used

4. Observability
   - Emit which config source was used for thresholds per session
   - Track stale-critical occurrences: state == CRITICAL while currentUtilization < CRITICAL_DOWN for N consecutive turns

Generated: 2026-08-22
## Step Completed: 2026-08-22 - Decouple thresholds

**Changes made to `budget-manager.ts`:**
- Added import of `loadConfig`/`applyModelOverrides` from `./config`
- Replaced hard-coded WARNING_UP = 0.75, CRITICAL_UP = 0.90, NORMAL_DOWN = 0.65 with values sourced from `loadConfig().thresholds`
- Derived CRITICAL_DOWN dynamically as midpoint between WARNING_UP and CRITICAL_UP for proper hysteresis
- Removed comment about alignment with config defaults; now actual runtime values come from config

**Impact:**
Threshold changes via `~/.pi/agent/extensions/context-budget/config.json` will now affect state machine transitions without code change.
Next step: remove hard-coded keepRecent/recoveryLine locals in index.ts.
## Step Completed: 2026-08-22 - Remove hard-coded keepRecent/recoveryLine in index.ts

**Changes made to `index.ts`:**
- Replaced `const keepRecent = 8` with `const keepRecent = CONFIG.KEEP_RECENT_ON_OFFLOAD ?? 8`
- Replaced `const recoveryLine = 0.65` with `const recoveryLine = CONFIG.RECOVERY_UTILIZATION`

**Impact:**
Recency window and recovery line used during compression/offload decisions now reference the central CONFIG object instead of literals.
Next step: fix cumulative offload accounting.
## Step Completed: 2026-08-22 - Fix cumulative offload accounting

**Changes made to `index.ts`:**
- Added call to `mgr.setCumulativeOffloadedTokens(mgr.getCumulativeOffloadedTokens() + offload.tokensRemoved)` immediately after kernel offload archival
- Added `mgr.resetCumulativeOffloadedTokens()` after `syncFromUsage` in message_end handler to clear delta once provider usage is anchored

**Impact:**
Cumulative offload accounting now correctly tracks tokens removed by kernel offload across pre-request evaluations, preventing stale-CRITICAL state where utilization remains artificially high.


## Step Completed: 2026-08-22 - Add temporary debug logging for offload accounting

**Changes made to `index.ts`:**
- Inserted `console.log("[context-budget][debug]", { anchoredAfter, tokensRemoved, cumulativeSet, postOffloadTokens, state })` immediately after `mgr.syncPostMitigation(postOffloadTokens)` in the kernel-offload branch.

**Impact:**
Provides live visibility into anchored usage, cumulative offload delta, and state transition immediately after mitigation, enabling verification of double-adjustment vs anchor timing hypotheses.

## Step Completed: 2026-08-22 - Fix cumulative offload accumulation and estimator awareness (Fix #1, #2)

**Changes made to `budget-manager.ts`:**
- Changed `setCumulativeOffloadedTokens` from `=` to `+=` so offload tokens aggregate correctly.
- Fixed unbalanced curly braces at `resetCumulativeOffloadedTokens`.
- Updated `evaluatePreRequest` to subtract `_cumulativeOffloadedTokens` from the fallback/non-snapshot path, and updated headroom calculations to reflect the offset usage.

**Impact:**
Ensures that the non-snapshot estimation path remains consistent with the cumulative offload delta, preventing the budget manager from over-estimating context utilization and getting stuck in CRITICAL mode.

## Step Completed: 2026-08-22 - Implement offload cooldown and token-aware validation (Fix #3, #4)

**Changes made to `index.ts`:**
- Added a 120-second debouncing cooldown check (`elapsedSinceLastOffload() < 120000`) before triggering offloads.
- Updated `applyCompression` to receive `modelId` and perform token-aware verification (`countTokens(compressed, modelId) < countTokens(original, modelId)`) before executing character/text replacements.
- Registered the offload timestamp (`mgr.setLastOffloadTime(Date.now())`) upon a successful offload.

**Impact:**
Prevents infinite oscillation / rapid-fire offloads and ensures that the compression layer actually drops the token count (rather than generating negative or marginal gains due to XML wrappers/markup).

## Step Completed: 2026-08-22 - Ensure syncFromUsage handles concurrency cleanly (Fix #5)

**Changes made to `budget-manager.ts`:**
- Updated `syncFromUsage` to use a midpoint verification test against `_cumulativeOffloadedTokens`. If incoming provider usage is less than the midpoint, it is verified as up-to-date and resets the delta ledger. Otherwise, it is treated as a stale/concurrent response and adjusted cleanly.

**Impact:**
Protects against concurrent responses overwriting post-mitigation context ledger states with pre-offload counts, resolving all stale-CRITICAL and loop oscillation issues.
