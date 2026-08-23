# context-budget — TODO

## Retrieval path ("retrieval inward" — closes the C1 one-way pipeline gap)

- [x] **`budget.recall` tool (C1, DONE)** — registered by index.ts. Model searches the
      ledger (case-insensitive substring over ids/roles/content, or exact id) and the
      full-fidelity content re-enters context via the tool-result channel, which persists
      in the session — budget-capped (3 entries / 4k chars each / 12k total by default).
      Manifest directives now point the model at it. Note: deliberate design choice vs
      auto-restoration — tool-result retrieval avoids state-machine flapping and prefix
      cache thrash.
- [x] **Offload variable naming (DONE)** — `safeSessionKey()` folds any session id to
      `[a-z0-9_]{1,30}` (truncate+sha1 for long ids). Kernel var is now
      `_ctxstore_offloaded_<key>` — fits `context_store`'s NAME_RE, so `context_store
      query offloaded_<key>` works alongside raw python.
- [x] **Session id sanitization (C3, DONE)** — same `safeSessionKey()` drives ledger
      paths (`offloadStaleTurns`, `getOffloadedIds`, `readLedgerEntries`) and the kernel
      var name; traversal/python-injection surface closed. NOTE: existing /tmp ledgers
      under raw-id filenames are orphaned by the rename — harmless (dedup re-archives
      under the new key; /tmp is ephemeral).
- [x] **Out-of-line blob storage (C2, DONE)** — qualifying blobs (>64KB, whole-string
      base64 test — no more hex false-positives) are written to
      `/tmp/pi_offload/<key>-blobs/<msgId>-blobN.b64` at archive time; ledger entries
      keep `{$blob: <abs path>, chars}` pointers. Verified: full payload recoverable,
      ledger 422 bytes vs 156KB blob. budget.recall surfaces $blob paths to the model.
      Placeholder-with-warning fallback only when no sink is available.
- [ ] **Richer manifest gists** — replace the raw 50-char snippet with role + first line,
      so the model can decide *what* to recall without probing the kernel first.
- [ ] **Out-of-line blob storage (C2)** — `serializeForLedger` currently replaces >64KB
      base64 blobs with a text placeholder: silent fidelity loss for images in the kernel
      retrieval path (originals still safe in session storage). Fix: write detected blobs
      to `/tmp/pi_offload/<sessionId>/<msg-id>.b64` at archive time, keep a **pointer** in
      the ledger entry + kernel var, surface `[image → file]` in the manifest gist, and log
      when stripping. Also tighten the detection regex (current base64-charset test also
      matches long hex strings) — validate the whole string, not the first 256 chars.

## Server-side (llama-swap)

- [ ] Drop `--repeat-penalty 1.15 --repeat-last-n 1024` → `1.05` / `256` (or penalty off)
      for `ornith1.0-35b-nvfp4` — current values caused synonym-cascade word salad in long
      outputs. If it recurs after the fix, A/B against the `-nospec` alias (draft-mtp
      instability noted in config comments).

## From external audit (triaged — accepted items only)

- [ ] **H1: escape markdown-breaking chars in manifest gists** — gist only strips `\n`;
      any `|` in offloaded content (bash pipes: `grep x | sort | uniq -c`) corrupts the
      table. Escape `\|` (and backticks) in `refreshIPythonContextStore`.
- [ ] **M5: stop regenerating/resyncing the manifest every call** — each LLM call
      re-reads the full JSONL and pushes the entire entries array to the kernel (IPython
      re-parses MBs of JSON per call). Cache the manifest + entries; re-read/re-sync only
      when the ledger file changed (mtime/size check).
- [ ] **H3-lite: cache `getOffloadedIds` in memory** — currently re-reads the ledger file
      on EVERY context event (even NORMAL). We are the only writer — cache the id set and
      invalidate on our own appends.
- [x] **M3: log swallowed ledger-write errors (DONE)** — `catch` in `offloadStaleTurns`
      now warns with the error message; blob-without-sink is logged too.
- [ ] **L3-real: wire or remove config.json compression values** — `config.json` declares
      `keepRecentMessages: 8` / `offloadBatchSize: 6` but `index.ts` hardcodes
      `KEEP_RECENT_ON_OFFLOAD: 6` and never reads them. Dead config + value mismatch.
- [ ] **M1 (low): chars÷4 estimator** — same heuristic pi itself uses (compaction.js),
      and decision-grade numbers come from provider-anchored usage; only matters for
      CJK-heavy sessions. Leave unless that becomes a real workload.

Audit items rejected (do not re-add): H2 (single var, replaced each sync — no accumulation),
H4 (dedup reads disk; torn writes self-heal by re-archiving), H5, M2 (nested patterns are
handled; ledger is time-ordered), M4 (single-writer by construction), M6, L1/L2 (covered by
the recall tool above), L4, L5, L6.

## Known minor / deferred

- [x] **Footer: compaction + offload counter (DONE)** — implemented via `ctx.ui.setStatus()`
      (pi's DEFAULT footer renders a dedicated status line for it — no footer component
      replacement). Shows `budget: C:<compactions> · off:<ledger turns>t ≈<tokens>`;
      compactions are counted from session entries (manual /compact included), offload
      volume from the ledger. Refreshes every LLM call. Restores the context-pressure
      visibility lost when `compaction.enabled: false` removed pi's "(auto)" indicator.

- [ ] `test_state_machine.mjs` — full state-machine transition-matrix test (threshold
      discovery + every edge + mitigation mapping + live-flow walk); was drafted but not
      written to disk.
- [ ] Consider exposing `OUTPUT_TOKEN_CAP` (8192) as config if runaway long-form outputs
      bother in practice.

## From internal code review (WIP gaps)

### Critical — must fix before production

- [ ] **Phantom accumulation bug in `syncFromUsage`** — sets `cumulativeOffloaded = 0`
      then computes `cachedAnchoredUsage = usage - cumulativeOffloaded`, which inflates
      anchored usage because old evictions aren't subtracted. Drift between tracked KV
      pressure and actual budget accounting until next restart.
- [ ] **Stubbed lifecycle methods return void/no-op** —
      `setLastOffloadTime()`, `elapsedSinceLastOffload()`, `reportLayerActivation()`,
      `recordResponse()`, `getCumulativeTotals()`, `getLayerStats()`, `reset()`,
      `injectLivingManifest()` all exist in index.ts but perform no meaningful work.
      Monitoring surface is dead even though core cascade logic runs.
- [ ] **Compression layer exports zero functions** — only type definitions shipped;
      any runtime call resolves to `{}` silently. Layer 1 of the cascade can never fire.
- [ ] **Missing build infrastructure** — no `tsconfig.json`, no package scripts,
      no linting setup. TypeScript source cannot compile standalone.

### Medium — design-to-code drift

- [ ] **Recovery Line enforcement absent** — spec describes targeting below recoveryLine
      with safety margins; code uses hardcoded `CONFIG.RECOVERY_UTILIZATION = 0.65`
      regardless of `config.recoveryLine`. No target-based recovery logic exists.
- [ ] **No anti-loop safeguards despite explicit spec** — doc calls out "Anti-Loop Sentinel
      Directives" and max iteration aborts. Cascade loop has no cap, no minimum gap check,
      no repetition detection. Infinite-cascade risk under pathological inputs.
- [ ] **Janitor LLM integration missing entirely** — architecture mentions async janitor
      maintenance process; nothing scheduled/background visible anywhere in codebase.
- [ ] **Import paths reference non-existent modules** — `../kernel/sidecar-client` and
      `../agent/manifest-manager` don't resolve locally. Either monorepo-relative or still
      needed-but-not-built.

### Low — quality improvements

- [ ] **Message injection assumes `[1]` indexing** — inserts virtual message at position 1
      without verifying messages array structure; could corrupt ordering on unexpected layouts.
- [ ] **Hardcoded thresholds duplicate across files** (*dup → see external audit* **L3-real**) —
      `config.example.json` defines values but individual modules read their own constants.
      Same root cause as external audit item L3-real; track under whichever gets resolved first.
- [ ] **Test coverage focuses on manual reproduction** — existing `.mjs` tests exercise
      specific scenarios rather than automated unit/integration suites.
