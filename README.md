# pi-stack

![pi-stack icon](assets/icon.png)

🌐 **Live site & demo videos → https://touay001.github.io/pi-stack-site/**

**Self-hosted AI coding stack.** A pi coding agent + any OpenAI-compatible inference backend,
extended into a reliable coding agent for small-context local models by a virtual-memory
layer that treats the LLM context window as a cache.

**Support matrix:** Linux + systemd-user + NVIDIA validated. Any OpenAI-compatible endpoint
works without the local backend (optional features degrade gracefully). Windows 11
validated (see INSTALL.md §11); macOS untested.

---

## Local models lose the thread. pi-stack doesn't.

Running large models locally means fighting your hardware. VRAM and RAM cap the context
window long before the model itself is the limit — the KV cache alone can eat tens of
gigabytes. So local models ship with small contexts, and when a long session fills that
context, the industry's answer is **compaction**: summarize what happened, throw away the
transcript, keep going.

That answer doesn't survive contact with real work. After two or three compactions the
model has summarized its summaries — the original decisions, the exact file contents, the
error it already fixed — are gone. What's left is a model contradicting itself, re-reading
files it already read, re-running commands it already ran, and eventually derailing
completely. Compaction doesn't just cost context. It kills it.

**pi-stack stops treating the transcript as memory.** Decision-relevant state — the live
plan, what's done, what's next — lives *outside* the transcript in a compact task-state
buffer (~30 tokens) re-injected before every model call. Compaction can't destroy what
lives outside the thing being compacted. Nothing is discarded: every tool result is
archived to disk, and a `recall` tool faults detail back into context on demand. The
result is a model that **runs hours-long sessions without ever running out of context**,
because context was never the bottleneck.

Cloud agents don't escape this — they add subscription gates, telemetry, and context that
vanishes at payment end. pi-stack **fixes the forgetting, not the model**: task state
survives compaction, reloads, and session death; stale transcript is paged out losslessly
and recalled on demand; heavy data never enters context; and the model is told — in system
prompt, task-state blocks, and auto-injected lessons — how to use each mechanism. The
result: a local model that behaves like a large-context agent for the work that matters.

### Feature highlights

- **Live task-state injection** — the model always knows where the work stands, even
  after compaction and reloads.
- **Compaction, rebuilt** — grounded in the live plan, not guessed from a degrading
  transcript; anti-ghost hardening kills post-compaction reset loops.
- **Recall** — a three-tier memory hierarchy (context → archive → session JSONL):
  compacted detail is searched and faulted back in, not guessed.
- **Persistent kernel & context store** — datasets stay resident in RAM; only summaries
  enter context. Your context window stops being your database.
- **Repo graph** — one-pass structural map (`/create-graph`) held in the kernel: "where is
  X / what imports Y / which tests cover Z" answered in a single query returning ~100
  bytes, instead of scanning files. → `docs/repo-graph.md`
- **Cross-session memory** — a session summariser archives detail at close; future
  sessions resume with full fidelity. Project knowledge stops dying with the terminal.
- **Learning loop** — lessons from failures are stored and re-injected when the
  situation matches. The stack gets better at *your* codebase over time.
- **Layered compression & loop mitigation** — lean context turn after turn, with the
  pattern-completion fuel for small-model loops designed out.
- **Any OpenAI-compatible endpoint** — llama.cpp/llama-swap, Ollama, or vLLM locally, or
  your cloud provider. Local-first is a choice, not a requirement.
- **One-command install, local-first, Apache-2.0** — `pi install .`, zero telemetry,
  532 passing tests.

The details of each mechanism follow below.

> **Install steps → [INSTALL.md](INSTALL.md)** (no features described there — installation only).

---

## What is this?

A self-hosted alternative to cloud coding agents. The stack is two layers:

1. **Agent layer** — the [pi](https://github.com/earendil-works/pi) coding agent plus this repo's extension
   package (`packages/pi-context/`). Pure TypeScript, no GPU required.
2. **Local backend (optional)** — any OpenAI-compatible server (llama.cpp/llama-swap,
   Ollama, vLLM, …); an optional llama-swap installer ships in `scripts/`.

The extension layer's core idea: **the LLM context window (~24k usable tokens) is an L1
cache.** Task state, conversation memory, tool data, and skills all live outside the context
and are paged in on demand — like an operating system's virtual memory.

```
LLM context (~24k)  = L1 cache      [TASK STATE] injected fresh every call
progress steps      = registers     plan state on disk, re-injected automatically
IPython kernel      = RAM           session-lived python, survives compaction/reload
offload ledger      = SSD paging    full-fidelity archive, recall() by keyword
session JSONL       = cold store    lossless, never in the hot path
```

---

## Features

### 1. Virtual-memory runtime (the core design)
Every memory mechanism in the stack is one tier of a single cache hierarchy, and the
extension layer is the MMU: context is L1 (small, fast, evictable), task state is registers,
the IPython kernel is RAM, the offload ledger is SSD, session JSONL is cold storage.
**Why it exists:** a coding task exceeds any small context window; without paging, compaction
silently deletes work. With it, state is durable and the model always sees the present.

### 2. Progress Buffer (`progress` tool + `recall`)
A single-writer, schema-validated plan store: steps with dependencies, statuses, notes, and
artifact pointers, persisted to disk and re-injected as a `[TASK STATE]` block before **every**
LLM call. `recall` searches the compacted-away archive by keyword (grep or LLM-condensed
digest). **Why it exists:** small-context models lose orientation after compaction; this is
the anchor that makes forgetting survivable.

Reported state is the model's claim: `complete` marks a step done without checking anything.
`verify(id)` is a separate, best-effort artifact-existence check — it `stat()`s the recorded
artifact paths relative to the session `cwd` and records `verification` on the step
(`kind: "artifact_existence"`, `status: present | missing | none | unchecked`, `checkedAt`,
`missing`), without changing the step's status. Existence is not correctness. The
`.progress.json` mirror is written atomically on mutation only, so its `updatedAt` is the last
mutation, not a heartbeat: readers derive freshness from its age and should render
in-progress work as stale/unknown past their own threshold.

### 3. Context Budget Manager
Predictive, pre-request governance of the context window:

- **Offload ledger** — stale tool results evicted *before* the request, full fidelity kept
  off-prompt; the model keeps pointer rows (`varName[i..j]`), never the payload.
- **Living Manifest** — a table of what's offloaded, injected so the model knows what it can
  `budget.recall` / `recall` without burning context to find out.
- **Dedup** — near-duplicate offloads and reads collapsed.
- **Floor guard + auto-compact gate** — when the window is too small to run the mitigation
  cascade, context is compacted once with the task-state protected; kills the offload↔compact
  loop.
- **Mitigation cascade** — ordered, deterministic steps from "drop stale payloads" to "compact".

**Why it exists:** offloading alone is not enough — a context that can't shrink below its
floor loops; governance must predict and act *before* the request, not react to a failure.
→ docs: `packages/pi-context/components/context-budget/FLOOR-LOOP-FIX.md`,
`AUTO-COMPACT-GUIDE.md`

### 4. iKernel — persistent IPython (`python` tool)
One session-lived Python kernel. Variables, dataframes, and loaded datasets survive across
turns and stay in RAM; only summaries enter context. Output capped at 4 KB with the full log
on disk; rich media written to files, never base64. Auto-bootstraps its own venv on first
use (stdlib-only, no pip at boot).
**Why it exists:** data work in-context means re-reading the same file every turn and dumping
raw output into the window; keeping state in a kernel makes analysis incremental instead of
repeated.
→ code: `packages/kernel/`

### 5. Kernel Context Store (`context_store` tool)
Named, RAM-resident objects that survive compaction and session reloads, referenced by
pointer without entering the prompt unless queried; queries return summaries only.
**Why it exists:** "context compression" that loses data is not compression; large
intermediate results (parsed datasets, embeddings, caches) must persist losslessly while
costing zero context.

### 6. Session summariser (`sessions` tool + auto-injection)
Deterministic JSON state map written on shutdown (goal, completed work, key decisions, open
questions, next steps) — no LLM summarization. The previous session's closing state is
auto-injected as `[PREV SESSION]`; `sessions` searches history across sessions/projects.
**Why it exists:** sessions die; the next session shouldn't start blind. Deterministic state
maps beat LLM summaries for exactness and cost.

### 7. Learning loop (`learn` tool)
Rule-level lessons stored as prose: failures first, then patterns/preferences/workflows.
Project-scoped or global; matching lessons auto-inject as `[LEARNED]` blocks.
**Why it exists:** corrections should persist as rules, not die with the transcript; a
mistake repeated in session 50 is a design flaw, and the fix belongs in every future session.

### 8. Project skills (`.skills` manifest)
Per-project selection of installed skills via committed `.skills` file — `@profile`
references, names, glob patterns, `!`-exclusions. Resolved fresh each session, injected into
the system prompt, hard-capped at 60 skills.
**Why it exists:** on a 260-skill registry, injecting *all* skills measured ~76K tokens —
~99% of the system prompt. The waste scales with your install; skills must be curated per
project, not hoisted globally.

**Adding a skill:** the manifest resolves only against the registry `~/.agents/skills/`.
pi itself loads every skill it finds — `~/.pi/agent/skills` and `~/.agents/skills` alike —
into every session, so curation needs native loading switched off: the installer and
INSTALL.md §6 set `"skills": ["!**"]` in `settings.json` (add `+path` entries to keep
chosen skills on everywhere). Whatever sits in `~/.pi/agent/skills` is on in every project
regardless. Step by step: [HOWTO.md](HOWTO.md). In short:

1. Get the skill into the registry: `npx skills add <owner/repo@skill> -g`, author your own
   (`npx skills init`), or hand-write `~/.agents/skills/<name>/SKILL.md` (frontmatter
   `name` + `description`).
2. Select it per project: one line in `<cwd>/.skills` — exact `name`, `prefix-*` glob,
   `@profile`, or `!name` to subtract.
3. Apply: `skills reload` (picks it up on the next LLM call); `/skills` prints the live
   selection and its token estimate.

### 9. Source-analysis tools (`map_project_structure`, `read_file_chunk`)
Capped directory tree with size annotations; bounded line-range slicing with seamless paging
(default 200 lines per chunk, up to 1000 on request, hard 48 KB byte cap — whichever hits
first, so cost per read never scales with file size).
**Why it exists:** whole-file reads blow up context on large repos and huge logs; map first,
read slices, and a 2 GB file costs context only for the slice actually examined.

### 10. Repo graph (`/create-graph` skill + `scripts/repo-graph.py`)
One Python pass over every `git ls-files` entry (read once, no chunking, no LLM
summarisation) builds a structural graph — file nodes with sha256/symbols/headings, an
inverted symbol index, and deduplicated `imports`/`tests`/`links` edges — and loads it
into the kernel as `_ctxstore_repo_graph`. `/create-graph` runs the build + load +
verify procedure and reports freshness (`meta["built_at"]`, counts, HEAD); the JSON
artifact is `.cache/repo-graph.json` (git-ignored). A snapshot, not a live index.
**Routing:** structural questions query the graph (preflight: `context_store list`;
rebuild if missing or stale since `meta["built_at"]`); behaviour questions use
`read_file_chunk` on the `file:line` the graph points at. Codified in `AGENTS.md`.
**Measured on this repo:** build 0.33 s; structural queries 97–167 bytes returned in
~0.01–0.03 ms; a repo-wide structural scan is 1 query instead of 141 `read_file_chunk`
calls / 1.52 MB injected. Regex-level and structural only — a map, not ground truth
for behaviour.
→ docs: `docs/repo-graph.md` · code: `scripts/repo-graph.py` · skill:
`~/.agents/skills/create-graph/SKILL.md` (selected via `.skills`)

### 11. Quality-of-life extensions
- **Path rewrite** — case-insensitive path resolution (fixes README.md-style casing bugs
  transparently). **Why:** agents that hallucinate path casing fail silently.
- **`/cc` KV-slot save/restore + attention manager** — seconds → milliseconds when returning to
  an interrupted conversation; saved slots are ranked by relevance (recency · project match ·
  in-flight work · restore habit) via `/cc suggest`, and a session in the same project with
  unfinished KV context gets a silent one-line nudge on start. **Why:** cold KV rebuild is the
  dominant resume cost on local backends — and with many saved slots, "which one do I resume?"
  needs an answer, not a scroll through `/cc list`.
- **`/clear` with resumable history** — starts a new session while keeping the old one
  searchable via `sessions`. **Why:** "clear context" shouldn't mean "lose history".
- **Live footer** — tok/s, compaction counter, context gauge (turns green→red at
  thresholds), task-state progress. **Why:** the model and user need to see cache state to
  reason about when to act.

### 12. Inference backend (optional — bring your own)
The stack requires only an OpenAI-compatible endpoint: llama.cpp/llama-swap, Ollama, vLLM,
LM Studio, or a remote provider. Model lifecycle — loading, swapping, VRAM TTL — belongs to
your server, not to pi-stack.
**Why it exists:** the stack must not assume a particular server. Optional extras (KV slot
persistence, embeddings/rerank sidecars) target llama.cpp-family servers and degrade
gracefully when absent.

### 13. Release & reproducibility
Dependency versions are pinned and verified before every release; the pinning/release
tooling lives outside this repo. **Why it exists:** an agent stack that silently drifts
after upgrades is unusable; every component's behavior must be pinned and provable.

### 14. Model-side discipline (`config/pi/SYSTEM.md`)
System-prompt rules teaching the model to use the mechanisms above: map before reading,
slices not dumps for code, ingest data once into the kernel and query RAM, keep task state
current. **Why it exists:** tooling only works if the model actually uses it correctly; the
system prompt is where behavior is programmed.

### 15. Payload recording & growth analysis (`/payload-record` + `payload_growth`)
Opt-in wire-level recording of every provider request (`before_provider_request` hook →
full payload dumped to `$XDG_STATE_HOME/pi-stack/recordings/`, pruned at 200 files) plus
a deterministic `payload_growth` tool: per-request token split (system/tools/history),
growth deltas, big-jump flags (>2× avg && >1k), top expensive tool calls by args+result,
plus message-level lookup (`action: messages` — filter by range/keyword/tool-name glob).
Zero LLM cost, reuses the context-budget token estimator. **Why it exists:** context
growth is the failure mode this stack exists to fight — you need wire-level evidence of
where tokens go before you can page it out. Exact on full-history providers (llama-swap,
Ollama); undercounts on incremental-payload providers (Anthropic threads, Codex WS).
→ components: `packages/pi-context/components/payload-recorder.ts`, `growth-analyze.ts`
→ design borrowed from **catlain/pi-context-manager** (MIT) — its `/record` +
  `payload_analyze` (growth/expensive/budget) are the same feature set:
  https://github.com/catlain/pi-context-manager

### 16. Type-aware tool-result formatters (`tool-result-formatters`)
At result time, clean/squeeze large tool outputs by type: bash ANSI-strip +
blank-line collapse, web_fetch/web_search head/tail truncation, verbose-error
squeeze. Results under 2k chars pass through untouched. Anything omitted is
stashed raw under `$XDG_STATE_HOME/pi-stack/raw-results/` (200-file prune) and
the stub names the path — the lossless-preservation rule. Design borrowed from
catlain/pi-context-manager (MIT), adapted: raw output is always preserved.

---

### 17. Web access (`web_search` + `web_fetch`)
Keyless-by-default web search (duckduckgo out of the box; searxng via `SEARXNG_URL`,
brave/serpapi with a key) and URL fetching with readable-text extraction — zero
external dependencies (Node built-ins), server-rendered pages only, binaries refused.
A standalone replacement for the Ollama-backed `@ollama/pi-web-search`: works without
any local Ollama service. No need for subscription to external providers.
**Why it exists:** the agent needs the live web, but `web_fetch`'s URL comes from the
model — and a local stack exposes state-changing control planes, making a blind fetch
a control-plane primitive. So SSRF
guarding is default-on (loopback/RFC1918/link-local/CGNAT rejected; opt out with
`PI_WEB_ALLOW_PRIVATE=1`).
→ components: `packages/pi-context/components/web-search.ts`, `web-fetch.ts`, `lib/net-guard.ts`

## Architecture overview

```
pi CLI  ──loads──►  packages/pi-context  (extensions: budget manager, progress buffer,
                     kernel tool, skills, learning, summariser, footer, …)
                          │
                          ├──► persistent IPython kernel (packages/kernel + sidecar venv)
                          ├──► OpenAI-compatible endpoint (llama-swap / Ollama / vLLM / …)
                          │        (contract files in config/ resolve endpoints;
                          │         absent backends disable optional features)
                          └──► state under $XDG_STATE_HOME/pi_context/ (progress,
                               offload ledger, session summaries, kernel venv)
```

Four concerns, four repos — agent layer, inference backend, desktop widget, RAG overlay —
communicating only through contract files (resolved by `packages/core/lib/config-paths.ts`).

## Repository layout

```
packages/pi-context/   the agent extensions + tests (the bulk of the repo)
packages/core/         shared libs (config-paths, optional-infra) + kernel sidecar
packages/kernel/       python tool + context store + venv bootstrap
config/pi/             SYSTEM.md + SYSTEM.header.md (system-prompt rules)
scripts/               install.sh · install-lib.sh · repo-graph.py
```

Per-feature design docs live next to their code.

## Known platform constraints (honest limits)

- pi's footer is one global slot — all footer segments live in one extension.
- Single-resident-model servers (llama-swap) cost a load/unload cycle on cross-model calls.
- `recall` needs a configured summary endpoint; degrades to full-fidelity search otherwise.
- Linux + systemd-user + NVIDIA validated; Windows 11 validated; macOS untested.

## Install

**[INSTALL.md](INSTALL.md)** — agent layer only, no GPU required.

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 Akram Toutounji.
