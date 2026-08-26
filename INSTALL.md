# INSTALL — bare-metal restore of the pi-stack

Order matters. Everything assumes a fresh CachyOS/Arch user account with sudo.
Verify with `VERSIONS.md` that installed versions match the pinned ones (pinning
exact GPU drivers is out of scope here — match what's recorded if reproducibility
matters).

## 0. Base packages

```sh
sudo pacman -S --needed git nodejs npm python uv                      # node 24.x, python 3.14
# NVIDIA driver as you prefer (pinned: 610.57.04 in VERSIONS.md)
```

## 1. Model weights

The GGUF files referenced by `config/llama-swap/config.yaml` under `~/models/`:

| model id | file |
|---|---|
| qwen2.5-coder | `~/models/Qwen2.5/qwen2.5-coder-3b-instruct-q4_k_m.gguf` |
| muse-glimmer | `~/models/Muse-Glimmer-30B-GGUF/muse-glimmer-30B-kquant-17gb.gguf` |
| ornith1.0-35b-nvfp4 | `~/models/Ornith-1.0-GGUF/ornith-1.0-35b-NVFP4-MTP.gguf` |

(Exact paths are in the config; adjust paths there if your layout differs.)

## 2. llama.cpp + llama-swap

```sh
# llama-server — this stack used build b10331 (see VERSIONS.md):
git clone --depth 1 --branch b10331 https://github.com/ggml-org/llama.cpp \
  ~/.config/llama.cpp-b10331
cmake -S ~/.config/llama.cpp-b10331 -B ~/.config/llama.cpp-b10331/build \
  -DGGML_CUDA=ON && cmake --build ~/.config/llama.cpp-b10331/build -j$(nproc)
#   NOTE: ornith runs --flash-attn off (fa column in VERSIONS.md models table)

# llama-swap v240:
curl -L -o ~/.local/bin/llama-swap \
  https://github.com/mostlygeek/llama-swap/releases/download/v240/llama-swap-linux-amd64
chmod +x ~/.local/bin/llama-swap
```

## 3. This repo + configs

```sh
git clone <this-repo-url> ~/Projects/pi-stack
cd ~/Projects/pi-stack
./scripts/install.sh --configs
# restores: llama-swap config + systemd unit, pi/prime settings+models, SYSTEM.md
# (extensions are registered as a pi package in step 4b — no symlink farm anymore)

# llama-swap service:
systemctl --user enable --now llama-swap
curl -s http://127.0.0.1:8080/health
```

`--configs` restores `settings.json` / `models.json` for both agents — including the
**half-window contextWindow values** the virtual-context design depends on, and
**pi-native compaction DISABLED** (`compaction.enabled: false`): with the budget
manager active, pi's LLM summarization must stay off — context management belongs
to the extension layer (deterministic compaction + offload/recall). Don't skip it.

## 4. Agents

```sh
npm install -g @earendil-works/pi-coding-agent   # pi 0.84.x
sudo npm install -g prime-agent                   # 0.8.x (same engine, own CLI)
```

Both CLIs read `~/.pi/agent/` and `~/.prime/agent/` — already populated by step 3.
Sign in if you use cloud providers (stores `auth.json` — never committed).

## 4b. The extension package

The extensions ship as ONE pi package (root `package.json` → `"pi": { "extensions": […] }`,
10 entries — an allowlist: tests/docs/backups in the repo never load).

**Dev machine (runs live from the working tree — this is the dev loop):**

```sh
pi install ~/Projects/pi-stack
pi list          # shows "../../Projects/pi-stack"
# edit files → restart the pi session → changes are live
# new extension file = one line in the root package.json manifest
```

**Prod / other machines (git source — pi clones, installs and updates natively):**

```sh
pi install https://github.com/touay001/pi-stack@v0.1.0   # pinned to a tag (recommended)
pi install https://github.com/touay001/pi-stack          # or track the default branch
pi update                                                # refresh a git package
pi remove  https://github.com/touay001/pi-stack          # uninstall
```

Tags are cut with `./scripts/pack-prod.sh tag <version>` (verifies the tree first).

**Required after every git-source install: SYSTEM.md + compaction off.**
Packages cannot ship either (pi loads them from the agent dir). Without
`~/.pi/agent/SYSTEM.md` the model ignores the memory discipline (kernel-first,
recall by name); with pi-native compaction left ON, the LLM summarizer fights
the budget manager. Post-install minimum:

```sh
cp ~/.pi/agent/git/github.com/touay001/pi-stack/config/pi/SYSTEM.md ~/.pi/agent/SYSTEM.md
cp ~/.pi/agent/git/github.com/touay001/pi-stack/config/pi/models.json  ~/.pi/agent/models.json
```

and merge into `~/.pi/agent/settings.json` (keep the `packages` entry `pi install` wrote):

```json
{
  "defaultProvider": "llama-swap",
  "defaultModel": "ornith1.5-35b",
  "defaultThinkingLevel": "medium",
  "compaction": { "enabled": false }
}
```

(On a dev machine `install.sh` handles all of this: package registration +
configs; it symlinks SYSTEM.md from the repo — a tracked file, so it survives
package updates and moves with them.)

**The llama-swap Plasma tray widget is NOT part of the pi package** (pi ships
extensions/skills/prompts/themes only; a plasmoid is desktop-shell machinery).
It lives in the repo at `plasmoids/com.akram.llamaswap` and is installed by
`install.sh` (symlink into `~/.local/share/plasma/plasmoids/` + kbuildsycoca6
refresh). On a prod machine, run the clone's `install.sh` once for widget +
SYSTEM.md + configs in one go.

**Never install BOTH the local path and the git URL in the same pi** — they resolve to
different directories, so every extension would load twice. Sandbox testing without
touching your real setup: `env PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install <source>`
(pi keeps settings/packages/extensions under that dir instead of `~/.pi/agent`).

## 5. iKernel venv

**Automatic.** On first kernel use, the extensions build the venv at
`$XDG_STATE_HOME/pi-stack/venv` (fallback `~/.local/state/pi_stack/venv`) and
install `extensions/pi/kernel/requirements.txt` (uv → uv/3.12 → python3-venv ladder;
~1 min, one-time). The venv lives OUTSIDE the package so pi's update path
(`git clean -fdx` on git packages) can't wipe it. Optional pre-build:
`./scripts/install.sh --venv`. Manual equivalent:

```sh
uv venv "${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
uv pip install -r ~/Projects/pi-stack/extensions/pi/kernel/requirements.txt \
  --python "${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv/bin/python"
```

prime's own kernel venv (if used): `~/.prime/agent/kernel-venv` — same requirements.

## 6. Verify

```sh
# service + model round-trip (first call loads the model — slow):
curl -s http://127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"qwen2.5-coder","messages":[{"role":"user","content":"say ok"}],"max_tokens":10}'

# extensions load + progress tool + [TASK STATE] injection:
pi -p --no-session --provider llama-swap --model ornith1.0-35b-nvfp4 \
  "Use the progress tool: add a step titled 'smoke'. Then answer: is there a [TASK STATE] block in your context? Quote its first line."

# expect: model quotes "[TASK STATE] 1 steps: 0 done, 0 active, 1 pending"

# prime equivalent:
prime-agent -p --provider llama-swap --model ornith1.0-35b-nvfp4 "reply ok"

# footer: launch `pi` interactively — expect the bracketed two-line footer
# (tok/s · ⟳N · gauge · EOS LED) once a reply completes.
```

## 7. Post-install checklist

- [ ] `llama-swap` enabled (`systemctl --user is-enabled llama-swap`) — it ships disabled
      and has died under load before; the unit has Restart=on-failure.
- [ ] prime `defaultModel` points at a model llama-swap actually serves (config notes in
      `docs/PROGRESS_BUFFER.md` — the stale ornith/-ud entries at ctx 131072).
- [ ] Run `./scripts/collect-versions.sh` — diff against `VERSIONS.md`; investigate any
      drift (especially pi/prime versions — extension API compatibility).

## Failure quick-reference (all root-caused in docs/PROGRESS_BUFFER.md)

| Symptom | Cause | Fix |
|---|---|---|
| print-mode replies empty | model entry missing `maxTokens` → 1-token cap | restore `models.json` (has it) |
| compaction wedges / llama restarts | full-window config + LLM summarization | keep half-window + deterministic compaction |
| prime widget colorless/missing | daemon RPC drops factories / no theme | keep `RAW_THEME` string[] form |
| "no router for requested model" | stale model id in models.json | sync with llama-swap config |
