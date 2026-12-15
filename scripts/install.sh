#!/usr/bin/env bash
# install.sh — install the pi-context (agent-layer) concern onto this machine.
#
#   ./scripts/install.sh            # register the extension package + SYSTEM.md (safe to re-run)
#   ./scripts/install.sh --venv     # ALSO pre-build the iKernel venv via uv (optional — pi builds
#                                   #   it automatically on first kernel use; this just front-loads it)
#   ./scripts/install.sh --dry-run  # print what would run
#
# SCOPE — the agent-layer concern. pi package + SYSTEM.md + kernel venv.
# Needs no local inference stack and no Plasma; the optional capabilities
# (dedup, relevance vectors, rerank/summarise, KV slot persistence, LLM
# session summaries) degrade to OFF when their endpoint is not resolvable —
# see packages/core/lib/optional-infra.ts.
#
# The local inference stack (llama-swap + systemd units) and the Plasma tray
# applet are separate concerns, installed outside this repo.
#
# Design rules (unchanged):
#   - Extensions ship as ONE pi package: the repo registers itself as a
#     local-path package source (`pi install <repo>`), and pi loads the
#     entries listed in the root package.json `pi.extensions` manifest —
#     live from the working tree, no symlink farm. (The legacy farm under
#     ~/.pi/agent/extensions/ was removed 2026-08-26; do not recreate it.)
#   - Configs are COPIED (live files are mutated by the tools — recentModels,
#     session state — so the repo holds the reference, not a live symlink).
#   - auth.json / credentials are NEVER touched.
#   - $HOME / $XDG_* only, no hard-coded absolute home paths (13 of those lived here
#     before the split, which made this script unusable for any other user).
set -eu
. "$(cd "$(dirname "$0")" && pwd)/install-lib.sh"

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DO_VENV=0
DRY=0
for arg in "$@"; do
  case "$arg" in
    --venv) DO_VENV=1 ;;
    --dry-run) DRY=1 ;;
    *) echo "unknown flag: $arg (supported: --venv --dry-run)"; exit 1 ;;
  esac
done

run() { if [ "$DRY" = 1 ]; then info "dry-run: $*"; else eval "$@"; fi; }

step "pi extension package"
if have pi; then
  run "pi install '$REPO'"
  info "registered as a local-path package (user scope); entries load live from the working tree."
  if [ "$DRY" = 0 ]; then
    info "manifest: $(node -e 'const p=require(process.argv[1]+"/package.json");console.log(p.pi.extensions.length+" entries")' "$REPO") (root package.json pi.extensions)"
  fi
else
  warn "pi not on PATH — install the agent first (INSTALL.md §2: npm install -g @earendil-works/pi-coding-agent),"
  info "then run: pi install $REPO"
fi

step "package dependencies"
# `pi install` only records the path. Every extension entry imports
# @pi-context/core, which resolves through the clone's own node_modules link —
# only npm creates it. Without this step nothing loads.
if have npm; then
  run "npm ci --prefix '$REPO' --no-audit --no-fund"
  if [ "$DRY" = 0 ]; then
    info "linked: $REPO/node_modules/@pi-context/core"
  fi
else
  warn "npm not on PATH — run \`npm ci\` inside $REPO, or no extension entry will load"
fi
# Legacy symlink farm = double-load. Detect it rather than silently coexisting.
if [ -e "${PI_AGENT_DIR}/extensions/context-budget" ] || [ -L "${PI_AGENT_DIR}/extensions/tok-per-sec.ts" ]; then
  warn "legacy symlink-farm entries detected under ${PI_AGENT_DIR}/extensions/ —"
  info "they duplicate the package (double-load). Remove them."
fi

step "SYSTEM.md"
run "link_one '${REPO}/config/pi/SYSTEM.md' '${PI_AGENT_DIR}/SYSTEM.md'"

step "endpoint resolution (optional-infra)"
# Informational: tells the operator which concerns this machine can actually
# serve, so a missing sidecar is never mistaken for a pi-context bug.
env PI_CONTEXT_NO_INFRA= node -e '
const p = process.argv[1];
import("file://" + p).then((m) => {
  const keys = ["chatUrl", "chatCompletionsUrl", "embedUrl", "rerankUrl", "summaryUrl"];
  for (const k of keys) {
    const url = m.infraEndpoint(k, undefined, process.env);
    console.log("   " + (url ? "on  " : "off ") + k.padEnd(20) + (url || "(capability off — no endpoint resolvable)"));
  }
  const w = m.infraPortWindow(process.env);
  console.log("   KV probe window: " + (w ? w.ports[0] + " + " + w.ports.length + " ports (reserved skipped: " + w.reserved.join(",") + ")" : "off"));
}).catch((e) => console.log("   (registry not readable: " + e.message + ")"));
' "${REPO}/packages/core/lib/optional-infra.ts" 2>/dev/null || info "(node/registry not available — skipped)"

if [ "$DO_VENV" = 1 ]; then
  step "iKernel venv (uv) — optional pre-build"
  # Same location sidecar-client.ts resolveVenvDir() uses. Pi builds this
  # automatically on first kernel use (bootstrapVenv); this flag only front-loads it.
  VENV="${XDG_STATE_HOME:-$HOME/.local/state}/pi_stack/venv"
  if have uv; then
    run "mkdir -p \"$(dirname "$VENV")\""
    run "uv venv '$VENV' --python python3 2>/dev/null || true"
    run "uv pip install -r '${REPO}/packages/core/kernel/requirements.txt' --python '$VENV/bin/python'"
    info "venv ready: $VENV"
  else
    skip "uv not found — pi will bootstrap the venv on first kernel use"
  fi
fi

step "Done"
echo "  Verify the agent layer:"
echo "    pi -p --no-session -m <provider>/<model> 'reply ok'"
echo "  With a local stack installed (concern D), the historical default is:"
echo "    pi -p --no-session --provider llama-swap --model ornith1.0-35b-nvfp4 'reply ok'"
echo "  (first run after install loads the model — can take a minute)"
