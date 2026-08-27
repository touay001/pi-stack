#!/bin/sh
# bootstrap-agent.sh — one-shot installer for the pi-stack agent layer (INSTALL.md automated).
#
# The repo is PRIVATE: every network step needs GitHub credentials.
#   - downloading this script: gh-authed curl (see INSTALL.md quick start) or a clone
#   - the script itself: `git ls-remote` (latest-tag resolution) and `pi install`
#     both go through git, so a credential helper or ssh key must be present.
#   - ssh alternative for the package source: pi install ssh://git@github.com/touay001/pi-stack@<ref>
#
# Safe to run from the web on a credentialed machine:
#   curl -fsSL -H "Authorization: Bearer $(gh auth token)" \
#     https://raw.githubusercontent.com/touay001/pi-stack/main/scripts/bootstrap-agent.sh | sh -s --
#   (fish: the pipe form works unchanged — only flags go after `--`)
#
# What it does (idempotent — re-running is always safe):
#   1. checks dependencies (node/npm, git; python+uv only for the optional venv pre-build)
#   2. installs the pi CLI if missing
#   3. registers this repo as a pi package (git source at the latest tag by default)
#   4. wires the config pi can't ship: SYSTEM.md + models.json into the agent dir,
#      and merges settings.json (compaction OFF for the budget manager) WITHOUT
#      touching the `packages` entry pi install wrote
#   5. prints the verify steps INSTALL.md recommends
#
# Flags:
#   --ref <git-ref>      install a specific tag/branch/SHA instead of the latest tag
#   --source <dir>       register a LOCAL path (dev machines) instead of the git URL
#   --agent-dir <dir>    install into a sandbox agent dir (export PI_CODING_AGENT_DIR)
#   --provider <name>    default provider written to settings.json (default llama-swap)
#   --model <id>         default model written to settings.json (default ornith1.5-35b)
#   --with-deps          attempt to install missing node/git via the OS package manager
#   --prebuild-venv      build the iKernel venv now (otherwise first python tool use does)
#   --skip-pi-install    don't install the pi CLI even if missing
set -eu

REPO_URL="https://github.com/touay001/pi-stack"
REF=""
SOURCE=""
AGENT_DIR_ARG=""
PROVIDER="llama-swap"
MODEL="ornith1.5-35b"
WITH_DEPS=0
PREBUILD_VENV=0
SKIP_PI_INSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="${2:?--ref needs a value}"; shift 2 ;;
    --source) SOURCE="${2:?--source needs a path}"; shift 2 ;;
    --agent-dir) AGENT_DIR_ARG="${2:?--agent-dir needs a path}"; shift 2 ;;
    --provider) PROVIDER="${2:?--provider needs a value}"; shift 2 ;;
    --model) MODEL="${2:?--model needs a value}"; shift 2 ;;
    --with-deps) WITH_DEPS=1; shift ;;
    --prebuild-venv) PREBUILD_VENV=1; shift ;;
    --skip-pi-install) SKIP_PI_INSTALL=1; shift ;;
    *) echo "bootstrap-agent: unknown flag: $1 (see header comment for usage)" >&2; exit 1 ;;
  esac
done

log() { printf '\033[1;32m[bootstrap-agent]\033[0m %s\n' "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || die "don't run as root — npm -g installs belong to your user"

# ── 0. agent dir resolution (sandbox-friendly) ────────────────────────────────
if [ -n "$AGENT_DIR_ARG" ]; then
  PI_CODING_AGENT_DIR="$AGENT_DIR_ARG"
  export PI_CODING_AGENT_DIR
fi
A="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$A"

# ── 1. dependencies ───────────────────────────────────────────────────────────
need() { command -v "$1" >/dev/null 2>&1; }

MISSING=""
need node || MISSING="$MISSING node"
need git || MISSING="$MISSING git"
if [ -n "$MISSING" ]; then
  if [ "$WITH_DEPS" != 1 ]; then
    die "missing:$MISSING — install them (see INSTALL.md 'Dependencies'), or re-run with --with-deps"
  fi
  log "installing missing dependencies:$MISSING (best effort via OS package manager)"
  if need pacman; then sudo pacman -S --needed nodejs npm git
  elif need apt-get; then sudo apt-get install -y nodejs npm git
  elif need dnf; then sudo dnf install -y nodejs git && need npm || sudo dnf install -y npm
  elif need brew; then brew install node git
  else die "no supported package manager found — install node + git manually and re-run"; fi
  MISSING=""
  need node || MISSING="$MISSING node"
  need git || MISSING="$MISSING git"
  [ -z "$MISSING" ] || die "package manager finished but still missing:$MISSING — install manually"
fi
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || die "node >= 20 required (found $(node --version 2>/dev/null || echo none))"

# ── 2. pi CLI ─────────────────────────────────────────────────────────────────
if need pi; then
  log "pi CLI present: $(pi --version 2>/dev/null || echo '(version unavailable)')"
elif [ "$SKIP_PI_INSTALL" = 1 ]; then
  die "pi CLI missing and --skip-pi-install given"
else
  log "installing pi CLI (npm -g @earendil-works/pi-coding-agent)"
  npm install -g @earendil-works/pi-coding-agent
  need pi || die "npm install finished but pi is not on PATH — check npm's global bin dir"
fi

# ── 3. register the package ───────────────────────────────────────────────────
if [ -n "$SOURCE" ]; then
  [ -d "$SOURCE" ] || die "--source path does not exist: $SOURCE"
  SRC_DESC="$SOURCE"
else
  if [ -z "$REF" ]; then
    REF="$(git ls-remote --tags --sort=-v:refname "$REPO_URL" 'v*' 2>/dev/null \
           | head -n1 | sed 's#.*refs/tags/##;s/\^{}$//')"
    [ -n "$REF" ] || REF="main"   # no tags reachable (offline? new repo?) — track main
  fi
  SOURCE="$REPO_URL@$REF"
  SRC_DESC="$SOURCE"
fi
log "registering package: $SRC_DESC"
pi install "$SOURCE"

# ── 4. configs pi can't ship ──────────────────────────────────────────────────
# Git installs: read configs from pi's clone. Local source: read from the tree.
if [ -d "$A/git/github.com/touay001/pi-stack" ] && [ -z "${SRC_DESC##https://*}" ]; then
  CFG_SRC="$A/git/github.com/touay001/pi-stack/config/pi"
else
  CFG_SRC="$(cd "$SOURCE" 2>/dev/null && pwd)/config/pi" || true
fi
[ -d "$CFG_SRC" ] || die "config source not found (expected $CFG_SRC) — copy SYSTEM.md/models.json per INSTALL.md step 4"

stamp() { date +%Y%m%d-%H%M%S; }
for f in SYSTEM.md models.json; do
  if [ -f "$A/$f" ]; then
    cp "$A/$f" "$A/$f.bak.$(stamp)"   # never clobber silently — live files carry user state
    log "backed up existing $f → $f.bak.*"
  fi
  cp "$CFG_SRC/$f" "$A/$f"
  log "installed $A/$f"
done

# settings.json merge — node (guaranteed post-step-2) so we don't need jq.
# PRESERVES everything (especially the `packages` entry pi install wrote);
# only forces compaction off + fills missing defaults.
node -e '
const fs = require("fs"), path = process.argv[1];
let s = {};
try { s = JSON.parse(fs.readFileSync(path, "utf8")); } catch (e) {
  if (e.code !== "ENOENT") { console.error("existing settings.json unreadable: " + e.message); process.exit(1); }
}
s.compaction = Object.assign({}, s.compaction, { enabled: false });
s.defaultProvider = s.defaultProvider || process.argv[2];
s.defaultModel = s.defaultModel || process.argv[3];
fs.writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
console.log("settings.json: compaction disabled, defaults set (packages preserved)");
' "$A/settings.json" "$PROVIDER" "$MODEL"

# ── 5. optional venv pre-build ────────────────────────────────────────────────
if [ "$PREBUILD_VENV" = 1 ]; then
  need uv || die "--prebuild-venv needs uv (or skip this flag — first python tool use bootstraps the venv)"
  V="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
  mkdir -p "$(dirname "$V")"
  uv venv "$V" --python python3 2>/dev/null || echo "  (venv exists — reusing)"
  uv pip install -r "$CFG_SRC/../../extensions/pi/kernel/requirements.txt" --python "$V/bin/python"
  log "venv ready: $($V/bin/python --version 2>&1)"
fi

# ── 6. summary + verify hints ─────────────────────────────────────────────────
echo
log "done. agent dir: $A"
echo "  verify:"
echo "    pi list                                    # one source, no duplicates"
echo "    pi -p --no-session --provider $PROVIDER --model $MODEL \\"
echo "      'Reply with exactly one word: PONG'      # needs a reachable backend (RESTORE.md)"
echo "  next: the kernel venv builds itself on first python tool use (~1 min)."
[ -n "$AGENT_DIR_ARG" ] && echo "  (sandbox: run pi with PI_CODING_AGENT_DIR=$AGENT_DIR_ARG)"
