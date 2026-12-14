# Analysis: @pi/context-budget v0.1.0

Date: 2026-08-24 · Scope: full read of all TS modules + design doc + runtime evidence (`/tmp/pi_offload`, `~/.pi` config).

## What it is

A pi-agent extension (~2,900 lines TS + Python IPython sidecar kernel) implementing **deficit-driven context management**: instead of passively waiting for host compaction at ~85%, it intervenes *before* each provider request when predicted input usage crosses thresholds and frees tokens via a mitigation cascade:

```
pi.on("context")  ──► estimate (provider-aware char-ratio, anchored to last
                      provider-reported usage) ──► state machine w/ hysteresis
 NORMAL/WARNING/CRITICAL (.75/.90 up; exit <.65 down)
 CRITICAL + recommendCompaction:
   dynamicDeficit = adjustedTokens − floor(0.45 × effectiveCapacity)
   L1 truncateToolResults  (stub ≥300-token tool results, 800/400 head/tail chars)
   → still short? L2 pruneMemories (priority/recency scoring of tagged memories)
   → offloadStaleTurns in waves: stale turns outside recent-protection window
     (last ~6 units + 30% × capacity token budget) ──► JSONL ledger
       /tmp/pi_offload/<safeKey>.jsonl (+ base64 .b64 side-blobs >64KB)
     ──► kernel var _ctxstore_offloaded_<key> via SidecarClient (IPython)
     ──► turns replaced in messages[] with pointer stubs
   Living Manifest rebuilt from ledger → virtual custom msg prepended at messages[0]
   (role-gated insert; verified: no "system" row exists in this array — the system prompt lives outside it)
   (20-row display cap + "+N omitted")
budget.recall tool  ← re-fetches full-fidelity entries from the JSONL via the
                      *tool-result* channel (stays in session; deliberately no
                      auto-restore — avoids prefix-cache thrashing)
before_provider_request hook: if pi clamps max_tokens <4096 → recompute
min(16384, floor(payloadChars/4 × 0.9)) from actual payload size
```

**It is live**: multiple ledgers exist under `/tmp/pi_offload`, and `~/.pi/agent/extensions/context-budget/config.json` exists (currently a verbatim copy of defaults — no effective overrides).

## Findings

### A. Correctness / design issues

1. **Three different "recovery" numbers, none consistent.** index.ts hardcodes
   `CONFIG {warning .70, critical .82, recoveryUtilization .45}` and uses 0.45 as the
   deficit *target line*; budget-manager gates state from `loadConfig()` (.75/.90) with a
   separate `RECOVERY_LOW_LINE=0.65` whose computed `deficitTokens` is **never consumed**;
   the design doc says recovery at 55%. The mitigation target and the state machine disagree
   about what "recovered" means. *(→ fixed by item 1: single configurable mitigation-target line)*

2. **"8 waves" can never happen in one call.** `lastOffloadAt` starts at 1e9 → first offload
   allowed, then set to now(); every subsequent wave iteration in the same context event sees
   elapsed <30 s and breaks. Effective behavior is *one wave per LLM call, ≥30 s apart* —
   reasonable (no infinite cascade), but `MAX_OFFLOAD_WAVES=8` and its comments are misleading,
   and there's no explicit total-iteration sentinel as the spec demands.

3. **syncFromUsage hinges on an unverified assumption.**
   `cachedAnchoredUsage = max(0, usage − cumulativeOffloaded)` *and*
   `cachedLedgerTotal += usage` both assume pi reports **session-cumulative** input tokens
   (including offloaded turns). If it's per-request, pressure is miscounted in opposite
   directions. Needs verification against pi core's `getContextUsage` semantics + a pinning test.

4. **Manifest table corruption.** gist = `content.replace(/\n/g," ").slice(0,50)` with no escaping of
   `|` or backticks → offloaded content containing pipes breaks the markdown table injected after the
   system prompt every turn. *(→ fixed by item 3)*

5. Minor: output-clamp hook uses chars/4 regardless of model family — inconsistent with
   token-counter's provider-aware ratios; CJK-heavy payloads overestimate input tokens and
   under-reserve output headroom.

### B. Dead / unwired code (verified by grep)

- **layer-compression.ts is unreachable** — index.ts imports only the `SourceCategory` enum; no
  compression function is ever called in any cascade. "Layer 3" exists but doesn't exist, and
  todo.md's claim that it "exports zero functions" is stale (it exports them; they're just unused).
- **observability.ts was entirely dead** — imported by budget-manager (`* as observability`) with *zero*
  `observability.*` call sites. The whole ring-buffer module never ran, despite the config schema already
  defining its flags. *(→ wired in item 2)*
- config.ts: only `loadConfig`/merge path alive; `applyModelOverrides`, `saveConfig`, `validateConfig` have no
  external users (so on-disk `modelOverrides: []` is doubly inert). budget-manager's manifest registry
  (`registerManifestItem`/`getLivingManifestMarkdown`) unused — the real manifest is built straight from the ledger.

### C. Performance risks

1. **Full kernel resync every context event** (todo M5): `refreshIPythonContextStore` re-reads the whole JSONL and pushes *all*
   entries into IPython via sidecar.run — even in NORMAL state with an unchanged ledger. O(ledger) per LLM call; this is the design's main perf risk as sessions grow. *(open)*
2. **Ledger re-read on every `getOffloadedIds`** (H3-lite): several file reads per context event for dedup + manifest. *(open)*

### D. Spec-vs-code drift

- The **janitor LLM** (llama-3 background merge, design doc §4) is implemented nowhere — sidecar.py is just the IPython state layer. Ledger grows unbounded within a session (mitigated only by the 20-row display cap and `/tmp` ephemerality).
- todo.md's "Critical" section read like an old snapshot: build infra exists, compression exports functions, sidecar-client resolves. Truly open items were M5 / H1 / H3-lite / L3-real / anti-loop sentinel / janitor / state-machine tests — and test coverage was only token-counter.test.ts despite vitest being set up; no tests for the state machine, layers, or offload serialization.

### E. Strengths worth keeping

- **Full-fidelity preservation**: nothing deleted — content lives on disk + kernel, retrievable via `budget.recall` through the tool-result channel (stays in session). Deliberate choice over auto-restore; rationale documented re prefix-cache thrashing. This is the design's best idea.
- Idempotent mitigations (`[stub]` marker detection) → cascade safe to re-run every call.
- Deficit-driven target + hysteresis avoids threshold flapping; the decision *not* to sync state post-mitigation (mitigated ≠ recovered until provider confirms) is well-reasoned and commented.
- Out-of-band blob storage keeps the ledger small for huge payloads; session-id sanitization closes python-injection/path-traversal in kernel var names + file paths.

## Recommendations, prioritized

1. **Unify thresholds** — move index.ts's hardcoded CONFIG under `loadConfig()` (or delete it); make the 0.45 target line configurable and actually consume `evaluatePreRequest.deficitTokens`. *(done — final shape: `thresholds.mitigationTarget` is a first-class config field, default 0.45; invalid values are clamped at load time in `mergeDefaults` (non-finite/≤0/≥warning → min(default, warning−0.1) + console.warn), and `validateConfig()` errors on ∉(0,1) / warns when ≥ warning. Manager exposes `mitigationTargetLine = floor(effectiveCapacity × target)`; verified via isolated-HOME vitest smoke (defaults, user override, clamp) — all green.)*
2. **Wire or delete dead surface** — observability wired into state transitions + cascade activations; compression layer judged *not* to belong in the cascade (summarization destroys fidelity, contradicting the full-fidelity/offload philosophy) → marked deprecated-utility instead of silently deleted. Full deletion remains an option if confirmed unwanted. *(done)*
3. **Escape manifest cells** (`|`, backticks). *(done)*
4. Cache ledger reads + kernel sync behind mtime+size check (M5/H3-lite) — skip resync when unchanged; biggest per-call cost in the design. *(open)*
5. Fix wave semantics — either allow multiple same-event waves while deficit persists, or rename to "one wave per call" and delete `MAX_OFFLOAD_WAVES`; add an explicit total-iteration sentinel as the anti-loop guard the spec calls for. *(open)*
6. Verify + pin syncFromUsage against pi core's usage semantics; write state-machine/layer/offload tests (vitest already configured — cheap win). *(open)*
7. Prune todo.md stale "Critical" items with dates so future audits aren't misled. *(partially done)*
8. Janitor LLM: implement or drop from the design doc; if kept, at minimum cap/compact the ledger (oldest entries → digest). *(open)*
