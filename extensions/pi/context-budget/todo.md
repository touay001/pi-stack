# context-budget — TODO

## Recently closed
- **Janitor LLM integration** → resolved 2026-08-26: full Layer 4b in janitor.ts (254 lines) — fire-and-forget `maybeRunJanitor` wired at index.ts behind `cfg.janitor.enabled`, never awaited on the request path. Per-session serialization + failure backoff; threshold gate (`batchSize`) over uncovered candidates only ("covered" = union of sourceIds across existing summary rows, so no double-digesting); model resolution with optional override (`janitor.model` + auth check) falling back to the session model via `modelRegistry.complete()`; batch assembly under char caps (oldest first, truncation noted in-prompt). Digest is appended as ONE lossless `{kind:"summary", id:sha1(sorted sourceIds), role:"janitor-digest", sourceIds}` JSONL row — raw entries are never replaced, so budget.recall stays verbatim. Manifest renders each summary as a 🧾 pointer row (index.ts ~280). Invariants documented in the file header. Residual: never run end-to-end — default `enabled: false` and the deployed config.json carries no janitor key → 0 digest rows across all ledgers as of the 6h run (2026-08-26; the 9 grep hits were archived conversation *about* the janitor). First enablement should confirm backlog pacing: one threshold-gated pass per firing vs full drain (764 archived turns ≈ 63 batches @ batchSize 12).
- **RAG re-injection (recall-copy registry)** → resolved 2026-08-26: recall-copy registry (`markRecallCopy`/`getRecallCopies`, TTL'd `RECALL_COPY_TTL_MS = 15 min`) in layer-kernel-offload.ts mirrors recalledHot — records which ledger ids currently have a live copy in context, i.e. the "appended to the tool result" variant: budget.recall marks only entries actually emitted into its response (per-entry-truncated counts; TOTAL_CAP-dropped does not). Covered by tests/recall-hot.test.ts recall-copy block. Residuals left open deliberately: no consumer reads `getRecallCopies` yet, and synthetic-message injection remains unimplemented.
- **Compaction-aware recall** → resolved 2026-08-25: `markRecalled(sessionId, ids)` + TTL'd `getHotRecalledIds()` in layer-kernel-offload.ts; offload waves now skip hot-marked stale units (batch shrinks by the protected count, logged as "recall-hot protection held N unit(s)"). Wired at index.ts budget.recall handler — every match path marks its ledger ids before returning. Covered by tests/recall-hot.test.ts (set/prune/expiry + behavioral control/hot-wave/TTL-expiry).
- **Compression config values not wired up (L3-real)** → resolved 2026-08-26: full audit of `ContextBudgetConfig` found every field except one had no consumer; all dead knobs are now wired. toolTruncation.stubHeadChars/minVictimTokens → layer-tool-truncate options; memoryPruning.priorityThreshold/recencyHalfLifeMinutes/maxTrackedAccesses → prune layer + access-ledger cap setter (default 0.35 kept as fallback); compression.keepRecentMessages/offloadBatchSize → kernel-offload call sites (replaces removed `KEEP_RECENT_ON_OFFLOAD` constant, was hardcoded at index.ts:23). Residuals left intentionally local (not in schema, so no dead-config drift): `RECENT_PROTECT_RATIO = 0.30`, `OUTPUT_TOKEN_CAP = 16384` — expose later only if tuning is needed.
- **Ledger resync cost per context call** → resolved 2026-08-25: single shared `(mtime, size)` snapshot cache (`ledgerCache`) in layer-kernel-offload.ts now feeds all three read sites (getOffloadedIds ×2 + manifest parse); invalidated on every append via the canonical `appendLedgerEntries` writer (which also self-heals torn tails) and on ENOENT. Covered by tests/ledger-cache.test.ts.
- **Build infrastructure missing** → tsconfig.json added; `npm test` = vitest 3 files / 29 tests, all green (re-counted 2026-08-26; was 6/6 at close). Residual: `tsc --noEmit` still reports the pre-existing baseline of 82 errors (drifted from 79) (TS2835 extensionless imports under nodenext + implicit any); runtime unaffected, clean typecheck remains a stretch goal.
- **Phantom accumulation bug in syncFromUsage** → fixed by redesign: provider-anchored usage is never ledger-subtracted (rationale documented in budget-manager.ts), cumulative offload tokens are recomputed per call from live messages still in the prompt view (`setCumulativeOffloadedTokens`, self-heals after manual /compact), and the deficit is driven by `max(provider, post-filter-view)` so under-trim oscillation can't recur.
- **Stubbed lifecycle methods** → all named no-op methods removed; state transitions + layer activations are now recorded via observability.ts record* functions wired into transition(). Residual: two unused exports remain in budget-manager.ts (`getActiveManager()` always null, `resetAllTracking()` empty) — delete when convenient.
- **Recovery line not enforced** → config.recoveryLine (default 0.65, validated/clamped vs warningUp/criticalUp) is now read and used as the hard hysteresis gate in nextState() — WARNING/CRITICAL only exit below recoveryLowLine; mitigationTarget ("aggressive downline") also became config-driven.
- **Imports of nonexistent modules** → ../kernel/sidecar-client.ts exists (16 KB); manifest-manager import removed from context-budget; sideclient boots lazily in the background with `ensure()` + retry on next call instead of per-call synchronous boot.

## Open items (line references re-synced 2026-08-26, post janitor + recall-copy)

### Medium
- **Richer manifest gists**: still a raw 50-char substring of content — index.ts:292 for normal rows, :284 for the new 🧾 janitor digest rows (both use the same snippet). Done so far: role cell + escapeCell hardening, table row cap (`MANIFEST_MAX_ROWS = 20`). Remaining: role-aware first-line extraction instead of the raw snippet (skip JSON/trace prefixes for toolResult rows where possible).
- **Anti-loop safeguards in code**: no cascade cap, min-gap between mitigations, or repetition detection for offload waves. Partial progress: `recentProtectedIds` working-set exemption fixed one observed live re-run loop class (stubbing current-turn results drove py 18→26+), and the manifest now carries a prompt-level "Loop Mitigation" directive — but code-level guards are still missing.
### Low / deferred
- **Message injection assumes [0] is the system prompt** (index.ts:535; manifest-refresh guard at :524 now requires ledger non-empty AND length > 0): verify against real emitContext arrays — if index 0 can be a user message on cold start, gate on role instead of position.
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

## Packaging: single extension set (PLANNED 2026-08-26 — NOT started; blocked until current testing round completes)

Decision record: forking pi into a bespoke harness rejected 2026-08-26 — zero core patches exist (every capability, incl. the open-`<thinking>`-block guard, landed via the public `ExtensionAPI` event surface). The pain is packaging/deployment, not the extension API. Fix = one pi package, not a harness fork.

Grounding (verified against pi 0.84.3 `dist/core/package-manager.js`):
- pi supports **3 package source types**: `npm:<name>[@version]` (installed under `~/.pi/agent/npm/`), **git URL** (+optional `@ref` pin; cloned by pi; runs `npm install` for package.json deps (`--omit=dev` default); updates fetch+reset the clone, with a pristine-repair path that runs `git clean -fdx` — "extensions should be pristine"), and **local paths** (settings `packages` entry, resolved in place; persisted relative to `~/.pi/agent`).
- **Multi-entry manifest is first-class**: `package.json` → `"pi": { "extensions": [...] }` (loader fn `resolveExtensionEntries`). Discovery skips `node_modules`/dotfiles and honors `.gitignore` — tests and dev deps inside the package cannot leak in as extensions.
- Consequence: **any state inside an installed package is destroyed on update** (git clean/repair path; npm updates replace the dir) → state evacuation (P0) is a hard prerequisite, not a nicety.

The verified extension set (coupling audit 2026-08-26 — 5 units):
- `context-budget/` — the core; imports `../kernel/sidecar-client` (index.ts:17); publishes the `budget: off:Nt …` footer line via `ui.setStatus()`
- `kernel/` — static dep target (`sidecar-client.ts` + `sidecar.py` + `requirements.txt`)
- `kernel-context-store.ts` — imports `./kernel/sidecar-client` (line 41)
- `tok-per-sec.ts` — owns the footer (`ctx.ui.setFooter()` is a single last-call-wins slot); renders budget statuses on line 3
- `context-gauge.ts` — statically imported by tok-per-sec.ts:47 (deliberately never calls setFooter)
- Zero edges → stay standalone: chunk-reader, case-insensitive-read, change-context, clear-command. Borderline: progress-buffer.ts (hooks `session_before_compact`) — decide at implementation.

Build order:
- **P0 — state contract (prereq for everything):** move all runtime state out of code/package dirs. `/tmp/pi_offload` (`OFFLOAD_DIR`, layer-kernel-offload.ts:273) → `$XDG_STATE_HOME/pi-stack/offload` (default `~/.local/state/pi-stack/offload`) with a one-time legacy-path migration read on startup; deployed `config.json` → `~/.config/pi-stack/config.json` (layered: defaults < config.example < user); kernel venv → `~/.local/state/pi-stack/venv`. Side effect: ledger survives reboot → hardens session-resume Phase 1 (disk-first recall) for free.
- **P1 — root package.json manifest:** repo root becomes the pi package: `"pi": { "extensions": ["extensions/pi/context-budget/index.ts", "extensions/pi/kernel/index.ts", "extensions/pi/kernel-context-store.ts", "extensions/pi/tok-per-sec.ts"] }` (context-gauge is imported, not an entry); `peerDependencies: { "@earendil-works/pi-coding-agent": "*" }`; zero runtime deps — keep the node-builtins-only constraint (documented in token-counter.ts). Sibling dirs preserved → existing relative imports unchanged; zero code churn.
- **P2 — dev deployment:** register the repo as a local-path source in settings `packages` (runs live from the working tree — dev loop preserved); remove the `~/.pi/agent/extensions/` symlink farm (~25 per-file links). One-time `~/.pi` debris sweep: `config.ts.bak.*`, `SYSTEM.md.bak.*`, `models copy.json` ×2, `models_bak.json`, `undefined.progress.json`, stale `pi-debug.log`, stray `extensions/pi/session-state.py`, `extensions/tmp/`.
- **P3 — prod flow:** ship via git source (`https://github.com/touay001/pi-stack`, optionally pinned `@tag`) — pi clones/installs/updates natively. Rewrite `pack-prod.sh` to tag+verify instead of copy; retire (or reduce) `link-dev.sh` to a settings toggle.
- **P4 — sidecar venv bootstrap:** runtime first-use creation of the state-dir venv + pip install of the shipped `requirements.txt` (seam: the existing background `ensure()` boot guard in context-budget). Nothing Python happens at install time — pi only runs npm for deps.
- **P5 (optional) — npm publish:** files-allowlisted tarball from the same manifest (the `pi-claude-plugins` pattern); public vs private-registry vs never → decide later.

Open decision points: progress-buffer in/out of the set; npm publish visibility; whether prod pins to tags or tracks default branch.
