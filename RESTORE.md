# RESTORE — bare-metal restore of the pi-stack

Agent-layer install only (pi CLI + extension package + deps, any machine) → **INSTALL.md**.

Fresh CachyOS/Arch user account with sudo; order matters. Check installed versions against `VERSIONS.md` (NVIDIA driver pinned there too).

## 0. Base packages

```sh
sudo pacman -S --needed git nodejs npm python uv    # node 24.x, python 3.14
# + NVIDIA driver of your choice
```

## 1. Model weights

GGUFs referenced by `config/llama-swap/config.yaml`, under `~/models/`:

| model id | file (under ~/models/) |
|---|---|
| qwen2.5-coder | `Qwen2.5/qwen2.5-coder-3b-instruct-q4_k_m.gguf` |
| muse-glimmer | `Muse-Glimmer-30B-GGUF/muse-glimmer-30b-kquant-17gb.gguf` |
| ornith1.0-35b-nvfp4 | `Ornith-1.0-GGUF/ornith1.0-35b-NVFP4-MTP.gguf` |
| bge-small-en-v1.5 (dedup) | `bge/bge-small-en-v1.5-q8_0.gguf` (35 MB — `ggml-org/bge-small-en-v1.5-Q8_0-GGUF` on HF) |

Exact paths are in the config; adjust there if your layout differs.

## 2. llama.cpp + llama-swap

```sh
# llama-server, build b10331 (see VERSIONS.md) — ornith runs --flash-attn off:
git clone --depth 1 --branch b10331 https://github.com/ggml-org/llama.cpp \
  ~/.config/llama.cpp-b10331
cmake -S ~/.config/llama.cpp-b10331 -B ~/.config/llama.cpp-b10331/build \
  -DGGML_CUDA=ON && cmake --build ~/.config/llama.cpp-b10331/build -j$(nproc)

# llama-swap v240:
curl -L -o ~/.local/bin/llama-swap \
  https://github.com/mostlygeek/llama-swap/releases/download/v240/llama-swap-linux-amd64
chmod +x ~/.local/bin/llama-swap
```

### 2b. Embedding server (budget-manager semantic dedup — CPU-only :8082)

Serves `/v1/embeddings` for the context-budget deduper (near-duplicate marks over
the offload ledger). CPU-only by construction — never touches the GPUs llama-swap
owns; 139 MB RSS. The unit ships in this repo:

```sh
cp ~/Projects/pi-stack/systemd/llama-embed.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now llama-embed
curl -s http://127.0.0.1:8082/health          # {"status":"ok"}
```

Without it the extension still works — the deduper no-ops with a 15-min backoff
(config `dedup.enabled: false` silences it entirely).

## 3. This repo + configs

```sh
git clone <this-repo-url> ~/Projects/pi-stack && cd ~/Projects/pi-stack
./scripts/install.sh --configs
systemctl --user enable --now llama-swap     # ships disabled; has died under load before (unit: Restart=on-failure)
curl -s http://127.0.0.1:8080/health
```

`install.sh` always does the machine wiring too — registers this repo as a **local-path pi package** (`pi install <repo>`, see 4b), links both agents' `SYSTEM.md` + prime extensions, installs the llama-swap plasmoid. `--configs` adds: llama-swap config + systemd unit, and pi/prime `settings.json`+`models.json`.

**Don't skip `--configs`:** it sets the half-window contextWindow values the virtual-context design depends on **and disables pi-native compaction**. With the budget manager active, LLM summarization must stay off — context management belongs to the extension layer (deterministic compaction + offload/recall).

## 4. Agents

```sh
npm install -g @earendil-works/pi-coding-agent   # pi 0.84.x
sudo npm install -g prime-agent                   # 0.8.x (same engine, own CLI)
```

Both CLIs read `~/.pi/agent/` / `~/.prime/agent/` — populated by step 3. Sign in if you use cloud providers (`auth.json`, never committed).

## 4b. The extension package

Extensions ship as ONE pi package: root `package.json` → `"pi.extensions"` allowlist (10 entries; tests/docs/backups in the repo never load). **Never register both a local path and a git URL in the same pi** — different directories, every extension loads twice. Sandbox testing without touching your real setup: `env PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install <source>`.

**Dev machine (this one) — runs live from the working tree:** step 3's `install.sh` already registered it; verify with `pi list` (shows `../../Projects/pi-stack`). Edit files → restart session = live. New extension file = one line in the root manifest.

**Other machines — git source (pinned tag recommended):**

```sh
pi install https://github.com/touay001/pi-stack@v0.1.0    # pi update / pi remove <url> manage it
# tags are cut with: ./scripts/pack-prod.sh tag <version>  (verifies the tree first)
# PRIVATE repo — https needs a git credential helper on the machine, or use ssh:
#   pi install ssh://git@github.com/touay001/pi-stack@v0.1.0
```

**Required after every git-source install:** SYSTEM.md + compaction off — packages cannot ship either. Without `~/.pi/agent/SYSTEM.md` the model ignores the memory discipline (kernel-first, recall by name); with pi-native compaction ON its LLM summarizer fights the budget manager. Easiest path: run the clone's `./scripts/install.sh --configs` once — it links SYSTEM.md from the repo and restores configs in one go. Manual minimum otherwise:

```sh
D=~/.pi/agent/git/github.com/touay001/pi-stack/config/pi
cp "$D/SYSTEM.md" ~/.pi/agent/SYSTEM.md && cp "$D/models.json" ~/.pi/agent/models.json
# + merge into settings.json (keep the `packages` entry pi install wrote):
```

```json
{ "defaultProvider": "llama-swap", "defaultModel": "ornith1.5-35b",
  "defaultThinkingLevel": "medium", "compaction": { "enabled": false } }
```

The llama-swap tray widget is **not** part of the pi package (desktop-shell machinery): it lives in `plasmoids/com.akram.llamaswap` and `install.sh` links it into `~/.local/share/plasma/plasmoids/` + refreshes sycoca — on a prod machine, run that clone's `install.sh` once for widget + SYSTEM.md + configs.

## 5. iKernel venv (automatic)

First kernel use builds the venv at `$XDG_STATE_HOME/pi_stack/venv` (fallback `~/.local/state/pi_stack/venv`) from `extensions/pi/kernel/requirements.txt` (~1 min; uv → python3-venv ladder). It lives OUTSIDE the package so pi's git-package update (`git clean -fdx`) can't wipe it. Optional pre-build: `./scripts/install.sh --venv`. Prime uses its own native kernel venv at `~/.prime/agent/kernel-venv` if used.

## 6. Verify

```sh
# llama-swap round-trip (first call loads the model — slow):
curl -s http://127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"qwen2.5-coder","messages":[{"role":"user","content":"say ok"}],"max_tokens":10}'

# extensions load + progress tool + [TASK STATE] injection — expect the model to quote
# "[TASK STATE] 1 steps: 0 done, 0 active, 1 pending":
pi -p --no-session --provider llama-swap --model ornith1.0-35b-nvfp4 \
  "Use the progress tool: add a step titled 'smoke'. Then quote the first line of your context's [TASK STATE] block."

# prime equivalent:
prime-agent -p --provider llama-swap --model ornith1.0-35b-nvfp4 "reply ok"

# footer: launch `pi` interactively — bracketed two-line footer (tok/s · ⟳N · gauge · EOS LED) after a reply completes.
```

## 7. Post-install checklist

- [ ] `systemctl --user is-enabled llama-swap` → enabled (it ships disabled and has died under load before).
- [ ] prime's `defaultModel` points at a model llama-swap actually serves (stale ornith/-ud entries sit at ctx 131072 — notes in `docs/PROGRESS_BUFFER.md`).
- [ ] Run `./scripts/collect-versions.sh`, diff against `VERSIONS.md`; investigate any drift (especially pi/prime versions → extension API compatibility).

## Failure quick-reference (all root-caused in docs/PROGRESS_BUFFER.md)

| Symptom | Cause | Fix |
|---|---|---|
| print-mode replies empty | model entry missing `maxTokens` → 1-token cap | restore `models.json` (has it) |
| compaction wedges / llama restarts | full-window config + LLM summarization | keep half-window + deterministic compaction |
| prime widget colorless/missing | daemon RPC drops factories / no theme | keep `RAW_THEME` string[] form |
| "no router for requested model" | stale model id in models.json | sync with llama-swap config |
