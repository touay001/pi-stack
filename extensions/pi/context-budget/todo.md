# context-budget — TODO

## Retrieval path ("retrieval inward" — closes the C1 one-way pipeline gap)

- [ ] **`budget.recall` tool** — model calls `recall(id)`; extension re-injects that single
      offloaded turn into the next request (one-shot, budget-checked). Gives true restoration
      without the state-machine flapping that auto-reinject-everything would cause.
- [ ] **Fix offload variable naming** — `_ctxstore_offloaded_<sessionId>` contains hyphens,
      so `context_store`'s `validateName` (`[a-z][a-z0-9_]{0,40}`) rejects it and only raw
      `python` can query the store. Sanitize the session id (hyphens → underscores) in
      `refreshIPythonContextStore` so `context_store query` works against it.
- [ ] **Sanitize session id everywhere (C3)** — raw `sessionId` is interpolated into the
      ledger path (`path.join(dir, \`${sessionId}.jsonl\`)` — traversal if ever hostile)
      and directly into kernel code (`\`${varName} = ...\`` — python injection). Not
      exploitable today (pi generates `timestamp_uuid` ids), but harden with one shared
      `safeSessionKey()` helper (strip to `[a-zA-Z0-9]`) used by `offloadStaleTurns`,
      `getOffloadedIds`, and `refreshIPythonContextStore` — same fix as the naming item
      above, so do them together.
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
- [ ] **M3: log swallowed ledger-write errors** — `catch (_) {}` in `offloadStaleTurns`
      is fully silent; add a `console.warn` so fs failures are distinguishable from success.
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

- [ ] **Footer: show compaction count** — pi's extension API exposes `setFooter(factory)`
      and a footer status-text setter (`types.d.ts:79,107`), so an extension can render a
      compaction counter in the status bar. Count via pi's `compaction_end` events (or
      compaction entries in the session JSONL); decide whether to also count budget
      offload waves alongside (e.g. `C:2 · offload:14 turns`) so the footer tells the
      whole context-pressure story at a glance.

- [ ] `test_state_machine.mjs` — full state-machine transition-matrix test (threshold
      discovery + every edge + mitigation mapping + live-flow walk); was drafted but not
      written to disk.
- [ ] Consider exposing `OUTPUT_TOKEN_CAP` (8192) as config if runaway long-form outputs
      bother in practice.
