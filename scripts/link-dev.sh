#!/usr/bin/env bash
# link-dev.sh — RETIRED 2026-08-27 (P3).
#
# The dev wiring is no longer a symlink farm. The repo registers itself as a
# local-path pi package, and pi loads the manifest entries live from the
# working tree — nothing to link, nothing to drift.
#
#   pi install /home/akram/Projects/pi-stack      # once; idempotent
#   pi list                                        # shows "../../Projects/pi-stack"
#   pi remove  /home/akram/Projects/pi-stack      # unregister
#
# Dev loop: edit files in the repo → restart the pi session. New extension
# files need a line in the root package.json "pi"→"extensions" manifest
# (allowlist — tests/docs/backups never load).
#
# Prod machines install from git instead:
#   pi install https://github.com/touay001/pi-stack[@ref]
#
# If a legacy farm still exists under ~/.pi/agent/extensions/ (per-file
# symlinks + context-budget/ + kernel/ dirs), it duplicates the package and
# must be removed — see the P2 record in
# extensions/pi/context-budget/todo.md.
set -euo pipefail

REPO="${REPO:-$HOME/Projects/pi-stack}"

echo "[link-dev] retired — dev wiring is now the pi local-path package:"
echo "  pi install \"$REPO\""
if command -v pi >/dev/null 2>&1; then
  pi list 2>/dev/null | grep -F "$REPO" >/dev/null \
    && echo "  (already registered — nothing to do)" \
    || echo "  (not registered yet — run the command above)"
fi
