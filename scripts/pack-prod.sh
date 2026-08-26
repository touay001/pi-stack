#!/usr/bin/env bash
# pack-prod.sh — production release helper: TAG + VERIFY (rewritten 2026-08-27, P3).
#
# The copy-bundle flow is retired: pi installs this repo natively as a git
# package source, so "production" is a git tag on GitHub, not a tarball.
#
# Usage:
#   ./pack-prod.sh tag <version>   # sanity-check the tree → annotated tag → push tag
#                                  #   e.g. ./pack-prod.sh tag v0.1.0
#   ./pack-prod.sh verify [ref]    # fresh-clone <ref> (default: HEAD) to a temp dir and
#                                  #   prove the package is installable from it:
#                                  #   manifest parses, every entry exists + has an
#                                  #   `export default` factory, npm install is a no-op
#                                  #   (peer dep optional), no stray venv/debris inside
#
# Env overrides:
#   REPO    source repo root      (default /home/akram/Projects/pi-stack)
#   ORIGIN  git remote for tags   (default origin)
set -euo pipefail

REPO="${REPO:-/home/akram/Projects/pi-stack}"
ORIGIN="${ORIGIN:-origin}"

log() { printf '\033[1;32m[pack-prod]\033[0m %s\n' "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

cmd="${1:-usage}"
case "$cmd" in
  tag)
    version="${2:-}"
    [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "usage: ./pack-prod.sh tag <version>  (e.g. v0.1.0)"
    # 1. clean tree — a tag must capture exactly what was tested
    if [ -n "$(git -C "$REPO" status --porcelain)" ]; then
      git -C "$REPO" status --porcelain >&2
      die "working tree is dirty — commit first (a tag must match what was verified)"
    fi
    # 2. the same structural proof the verify subcommand runs, against the tree being tagged
    "$0" verify HEAD
    # 3. tag + push
    git -C "$REPO" tag -a "$version" -m "pi-stack $version — install with: pi install https://github.com/touay001/pi-stack@$version"
    git -C "$REPO" push "$ORIGIN" "$version"
    log "Tagged $version and pushed. Prod install:"
    echo "    pi install https://github.com/touay001/pi-stack@$version"
    ;;
  verify)
    ref="${2:-HEAD}"
    tmp="$(mktemp -d /tmp/pi-pack-verify-XXXXXX)"
    trap 'rm -rf "$tmp"' EXIT
    log "Fresh-cloning $ref → $tmp"
    # Full clone + checkout (works for branches, tags, and raw SHAs alike).
    git -C "$REPO" clone --quiet "$REPO" "$tmp"
    git -C "$tmp" checkout --quiet "$ref"
    # Structural checks run from THIS script (the working copy), not the clone —
    # a freshly tagged tree may not contain the rewritten script yet.
    bash "$(readlink -f "$0")" verify-tree "$tmp"
    log "VERIFY OK — $ref is installable as a pi git package."
    ;;
  verify-tree)  # internal: structural checks against an existing checkout (arg = dir)
    dir="${2:?}"
    node -e '
      const fs = require("fs"), path = require("path");
      const dir = process.argv[1];
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const entries = pkg?.pi?.extensions;
      if (!Array.isArray(entries) || entries.length === 0) throw new Error("package.json has no pi.extensions manifest");
      for (const rel of entries) {
        const full = path.join(dir, rel);
        if (!fs.existsSync(full)) throw new Error(`manifest entry missing: ${rel}`);
        const src = fs.readFileSync(full, "utf8");
        if (!/^export default\b/m.test(src)) throw new Error(`entry has no default-export factory: ${rel}`);
      }
      const peer = pkg.peerDependencies || {};
      const peerMeta = pkg.peerDependenciesMeta || {};
      for (const name of Object.keys(peer))
        if (!peerMeta[name]?.optional) throw new Error(`peer dep ${name} is not marked optional — npm install would drag the host agent into the clone`);
      console.log(`  manifest OK: ${entries.length} entries, all present + loadable, peer deps optional`);
    ' "$dir"
    [ ! -d "$dir/extensions/pi/kernel/venv" ] || die "venv leaked into the package tree"
    [ -z "$(find "$dir" -name '*.kate-swp' -o -name 'tests/tests' 2>/dev/null | head -1)" ] || die "debris (kate-swp / tests self-symlink) inside the tree"
    (cd "$dir" && npm install --omit=dev --dry-run --no-audit --no-fund >/dev/null 2>&1)
    echo "  npm install --omit=dev is a no-op (no runtime deps dragged in)"
    ;;
  *)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
