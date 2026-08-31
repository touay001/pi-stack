# Progress Buffer — virtual small context for pi & prime-agent (design + build log)

> Self-contained handoff. A fresh chat can resume from this file alone.
> Covers: progress-buffer extension (steps + [TASK STATE] render + disk mirror),
> deterministic compaction + archive + recall, footer/widget observability
> (tok/s · ⟳N · EOS LED · context gauge), the ported-to-prime daemon constraints,
> and the agreed-but-unbuilt 250k virtual context stack.
> Last updated: 2026-08-21.

## Why this exists (problem context)

Local LLM stack: `llama.cpp` models behind `llama-swap`, served to the **PI** client.
Hardware: 2× 16 GB GPUs — GPU0 RTX 5060 Ti (Blackwell sm_120, flaky), GPU1 RTX 4070 Ti SUPER (Ada). Limited VRAM.

Diagnosis trail that led here:
- Models were configured with `-c 131072`. This caused recurring `SIGABRT` crashes:
  - **Ornith-1.0-35B-UD** → `ggml_cuda_error` in `graph_compute` during decode (survives q4_0/q8_0 K-cache and two builds → likely a compute-path fault on the Blackwell GPU or `--flash-attn`).
  - **Muse-Glimmer-30B (vision)** → `ggml_backend_tensor_alloc` abort inside `clip_encode` = VRAM exhaustion when encoding images (no room for the `mmproj`/CLIP encoder).
- Fix direction: **reduce `-c`** (131072 → 32768) to relieve VRAM. Applied to `ornith1.0-35b-ud` and `muse-glimmer`; `ornith1.0-35b` (regular) still at 131072 — pending.
- Smaller context = more stable, but makes large tasks hard. **This plugin is the compensation strategy: externalize task state to disk so a small-context model stays oriented across turns and across crashes/reloads.**

Config file: `/home/akram/.config/llama-swap/config.yaml`
Models in play: `ornith1.0-35b`, `ornith1.0-35b-ud`, `muse-glimmer` (vision), `qwen2.5-coder-3b`.

## Goal

A durable, human-visible **session-progress buffer** that gives a small-context model persistent task state, and gives the human a live status view.

## Architecture — three roles

```
        small-context model
             ▲       │
   inject     │       │  tool calls
   compact    │       │  add_step / start_step / complete_step
   state      ▼       ▼
   ┌──────────────────────────┐   atomic write    ┌────────────────────┐
   │ PI harness plugin        │ ── steps.json ──▶ │ Plasma plasmoid     │
   │  • owns CANONICAL state  │                   │  (read-only view)   │
   │  • renders state→prompt  │ ◀── inotify tail ─│  • status panel     │
   │  • parses tool calls     │                   │  • current step     │
   └──────────────────────────┘                   └────────────────────┘
```

**The harness is the broker, not just the owner.** Storage alone does nothing for the model — the value is the loop:
1. render a compact state view into the prompt each turn (model reads), and
2. parse the model's tool calls to mutate state (model writes).
That render+parse loop is ~70% of the value; the store and the Plasma UI are the easy ~30%.

## Design decisions (locked + recommended)

- **Single writer = the model, via tool calls.** Plasma is read-only. (Avoids bidirectional merge/conflict logic entirely.)
- **Sync = `QFileSystemWatcher`/inotify on the JSON file.** No socket/IPC protocol — state changes are coarse, file-watch is plenty.
- **Plan-then-execute.** A planning turn creates the step list; execution turns flip statuses.
- **Compact render injected each turn** — decision-relevant, token-cheap, e.g.:
  ```
  PLAN (12 steps: 4 done, 1 in_progress, 7 pending)
  NOW: #7 implement KV-slot reuse [in_progress]
  NEXT: #8 add summarization hook (deps: #7)
  RECENT DONE: #5, #6
  ```
  One line per thing that matters *this turn*; full detail via a `get_step(id)` tool.
- **Per-session path from day one:** `~/.pi/sessions/<session-id>/steps.json` (enables concurrent/multi-project sessions + archive of done steps).

## Data model (seed)

`step`: `id`, `title`, `notes`, `status` (`pending` | `in_progress` | `done`), `depends_on` (list of ids), `created_at`, `completed_at`, `artifacts` (list).

Ops: `add_step`, `start_step`, `complete_step`, `next_pending`, `summary`, (`get_step`). Backing store originally `~/.pi/step_buffer.json`.

## Known issues in the seed module to fix before it's load-bearing

- `_save` is not atomic → write to `*.tmp` then `os.replace()` (atomic on same fs).
- `next_pending` raises `StopIteration` on a missing dependency id → guard it (the model *will* feed bad ids).
- Readers (harness loader + Plasma) must tolerate a torn/half-written file → `try/except json.JSONDecodeError`, fall back to last-good.
- `datetime.utcnow()` deprecated (3.12+) → `datetime.now(timezone.utc)`.
- Single-file path → move to per-session (above).

## 🔑 Linchpin — must verify before building the loop

The entire design assumes the **PI harness plugin API** can:
1. **Inject text into the model's prompt each turn** (for the compact render), and
2. **Expose tool calls** (`add_step`/`start_step`/`complete_step`) the model invokes.

If PI only does plain chat (no prompt hook, no tool-calling), the model can't update state cleanly and you're reduced to fragile free-text parsing. **Confirm PI's plugin capabilities first.**

## Next steps (in order)

1. Confirm PI plugin API: prompt-injection hook + tool-calling support.
2. Harden the store: atomic writes, torn-read tolerance, per-session path, fix `next_pending`, fix `utcnow`.
3. Implement the **compact renderer** (the actual small-context enabler).
4. Build the **read-only Plasma plasmoid** (QFileSystemWatcher on the JSON).
5. Wire the tool calls in the harness (add/start/complete/get_step).
6. (Separate, still open) finish the llama.cpp stability work: drop `ornith1.0-35b` to `-c 32768`; test `--flash-attn off` on the `-ud` model if its compute crash persists after `-c` reduction.

---

# Update: Runtime Discovery Log (2026-08-15)

Research completed against live @tintinweb/pi-subagents and @earendil-works/pi-coding-agent source trees. Records what actually exists vs prior assumptions.

## What IS exposed by the runtime

| Capability | Module / Hook | Notes |
|------------|---------------|-------|
| Pre-compaction interception | `ExtensionAPI.on("session_before_compact", handler)` | Fires with `CompactionPreparation` containing all messages-to-be-summarized, token counts, previous summary, signal for abort. Exactly where proactive snapshots plug in. |
| Custom persistent entries alongside messages | `SessionManager.appendCustomEntry(customType, data?)` | Stores arbitrary typed blobs inside the same JSONL session file without participating in LLM context. Survives compaction reloads. |
| Token consumption tracking | `usage.js::LifetimeUsage` accumulator + `message_end` events | Independent from session-scoped counters; survives compaction because upstream resets `session.state.messages` but not the lifetime sum. |
| Cron-style scheduling | `SubagentScheduler` class via `schedule.d.ts` | Accepts cron strings, intervals like `"*/5 * * * *"`, relative offsets like `+10m`. Jobs fire subagents through manager.spawn() bypassQueue=true. |
| Filesystem memory dirs | `memory.js` exposes user/project/local scopes | Maps to ~/.pi/agent-memory/{name}/ etc., symlink-safe name validation, max 200-line reads. |
| Session tree traversal | `buildContextEntries(entries[], leafId?, byId?)` | Walks parent chain handling compaction summaries transparently. Used internally by buildSessionContext(). |

## What is NOT exposed directly

- No "snapshot current conversation buffer" primitive.
- No built-in wall-clock timer or periodic callback outside SubagentScheduler.
- Skills (.md files under ~/.pi/agent/skills/) are markdown docs loaded at runtime — they do NOT automatically register lifecycle hooks unless paired with a TypeScript extension module that wires them up.
- Context builder skips verbose toolResults when assembling [User]/[Assistant] blocks.

## Where plugins/extensions live now

Installed package root: `/home/akram/.local/lib/node_modules/@earendil-works/pi-coding-agent`
Discovery entry point: `discoverAndLoadExtensions(configuredPaths[], cwd, agentDir?, eventBus?)` uses jiti transpiler.
Example pattern (from gondolin): each extension dir has a `package.json` declaring `"pi": { "extensions": ["./index.ts"] }`, then index.ts imports types from `@earendil-works/pi-coding-agent` and registers handlers via `pi.on(...)`.

## Prototype location created today

```
/home/akram/.local/lib/node_modules/@earendil-works/pi-coding-agent/
extensions/proactive-snapshot/
├── package.json          # declares pi.extensions → ./index.ts
└── index.ts              # init(pi), listens to session_before_compact & turn_end,
                          # writes atomic JSON snapshots to ~/.pi/sessions/_snapshots/<id>/
```

The prototype implements three trigger paths:
1. **Primary**: pre-compaction hook saves full abandonment-state snapshot right before summarize()
2. **Secondary**: cumulative input-token threshold fires every N tokens consumed across turns
3. **Tertiary safety net**: 5-minute wallclock interval catches long idle periods

Storage layout mirrors existing per-session structure (`~/.pi/sessions/<id>/`) plus a `_snapshots/` sibling directory. Atomic write pattern reuses `.tmp`→rename dance already established in session-manager's own persistence loop.

## Implications for original design

Original PLAN assumed Python-backed skill modules owned canonical state AND rendered compact prompts into each turn. That assumption was wrong — PI runs entirely JS/TS, skills are .md-only documentation currently, and prompt injection happens only through ExtensionAPI hooks, not standalone scripts.

New plan aligns with reality:
- Canonical state lives as custom entries inside the session JSONL itself OR mirrored out to disk via extensions
- Compact renderer injects text into system prompt each turn via BeforeProviderRequestEvent hook
- Plasma widget stays read-only consumer of either the JSONL file directly OR an external mirror written atomically by the extension
- Tool calls surface as registered tools wrapped through wrapRegisteredTools(/wrapper.ts)

This makes implementation cleaner than originally sketched — fewer moving parts, no separate IPC protocol needed between harness ↔ plasma since both can subscribe to filesystem watchers on predictable paths.

---

# Update: Implementation Complete — progress-buffer.ts (2026-08-15, later same day)

## Status: THE CORE LOOP IS BUILT AND VERIFIED END-TO-END ✅

`~/.pi/agent/extensions/progress-buffer.ts` (auto-discovered, single file, no build step).

### What was implemented

1. **`progress` tool** (single writer, one action-based tool instead of six schemas — cheaper in
   tokens for small-context models): `add / start / complete / notes / artifact / get / next /
   list / summary / reset`. Covers the design doc's `add_step / start_step / complete_step /
   get_step / next_pending / summary` ops 1:1.
2. **Compact renderer** — the small-context enabler. Injects a `[TASK STATE]` block (counts,
   NOW/NEXT/DONE lines, dependency annotations, ~5–10 lines) before **every LLM call** via the
   `context` event. Verified mechanism: `emitContext` operates on a `structuredClone` → the
   injected `role:"custom"` message is ephemeral (never persisted, never accumulates) and
   projects to user-role text in `convertToLlm()`. Empty state → zero injection.
3. **Disk mirror** for Plasma / external viewers: `<sessionFile>.progress.json` (sibling of the
   session JSONL in `~/.pi/agent/sessions/--<munged-cwd>/`). Atomic tmp+rename write on every
   mutation + on session resume. Contains `{version, sessionId, cwd, updatedAt, steps, nextId}`.
   The extension never reads it back — session JSONL tool-result details are the source of truth,
   replayed on `session_start`/`session_tree` (branch-correct, todo.ts pattern).
4. **UI sugar**: footer status `▣ #7 4/12` (`ctx.ui.setStatus`, TUI only) + `/progress` command
   (shows render + mirror path).

### Design-doc "known issues" — all fixed in the implementation
- atomic writes (tmp + rename) ✅ · bad dep ids warn instead of raising ✅ · missing step ids
  error cleanly ✅ · torn-read concern eliminated (extension doesn't read the mirror; atomic
  rename means readers see old-or-new, and Plasma should keep last-good on JSONDecodeError) ✅ ·
  per-session path by construction ✅ · ISO timestamps ✅.

### Verification performed
- **jiti smoke test** (loads module exactly like pi, mock ExtensionAPI): add/start/complete/get/
  next flows, bad-id guards, render injection, stale-render strip, reconstruction from branch,
  mirror write, empty-state no-op — all passed.
- **Live e2e** (`pi -p --mode json --provider llama-swap --model ornith1.0-35b-nvfp4`):
  model called the tool (add → list), and on its next LLM call quoted the injected render
  verbatim: `[TASK STATE] 1 steps: 0 done, 0 active, 1 pending`. Mirror file written next to
  the session JSONL. ✅

### Bugs found in the environment along the way (both fixed/noted)
- `~/.pi/agent/models.json`: `qwen2.5-coder` had **no `maxTokens`** → pi's request capped output
  at 1 token (`stopReason:"length"`) → print-mode replies silently empty. Added `maxTokens: 4096`
  (backup was at /tmp, since cleaned; re-editable anytime).
- `settings.json` `"default_tools": ["grep","find","view_file","read_line"]` is a **stale key** —
  no reference anywhere in pi's dist. Ignored by the runtime; safe to delete. ("view_file"/
  "read_line" aren't even pi tool names — remnants of some other client.)
- Note: `qwen2.5-coder` `contextWindow: 4096` is too small for pi's system prompt (~3.9k cached
  tokens) — that model can't realistically drive pi tool loops; fine as a smoke model only via
  llama-swap directly.

### Verdict on the proactive-snapshot prototype
`<pkg>/extensions/proactive-snapshot/` (inside the npm package dir — **wrong location**, will be
wiped on package update) has multiple API mismatches and should be considered superseded:
- reads `ctx.preparation` (actual: `event.preparation` on `session_before_compact`)
- uses `pi.session?.id` (doesn't exist; real: `ctx.sessionManager.getSessionId()`)
- uses `pi.events.emit("get_usage_stats")` (emit returns nothing; real: `ctx.getContextUsage()`)
- `globalThis.dispatchEvent` broadcast is dead code in Node (Plasma watches files anyway)
- leaks a `setInterval` across session_shutdown/reloads
- saves only metadata (message counts), not content — low value even if fixed
The progress-buffer's session-JSONL state + mirror covers most of its intended value. If raw
pre-compaction conversation snapshots are still wanted, port the trigger logic into a proper
extension in `~/.pi/agent/extensions/` using the verified hook shapes above. The old prototype
files were left in place (deletion not confirmed with user).

## Remaining work (updated order)

1. **Plasma plasmoid** (read-only): QFileSystemWatcher on `*.progress.json` files in
   `~/.pi/agent/sessions/*/`, render step list + NOW line + progress counts. Mirror format is
   frozen (`version: 1` schema above). Torn-read policy: on JSONDecodeError keep last-good.
2. Live with the extension a few sessions; tune render (line caps, which fields matter) based
   on what the 35B actually needs mid-task.
3. (Optional) port a corrected pre-compaction snapshot trigger if abandoned-path detail still
   proves missing after compaction.
4. (Still open from llama.cpp stability thread) drop `ornith1.0-35b` regular to `-c 32768`;
   test `--flash-attn off` on the `-ud` model if compute crash persists.

---

# Update: Virtual Small Context — deterministic compaction + recall (2026-08-16)

## The architecture insight

**Half-window trick**: pi believes each model has HALF its real context window. Compaction is
verifiably driven by `this.model?.contextWindow` in `_checkCompaction` — both the threshold
formula (`contextTokens > contextWindow - reserveTokens`) and overflow detection. So pi always
compacts with tens of thousands of tokens of REAL headroom; the overflow-recovery cascade
(compaction interrupted by compaction → retry keeps the spike → llama restart) loses its entry
point. Applied config:

| model | real -c (llama-swap) | pi contextWindow | compacts at |
|---|---|---|---|
| ornith1.0-35b-nvfp4 | 65536 | **32768** | ~24.6k |
| ornith1.0-35b-ud-q4 | 65536 | **32768** | ~24.6k |
| muse-glimmer | 98304 | **49152** | ~41k |
| qwen2.5-coder | 32768 | **16384** (was 4096: negative threshold = compact-every-response bug) | ~8k |

⚠ **Drift — RESOLVED 2026-08-19:** deployed `~/.pi/agent/models.json` had nvfp4 at
contextWindow **49152** (hand-edited) → ~24k headroom. Same-day evidence: llama-swap logs show
`KV cache shifting is not supported for this context, disabling KV cache shifting` — so the
fake window is the ONLY overflow protection. Deployed reverted to **32768** (40k margin).

**Root cause of the no-op (traced in the 0b1bad1 build source, definitive):** Ornith-1.0-35B
GGUFs are `general.architecture = qwen35moe` → `LLAMA_ROPE_TYPE_IMROPE` →
`n_pos_per_embd() == 4` → `llama_kv_cache::get_can_shift()` returns false unconditionally
(llama-kv-cache.cpp:1171). NOT fixable by cache types (f16/f16 tested — same warning),
`--swa-full`, or flags: K-shift assumes one global position per embedding; IMROPE tracks 4.
**Consequence: for Ornith (and any qwen35moe/imrope model), the half-window trick is the ONLY
context-overflow protection. Never raise the fake window for these models.**

`settings.json` → `"compaction": { "reserveTokens": 8192, "keepRecentTokens": 6000 }`.
keepRecent 6000 (not default 20000): with the fake-32k window, keeping 20k would reclaim only
~4k per cycle → compaction loop. 6k + deterministic summary reclaims ~16k/cycle. The kept
region only needs the current turn — orientation is carried by [TASK STATE].

## Deterministic compaction (kills the giant summarization request)

`session_before_compact` handler:
1. **Archives** everything pi is discarding (`messagesToSummarize` + `turnPrefixMessages`)
   verbatim to `<sessionFile>.archive.jsonl` (append-only, one JSON line per event, best-effort
   — on failure the session JSONL remains the cold tier).
2. **Builds the summary deterministically**: [TASK STATE] render + open step details
   (notes/artifacts) + file ops (from `preparation.fileOps` — pi extracts them free) + last
   user request verbatim + prior summary capped at 1500 chars.
3. **Returns `{ compaction: CompactionResult }`** → pi skips its default same-model LLM
   summarization call entirely (agent-session.js:1633-1650). Compaction is now an instant state
   merge with nothing to interrupt — no VRAM burst, no swap cascade.

## `recall` tool (the lossless path back)

Keyword search over the archive (falls back to the session JSONL itself if no archive yet),
returns scored excerpts around matches, capped at 4000 chars (output goes back INTO context).
`mode: "digest"` posts excerpts to `PROGRESS_DIGEST_URL` if set (e.g. a future resident
CPU-side 3B llama-server — deliberately NOT via llama-swap: cross-model calls force the
unload-35B/load-3B/reload-35B cycle; config ttl comments already price ornith reloads as
expensive); unset → grep fallback. Decided AGAINST 3B-for-compaction: it's the lossy path,
on the critical path, fires often — poor economics.

Memory hierarchy complete: context (hot, ~7–24k) → archive (warm, recall-faulted) →
session JSONL (cold, lossless).

## Verification (2026-08-16)

- Mock smoke test: archive write, CompactionResult fields, summary content needles, recall
  match/no-match/digest-fallback, aborted-signal honored — all passed.
- **Live e2e on ornith**: heavy-read session (42 reads, 30 progress calls) → threshold
  compaction fired at tokensBefore=28655 → session JSONL shows
  `details: {fromProgressBuffer: true, archivedMessages: 9}`, archive holds 9 discarded
  messages, summary carries the model's own step notes. Then a NEW process continued the
  session (`pi -c`): model quoted its post-compaction `[TASK STATE]` correctly AND used
  `recall` to recover verbatim pre-compaction detail (the SIGABRT diagnosis text it had read
  from this doc (then named PLUGIN_DESIGN.md) before compaction). 6 recall calls, zero errors.
- Side observation: llama-swap died mid-run during the FIRST e2e attempt ("Connection
  error" ×16, service inactive) — restart via `systemctl --user start llama-swap` — which is
  the exact instability this architecture compensates for. Worth watching: the service is
  `disabled` (won't survive boot).

## Config changes made (this update)

- `~/.pi/agent/models.json`: contextWindows per table above (backup was /tmp, cleaned).
- `~/.pi/agent/settings.json`: added `"compaction": { "reserveTokens": 8192, "keepRecentTokens": 6000 }`.
- `~/.pi/agent/extensions/progress-buffer.ts`: added archive writer, deterministic compaction
  handler, `recall` tool (grep + digest hook), updated prompt guidelines.

## Footer observability (2026-08-16; bracketed two-line layout 2026-08-17)

`tok-per-sec.ts` now renders ONE extension with TWO display modes, picked automatically:
a working `ctx.ui.theme` (in-process TUI) → pi custom footer; no theme (prime daemon) →
the belowEditor string[] widget. Same observability segments in both.

**pi footer (user-specified bracketed layout, replaces the built-in footer):**

```
[↑20k ↓2.5k R96k CH89.0% 63.4%/33k (auto) ] [▣ #4 7/12 ] [80.8 tok/s (avg 71.7)  21k/33k 63.4%  ▓▓▓▓▓▓░░░░  ● ]
~/Projects/karousel/karousel (master)                                                              ornith1.0-35b-nvfp4
```

- seg1 — session token stats (W/$ only when nonzero — local stacks show exactly the mock's
  segments) + threshold-colored ctx%/(win) + `(thinkingLevel)` when the model reasons.
- seg2 — extension statuses via `footerData.getExtensionStatuses()` — this is where the
  progress-buffer's live `▣ #id done/total` lands. Whole bracket omitted when empty.
- seg3 — the observability run: tok/s (avg) · **⟳N** (bold accent paging meter) · used/win %
  + 10-bar gauge (bar without its own label — the text carries the number;
  `renderContextGauge` showPercent option) · **● EOS LED** (green=`stop`, amber=
  `length`/`aborted`, red=`error`, dim=mid-task) closing the segment.
- line2 — cwd (~-shortened) + git branch left, model name right-aligned.
- Overflow: seg2 drops first, then ANSI-aware truncation. All state derived from session
  entries per render → resume/branch-correct; message_end repaints even for output-less
  (error) messages so failures light up.

**prime widget:** same seg3 content as a colored one-liner below the editor (see the
prime port section for the daemon constraints that force this channel).

Verified: mock render tests (segment order/content, status-bracket omission, no-branch
case, narrow-width cut, both mode selections, RAW_THEME bands) + clean pi print-mode load.
An earlier plain single-line layout and its history live in git history
(the parked `.bak` copy was swept in the 2026-08-29 debris pass; recover via
`git log --diff-filter=D -- '*footer-version*'`).


## Ported to prime-agent (2026-08-16)

`prime-agent` (/usr/local/lib/node_modules/prime-agent@0.7.1) is the same engine — its bundle
contains the full pi API surface (session_before_compact, emitContext+structuredClone,
registerTool, reserveTokens/keepRecentTokens). Ported to `~/.prime/agent/extensions/`:

- **progress-buffer.ts** — identical, plus try/catch guards on the two UI touchpoints
  (setStatus/notify): prime's chrome differs, and the status line is sugar, never worth a
  crashed turn. Verified live: model called the tool (add/start), mirror written beside the
  session JSONL, and `[TASK STATE]` injection confirmed — model quoted
  `[TASK STATE] 1 steps: 0 done, 0 active, 1 pending` verbatim.
- **context-gauge.ts** — copied as-is (pure helper).
- **tok-per-sec.ts** — MERGED, not copied: prime's footer stat line is SubagentSummaryLine
  (no extension hook; setFooter controls only an empty slot), so the pi footer layout cannot
  be reused. Publishes via setWidget("toks", belowEditor) with the full segment set:
  `134.9 tok/s (avg 59.9)  ⟳1  37.5%/16k ▓▓▓▓░░░░░░  ⬤` (LED: green=EOS, red=error,
  amber=truncated/aborted, dim=mid-task). All ⟳/LED state derived from session entries per
  publish (resume-correct); republishes on message_end (incl. output-less errors),
  session_compact, session_start.
  **Prime daemon constraints (cost real debugging — documented for future ports):**
  extensions run in a daemon worker whose ExtensionUIContext has NO `theme` (access can
  throw "Theme not initialized"); its setWidget only forwards string[] across the
  daemon→TUI RPC bridge — factory functions are SILENTLY DROPPED; ANSI escapes DO survive
  the bridge in string lines. Solution: string[] + RAW_THEME shim (fg tokens → standard
  SGR; accent matched to prime's own 38;5;97 purple). Verified by PTY capture: green/red
  gauge bands and colored LED render in the live TUI.

**Prime config** (~/.prime/agent/): models.json → qwen2.5-coder ctx 4096→16384 + maxTokens
4096 (same silent 1-token-cap bug pi had); added muse-glimmer (49152/98304) and
ornith1.0-35b-nvfp4 (32768/65536) — the models llama-swap actually serves today.
settings.json → compaction { reserveTokens 8192, keepRecentTokens 6000 } (same keys, same
engine).

⚠ Open items on the prime side:
- models.json still lists `ornith1.0-35b` / `ornith1.0-35b-ud` at ctx 131072 — llama-swap no
  longer serves them, and prime's **defaultModel IS ornith1.0-35b-ud** → default runs fail
  until either llama-swap serves them again or defaultModel switches (e.g. to
  ornith1.0-35b-nvfp4). Left untouched deliberately — user's call.
- Plasma note: prime sessions are flat in `~/.prime/agent/sessions/` (not per-cwd dirs like
  pi); watchers should glob both roots.

## Agreed design: 250k virtual context (2026-08-16, NOT yet built)

Goal: 250k tokens of addressable session material with the ~24k working set. The window
itself cannot grow (physics: 35B + 250k KV ≫ 32 GB VRAM) — this upgrades the PAGING system:

- **Tiered memory, exploiting locality of reference** (recent compactions are most reused):
  `HOT context+render (always resident) → WARM newest archive event (embedded eagerly at
  compaction) → COOL older events (embedded lazily on idle via agent_settled, keyword
  anytime) → COLD session JSONL (lossless freezer)`. No deletions ever — importance affects
  rank/indexing priority only (LRU discipline, not data loss).
- **Semantic recall** — CPU-side embedding server (llama-server, bge-small/nomic-embed,
  ~50–100 MB RAM, port 8081, never touches llama-swap/VRAM). Chunk archived messages
  (~500-token chunks) → `<session>.index.jsonl`. recall becomes hybrid: cosine + keyword
  (keyword covers the unindexed tail), so 250k is addressable by meaning, not just string.
- **Recency-weighted scoring**: `score = semantic_sim × recency_boost(age) + keyword_score`.
  Fuzzy query → recency dominates; exact/named query → keyword punch-through regardless of
  age (old is unreachable-never, merely rank-penalized).
- **Epoch digests for free**: each deterministic compaction summary is a pre-digested,
  recency-ordered, tiny, high-signal document — index them first-class ahead of raw chunks.
- **Embedding workload drops** from ~250k tokens (eager) to ~20–40k steady-state; graceful
  degradation to keyword-only if the sidecar is down. Adaptive: index deeper only when lazy
  probes hit unindexed material (page-cache fault-rate logic).
- Optional later: spike guard (tool_result truncation) would allow raising ornith's fake
  window 32768 → 40960 (bigger simultaneous view, still 32k real margin).

## Remaining work (updated)

1. Plasma plasmoid (unchanged — watch `*.progress.json` in both pi and prime session dirs).
2. Build the 250k virtual context stack (see agreed design above): embedding sidecar →
   eager+idle indexer → recency-weighted hybrid recall → ARCHIVE-awareness line in the
   render (`ARCHIVE: 11 events · 247k tokens · recall available`).
3. Tune from live usage: summary section weights, recall excerpt radius/caps.
4. Optional: resident CPU 3B llama-server → set `PROGRESS_DIGEST_URL`, flip recall to digest
   (same CPU sidecar family as the embedding server; llama-swap itself stays single-model —
   cross-model calls there force the expensive unload-35B/load/reload cycle).
5. llama-swap: consider `systemctl --user enable llama-swap` (it was disabled; it died once
   mid-run and required manual restart).
6. prime: decide defaultModel vs. actually-served models (see open items above).


---

# Plasmoid status — llama-swap tray control (2026-08-18, session handoff)

## Current state: USER'S WIP DASHBOARD VERSION + load-blocking fixes

A newer "LlamaSwap" dashboard iteration (GPU telemetry via nvidia-smi, Kirigami.Card grid,
CMakeLists, desktop file, PNG) is HEAD — authored outside the main session. It would not
load at all; fixes applied on top (commit b97a9a4 + highlight fix):

1. metadata.json had `KPackageStructure: "Plasma/LookAndFeel"` and NO `Id` → Plasma refused
   the package outright (journal: "does not match requested format"). Fixed: Id
   com.akram.llamaswap, Plasma/Applet, NotificationArea keys.
2. `backgroundVisible` (removed Kirigami API) — deleted.
3. `highlightMoveSpeed` → `highlightMoveDuration` (wrong property name).

## PENDING (next session's first fix)

4. `queryInterval` on Plasma5Support.DataSource (main.qml ~line 45) — property does not
   exist → load aborts. The executable engine runs each command ONCE per connect; replace
   with a re-arming Timer: every 5 s `connectedSources = []; connectSource("<nvidia-smi cmd>")`.
   The command string lives in Component.onCompleted (~line 188). There may be 1-2 more
   dead properties after this one — same pattern, one-liners, verify via
   `journalctl --user --since "1 minute ago" | grep "error when loading applet"` after each
   plasmashell restart.

## Plasma 6.7 API constraint list (learned via runtime errors — check before writing QML)

- metadata.json: NO `X-Plasma-API`, NO `X-Plasma-MainScript`, NO `X-KDE-PluginInfo-*`;
  KPlugin.Id is MANDATORY. Pattern source: stock systemmonitor plasmoid.
- `QQC2.Separator` not a type → use `Kirigami.Separator`.
- `Plasmoid.toolTipMainText`/`toolTipSubText` removed → default tooltip from metadata.
- Inline `component X : Y {}` declarations rejected by this parser → file-scoped component
  (see contents/ui/FlatGrayButton.qml).
- `Kirigami.Card.backgroundVisible` removed.
- GridView: `highlightMoveDuration` (not *Speed).
- DataSource: no `queryInterval`.
- plasmashell is NOT systemd-managed here; restart = pkill + manual relaunch with session
  env: DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus XDG_RUNTIME_DIR=/run/user/1000
  XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=wayland-0 DISPLAY=:0, `nohup plasmashell
  --replace &`. A session watchdog sometimes respawns it, sometimes not.
- Install = symlink: ~/.local/share/plasma/plasmoids/com.akram.llamaswap →
  ~/Projects/pi-stack/plasmoids/com.akram.llamaswap (repo is source of truth; hand-copied
  dirs drift — that's how the package broke).

## Verified-working previous version (fallback)

The pre-dashboard version (confirmation page-machine + FlatGrayButton floating layout,
borderless message area) is commit `5b462d2` — fully working except the final visual
pass. `git checkout 5b462d2 -- plasmoids/` restores it.

---

# Update: progress-buffer hardening (2026-08-19)

Weak-points review → four fixes, applied to BOTH pi and prime copies (deployed via the
extension symlinks — live on daemon restart):

1. **Archive rotation**: `<session>.archive.jsonl` is size-capped; at
   `PROGRESS_ARCHIVE_MAX_BYTES` (env, default 64 MiB) it rotates to `.archive.1.jsonl`, one
   old generation kept. Dropped generations lose nothing retrievable — content lives verbatim
   in the session JSONL cold tier, and recall searches both generations + the JSONL.
   (Pre-fix measurement: largest archive 740 KB vs 106 MB sessions dir — JSONLs are the real
   cold-storage footprint, not archives.)
2. **Serialized archive writes**: rotation check + append run through a promise-queue mutex —
   closes the two-processes-on-one-session torn-line case.
3. **Namespaced injection**: context customType is now `pi-stack.progress_buffer` (strip filter
   + push); a foreign extension's bare `progress_buffer` is no longer stomped. Ephemeral →
   zero migration.
4. **Details versioning**: tool-result details carry `v: 1`; reconstruct() accepts v-less
   legacy entries, skips unknown future versions (empty state, never misparse).

Verified by smoke test (mock ExtensionAPI, node 24 type stripping) on both copies: rotation
boundaries, concurrent compaction serialization, recall across generations + session fallback,
foreign customType survival, v round-trip + future-version skip — ALL PASS.

---

# Update: Degeneracy investigation — qwen3.6-35b walls; spec-decode instances brick after a wall (2026-08-21, REVISED same day)

> ⚠ Revision: an earlier same-day version of this section concluded
> "reasoning-budget × draft-mtp interaction, either knockout kills the
> wall". That was overfit to a single trigger prefix and is FALSE — see
> "Correction" below. The chunk-reader diagnosis and log-line readings
> stand.

## The false alarm

Reported as "chunk-reader.ts fails with qwen3.6-35b, just prints ///////". Session JSONL
(2026-08-20T21-01-22Z, cwd /home/akram, first session after the 07:00 boot) shows all four
`read_file_chunk` calls on extensions/pi/context-budget/ returned CLEAN results (~8 KB each).
The wall is the NEXT turn: the assistant message is 413 chars of pure '/' in the thinking
channel, stopReason "aborted" (user Esc ~9 s into the stream). chunk-reader is innocent.
The scary llama-swap log lines are downstream of the abort:
- `recovered from upstream disconnection during streaming` — teardown of the aborted stream
  (message is from the locally patched build; not in stock v240 / commit 6b5320d).
- `no valid JSON data found in stream` — llama-swap's metrics parser (metrics.go
  processStreamingResponse) found no usage/timings payload in the truncated body. Fires ONLY
  on torn streams; benign.
llama-server never crashed; `stop: cancel task` is the abort's cancel.

## The real bug: the known '/'-wall, now cross-model

`tools/degeneracy-repro/check.py -m qwen3.6-35b` → 5/5 degenerate on the captured Ornith
trigger (pure '/' wall in reasoning_content). qwen3.6-35b = Qwen3.6-35B-A3B-UD-Q4_K_M.gguf
on 0b1bad1. This KILLS the "NVFP4 quantization is the culprit" hypothesis from the ornith
A/B plan — Q4_K_M walls too.

## A/B single-knockouts (variants added to deployed config, hot-reloaded)

- `qwen3.6-35b-nobudget` — base minus --reasoning-budget*.
- `qwen3.6-35b-nospec` — base minus draft-mtp + ngram flags.

Initial harness results (check.py, captured Ornith trigger): base 5/5 wall → both knockouts
0/13 clean. Looked like a budget × spec interaction. IT WASN'T:

## Correction — second live wall + instance bricking (2026-08-21 ~09:02)

Live pi session on qwen3.6-35b-nobudget walled on turn 1 (277-char '/' thinking, aborted).
Then probe testing revealed the instance had BRICKED: it walled on EVERYTHING afterwards,
including bare "hello" — permanently, until model swap/restart. Journal confirms ONE
llama-server instance (no crashes/restarts): 6 healthy generations (incl. a 6309-token
thinking chain), then flipped mid-session and never recovered. Pre-flip outputs scanned:
zero sub-threshold (10-29 char) repetition runs — the flip was abrupt.

Fresh-instance probes then showed:
- Bare trigger sentences ("analyse code in <path>", even "/tmp/foo/") wall 3/3 on the
  BRICKED instance but 0/3+ on a FRESH nobudget instance — same config!
- Fresh nobudget: clean on everything — variants 8/8, hello, Ornith trigger 0/5.
- `nospec`: 0/13 old harness + 0/24 new probes (incl. all wall-sentence variants).
  Never walled all day, no bricking observed.

## Current model of the bug (provisional)

1. Walling is prompt-dependent and knife-edge at trigger time (same bare sentence: wall or
   clean depending on instance state/full prompt framing — pi's system prompt + tools schema
   + jinja-rendered tool calls are part of the live trigger and absent from harness probes).
2. Once a wall happens under spec decode (draft-mtp + ngram-mod), the RUNNING INSTANCE can
   become permanently wall-corrupted — suspect: stateful spec/ngram module state, possibly
   corrupted by the wall generation itself or by its mid-generation CANCEL (user abort).
   Restart/swap is the only recovery.
3. Every walling and bricking config today had spec decode ON. nospec (no draft-mtp, no
   ngram module) has a perfect record. Budget/penalty knockouts move probabilities but are
   not the root cause.
4. Repeat penalty: restored on nobudget after the brick (the penalty-less shape is the one
   that bricked live; causation unproven). The old claim "walls through repeat_penalty 3.0"
   was Ornith-trigger-specific, not general.

## Practical outcome (revised)

- Daily driver: **qwen3.6-35b-nospec**. Perfect record today; keeps the reasoning budget
  cap; cost is the ~2.4-2.9× spec speedup.
- Spec variants (base, nobudget): treat as experimental. If a wall appears, the instance is
  suspect — swap the model out and back (or restart llama-swap) before trusting output.
- Retrying a walled pi turn re-walls AND risks bricking the instance via the abort-cancel.
- pi entry exists for qwen3.6-35b-nospec in ~/.pi/agent/models.json (2026-08-21); nobudget
  entry is in llama-swap config only (not added to pi — deliberate).

## Open items

- Isolate the brick: reproduce on demand (force a wall under spec, then probe "hello");
  discriminate wall-generation vs abort-cancel as the corrupting event (simulate a pi-style
  abort: streaming request, close connection mid-generation).
- ornith1.0-35b-nobudget variant still untested; ornith-ud-q4 check still unrun.
- Upstream material for llama.cpp: 0b1bad1 draft-mtp/ngram-mod state corruption after
  degenerate/aborted generations. Needs the minimal repro (a bare "hello" walling on a
  bricked instance is the dramatic form).
- Minimal trigger corpus (8 wall-sentence variants + probe script) lived in /tmp/wall-probe.py
  this session — persist into tools/degeneracy-repro/ if the brick chase continues.
- The A/B variant entries live in deployed ~/.config/llama-swap/config.yaml only (repo
  copy not synced — repo copy also still lacks qwen3.6-35b itself).

## GPU-level evidence — root-cause candidate: overclocked 4070 Ti SUPER (late 2026-08-21)

Kernel journal has the smoking gun, timestamped to the exact crash seconds:
- 09:21:49 **Xid 31** (PCI:0000:2d:00, pid llama-server): MMU Fault GPC2, FAULT_PDE
  ACCESS_TYPE_VIRT_READ @ 0x5722_10292000 — GPU read through an unmapped page.
- 09:24:41 **Xid 13** "Graphics SM Warp Exception: Out Of Range Address" + **Xid 43**
  (channel kill) — second crash.
- 08:48:41 **NVRM GPU1 PM-codepath assertion ×15** (mem_mapper.c:49) — power-management
  thrash on the SAME card, minutes before the bricking session. (~/.config/lact dir mtime
  08:49 — something touched LACT then.)
PCI 2d:00 = **RTX 4070 Ti SUPER** (GPU-f5be1d06), the display card holding ~1/3 of the TP
layers. First Xids since 2026-08-19 — earlier SIGABRT eras never produced them.

**/etc/lact/config.yaml overclocks exactly that card**: max_core_clock 3000 (stock boost
~2610), gpu_clock_offsets +165, mem_clock_offsets +2500. Unstable OC explains everything:
hard fault → Xid 31 crash ("Stream ended without finish_reason", llama-server exits,
llama-swap auto-restarts); soft fault → garbage logits → '/' wall; a wall/abort-corrupted
instance keeps walling ("bricked", even bare "hello") until process restart. Workload
dependence (walls cluster on big-context chunked-read agent turns) = sustained max clocks.
Non-determinism = marginal silicon. All the sampling-knob A/B flipping was noise over this.

Unifying rule: walls, bricks, and crashes are ONE bug — GPU OOB reads on the OC'd card.
Config knobs (budget/spec/penalty/FA) modulate timing, not cause. FA-off variant forced
f16 KV (quantized KV requires FA on) and passed a 6-turn stress; FA-on passed its own
8-turn stress — harness knife-edge again; the live pi workload (full system prompt + tools
schema + streaming + long sessions) is the reliable trigger, presumably via clock/VRAM
pressure.

**Next test (needs user OK — it's their OC):** zero the 4070 Ti SUPER clock offsets in
/etc/lact/config.yaml (or `lact cli`), restart llama-swap, re-run the live workflow
(analyse-code prompt in pi) + stress-probe. Clean at stock clocks ⇒ OC is the root cause;
restore or keep offsets per user's call. If it still faults at stock: driver/hardware
suspect on that card (Ada + Blackwell mixed TP is unofficial to begin with).

Tools added today: tools/degeneracy-repro/wall-probe.py (minimal trigger sentences),
tools/degeneracy-repro/stress-probe.py (multi-turn ~15k-token code-context workload).
Also noted: pi-reconnect-bridge.service is a dead crash-looping leftover (wants port 8080,
held by llama-swap; restart counter 1100+) — pure log noise, candidate for disabling.

---

# Update: VRAM pin after pi — per-model TTL restored; reload crash class absent at stock clocks (2026-08-29)

Symptom: every pi run left qwen3.8-27b resident forever (`globalTTL: 0`), ~27 GiB pinned
across both GPUs until manual unload.

Root cause of the TTL disable, revisited: the 2026-08-17 "idle-unload → reload re-init =
MTP-spec CUDA crash" that drove globalTTL 300 → 3600 → 0 does NOT reproduce at stock GPU
clocks. The 4070 Ti SUPER's LACT offsets were zeroed 2026-08-21 (config mtime) — since
then no Xid hard faults in the kernel journal (only the soft NVRM PM-codepath asserts,
last 2026-08-29 16:25). Controlled cycle today at stock clocks: load (warm page cache
~8 s) → 60 s idle-unload (VRAM fully released) → reload → clean generation, draft
acceptance 0.667 / mean len 3.67, ZERO Xid/NVRM across the window. Consistent with the
08-21 unified rule (OC'd card was the cause; config knobs modulate timing).

Fix: llama-swap v240 per-model `ttl:` (schema-supported; hot-reload applies it to
resident instances — `/running` shows the live value). qwen3.8-27b now `ttl: 1800`
(30 min idle); globalTTL stays 0 until other models pass the same validation. Widget
control unchanged (manual unload still available).

Hygiene: repo mirror `config/llama-swap/config.yaml` re-synced from live — it had drifted
(missing qwen3.8-27b entry + all llama-handoff prefixes) and `install.sh --configs`
restores from it, which would have regressed both the fix and pi's daily driver.
`systemd/llama-cpp.service` mirror also re-synced (was missing llama-standby-guard).

Open: extend per-model ttl to muse-glimmer / ornith variants once each passes the same
cycle. If NVRM PM asserts keep appearing at stock clocks under load, the 4070 Ti SUPER
becomes a driver/hardware suspect per the 08-21 note.
