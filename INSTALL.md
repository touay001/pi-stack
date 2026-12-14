# pi-stack — installation

Installs the **agent layer only**: the pi CLI + this repo's extension package + their
dependencies. No GPU, model weights, or inference backend required.

**Support matrix:** Linux + systemd-user + NVIDIA validated; any OpenAI-compatible
endpoint works without the local backend; macOS/Windows unsupported.

---

## 1. Install dependencies

| Dependency | Version | Used for |
|---|---|---|
| Node.js + npm | 24.x LTS recommended (floor: 22.19) | the pi CLI |
| Python 3 + uv (or `python3 -m venv`) | any recent CPython | the iKernel venv |
| git | any modern version | fetching the extension package |

```sh
# Debian/Ubuntu   sudo apt install -y nodejs npm python3 python3-venv
# Fedora          sudo dnf install -y nodejs npm python3
# Arch/CachyOS    sudo pacman -S --needed nodejs npm python uv
# macOS (brew)    brew install node@24 python uv git
# any OS, pinned  nvm install 24
```

## 2. Install the pi CLI

```sh
npm install -g @earendil-works/pi-coding-agent
pi --version
```

Cloud providers? Sign in once inside `pi` (creates `auth.json` in the agent dir).

## 3. Get this repo

```sh
git clone https://github.com/touay001/pi-stack ~/.local/share/pi-stack
cd ~/.local/share/pi-stack
```

## 4. Register the extension package with pi

```sh
pi install .
```

Rules:
- **Register exactly ONE source** — never a local path *and* a git URL in the same
  agent dir, or every extension loads twice. `pi list` shows which source each entry
  came from.
- Sandbox test without touching your real setup:

```sh
PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install .
```

## 5. Wire the config files

Copy `config/pi/` files into the agent dir (`A=~/.pi/agent`):

```sh
mkdir -p "$A"
cp config/pi/SYSTEM.md "$A/"
```

Merge into `$A/settings.json` (keep the `packages` entry `pi install` wrote) — do this
programmatically, never by pasting a JSON block into the file (a stray `{` where a
property name is expected makes the whole file unparseable and pi falls back to defaults):

```sh
node -e 'const fs=require("fs"),p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p,"utf8"));s.compaction={enabled:false};fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n");'
```

Plus your own `defaultProvider` / `defaultModel` (same pattern: parse, set keys, write).

> `compaction.enabled=false` is required — pi's built-in LLM summarizer conflicts with
> this stack's context management. Do not skip this step.

## 6. Kernel venv (optional — auto-built on first use)

The `python` tool bootstraps `$XDG_STATE_HOME/pi_stack/venv` on first use (~1 min).
To pre-build:

```sh
./scripts/install.sh --venv
```

Or manually:

```sh
V="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
uv venv "$V" --python python3
uv pip install -r packages/core/kernel/requirements.txt --python "$V/bin/python"
```

## 7. Verify — stop at the first failure

1. `pi list` — all entries from ONE source, no duplicates.
2. Smoke test (cloud provider or local backend; see step 8 if none):

```sh
pi -p --no-session "Use the progress tool: add a step titled 'smoke', then list the steps, and report exactly what the tool returned."
# add --provider/--model here if you haven't set defaults in settings.json
# A tool round-trip is the install check. Don't look for a [TASK STATE] quote here:
# a fresh one-shot session injects nothing until a step exists (by design).
# expect the [TASK STATE] line quoted back — proves extensions load + state injection works
```

3. Kernel persistence, same session: `x = 41+1`, then `print(x)` must say 42.
   NameError → the venv bootstrap failed (step 6).
4. Interactive: launch `pi`, send one message — a two-line footer (tok/s · ⟳N · gauge)
   appears after the reply.

## 8. No local backend?

Point `settings.json` at a cloud provider (`defaultProvider`/`defaultModel`), or pass
`--provider/--model` per invocation. Everything except the optional local-only
capabilities (KV slot persistence, semantic dedup, llama-health) works without one.

## 9. Uninstall

```sh
cd ~/.local/share/pi-stack
pi uninstall .          # removes the extension source from settings (pi list should be empty)
rm "$A/SYSTEM.md"       # remove the copied system prompt (A=~/.pi/agent, or your PI_CODING_AGENT_DIR)
```

Optional cleanup:
- Remove the `compaction` key you merged into `settings.json` in step 5 (pi's default resumes).
- Delete the clone: `rm -rf ~/.local/share/pi-stack`.
- Delete the kernel venv: `rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"` (path from step 6).
- Remove the CLI itself: `npm uninstall -g @earendil-works/pi-coding-agent`.

Verify: `pi list` shows no pi-stack entries, and `pi -p 'reply ok'` runs without this stack's footer.

**Reinstalling over an existing setup?** `pi list` first. Sources from previous
installs must go (`pi uninstall .` from each old folder, or prune the `packages`
array in `settings.json`) — several registrations means the extension loads
several times. And `rm -f "$A/SYSTEM.md"` before copying the new one: a leftover
dangling symlink (e.g. pointing into a deleted repo path) makes `cp` fail.

---

**Not covered here:** local inference backend (weights, llama.cpp, llama-swap,
systemd units) — managed outside this repo.