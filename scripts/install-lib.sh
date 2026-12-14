#!/usr/bin/env bash
# install-lib.sh — shared helpers for the per-concern installers (sourced, not run).
#
# Split 2026-11-09 (docs/SPLIT-PLAN.md P2.4): install.sh used to install all
# three concerns of this repo in one pass — the pi-context agent layer, the
# llama-infra serving stack, and the Plasma tray applet — with the plasmoid
# symlink and the systemd units installed unconditionally. That made
# "install pi-context only" impossible and made `kbuildsycoca6` run on machines
# with no Plasma. Each concern now has its own installer and this file holds
# what they share.
#
# Boundary rules the installers must keep:
#   - $HOME / $XDG_* only. The old scripts hard-coded an absolute user home in 13 places,
#     so nothing here may do that again.
#   - Never touch auth.json / credentials.
#   - Live agent files are COPIED (they carry user state: recentModels, session
#     ids), never symlinked. SYSTEM.md is the one file that IS symlinked — it is
#     read-only input to the agent.
#   - Anything already present gets a timestamped backup before it is replaced.

# --- paths ------------------------------------------------------------------
# Agent dirs honour the same env overrides the agents themselves honour, so a
# sandbox install (PI_CODING_AGENT_DIR) wires into the sandbox, not the real home.
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-${HOME}/.pi/agent}"
# A's config namespace is pi_context/ (SPLIT-PLAN §S3; was the shared pi_stack/).
# scripts/config-path.sh is the resolver shell code asks — the shell mirror of
# lib/config-paths.ts on the TypeScript side; parity is pinned by a golden matrix
# in packages/pi-context/components/tests/config-paths.test.ts. Renamed from PI_STACK_CONFIG, which
# named a DIRECTORY here while the two test scripts used the same NAME for a FILE —
# one name, two meanings, undocumented in both places.
PI_CONTEXT_CONFIG="${XDG_CONFIG_HOME:-${HOME}/.config}/pi_context"
LLAMA_INFRA_CONFIG="${XDG_CONFIG_HOME:-${HOME}/.config}/llama_infra"
PLASMA_DATA="${XDG_DATA_HOME:-${HOME}/.local/share}/plasma/plasmoids"
GNOME_EXT_DATA="${XDG_DATA_HOME:-${HOME}/.local/share}/gnome-shell/extensions"

# --- output ------------------------------------------------------------------
if [ -t 1 ]; then c_red=$'\033[31m'; c_grn=$'\033[32m'; c_ylw=$'\033[33m'; c_rst=$'\033[0m'
else c_red=""; c_grn=""; c_ylw=""; c_rst=""; fi
step() { printf '\n%s== %s%s\n' "$c_grn" "$*" "$c_rst"; }
info() { printf '   %s\n' "$*"; }
warn() { printf '%s[!] %s%s\n' "$c_ylw" "$*" "$c_rst" >&2; }
skip() { printf '%s[skip] %s%s\n' "$c_ylw" "$*" "$c_rst"; }

# --- primitives ---------------------------------------------------------------
backup() {  # backup <file> — timestamped copy alongside, only if a real file exists
  [ -f "$1" ] && cp "$1" "$1.bak.$(date +%Y%m%d-%H%M%S)" && info "backed up: $(basename "$1").bak.*"
  return 0
}

link_one() {  # link_one <src> <dst> — idempotent symlink, backing up a real file at dst
  local src="$1" dst="$2"
  [ -e "$src" ] || { skip "no source, nothing to link: $src"; return 1; }
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then
    info "ok (already linked): $(basename "$dst")"
    return 0
  fi
  # NOTE the if-block: under `set -e` a trailing `[ … ] && backup` that evaluates
  # false returns 1 and aborts the whole installer.
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then backup "$dst"; fi
  ln -sfn "$src" "$dst"
  info "linked: $dst -> $src"
  return 0
}

copy_config() {  # copy_config <src> <dst> — reference over live, backup first
  local src="$1" dst="$2"
  [ -f "$src" ] || { skip "no reference config: $src"; return 1; }
  # Identical content → leave the file untouched. cp always refreshes mtime,
  # and llama-swap --watch-config reloads (stopping the running engine, which
  # fails in-flight requests with "this instance is draining") on mtime alone,
  # so a no-op reinstall must not touch the file it owns. Same rule as the
  # GUARDS loop in install-llama-infra.sh.
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    info "ok (already current): $dst"
    return 0
  fi
  mkdir -p "$(dirname "$dst")"
  backup "$dst"
  cp "$src" "$dst"
  info "restored: $dst"
  return 0
}

# --- presence detection -------------------------------------------------------
# Each optional concern is installed only when it is asked for OR its host
# environment is detected. Detection is deliberately conservative: a missing
# binary means "do not install", never "install and let it fail".

have() { command -v "$1" >/dev/null 2>&1; }

# Plasma present? kbuildsycoca6 is the cache-refresh tool the applet install
# needs; plasmashell is the shell that loads it. Either one is enough to say
# "this is a KDE box".
detect_plasma() { have kbuildsycoca6 || have plasmashell; }

# GNOME present? gnome-shell is the host that loads extensions; the
# gnome-extensions CLI is its enable/disable tool. Either one is enough to
# say "this is (or carries) a GNOME box" — same conservatism as Plasma.
detect_gnome() { have gnome-shell || have gnome-extensions; }

# A local serving stack already wired up? llama-swap on PATH is the strongest
# signal; the systemd unit being enabled is the weaker one (unit present, binary
# installed some other way).
detect_local_inference() {
  have llama-swap || [ -d "${LLAMA_INFRA_CONFIG}" ] \
    || systemctl --user is-enabled llama-swap >/dev/null 2>&1 \
    || [ -d "${HOME}/.config/llama-swap" ]
}
