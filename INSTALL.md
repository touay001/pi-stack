# pi-stack — installation

Installs the **agent layer only**: the pi CLI + this repo's extension package + their
dependencies. No GPU, model weights, or inference backend required.

**Support matrix:** Linux + systemd-user + NVIDIA validated; any OpenAI-compatible
endpoint works without the local backend; Windows 11 validated (§11); macOS untested.

**Per OS:** Linux → §1–§10 (default flow) · Windows → §11 (walkthrough) · macOS → §12 (untested).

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

`EACCES`? npm installs into its global prefix, which is root-owned when Node comes
from a distro package (`npm config get prefix` prints `/usr` or `/usr/local`). Either:

```sh
# a) system-wide
sudo npm install -g @earendil-works/pi-coding-agent

# b) into your home directory — then ~/.local/bin must be on your PATH
npm config set prefix "$HOME/.local"
npm install -g @earendil-works/pi-coding-agent
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc   # zsh: ~/.zshrc
```

Open a new shell after b). With Node from nvm or Homebrew the plain command already
works. Login shells (`su -`, ssh) read `~/.profile`, not `~/.bashrc` — with a distro
Node, add the PATH line there too, or call `~/.local/bin/pi` by full path.

## 3. Give pi a model

The CLI alone cannot hold a session — pi needs an LLM: a cloud provider (API key or
OAuth sign-in) or a local OpenAI-compatible endpoint. Set one up before the §8 smoke
test, then point `settings.json` at it with the `defaultProvider`/`defaultModel`
one-liner in §6.

**Cloud provider** — sign in once inside `pi` (writes `auth.json` to the agent dir),
or export the provider's key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) and pi picks
it up from the environment.

**Local endpoint** — any OpenAI-compatible server (llama.cpp/llama-swap, Ollama,
vLLM, …) works; install it with its own tooling (out of scope here). List it in
`$A/models.json` — §6 *Provider* has the file and the defaults one-liner. Check it
answers first: `curl http://127.0.0.1:8080/v1/models`.

Wired? `pi -p --no-session 'reply ok'` should get a reply.

## 4. Get this repo

```sh
git clone https://github.com/touay001/pi-stack ~/.local/share/pi-stack
cd ~/.local/share/pi-stack
```

## 5. Register the extension package with pi

```sh
pi install .
npm ci    # in the clone — links the @pi-context/core dependency
```

`pi install .` only records the path. Without `npm ci`, every extension entry fails
to load with `Cannot find module '@pi-context/core/...'`.

Rules:
- **Register exactly ONE source** — never a local path *and* a git URL in the same
  agent dir, or every extension loads twice. `pi list` shows which source each entry
  came from.
- Sandbox test without touching your real setup:

```sh
PI_CODING_AGENT_DIR=/tmp/pi-sandbox pi install .
```

## 6. Wire the config files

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

### Provider

The §8 smoke test needs a model (§3). A local OpenAI-compatible endpoint (llama-swap,
a llama.cpp server, Ollama, vLLM, …) has to be listed in `$A/models.json` first — pi
only offers providers it knows. Create the file:

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{ "id": "your-model-id" }]
    }
  }
}
```

`id` is the name the endpoint serves (`curl http://127.0.0.1:8080/v1/models`); the
`apiKey` is a placeholder most local servers ignore. Then set the defaults, same
pattern as above:

```sh
node -e 'const fs=require("fs"),p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p,"utf8"));s.defaultProvider="local";s.defaultModel="your-model-id";fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n");'
```

### Skills

pi loads every skill it finds (`~/.pi/agent/skills`, `~/.agents/skills`) into every
session. This stack selects skills per project from a registry instead, so turn native
loading off — the one-liner only acts if you have no `skills` key yet:

```sh
node -e 'const fs=require("fs"),p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p,"utf8"));if(!("skills"in s))s.skills=["!**"];fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n");'
```

Adding and selecting skills: [HOWTO.md](HOWTO.md). Anything in `~/.pi/agent/skills` stays
on in every project; delete the `skills` key to get pi's default back.

## 7. Kernel venv (optional — auto-built on first use)

The `python` tool bootstraps `$XDG_STATE_HOME/pi_stack/venv` on first use (~1 min).
To pre-build:

```sh
./scripts/install.sh --venv
```

`install.sh` also redoes §5 and the `SYSTEM.md` and `Skills` steps of §6 — safe to
re-run. It links `$A/SYSTEM.md` to the clone instead of copying it; your §6 copy is
kept as `SYSTEM.md.bak.*`.

Or manually:

```sh
V="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
uv venv "$V" --python python3
uv pip install -r packages/core/kernel/requirements.txt --python "$V/bin/python"
```

## 8. Verify — stop at the first failure

1. `pi list` — all entries from ONE source, no duplicates.
2. Smoke test (cloud provider or local backend; see step 9 if none):

```sh
pi -p --no-session "Use the progress tool: add a step titled 'smoke', then list the steps, and report exactly what the tool returned."
# add --provider/--model here if you haven't set defaults in settings.json
# A tool round-trip is the install check. Don't look for a [TASK STATE] quote here:
# a fresh one-shot session injects nothing until a step exists (by design).
# expect the [TASK STATE] line quoted back — proves extensions load + state injection works
```

   If the reply comes from the wrong model: `pi` does not complain when `defaultProvider`
   in `settings.json` names no provider in `models.json` — it silently uses the first
   model that has a key. The provider name must be the same in both files (`local` above).

3. Kernel persistence, same session: `x = 41+1`, then `print(x)` must say 42.
   NameError → the venv bootstrap failed (step 7).
4. Interactive: launch `pi`, send one message — a status line (tok/s · context gauge ·
   LED) appears under the input editor. `⟳N` is the compaction count, so it is absent
   until a compaction has happened.

## 9. No local backend?

Point `settings.json` at a cloud provider (`defaultProvider`/`defaultModel`), or pass
`--provider/--model` per invocation. Have a local endpoint instead? See *Provider*
under §6. Everything except the optional local-only
capabilities (KV slot persistence, semantic dedup, llama-health) works without one.

## 10. Uninstall

```sh
cd ~/.local/share/pi-stack
pi uninstall .          # removes the extension source from settings (pi list should be empty)
rm -f "$A/SYSTEM.md"    # remove the system prompt (A=~/.pi/agent, or your PI_CODING_AGENT_DIR)
rm -f "$A"/SYSTEM.md.bak.*   # only present if install.sh (§7) swapped the copy for a link
```

Optional cleanup:
- Remove the `compaction` key you merged into `settings.json` in step 6 (pi's default resumes).
- Remove the `skills` key from `settings.json` to get pi's default skill loading back
  (every skill in `~/.pi/agent/skills` and `~/.agents/skills`, in every session).
- Delete the clone: `rm -rf ~/.local/share/pi-stack`.
- Delete the kernel venv: `rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"` (path from step 7).
- Remove the CLI itself: `npm uninstall -g @earendil-works/pi-coding-agent` — with
  `sudo` if you used §2 option a). Option b) also leaves the `prefix=` line in
  `~/.npmrc` and the PATH line in `~/.bashrc`.

Verify: `pi list` shows no pi-stack entries, and `pi -p 'reply ok'` runs without this stack's footer.

**Reinstalling over an existing setup?** `pi list` first. Sources from previous
installs must go (`pi uninstall .` from each old folder, or prune the `packages`
array in `settings.json`) — several registrations means the extension loads
several times. And `rm -f "$A/SYSTEM.md"` before copying the new one: a leftover
dangling symlink (e.g. pointing into a deleted repo path) makes `cp` fail.

## 11. Install on Windows (validated on Windows 11)

Self-contained walkthrough — PowerShell, Windows 11 + Node 24+. Validated in a KVM
guest (Win11 Enterprise 26H2); bare metal is the same. Steps mirror §1–§8; the
differences are called out inline.

**W1 — Dependencies.** `winget install OpenJS.NodeJS.LTS git` (or nvm-windows:
`nvm install 24`). Python is optional — only the kernel venv (§7) needs it, and it
bootstraps cross-platform (`python`, not `python3`).

**W2 — pi CLI.** `npm install -g @earendil-works/pi-coding-agent`, then `pi --version`.
`pi` not recognized? npm's global prefix on Windows is `%APPDATA%\npm` — add it to
`Path` and open a new shell. If PowerShell refuses the shim ("running scripts is
disabled on this system"): `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

**W3 — Get the repo.** `git clone https://github.com/touay001/pi-stack $HOME\.local\share\pi-stack`
(any path works), then `cd` into it.

**W4 — Register + dependencies.** `pi install .`, then `npm ci` in the clone — and
`npm install` inside `packages\pi-context` and `packages\kernel`: the `@pi-context/core`
file: dependencies are installed per package, and without this every extension fails
to load with `Cannot find module '@pi-context/core/...'`.

**W5 — Wire the config files.** Agent dir: `$A = "$env:USERPROFILE\.pi\agent"`. Copy
`SYSTEM.md` there (§6). Merge `compaction.enabled=false` into `$A\settings.json`
(keep the `packages` entry `pi install` wrote) — PowerShell-native, no JSON pasting
(the §6 node one-liner assumes `$HOME`, which Windows doesn't set):

```powershell
$s = Get-Content "$A\settings.json" -Raw | ConvertFrom-Json
$s.compaction = [pscustomobject]@{ enabled = $false }
$s | ConvertTo-Json -Depth 10 | Set-Content "$A\settings.json"
```

Set `defaultProvider`/`defaultModel` the same way, and create `$A\models.json` per
§6 *Provider*.

**W6 — Verify.** §8's checks in a fresh PowerShell: `pi list` (one source, no
duplicates), the progress-tool smoke test, kernel `x = 41+1` → 42.

**VM guests:** install the virtio-win guest tools (display driver + spice-vdagent) or
the resolution stays locked at a basic mode and clipboard sharing is off.

## 12. Install on macOS (untested)

> **Status: untested — no Mac hardware in the dev environment.** The stack is pure
> Node.js + POSIX shell, so §1–§10 should work as-is; everything below is
> best-effort guidance, not verified. Feedback welcome.

- **Dependencies:** `brew install node@24 python uv git` (or nvm) — the §1 block
  already lists the brew form.
- **npm global prefix:** Homebrew Node installs into a brew-owned prefix
  (`/opt/homebrew` on Apple Silicon, `/usr/local` on Intel) already on PATH — no
  sudo needed. §2's EACCES detour is a distro-Node problem only; nvm works too.
- **Shell:** §1–§10 use POSIX sh; zsh (macOS default) runs them unchanged. Agent dir
  is `~/.pi/agent` — identical to Linux, §6 commands work as written.
- **No systemd, no NVIDIA:** systemd-user services and CUDA builds (see "Not covered
  here") don't apply. The agent layer works without them; for a local model use
  Ollama or llama.cpp (Metal) listed in `models.json`, or a cloud provider (§3).

---

**Not covered here:** local inference backend (weights, llama.cpp, llama-swap,
systemd units) — managed outside this repo.