#!/usr/bin/env bash
# collect-versions.sh — snapshot every software version the pi-stack depends on.
# Regenerates VERSIONS.md in the repo root. Run after any component upgrade.
# Usage: ./scripts/collect-versions.sh
set -eu  # no pipefail: version probes are best-effort, nonzero exits must not abort

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$REPO/VERSIONS.md"
VENV=/home/akram/.pi/agent/extensions/kernel/venv

pi_ver() { node -p "require('/home/akram/.local/lib/node_modules/@earendil-works/pi-coding-agent/package.json').version" 2>/dev/null || echo "not installed"; }
prime_ver() { node -p "require('/usr/local/lib/node_modules/prime-agent/package.json').version" 2>/dev/null || echo "not installed"; }

# llama-server: shared libs live next to the binary in llama.cpp build trees.
# NOTE: configs may reference MULTIPLE builds (e.g. different models pinned to
# different build dirs) — list every distinct one.
ls_version() {
  local seen=""
  while IFS= read -r LS; do
    case "$seen" in *"$LS"*) continue ;; esac
    seen="$seen $LS"
    if [ -x "$LS" ]; then
      LSDIR="$(dirname "$LS")"
      echo "--- $LS"
      (LD_LIBRARY_PATH="$LSDIR:$LSDIR/../lib:$LSDIR/../../lib" "$LS" --version 2>&1 | head -2) || true
    fi
  done < <(grep -oE "/[^ \"']*llama-server" "$REPO/config/llama-swap/config.yaml" | sort -u)
  [ -n "$seen" ] || echo "no llama-server binaries referenced in config"
}

{
echo "# Version snapshot — pi-stack"
echo ""
echo "_Regenerate after any upgrade: \`./scripts/collect-versions.sh\`_"
echo ""
echo "Captured: $(date -Is)"
echo ""
echo "## Host"
echo "| Component | Version |"
echo "|---|---|"
echo "| OS | $(grep PRETTY_NAME /etc/os-release | cut -d'"' -f2) |"
echo "| Kernel | $(uname -r) |"
echo "| GPU | $(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | tr '\n' '+' | sed 's/+$//; s/+/ + /g' || echo n/a) |"
echo "| NVIDIA driver | $(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 || echo n/a) |"
echo ""
echo "## Core stack"
echo "| Component | Version | Path / note |"
echo "|---|---|---|"
echo "| pi (coding agent) | $(pi_ver) | ~/.local/lib/node_modules/@earendil-works/pi-coding-agent |"
echo "| prime-agent | $(prime_ver) | /usr/local/lib/node_modules/prime-agent (same engine as pi) |"
echo "| node | $(node --version) | |"
echo "| llama-swap | $(/home/akram/.local/bin/llama-swap --version 2>/dev/null | head -1 || echo n/a) | ~/.local/bin/llama-swap, systemd --user unit |"
echo "| python (system) | $(python3 --version 2>&1) | |"
echo "| python (kernel venv) | $($VENV/bin/python --version 2>&1 || echo 'venv missing — recreate via kernel/requirements.txt') | ~/.pi/agent/extensions/kernel/venv (uv-managed) |"
echo ""
echo "## Kernel-venv packages (iPython state layer)"
echo '```'
if command -v uv >/dev/null 2>&1; then
  uv pip freeze --python "$VENV/bin/python" 2>/dev/null || echo "# uv freeze failed — see extensions/pi/kernel/requirements.txt"
else
  echo "# uv not found; declared deps in extensions/pi/kernel/requirements.txt:"
  cat "$REPO/extensions/pi/kernel/requirements.txt" 2>/dev/null || true
fi
echo '```'
echo ""
echo "## Models served by llama-swap (id · weights · -c · flags of note)"
echo '```'
python3 - "$REPO/config/llama-swap/config.yaml" <<'PYEOF'
import re, sys
src = open(sys.argv[1]).read()
# model entries are 2-space-indented (quoted or bare) keys under `models:`,
# each with a `cmd: |` block whose lines are llama-server flags.
for m in re.finditer(r'^  "?([A-Za-z0-9._-]+)"?:\n((?:[ \t]+.*\n|\n)+?)(?=^  "?[A-Za-z0-9._-]+"?:\n|\Z)', src, re.M):
    mid, body = m.group(1), m.group(2)
    if "cmd:" not in body:
        continue
    flags = " ".join(l.strip() for l in body.splitlines() if l.strip() and not l.strip().startswith(("cmd:", "aliases:", "env:", "check", "ttl", "unloading", "#")) and ":" not in l[:8])
    mf = re.search(r"-m\s+(\S+)", flags)
    ctx = re.search(r"(?:-c|--ctx-size)\s+(\d+)", flags)
    fa = "fa" if re.search(r"--flash-attn\s+on", flags) else "nofa"
    fa += ",ud" if re.search(r"--unified-detail|--ud", flags) or "-ud" in mid else ""
    print(f"{mid:26} {mf.group(1).split('/')[-1] if mf else '?':52} -c {ctx.group(1) if ctx else '?':6} {fa}")
PYEOF
echo '```'
echo ""
echo "## llama-server build"
echo '```'
ls_version
echo '```'
echo ""
echo "## pi-side critical config (from config/, verified working values)"
python3 - "$REPO/config/pi" "$REPO/config/prime" <<'PYEOF'
import json, sys

def load(agent):
    st = json.load(open(f"{sys.argv[1] if agent=='pi' else sys.argv[2]}/settings.json"))
    models = json.load(open(f"{sys.argv[1] if agent=='pi' else sys.argv[2]}/models.json"))["providers"]["llama-swap"]["models"]
    c = st.get("compaction", {})
    rows = {
        "reserveTokens": c.get("reserveTokens"),
        "keepRecentTokens": c.get("keepRecentTokens"),
    }
    for m in models:
        rows[f"contextWindow · {m['id']}"] = f"{m.get('contextWindow')} (maxTokens {m.get('maxTokens')})"
    return rows

pi, prime = load("pi"), load("prime")
keys = list(dict.fromkeys(list(pi) + list(prime)))
print("| Setting | pi | prime |")
print("|---|---|---|")
for k in keys:
    print(f"| {k} | {pi.get(k, '—')} | {prime.get(k, '—')} |")
PYEOF
} > "$OUT"

echo "Wrote $OUT"
