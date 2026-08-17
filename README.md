# pi-stack

Self-hosted AI coding stack: two agent frontends (**pi** and **prime-agent** — same engine)
over a **llama-swap** single-GPU-pool backend, with a custom extension layer that turns a
small-context local model into a reliably-working agent via **virtual memory**.

```
┌────────────────────────── pi / prime-agent (extensions/) ──────────────────────────┐
│                                                                                   │
│  progress-buffer   task state on disk + [TASK STATE] re-injected every LLM call    │
│                    + deterministic compaction (no LLM summarize call)              │
│                    + archive + recall (page-out / page-in)                         │
│  tok-per-sec       footer/widget: tok/s · ⟳N compactions · context gauge · EOS LED │
│  chunk-reader      read_file_chunk — bounded line-slices of large files            │
│  project-mapper    map_project_structure — capped directory tree with [size]       │
│  kernel (iKernel)  persistent IPython kernel = RAM-resident state layer            │
│  context-gauge     shared threshold-colored gauge helper                           │
│  (+ case-insensitive-read, change-context, clear-command)                          │
│                                                                                   │
│  SYSTEM.md         teaches the model the memory discipline (code vs data paths)    │
└───────────────────────────────────────────────────────────────────────────────────┘
         │ OpenAI-compatible API                          │ sidecar process
         ▼                                               ▼
   llama-swap (:8080, systemd --user)            kernel venv (uv, ipykernel)
   RTX 5060 Ti + RTX 4070 Ti SUPER — one model resident at a time
   qwen2.5-coder · muse-glimmer · ornith1.0-35b-nvfp4
```

## The core idea

The LLM context window is an **L1 cache** (~24k usable tokens). Everything else is a
memory tier, and the extension layer is the MMU:

| Tier | Implementation | Mechanism |
|---|---|---|
| L1 cache | LLM context | `[TASK STATE]` injected fresh before every call |
| Registers | progress steps | `progress` tool; state rides in session JSONL |
| RAM | IPython kernel | variables persist across turns (memory-first mandate for data/logs) |
| SSD | `<session>.archive.jsonl` + index | deterministic compaction pages out; `recall` faults in |
| Cold | session JSONL | append-only, lossless, never in the hot path |

Two load-bearing tricks (details in `docs/PROGRESS_BUFFER.md`):

1. **Half-window**: pi believes each model has *half* its real `-c`, so compaction always
   runs with tens of thousands of tokens of real headroom → the overflow → interrupted
   compaction → llama-restart cascade is structurally impossible.
2. **Deterministic compaction**: the `session_before_compact` handler archives what's
   being discarded and returns a summary rendered from structured state — the engine never
   issues its giant same-model summarization request. Compaction is instant and has
   nothing to interrupt.

## Repository layout

```
extensions/pi/      agent extensions + SYSTEM.md + iKernel sources (venv excluded)
extensions/prime/   prime-agent copies (same engine; daemon-mode constraints apply)
config/pi/          settings.json · models.json · SYSTEM.md  (reference copies)
config/prime/       settings.json · models.json
config/llama-swap/  config.yaml (models, -c values, flags)
systemd/            llama-swap.service (user unit)
docs/               PROGRESS_BUFFER.md — full design + build log + constraint archaeology
scripts/            install.sh · collect-versions.sh
VERSIONS.md         pinned versions of EVERYTHING (regenerate after upgrades)
```

Never committed: `auth.json` / credentials (either agent), model weights, kernel venv,
session data. See `.gitignore`.

## Install / restore

See **INSTALL.md** for the full bare-metal procedure. Short version on an already-working
host:

```sh
./scripts/install.sh             # symlink extensions + SYSTEM.md into live agent dirs
./scripts/install.sh --venv      # + recreate the iKernel venv via uv
./scripts/install.sh --configs   # + restore configs/llama-swap/systemd (backs up first)
```

## Manual model unload

`globalTTL: 0` — llama-swap NEVER auto-unloads (idle-unload → reload re-init triggers the
MTP-speculative CUDA crash on ornith; see docs). Free VRAM manually when needed:

```sh
curl http://127.0.0.1:8080/unload     # unloads the resident model
```

Swapping models (requesting a different model id) still loads/unloads on demand as usual.

## Version tracking

`VERSIONS.md` pins host (OS/kernel/GPU/driver), core stack (pi, prime-agent, node,
llama-swap, llama-server build, pythons), the full kernel-venv freeze, model files with
`-c` and flags, and the pi/prime critical config values. After any upgrade:

```sh
./scripts/collect-versions.sh && git add VERSIONS.md && git commit -m "versions: ..."
```

## Known platform constraints (learned the hard way — see docs)

- **prime ships a NATIVE persistent-ipython tool (`ipython`, own forkserver +
  `~/.prime/agent/kernel-venv`)** — do NOT port pi's kernel extension there (tool-name
  collision); prime's SYSTEM.md example uses the native tool name. pi uses the kernel/
  extension here (tool name `ipython_execute`).
- **prime runs extensions in a daemon worker**: new/changed extensions require a daemon
  restart (`pkill -x prime-agent`; it respawns per invocation) — otherwise the model
  literally cannot see the new tools. Also: no `ctx.ui.theme` (access can
  throw); `setWidget` only forwards `string[]` across the RPC bridge (factory
  functions silently dropped); ANSI escapes survive in string lines. Hence `RAW_THEME` in
  `extensions/prime/tok-per-sec.ts` and `safeNotify` guards in the ported utilities.
- `setFooter` is a single global slot in pi — footer segments must live in one extension.
- pi/prime print-mode `maxTokens` bugs: a model entry without `maxTokens` produced
  1-token-capped silent failures (both configs fixed here).
- llama-swap serves ONE model at a time; cross-model calls force an unload/reload cycle
  (priced at minutes for the 35B) — keep summarizers/digest endpoints off llama-swap
  (future: CPU-side embedding/3B server, see docs "250k virtual context").
