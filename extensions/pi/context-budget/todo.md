# context-budget — TODO

## Recently closed
- **Ledger resync cost per context call** → resolved 2026-08-25: single shared `(mtime, size)` snapshot cache (`ledgerCache`) in layer-kernel-offload.ts now feeds all three read sites (getOffloadedIds ×2 + manifest parse); invalidated on every append via the canonical `appendLedgerEntries` writer (which also self-heals torn tails) and on ENOENT. Covered by tests/ledger-cache.test.ts.
- **Build infrastructure missing** → tsconfig.json added; `npm test` = vitest 6/6 green. Residual: `tsc --noEmit` still reports the pre-existing baseline of 79 errors (TS2835 extensionless imports under nodenext + implicit any); runtime unaffected, clean typecheck remains a stretch goal.
- **Phantom accumulation bug in syncFromUsage** → fixed by redesign: provider-anchored usage is never ledger-subtracted (rationale documented in budget-manager.ts), cumulative offload tokens are recomputed per call from live messages still in the prompt view (`setCumulativeOffloadedTokens`, self-heals after manual /compact), and the deficit is driven by `max(provider, post-filter-view)` so under-trim oscillation can't recur.
- **Stubbed lifecycle methods** → all named no-op methods removed; state transitions + layer activations are now recorded via observability.ts record* functions wired into transition(). Residual: two unused exports remain in budget-manager.ts (`getActiveManager()` always null, `resetAllTracking()` empty) — delete when convenient.
- **Recovery line not enforced** → config.recoveryLine (default 0.65, validated/clamped vs warningUp/criticalUp) is now read and used as the hard hysteresis gate in nextState() — WARNING/CRITICAL only exit below recoveryLowLine; mitigationTarget ("aggressive downline") also became config-driven.
- **Imports of nonexistent modules** → ../kernel/sidecar-client.ts exists (16 KB); manifest-manager import removed from context-budget; sideclient boots lazily in the background with `ensure()` + retry on next call instead of per-call synchronous boot.

## Retrieval path ("retrieval" — not implemented)
- **RAG re-injection**: when an offloaded turn is recalled, its content should be injected back into context as a synthetic message (or appended to the tool result that requested it). Currently `budget.recall` returns text in-band only; nothing marks "this data is now live again" for future compaction decisions.
- **Compaction-aware recall** → resolved 2026-08-25: `markRecalled(sessionId, ids)` + TTL'd `getHotRecalledIds()` in layer-kernel-offload.ts; offload waves now skip hot-marked stale units (batch shrinks by the protected count, logged as "recall-hot protection held N unit(s)"). Wired at index.ts budget.recall handler — every match path marks its ledger ids before returning. Covered by tests/recall-hot.test.ts (7/7: set/prune/expiry + behavioral control/hot-wave/TTL-expiry).

## Open items (status verified 2026-07-15)

### Medium
- **Richer manifest gists**: still raw 50-char substring of content (index.ts ~274). Done so far: role cell + escapeCell hardening, table row cap (`MANIFEST_MAX_ROWS = 20`). Remaining: role-aware first-line extraction instead of the raw snippet (skip JSON/trace prefixes for toolResult rows where possible).
- **Compression config values not wired up** (L3-real): `KEEP_RECENT_ON_OFFLOAD = 6` hardcoded at index.ts:23; other local constants (`RECENT_PROTECT_RATIO`, `OUTPUT_TOKEN_CAP = 16384`) likewise. Meanwhile `config.compression.keepRecentMessages/offloadBatchSize` are declared + validated but never consumed by layers/index — wire the config values through or remove them from schema/example to stop dead-config drift (also covers the old "expose OUTPUT_TOKEN_CAP" Low item).
- **Anti-loop safeguards in code**: no cascade cap, min-gap between mitigations, or repetition detection for offload waves. Partial progress: `recentProtectedIds` working-set exemption fixed one observed live re-run loop class (stubbing current-turn results drove py 18→26+), and the manifest now carries a prompt-level "Loop Mitigation" directive — but code-level guards are still missing.
- **Janitor LLM integration**: no janitor code anywhere yet — background/scheduled pass that summarizes or evicts old offloaded entries (needs pi's model access from extension context).

### Low / deferred
- **Message injection assumes [0] is the system prompt** (`workingMessages = [workingMessages[0], manifestVirtualMessage, ...slice(1)]`, guard only `length > 0`): verify against real emitContext arrays; if index 0 can be a user message on cold start, gate on role instead of position.
- **M1 (chars÷4 estimator)**: unchanged — still deferred unless CJK becomes a real workload; the node-builtins-only runtime constraint (no tiktoken) is now documented in token-counter.ts header.
- **State-machine tests**: test_state_machine.mjs still absent; vitest now also covers the ledger read/cache path, but the state machine itself remains untested.

## Kernel state persistence — session resume requirement (OPEN; user-owned)
**Status:** NOT implemented. Keep this section in todo.md until done → then move it verbatim into `Architectural Design Document.md` and remove from here.
Supersedes the earlier Option A/B/C design sketch (2026-08-25, replaced by the canonical user requirement below).

**Requirement (user spec, 2026-08-25):**

I only need to restore the last N (~10) turns (plus system prompt / base instructions), provided the kernel restoration handles the state.

How to structure session resume cleanly:

1. **Minimal Working Payload** — on session resume, build the initial context window from:
   - System Prompt + Harness Setup;
   - The Living Manifest: pointing to all previously offloaded turns in `/tmp/pi_offload/<key>.jsonl`;
   - The Last N Protected Turns: giving the model immediate, high-fidelity awareness of the active task and recent tool outputs.
2. **Full Python Kernel Hydration** — restore the complete IPython kernel namespace state (variables, functions, imported modules, dataframes) to the exact moment of the snapshot.
3. **The budget.recall Safety Net** — because the Living Manifest is included in the system block, the model remains aware of the missing turns. If it ever encounters an ambiguous reference to something discussed 100 turns ago, it can dynamically trigger `budget.recall` to pull just that specific unit back into the active context.

What to watch out for:
- **Tool-State Syncing:** ensure any local environment state (e.g., current working directory `os.getcwd()`, environment variables) is saved/restored alongside the IPython dill/pickle snapshot so the agent doesn't execute code in a mismatched directory.
- **Unclosed Handles:** strip or re-initialize non-serializable objects (database connections, open file handles, subprocesses) during kernel serialization so the restore doesn't throw `BufferError` or `TypeError`.

Goal: restoring Kernel State + Last N Turns + Living Manifest starts a resumed session with a clean, low-token working window (~5k–10k tokens) while maintaining total operational continuity.

### Recommended approach (assistant-proposed — pending user sign-off)
**Core principle:** the disk ledger is the source of truth for *content*; kernel hydration is an optimization you can lose. Every failure mode degrades gracefully around that.

Locked-in design decisions:
1. **Recall fallback chain** (`budget.recall`): live kernel var → disk ledger row (+ blob side file) → explicit "not found". JSONL already carries full fidelity on disk, so the safety net works with a dead kernel. Keystone decision — de-risks everything else.
2. **Epoch-stamped ledger rows:** each snapshot bumps an epoch; rows carry their epoch. Manifest shows which rows have live backing vars vs "archive-only" (still recallable from disk). Table never lies about liveness.
3. **Hydration scope = data only:** `_ctxstore_*` + DataFrames (>1 MB → parquet sidecars) + user-defined callables via dill. Skip module refs (re-import free at boot). Non-serializable objects go into a `meta.json` strip-list and surface as "⚠ variable dead — reload from X" rows, never silently nulled.
4. **Snapshot policy:** periodic (activity-based) + clean shutdown; atomic temp-file+rename to `/tmp/pi_offload/<key>-snapshots/`; `meta.json` = epoch, python/package versions (validated on load), cwd, agent-mutated env-var *diff*, strip-list. No valid snapshot → explicit **payload-only mode**, never a silent half-state.
5. **Resume payload sized token-first:** system + harness (fixed) → manifest rows for current epoch only → whole units from conversation tail until budget full; N=10 is an upper bound, not the rule; never split at tool-call boundaries. Measure real floor before committing to 5k–10k tokens.

Build order — each phase ships value independently:
- **Phase 1:** disk-first recall fallback + epoch field on ledger rows (small, TS-only, no pickle). Makes safety net crash-proof immediately.
- **Phase 2:** resume payload builder (token-first last-N units + manifest) — pure TS, testable offline; "resume" works in payload-only mode with live kernel re-ingesting on demand.
- **Phase 3:** snapshot/restore engine (scoped dill+parquet, atomic writes, meta.json validation) — heaviest surface, built last as an optimization layered on two proven paths.

Explicit non-goals: full-namespace snapshots; silent stripping of unserializable objects; pickle machinery before Phase 1 exists.
