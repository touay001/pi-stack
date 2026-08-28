# pi-stack — installing the agent layer

> **Quick start (repo is private — needs GitHub credentials):**
> ```sh
> curl -fsSL -H "Authorization: Bearer $(gh auth token)" \
>   https://raw.githubusercontent.com/touay001/pi-stack/main/install_pi_stack | bash -s -- [flags]
> # flags after -- : --source <dir> (use your own checkout — also auto-detected when run from inside one)
> #                  · --tag <ref> (pinned install, see VERSIONS.md) · --install-deps
> #                  · --force-configs · --skip-venv · --dry-run
> ```
> Everything below explains what it does and how to do it manually.

**pi-stack** extends the pi coding-agent frontend with deterministic context management: a budget manager that offloads old turns to a recoverable store, an **iKernel** persistent IPython kernel (variables survive across calls), and live tok/s / compaction footers. This document installs the **agent layer only** — pi CLI + this repo's extension package + their dependencies. No GPU, model weights or inference backend required; for those see `RESTORE.md`.

## Dependencies
| Dependency | Version | Needed for |
|---|---|---|
| Node.js (+ npm) | 24.x LTS | the pi CLI (TypeScript, modern ESM/fetch) |
| Python + venv tooling | recent CPython — this stack runs on 3.14; **uv** recommended, `python3 -m venv` works too | iKernel: jupyter_client / ipykernel / dill / pandas / pyarrow (auto-installed into a managed venv) |
| git | any modern version | fetching the extension package from source or pinned tag |

Install commands by platform:

```sh
# Debian/Ubuntu   sudo apt install -y nodejs npm python3 python3-venv      # Node 24 via NodeSource if your distro ships older
# Fedora          sudo dnf install -y nodejs npm python3
# Arch/CachyOS    sudo pacman -S --needed nodejs npm python uv
# macOS (brew)    brew install node@24 python uv git
# any OS, pinned  nvm install 24        # https://github.com/nvm-sh/nvm — or fnm / mise
```

## Installation

### 1. pi CLI
```sh
npm install -g @earendil-works/pi-coding-agent    # pin in VERSIONS.md; fresh installs: current stable is fine
pi --version && pi list

# optional — prime, same engine + own CLI (reads ~/.prime/agent/):
npm install -g prime-agent                         # 0.8.x
```
Cloud providers? Sign in once inside `pi` (`auth.json` under the agent dir; never committed and never touched by anything here).

### 2. Get the extension package — pick ONE source
- **Working tree (dev):** `git clone https://github.com/touay001/pi-stack <dir>` — edits to extensions take effect on next session start.
- **Pinned tag (reproducible installs / other machines)** — tags are cut with `./scripts/pack-prod.sh tag <version>`, which verifies the tree first:

```sh
pi install https://github.com/touay001/pi-stack@v0.x.y    # then: pi update / pi remove <url> manage it
# private repo — needs a credential helper, or use ssh:
#   pi install ssh://git@github.com/touay001/pi-stack@v0.x.y
```

No Node runtime deps to install for the extensions themselves — the manifest has zero runtime dependencies (`npm install` inside `extensions/pi/context-budget/` is only its test/type-check tooling). The Python side is step 4.

### 3. Register with pi (local source)
```sh
pi install <dir>        # dev mode: loads live from your working tree
```
Rules:
- **Never register both a local path and a git URL in the same agent** — different directories, every extension loads twice (duplicate tools/footers). `pi list` shows which source each entry came from.
- Sandbox testing without touching your real setup:

```sh
# bash / zsh / POSIX sh — per-command env prefix:
PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install <source>
# fish — no per-command prefix; use env(1) (portable everywhere):
env PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install <source>
```

### 4. Wire up SYSTEM.md + configs — and why you can't skip them
| File | Lands at (from the package's `config/pi/`) | Why it matters |
|---|---|---|
| `SYSTEM.md` → link or copy into agent dir (`~/.pi/agent/SYSTEM.md`) | memory discipline: kernel-first, recall by name. Packages cannot ship this file; without it the model ignores the persistent-kernel/archive protocol and re-reads files from disk. Wire after **every** install/update of a git-source package. |
| `settings.json`, `models.json` → **copy**, never symlink (live files are mutated: recentModels, session state) | **compaction.enabled=false**: with the budget manager active, pi-native LLM summarization must stay off or it fights deterministic compaction. models.json carries half-window contextWindow + explicit `maxTokens` on every entry — missing `maxTokens` = 1-token-capped silent failures in print mode; full-size windows = the overflow→interrupted-compaction cascade this stack exists to kill (README, "core idea"). |

Manual minimum from a clone (`D=<dir>/config/pi`, agent dir `$A=~/.pi/agent`):

```sh
mkdir -p "$A" && cp "$D/SYSTEM.md" "$D/models.json" "$A/"
# + merge into $A/settings.json (keep the `packages` entry pi install wrote), at least:
{ "compaction": { "enabled": false } }   # + your own defaultProvider/defaultModel
```

> On this dev box, `./scripts/install.sh` does all of steps 3–5 idempotently (`--configs`, `--venv`) — it currently hardcodes `/home/akram` paths.

### 5. iKernel venv (automatic; optional pre-build)
First `python` tool use bootstraps `$XDG_STATE_HOME/pi_stack/venv` (fallback `~/.local/state/pi_stack/venv`) from `extensions/pi/kernel/requirements.txt`: **jupyter_client, ipykernel, dill, pandas, pyarrow** (~1 min; uv → python3-venv ladder). It lives OUTSIDE the package tree so a git-package update (`git clean -fdx`) can't wipe it. Pre-build if you like:

```sh
V="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
uv venv "$V" --python python3 && uv pip install -r <dir>/extensions/pi/kernel/requirements.txt --python "$V/bin/python"
# fish: no ${XDG_STATE_HOME:-…} expansion — either use $HOME/.local/state/pi_stack/venv directly,
# or `set -gx XDG_STATE_HOME <dir>` first (also needed for any XDG-override run).
```

### 6. Embedding server (semantic dedup; degrades gracefully without it)

The budget manager's Layer 4d marks near-duplicate archived turns via a local
CPU-side llama.cpp embeddings server (bge-small-en-v1.5, loopback :8082, 139 MB
RSS, **never touches the GPUs**). Restore it on a fresh box from `RESTORE.md`
§1 (35 MB GGUF) + §2b (systemd unit ships in `systemd/llama-embed.service`).
Quick check once enabled:

```sh
curl -s http://127.0.0.1:8082/v1/embeddings -H 'Content-Type: application/json' \
  -d '{"model":"bge-small-en-v1.5","input":["ping"]}'    # → {"data":[{"embedding":[…384…]…
```

Missing/down = harmless: the deduper no-ops with a 15-min backoff; set
`dedup.enabled: false` in `~/.config/pi_stack/config.json` to silence it.

## Layout after install — what landed where

```text
~/.npm-global/bin/pi            the pi CLI — whatever `npm prefix -g` says on your box;
                                that bin/ dir must be on your PATH (installer verifies,
                                prints the one-line fix if not)

~/.local/share/pi-stack/        the clone = extension package source (XDG data home).
└── extensions/pi/…             pi loads it LIVE from here at every session start — the
                                "packages" path in settings.json is the only registration;
                                the clone is load-bearing (delete it → extensions gone)

~/.pi/                          pi's root — nothing touched inside except agent/
└── agent/                      PI_CODING_AGENT_DIR — the ONLY place wired (3 files)
    ├── settings.json           [stack] "packages": ["../../.local/share/pi-stack"] +
    │                           compaction.enabled=false merged in; your keys preserved
    ├── SYSTEM.md               [stack] COPIED from the clone's config/pi/ — not a
    │                           symlink, so repo edits arrive only on re-wire (script
    │                           warns on drift, --force-configs replaces)
    ├── models.json             [stack] copied once if missing, then left alone
    └── (everything else)       auth.json · models-store.json · sessions/ · skills/ ·
                                AGENTS.md … = pi's own / yours — never read or written

~/.local/state/pi_stack/        XDG state home — OUTSIDE the package tree on purpose:
├── venv/                       a git-package update (git clean -fdx) can't wipe it.
│                               iKernel venv (jupyter_client, ipykernel, dill, …)
└── offload/                    deterministic-compaction archive — what `recall` faults in
```

Dev box (`./scripts/install.sh`) differs in exactly two ways: it registers the working
tree (`~/Projects/pi-stack`) instead of a clone, and SYSTEM.md is a symlink that
live-tracks the repo. Never register both in one agent — every extension loads twice.

## Verify — in order, stop at first failure
1. `pi list` — all entries from ONE source; no duplicates.
2. Smoke test through your configured provider (config default is local llama-swap on :8080 — if you don't run that backend, point settings at a cloud provider or pass `--provider/--model`; installing the backend = RESTORE.md):

```sh
pi -p --no-session --provider llama-swap --model ornith1.5-35b \
  "Use the progress tool: add a step titled 'smoke'. Then quote the first line of your context's [TASK STATE] block."
# expect it to quote "[TASK STATE] …" back — proves extensions load + state injection works
```

3. Kernel persistence, same session: one `python` call sets a variable, the next reads it (e.g. `x = 41+1`, then `print(x)` must say 42). NameError → venv bootstrap failed (step 5).
4. Interactive mode: launch `pi`, send one message — bracketed two-line footer (tok/s · ⟳N compactions · context gauge) appears after the reply completes.

## Out of scope here
- Local model backend: weights, llama.cpp b10331 build, llama-swap v240 binary + systemd service → **RESTORE.md**; reference config in `config/llama-swap/`.
- Pinned versions for everything (incl. NVIDIA driver) → **VERSIONS.md**; regenerate with `scripts/collect-versions.sh` and diff after upgrades — investigate drift, especially pi/prime vs extension API compatibility.
