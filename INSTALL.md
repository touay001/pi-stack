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
./scripts/install.sh --configs --venv
# installs: llama-swap config + systemd unit, pi/prime settings+models, extensions, venv

# llama-swap service:
systemctl --user enable --now llama-swap
curl -s http://127.0.0.1:8080/health
```

`--configs` restores `settings.json` / `models.json` for both agents — including the
**half-window contextWindow values** and **compaction { reserveTokens, keepRecentTokens }**
that the whole virtual-context design depends on. Don't skip it.

## 4. Agents

```sh
npm install -g @earendil-works/pi-coding-agent   # pi 0.84.x
sudo npm install -g prime-agent                   # 0.8.x (same engine, own CLI)
```

Both CLIs read `~/.pi/agent/` and `~/.prime/agent/` — already populated by step 3.
Sign in if you use cloud providers (stores `auth.json` — never committed).

## 5. iKernel venv

Done by `--venv` (uv). Manual equivalent:

```sh
uv venv ~/.pi/agent/extensions/kernel/venv
uv pip install -r ~/Projects/pi-stack/extensions/pi/kernel/requirements.txt \
  --python ~/.pi/agent/extensions/kernel/venv/bin/python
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
