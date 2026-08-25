#!/usr/bin/env bash
# link-dev.sh — wire pi-stack extensions into the running runtime using RELATIVE symlinks.
#
# Why relative (ln -s --relative) instead of absolute:
#   * Single source of truth in the repo, edit live with no drift.
#   * Survives BOTH paths moving together (e.g. cloning the whole project to a new location),
#     unlike absolute-path symlinks which dangle after any relocation.
# Caveat: if only ONE side moves (repo OR .pi/agent independently) it still breaks. For a fully
# self-contained production deploy, use pack-prod.sh instead of any symlink approach.
#
# Behaviour mirrors install.sh's two wiring loops but with --relative targets and is idempotent.
set -euo pipefail

REPO="${REPO:-/home/akram/Projects/pi-stack}"
PI_AGENT_HOME="${PI_AGENT_HOME:-$HOME/.pi/agent}"
EXT_DIR="$PI_AGENT_HOME/extensions"
DRY_RUN="${DRY_RUN:-0}"          # set DRY_RUN=1 to preview without touching the filesystem

log() { printf '\033[1;34m[link-dev]\033[0m %s\n' "$*"; }
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '  (dry-run) %s\n' "* $*"; else "$@"; fi; }

[[ -d "$REPO/extensions/pi" ]] || { echo "ERROR: source not found at $REPO/extensions/pi" >&2; exit 1; }
mkdir -p "$EXT_DIR/context-budget" "$EXT_DIR/kernel"

# --- context-budget: link EVERYTHING in the folder (mirrors install.sh) -------------------------
log "context-budget/ -> $EXT_DIR/context-budget/"
shopt -s nullglob dotglob
for f in "$REPO"/extensions/pi/context-budget/*; do
  name="$(basename "$f")"
  target="$EXT_DIR/context-budget/$name"
  if [[ -L "$target" ]]; then run ln -sf --relative "$f" "$target"; else run ln -s --relative "$f" "$target"; fi
done
shopt -u nullglob dotglob

# --- kernel: only *.ts + *.md (skip package.json, node_modules/venv) ----------------------------
log "kernel/*.ts + *.md -> $EXT_DIR/kernel/"
for f in "$REPO"/extensions/pi/kernel/*.ts "$REPO"/extensions/pi/kernel/*.md; do
  name="$(basename "$f")"
  target="$EXT_DIR/kernel/$name"
  if [[ -L "$target" ]]; then run ln -sf --relative "$f" "$target"; else run ln -s --relative "$f" "$target"; fi
done

log "Done. Symlink targets are relative (path-safe when both sides move together)."
