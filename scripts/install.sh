#!/usr/bin/env bash
# install.sh — restore the pi-stack onto this machine (idempotent).
#
#   ./scripts/install.sh            # extensions + SYSTEM.md only (symlinks, safe to re-run)
#   ./scripts/install.sh --configs  # ALSO restore settings/models/llama-swap/systemd (backs up first)
#   ./scripts/install.sh --venv     # ALSO recreate the iKernel venv via uv (from kernel/requirements.txt)
#
# Design:
#   - Extensions are SYMLINKED from the repo: the repo becomes the single
#     source of truth; edits here go live on next agent start.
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

echo "== pi extensions (~/.pi/agent/extensions/) =="
for f in "$REPO"/extensions/pi/*.ts "$REPO"/extensions/pi/*.md \
         "$REPO"/extensions/pi/Persistent IPython Kernel Extension.txt \
         "$REPO"/extensions/pi/tok-per-sec.footer-version.ts.bak; do
  [ -e "$f" ] || continue
  link_one "$f" "/home/akram/.pi/agent/extensions/$(basename "$f")"
done

echo "== iKernel sources (venv untouched) =="
for f in "$REPO"/extensions/pi/kernel/*; do
  [ -f "$f" ] || continue
  link_one "$f" "/home/akram/.pi/agent/extensions/kernel/$(basename "$f")"
done

echo "== Context budget sources =="
for f in "$REPO"/extensions/pi/context-budget/*; do
  [ -f "$f" ] || continue
  link_one "$f" "/home/akram/.pi/agent/extensions/context-budget/$(basename "$f")"
done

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
  echo "== iKernel venv (uv) =="
  VENV=/home/akram/.pi/agent/extensions/kernel/venv
  if command -v uv >/dev/null 2>&1; then
    mkdir -p "$(dirname "$VENV")"
    uv venv "$VENV" --python python3 2>/dev/null || echo "  (venv exists — reusing)"
    uv pip install -r "$REPO/extensions/pi/kernel/requirements.txt" --python "$VENV/bin/python"
    echo "  venv ready: $($VENV/bin/python --version 2>&1)"
  else
    echo "  uv not found — install uv first, or: $VENV/bin/python -m venv $VENV && pip install -r kernel/requirements.txt"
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
