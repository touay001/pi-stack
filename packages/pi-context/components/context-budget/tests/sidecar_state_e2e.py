#!/usr/bin/env python3
"""End-to-end test for the kernel-state snapshot/restore engine (session resume Phase 3).

Drives the REAL sidecar.py over its JSON-lines protocol:
  boot → populate namespace (values, lambda, dict, DataFrame, module import,
  open file handle, agent-mutated env var, kernel cwd change)
  → snapshot (epoch 7) → restart (namespace wiped) → restore
  → assert full hydration + tool-state syncing (cwd, env) + strip-list +
     meta validation fields + ledger rows.

Run with the kernel venv (resolved the same way as sidecar-client.ts
resolveVenvDir — XDG state dir):
  python3 packages/pi-context/components/context-budget/tests/sidecar_state_e2e.py
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.normpath(os.path.join(HERE, *[".."] * 5))
KERNEL_DIR = os.path.join(REPO_ROOT, "packages", "core", "kernel")
SIDECAR = os.path.join(KERNEL_DIR, "sidecar.py")


def resolve_venv_python() -> str:
    """Mirror sidecar-client.ts resolveVenvDir(): $XDG_STATE_HOME/pi-stack/venv
    or ~/.local/state/pi_stack/venv. $XDG_STATE_HOME lets the fresh-venv gate
    point this e2e at a scratch venv without touching the live one."""
    base = os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(
        os.path.expanduser("~"), ".local", "state"
    )
    return os.path.join(base, "pi_stack", "venv", "bin", "python")


VENV_PY = resolve_venv_python()

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    status = "PASS" if cond else "FAIL"
    print(f"  [{status}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


class SidecarProc:
    def __init__(self, cwd: str, outdir: str):
        env = dict(os.environ)
        env["PI_E2E_BASELINE"] = "baseline-value"
        self.p = subprocess.Popen(
            [VENV_PY, SIDECAR, "--cwd", cwd, "--outdir", outdir],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, bufsize=1, env=env,
        )
        self.seq = 0

    def wait_ready(self, timeout: float = 90.0) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            obj = self._read_line(timeout=deadline - time.time())
            if obj and obj.get("event") == "ready":
                return
        raise RuntimeError("sidecar never became ready")

    def _read_line(self, timeout: float) -> dict | None:
        # stdout readline with a soft deadline (sidecar streams; no select on pipes —
        # relies on the sidecar being responsive, which the timeout surfaces as failure)
        line = self.p.stdout.readline()
        if not line:
            raise RuntimeError("sidecar stdout closed")
        line = line.strip()
        return json.loads(line) if line else None

    def op(self, op_name: str, timeout: float = 240.0, **extra) -> dict:
        self.seq += 1
        rid = f"e2e-{self.seq}"
        req = {"id": rid, "op": op_name, **extra}
        self.p.stdin.write(json.dumps(req) + "\n")
        self.p.stdin.flush()
        deadline = time.time() + timeout
        while time.time() < deadline:
            obj = self._read_line(timeout=deadline - time.time())
            if obj is None:
                continue
            if obj.get("id") != rid:
                continue
            if "event" in obj:  # incremental stream preview — not the final response
                continue
            return obj
        raise RuntimeError(f"timed out waiting for op {op_name}")

    def shutdown(self) -> None:
        try:
            self.op("shutdown", timeout=15)
        except Exception:
            pass
        try:
            self.p.wait(timeout=10)
        except Exception:
            self.p.kill()


SETUP_CODE = """
import math, os
x = 42
msg = "resume me"
fn = lambda a: a * 2
data = {"k": [1, 2, 3]}
import pandas as pd
df = pd.DataFrame({"a": [1, 2, 3], "b": ["x", "y", "z"]})
os.makedirs("subdir", exist_ok=True)
os.chdir(os.path.join(os.getcwd(), "subdir"))
os.environ["PI_E2E_AGENT_SET"] = "agent-set-value"
fh = open("handle.txt", "w")
print("setup done")
"""

VERIFY_CODE = """
import json, os
out = {
    "x": x == 42,
    "fn": fn(21) == 42,
    "data": data.get("k") == [1, 2, 3],
    "df_shape": tuple(df.shape) == (3, 2),
    "cwd": os.getcwd().endswith("subdir"),
    "env": os.environ.get("PI_E2E_AGENT_SET") == "agent-set-value",
    "module_not_restored": "math" not in globals(),
}
print(json.dumps(out))
"""


def main() -> int:
    if not os.path.exists(VENV_PY):
        print(f"SKIP: kernel venv missing at {VENV_PY} (bootstrap runs on first pi use)")
        return 0

    tmp = tempfile.mkdtemp(prefix="pi-sidecar-e2e-")
    workdir = os.path.join(tmp, "work")
    outdir = os.path.join(tmp, "out")
    snapdir = os.path.join(tmp, "snapshots")
    ledger = os.path.join(tmp, "ledger.jsonl")
    os.makedirs(workdir, exist_ok=True)

    sc = SidecarProc(workdir, outdir)
    try:
        print("booting sidecar…")
        sc.wait_ready()

        print("populating namespace…")
        r = sc.op("run", code=SETUP_CODE, timeout=120)
        check("setup run ok", r.get("status") == "ok", str(r.get("evalue") or r)[:200])

        print("snapshot (epoch 7)…")
        snap = sc.op("snapshot", dir=snapdir, ledgerFile=ledger, epoch=7, timeout=300)
        check("snapshot ok", snap.get("ok") is True, str(snap)[:300])
        check("snapshot epoch echoed", snap.get("epoch") == 7, str(snap)[:200])
        check("snapshot captured vars", (snap.get("vars") or 0) >= 5, str(snap)[:200])
        check("parquet sidecar written", snap.get("parquet_vars", 0) >= 1, str(snap)[:200])
        for f in ("manifest.json", "meta.json", "state.dill"):
            check(f"{f} exists", os.path.exists(os.path.join(snapdir, f)))

        with open(os.path.join(snapdir, "meta.json")) as f:
            meta = json.load(f)
        check("meta.epoch == 7", meta.get("epoch") == 7, str(meta)[:200])
        check("meta.cwd records kernel subdir", str(meta.get("cwd", "")).endswith("subdir"), str(meta.get("cwd")))
        check("meta.env_diff captured agent mutation",
              meta.get("env_diff", {}).get("set", {}).get("PI_E2E_AGENT_SET") == "agent-set-value")
        strip_names = [s.get("name") for s in meta.get("strip_list", [])]
        check("strip-list: module skipped", "math" in strip_names, str(strip_names)[:200])
        check("meta.py_version present", bool(meta.get("py_version")))
        check("meta.packages present", isinstance(meta.get("packages"), dict) and "dill" in meta["packages"])

        print("restart (namespace wipe)…")
        rr = sc.op("restart", timeout=240)
        check("restart ok", rr.get("ok") is True, str(rr)[:200])
        wiped = sc.op("run", code="print('x' in dir())", timeout=60)
        check("namespace actually wiped", wiped.get("stdout", "").strip() == "False", wiped.get("stdout", "")[:100])

        print("restore…")
        rest = sc.op("restore", dir=snapdir, ledgerFile=ledger, timeout=300)
        check("restore ok", rest.get("ok") is True, str(rest)[:300])
        restored = set(rest.get("restored") or [])
        for name in ("x", "msg", "fn", "data", "df"):
            check(f"restored: {name}", name in restored, str(sorted(restored))[:200])
        check("restore epoch from meta", rest.get("epoch") == 7, str(rest)[:200])
        check("cwd restored", rest.get("cwd_restored") is True, str(rest)[:200])
        check("no restore failures", not rest.get("failed"), str(rest.get("failed"))[:300])
        check("degraded clean", not rest.get("degraded"), str(rest.get("degraded"))[:300])
        check("builtins never resurrected",
              not (restored & {"open", "exit", "quit", "ip", "In", "Out"}), str(sorted(restored))[:200])

        print("verifying hydrated behavior…")
        v = sc.op("run", code=VERIFY_CODE, timeout=60)
        try:
            verdict = json.loads((v.get("stdout") or "").strip().splitlines()[-1])
        except Exception:
            verdict = {}
            check("verify code produced JSON", False, str(v)[:300])
        for k, ok in verdict.items():
            check(f"behavior: {k}", ok is True, str(verdict))

        print("checking ledger rows…")
        kinds = []
        if os.path.exists(ledger):
            for line in open(ledger):
                try:
                    kinds.append(json.loads(line).get("kind"))
                except ValueError:
                    pass
        check("ledger has kernel_state snapshot row", "kernel_state" in kinds, str(kinds))
        check("ledger has restore row too", kinds.count("kernel_state") >= 2, str(kinds))

        print("legacy-snapshot guard (meta.json missing)…")
        legacy = os.path.join(tmp, "legacy-snap")
        os.makedirs(legacy, exist_ok=True)
        shutil.copy(os.path.join(snapdir, "manifest.json"), legacy)
        shutil.copy(os.path.join(snapdir, "state.dill"), legacy)
        leg = sc.op("restore", dir=legacy, timeout=300)
        check("legacy restore still succeeds", leg.get("ok") is True, str(leg)[:200])
        check("legacy restore flagged degraded", any("legacy" in d for d in leg.get("degraded") or []),
              str(leg.get("degraded"))[:200])
    finally:
        sc.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)

    print()
    if FAILURES:
        print(f"E2E RESULT: {len(FAILURES)} FAILURE(S): {FAILURES}")
        return 1
    print("E2E RESULT: ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
