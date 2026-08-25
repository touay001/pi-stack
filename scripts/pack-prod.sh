#!/usr/bin/env bash
# pack-prod.sh — build a self-contained, pinned production bundle of the extensions.
#
# Why COPY here instead of symlink:
#   * The deploy dir is fully self-contained and reproducible on any host, independent of where
#     (or whether) the source repo lives. Nothing dangles if the dev tree moves or is deleted.
#   * Excludes heavy interpreter environments so the bundle stays lean; deps are installed at the
#     deploy target instead (see MANIFEST / notes below).
#
# Usage:
#   ./pack-prod.sh                 # pack into a timestamped dir under $REPO/dist
#   ./pack-prod.sh verify          # re-hash every file in the bundle vs its manifest
#
# Env overrides:
#   REPO        source repo root            (default /home/akram/Projects/pi-stack)
#   PROD_OUT    output bundle dir           (default $REPO/dist/packaged-YYYYmmdd-HHMMSS)
set -euo pipefail

REPO="${REPO:-/home/akram/Projects/pi-stack}"
PROD_OUT="${PROD_OUT:-$REPO/dist/packaged-$(date +%Y%m%d-%H%M%S)}"
SRC="$REPO/extensions/pi"

log() { printf '\033[1;32m[pack-prod]\033[0m %s\n' "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

[[ -d "$SRC/context-budget" && -d "$SRC/kernel" ]] || die "source not found at $SRC"

cmd="${1:-pack}"
if [[ "$cmd" == "verify" ]]; then
  MANIFEST="$PROD_OUT/MANIFEST.sha256"
  [[ -f "$MANIFEST" ]] || die "no manifest at $MANIFEST (run ./pack-prod.sh first)"
  log "Verifying bundle: $PROD_OUT"
  if (cd "$PROD_OUT" && sha256sum -c --quiet MANIFEST.sha256); then
    n=$(grep -vc '^#' "$MANIFEST"); printf '\033[1;32mOK\033[0m — all %s files match the manifest.\n' "$n"
  else
    die "manifest mismatch — bundle drifted or was tampered with"
  fi
  exit 0
fi

# --- context-budget: everything EXCEPT node_modules (install deps at deploy target) -------------
log "context-budget -> $PROD_OUT/context-budget  (excluding node_modules)"
mkdir -p "$PROD_OUT/context-budget"
rsync -a --exclude 'node_modules' --exclude '.git' "$SRC/context-budget/" "$PROD_OUT/context-budget/"

# --- kernel: only *.ts + *.md + requirements.txt; venv excluded by the include rules ------------
log "kernel -> $PROD_OUT/kernel  (only .ts/.md/requirements, no venv)"
mkdir -p "$PROD_OUT/kernel"
rsync -a --exclude 'venv' --exclude '.git' \
  --include '*/' \
  --include '*.ts' --include '*.md' --include 'requirements.txt' \
  --exclude '*' \
  "$SRC/kernel/" "$PROD_OUT/kernel/"

# --- integrity manifest + pin record for drift detection ----------------------------------------
log "Writing MANIFEST.sha256"
( cd "$PROD_OUT" && find . -type f ! -name 'MANIFEST.sha256' -printf '%P\0' | sort -z \
  | xargs -0 sha256sum > MANIFEST.sha256 )

{
  echo "# pinned at: $(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo 'unknown')"
  echo "# packed at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >> "$PROD_OUT/MANIFEST.sha256"

log "Done. Bundle ready at:"
echo "    $PROD_OUT"
echo "Verify later with:  PROD_OUT='$PROD_OUT' ./pack-prod.sh verify"
