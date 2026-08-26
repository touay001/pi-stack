#!/usr/bin/env bash
# install.sh — restore the pi-stack onto this machine (idempotent).
#
#   ./scripts/install.sh            # register the extension package + SYSTEM.md (safe to re-run)
#   ./scripts/install.sh --configs  # ALSO restore settings/models/llama-swap/systemd (backs up first)
#   ./scripts/install.sh --venv     # ALSO pre-build the iKernel venv via uv (optional — pi builds
#                                   #   it automatically on first kernel use; this just front-loads it)
#
# Design:
#   - Extensions ship as ONE pi package: the repo registers itself as a
#     local-path package source (`pi install <repo>`), and pi loads the
#     entries listed in the root package.json `pi.extensions` manifest —
#     live from the working tree, no symlink farm. (The legacy farm under
#     ~/.pi/agent/extensions/ was removed 2026-08-26; do not recreate it.)
#   - Configs are COPIED (live files are mutated by the tools — recentModels,
#     session state — so the repo holds the reference, not a live symlink).
#   - auth.json / credentials are NEVER touched.
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DO_CONFIGS=0
DO_VENV=0
for arg in "$@"; do
  case "$arg" in
    --configs) DO_CONFIGS=1 ;;
    --venv) DO_VENV=1 ;;
    *) echo "unknown flag: $arg (supported: --configs --venv)"; exit 1 ;;
  esac
done

backup() {  # backup <file> — timestamped copy alongside, only if file exists
  [ -f "$1" ] && cp "$1" "$1.bak.$(date +%Y%m%d-%H%M%S)" && echo "  backed up: $(basename "$1").bak.*" || true
}

link_one() {  # link_one <repo-file> <live-path>
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then
    echo "  ok (already linked): $(basename "$dst")"
    return
  fi
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    backup "$dst"
  fi
  ln -sfn "$src" "$dst"
  echo "  linked: $dst -> $src"
}

echo "== pi extension package =="
if command -v pi >/dev/null 2>&1; then
  pi install "$REPO"
  echo "  registered as a local-path package (user scope); entries load live from the working tree."
  echo "  manifest: $(node -e 'const p=require(process.argv[1]+"/package.json");console.log(p.pi.extensions.length+" entries")' "$REPO") (root package.json pi.extensions)"
else
  echo "  pi not on PATH — install the agent first (npm install -g @earendil-works/pi-coding-agent),"
  echo "  then run: pi install $REPO"
fi
if [ -e /home/akram/.pi/agent/extensions/context-budget ] || [ -L /home/akram/.pi/agent/extensions/tok-per-sec.ts ]; then
  echo "  WARNING: legacy symlink-farm entries detected under ~/.pi/agent/extensions/ —"
  echo "  they duplicate the package (double-load). Remove them (see todo.md P2 record)."
fi

echo "== SYSTEM.md =="
link_one "$REPO/config/pi/SYSTEM.md" "/home/akram/.pi/agent/SYSTEM.md"

echo "== prime extensions (~/.prime/agent/extensions/) =="
for f in "$REPO"/extensions/prime/*; do
  [ -f "$f" ] || continue
  link_one "$f" "/home/akram/.prime/agent/extensions/$(basename "$f")"
done
# NOTE: no kernel/ port for prime — prime-agent ships a NATIVE persistent
# ipython tool (tool name: `ipython`, forkserver + ~/.prime/agent/kernel-venv).
# Porting pi's kernel extension would collide with it.

echo "== prime SYSTEM.md (native ipython tool name in the example) =="
link_one "$REPO/config/prime/SYSTEM.md" "/home/akram/.prime/agent/SYSTEM.md"

echo "== Plasma applet (llama-swap tray control) =="
mkdir -p /home/akram/.local/share/plasma/plasmoids
link_one "$REPO/plasmoids/com.akram.llamaswap" \
         "/home/akram/.local/share/plasma/plasmoids/com.akram.llamaswap"
# refresh the plugin cache so plasmashell sees it without a logout:
kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
echo "  added to ~/.local/share/plasma/plasmoids (sycoca refreshed)"
echo "  -> add to tray: right-click the system tray > Configure System Tray > Entries"
echo "     > enable 'llama-swap Control' (restart plasmashell if it was open during install)"

if [ "$DO_VENV" = 1 ]; then
  echo "== iKernel venv (uv) — optional pre-build =="
  # Same location sidecar-client.ts resolveVenvDir() uses. Pi builds this
  # automatically on first kernel use (bootstrapVenv); this flag only front-loads it.
  VENV="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
  if command -v uv >/dev/null 2>&1; then
    mkdir -p "$(dirname "$VENV")"
    uv venv "$VENV" --python python3 2>/dev/null || echo "  (venv exists — reusing)"
    uv pip install -r "$REPO/extensions/pi/kernel/requirements.txt" --python "$VENV/bin/python"
    echo "  venv ready: $($VENV/bin/python --version 2>&1)"
  else
    echo "  uv not found — skip this flag; pi will bootstrap the venv on first kernel use"
  fi
fi

if [ "$DO_CONFIGS" = 1 ]; then
  echo "== pi configs =="
  for f in settings.json models.json; do
    dst="/home/akram/.pi/agent/$f"
    backup "$dst"
    cp "$REPO/config/pi/$f" "$dst"
    echo "  restored: $dst"
  done
  echo "== prime configs =="
  for f in settings.json models.json; do
    dst="/home/akram/.prime/agent/$f"
    backup "$dst"
    cp "$REPO/config/prime/$f" "$dst"
    echo "  restored: $dst"
  done
  echo "== llama-swap =="
  backup /home/akram/.config/llama-swap/config.yaml
  cp "$REPO/config/llama-swap/config.yaml" /home/akram/.config/llama-swap/config.yaml
  echo "  restored: ~/.config/llama-swap/config.yaml"
  echo "== systemd user unit =="
  mkdir -p /home/akram/.config/systemd/user
  backup /home/akram/.config/systemd/user/llama-swap.service
  cp "$REPO/systemd/llama-swap.service" /home/akram/.config/systemd/user/llama-swap.service
  systemctl --user daemon-reload
  echo "  restored + daemon-reload (enable with: systemctl --user enable --now llama-swap)"
fi

echo ""
echo "Done. Verify with:"
echo "  pi -p --no-session --provider llama-swap --model ornith1.0-35b-nvfp4 'reply ok'"
echo "(first run after install loads the model — can take a minute)"
