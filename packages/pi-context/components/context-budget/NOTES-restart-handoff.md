# Restart handoff — context-budget performance review

> **Note (2026-12-05):** path prefixes in this document (`extensions/pi/…`, `extensions/prime/…`, `config/prime/…`) are historical. The tree was reorganised under `packages/` and the prime-agent port was removed; current paths are in README.md. Kept as-is as an audit record.

**When to read this:** right after restarting `pi`, before continuing any of the work below.
Session that produced it: 2026-11-07, review of `extensions/pi/context-budget` for performance issues.
State below was verified against disk, `git`, and the suite at that time. Nothing was committed.

---

## 1. First thing after restart — confirm the dedup fix loaded

The old `pi` process predates `dedup.ts`, **`manifest-layout.ts`**, `config.ts` and
`layer-tool-truncate.ts`, so it loads none of them. **After restart, all of #2/#3/#4/#6 are live.**
On the first dedup pass, expect in the pi log:

```
[dedup] purged N pre-fix artifact mark(s) — manifest/stub rows are no longer dedup candidates
```

- **Present** → the artifact exemption + self-heal purge is live. Manifest/stub rows stop rendering as
  `⧉ near-dup of …` once their stale marks are purged.
- **Absent, and no pass ran** → normal: the purge runs before the threshold gate but a pass only
  triggers when new *real* content accumulates. It fires at most once per session.

Also confirm #6 after restart: Layer B should render **collapsed range rows** like
`` `_ctxstore_offloaded_…[251..259]` … (9 entries) `` instead of ~20 single "turn trace" rows.
If it still lists ~20 rows, the new `manifest-layout.ts` did not load.

**Full suite after restart should be 362 passed / 6 failed** — the 6 being the pre-existing
`mitigation-throttle` (×4) and `budget-state-machine` (×2) failures. Anything else is new.

Log location: check `[context-budget]` / `[dedup]` lines in the pi session log.

---

## 2. What is DONE and verified (safe to rely on)

| Fix | File | Verified by |
|---|---|---|
| L1 victim-scan hot-path guard `hasLiveRecallCopyTexts` | `layer-kernel-offload.ts` + call site in `index.ts` | 6.93 → 0.25 ms per 200 calls; 7 new tests in `tests/recall-hot.test.ts` (30/30) |
| Stub-cost hoisted out of the truncate victim loop | `layer-tool-truncate.ts` | 5.41 ms → ~0 ms on a 200-victim wave; freed-count bit-identical; 16 tests in `tests/tool-truncate.test.ts` |
| `CompressionConfig.waveMinIntervalCalls` field (was 6 `tsc` errors → build-breaking) | `config.ts` | `npx tsc --noEmit` exit 0 |
| Same key documented | `config.example.json` | `tests/config-drift.test.ts` green |
| **Artifact exemption** — Living Manifest / tool-result stubs / dup-annotation rows are never embedded, never marked, never canonical; plus self-heal purge placed *before* the threshold gate | `dedup.ts` (`DEDUP_ARTIFACT_MARKERS`, `isDedupArtifactText`) | `tests/dedup.test.ts` 21/21, incl. depth-1 (no second-order dup chains) and pure-artifact backlog → 0 embedding requests. Also run against copies of 3 real stores: artifact vectors 14→0 and 121→107, every real dup mark preserved (23→23, 29→29) |

Suite at last complete run: **352 passed / 6 failed**. The 6 are **pre-existing** and belong to other
in-flight work: 4× `tests/mitigation-throttle.test.ts`, 2× `budget-state-machine`. `mitigation-throttle.ts`
and an untracked `layer-relevance.ts` were already modified/added by someone else — do not "fix" them
as if they were part of this review.

---

## 3. #6 — DONE and measured (was broken mid-session; now works)

`collapseEchoRuns()` in `manifest-layout.ts` collapses Layer B's runaway "turn trace" rows.
**Measured on the live ledger** (read-only, real `buildManifestLayout`):

```
pre-fix (echoRunMin:0) : LayerB rows=20  rendered ~2750B (~688 tok)  entries covered=20  runs=0
fixed   (defaults)     : LayerB rows= 8  rendered ~1068B (~267 tok)  entries covered=20  runs=1
```

→ **~420 tokens saved per LLM call**, and `covered=20` on both sides proves it is **lossless**
(every entry keeps a pointer; `budget.recall` still addresses them individually).

Design (2 corrections made mid-session, both found by my own tests):
- Trigger is **dust runs** = consecutive *single-entry* blocks. NOT same-role — the real Layer B
  alternates ASSISTANT/TOOLRESULT, so a same-role trigger formed no run and fired ~never.
- Runs chain only **agent-side** dust; a **USER** row always breaks one (an archived user turn is the
  "what started this" anchor — swallowing its gist would trade the orienting pointer for noise).
- Multi-entry blocks (real work chains with tool results) and janitor digests break runs and stay
  itemised. No content heuristics, no embeddings.
- `echoRunMin` (default 4) and `echoRunKeepTail` (default 3, newest rows stay itemised) are new
  `ManifestLayoutOpts`. **Escape hatch:** `echoRunMin: 0` disables the collapse entirely.
- `collapseEchoRuns` copies rather than aliasing its input — flat mode once wiped Layer B by
  clearing the very array it had returned.

Tests: `tests/manifest-layout.test.ts` **31/31** (incl. the alternating-roles regression test for the
flaw, and the `Σ mergedCount === detailCount` losslessness assertion that caught a real render-loss bug).

Bugs this fix went through and that should NOT be reintroduced: aliasing wiping flat-mode Layer B;
a keepTail-crossing run being rejected instead of clipped; a clipped run advancing past its tail rows
and silently dropping them (caught by the losslessness assertion: `covered 17 ≠ 20`).

## 4. Corrections to claims made during the session (don't re-litigate these)

- I earlier reported my edits "disappeared after restart" — **wrong**, it was a grep artifact; both
  survived and are live.
- A `REAL dup marks … (LOSS ✗)` line in my store audit was **a bug in my audit script** (I subtracted
  artifact dups *after* a fresh embedding pass had legitimately marked new rows), not a defect in the fix.
  The lossless claim rests on the passing tests, not on that script.
- **#6's original premise was wrong**: archival is *not* the lever. `offloadStaleTurns` already exempts
  the manifest injection (`manifestCustomType`), and exempting the agent's *reply* would pin those turns
  in the prompt forever — worse. The cost is the **render**: ~20 Layer B rows per call (~3.4 KB).

---

## 5. Still open (lower priority)

- `getRecallLedger` sync → async (blocking FS on the hot path).
- Dedup the manifest by *variable* rather than by turn (Layer A still lists one block per echo turn:
  `[169..170]`, `[171..172]`, `[173..174]`, … are all meta-commentary about the injection).
- TTL sweep in the idle hook (ledger grows ~1 low-value entry per call).

## 6. Ground rules that were established

- **Never restart pi yourself** — it kills the session. Restart is a user action.
- `git commit`/`push` are also user-only here; all the above is uncommitted working-tree state on `main`
  of `pi-stack` (remote `github.com/touay001/pi-stack`).
- Don't re-run commands to re-observe archived results; `budget.recall` the earlier attempt and diff.
