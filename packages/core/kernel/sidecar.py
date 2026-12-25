#!/usr/bin/env python3
"""Persistent IPython kernel sidecar for the pi `python` tool extension.

Mechanism half of the dual-layer memory design (ARCDOC-2026-PI-IPYKERNEL):
jupyter_client owns the ZMQ/HMQ machinery; this process exposes it as a
simple JSON-lines protocol on stdio so the TypeScript extension needs no
npm dependencies.

Protocol (one JSON object per line):
    stdin   {"id": str, "op": "run"|"vars"|"interrupt"|"restart"|"shutdown", ...}
    stdout  {"id", "ok", "status", ...}            — op responses
            {"id", "event": "stream", ...}         — incremental output (run only)
            {"event": "ready"|"boot_error"|...}    — lifecycle events
    stderr  human diagnostics only — NEVER protocol traffic

Deltas from the ARCDOC reference implementation (all deliberate):
    - Timeout actually escalates: interrupt_kernel() first, grace-wait for
      idle, only then report "uninterruptible". The reference returned a
      timeout dict while leaving the kernel busy, which would queue every
      subsequent execute behind the hung cell forever.
    - Completion is authoritative via execute_reply on the shell channel;
      IOPub is used only for streams/results/errors (parent-filtered).
    - "interrupt" is handled on a reader thread and acted on immediately —
      the synchronous main loop never reads stdin while a cell is running.
    - Stream accumulation is RAM-capped so an infinite print loop cannot
      balloon the sidecar; the TS layer caps what reaches the LLM anyway.

Lifecycle guarantees (zombie prevention):
    - stdin EOF (parent died for ANY reason, including SIGKILL — the pipe
      closes) -> kernel shut down, exit.
    - SIGTERM / SIGINT / any unhandled exception -> same, via finally+atexit.
    - Before boot, a stale kernel pid left by a previous sidecar that was
      itself SIGKILLed is swept (orphan detection via /proc/<pid> ppid==1 on
      POSIX, via psutil ppid/liveness on Windows).
"""

from __future__ import annotations

import argparse
import atexit
import base64
import json
import os
import queue
import re
import signal
import sys
import threading
import time
from pathlib import Path

from jupyter_client import KernelManager

IS_WINDOWS = os.name == "nt"

READY_TIMEOUT = 30.0        # kernel_info handshake budget
INTERRUPT_GRACE = 15.0      # how long to wait for idle after an interrupt
POLL = 0.1                  # channel poll slice
MAX_STREAM_CHARS = 2_000_000  # per-channel accumulation cap (sidecar RAM guard)
VARS_CAP = 50
PREVIEW_CHARS = 800         # per stream event forwarded to the TS layer

# ANSI CSI sequences — ipykernel tracebacks are colorized; strip before
# they ever reach the LLM text channel.
CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/svg+xml": "svg",
    "application/pdf": "pdf",
}

# Best-effort display hygiene: keep text/plain reprs small by default so a
# bare `df` at the prompt doesn't dump a giant table into the tool result.
PREAMBLE = """\
try:
    import pandas as _pd
    _pd.set_option("display.max_rows", 12)
    _pd.set_option("display.max_columns", 12)
    _pd.set_option("display.width", 120)
    _pd.set_option("display.max_colwidth", 32)
except Exception:
    pass
"""

# Namespace introspection — metadata, never data (name/type/size/shape only).
VARS_CODE = """\
import sys as _sys, json as _json
def _pi_vars():
    out = []
    for k, v in list(get_ipython().user_ns.items()):
        if k.startswith('_') or k in ('In', 'Out', 'exit', 'quit', 'get_ipython', 'open', 'sys', 'os'):
            continue
        e = {'name': k, 'type': type(v).__name__}
        try:
            e['bytes'] = _sys.getsizeof(v)
        except Exception:
            pass
        s = getattr(v, 'shape', None)
        if s is not None:
            try:
                e['shape'] = list(s)
            except Exception:
                pass
        out.append(e)
    out.sort(key=lambda e: -(e.get('bytes') or 0))
    return _json.dumps(out)
print(_pi_vars())
"""

# ── Kernel-state snapshot / restore (dill + parquet sidecars) ────────────
#
# These templates execute INSIDE the target kernel via execute_request, so
# pandas/dill resolve against whatever is installed in this venv. Design
# (session-resume requirement, locked 2026-08-25 — see context-budget/todo.md
# history / ADR):
#
#   • Hydration scope is DATA ONLY: user-defined values + DataFrames/Series
#     + callables. Module objects are SKIPPED (re-import at boot is free and
#     serializing them pins dead module state).
#   • DataFrames/Series  → <dir>/vars/NNN_<name>.parquet (atomic temp+rename)
#   • everything else    → one dill dump at <dir>/state.dill
#                          (per-key fallback exclusion for unpicklables)
#   • manifest.json      → vars index (atomic)
#   • meta.json          → written LAST, atomically: epoch, python/package
#                          versions (validated on load), kernel cwd, env-var
#                          diff vs the sidecar baseline, strip-list. A
#                          snapshot only becomes visible to restore once
#                          meta.json exists — no silent half-states.
#   • optional ledgerFile→ append one compact {kind:"kernel_state"} JSONL row
#                          so budget.recall / living-manifest can surface it.
#
# Templates are self-contained (function-wrapped, own imports) and print a
# single final JSON summary line; user_ns is not polluted beyond the momentary
# helper name (deleted before return). Placeholders __DIR__ / __LEDGER__ /
# __EPOCH__ / __ENV_BASELINE__ are replaced with Python literals by
# _state_code() below.

SNAPSHOT_CODE = """\
def _pi_ks_snap(_dir=__DIR__, _ledger_file=__LEDGER__, _epoch=__EPOCH__, _env_baseline=__ENV_BASELINE__):
    import json as _json, os as _os, time as _time, types as _types, platform as _platform

    def _atomic_write(path, data):
        d = _os.path.dirname(path) or "."
        if not _os.path.isdir(d): _os.makedirs(d)
        tmp = "%s.tmp%d" % (path, _time.time_ns())
        with open(tmp, "wb") as f:
            f.write(data); f.flush(); _os.fsync(f.fileno())
        _os.replace(tmp, path)  # atomic: manifest/vars appear fully written

    def _ledger_append(eid, content):
        if not _ledger_file: return False
        try:
            line = _json.dumps({"ts": int(_time.time()), "id": eid,
                                "kind": "kernel_state", "role": "system",
                                "epoch": _epoch, "content": content}, default=str) + chr(10)
            if len(line) > 4500:  # keep recall entries inside their render cap
                line = _json.dumps({"ts": int(_time.time()), "id": eid,
                                    "kind": "kernel_state", "role": "system",
                                    "epoch": _epoch,
                                    "content": {"dir": _dir, "vars": content.get("vars", [])[:12]}},
                                   default=str) + chr(10)
            try:  # dedupe against the ledger tail (cheap heuristic window)
                size = _os.path.getsize(_ledger_file)
                with open(_ledger_file, "rb") as f:
                    if size > 262144: f.seek(-262144, 2)
                    if ('"%s"' % eid) in f.read().decode("utf-8", "replace"): return False
            except OSError: pass
            with open(_ledger_file, "a", encoding="utf-8") as f:
                f.write(line)
            return True
        except Exception:
            return False

    try:
        user_ns = get_ipython().user_ns
        _pd = None
        try: import pandas as _pd  # optional — parquet path only when present
        except Exception: pass
        # IPython injects these into user_ns; they are harness builtins, not
        # session data — never snapshot (and therefore never resurrect) them.
        skip_names = {"ip", "get_ipython", "In", "Out", "exit", "quit", "open"}

        pq_meta, previews, skipped = [], {}, []
        dillable, tnames = {}, {}
        for name in list(user_ns):
            if name.startswith("_") or name in skip_names: continue
            try:
                v = user_ns[name]
            except Exception as e:
                skipped.append({"name": str(name), "reason": str(e)[:120]}); continue
            if isinstance(v, _types.ModuleType):
                # Hydration scope is data-only: modules re-import free at boot,
                # and serializing them would pin stale module state.
                skipped.append({"name": str(name), "reason": "module (re-import at boot)"})
                continue
            tnames[name] = type(v).__qualname__
            if _pd is not None and isinstance(v, (_pd.DataFrame, _pd.Series)):
                safe = "".join(c if c.isalnum() or c in "_-" else "_" for c in str(name))
                relf = "vars/%03d_%s.parquet" % (len(pq_meta), safe)
                fpath = _os.path.join(_dir, relf)
                try:
                    _os.makedirs(_os.path.dirname(fpath), exist_ok=True)  # vars/ on first snapshot
                    # Temp name keeps the .parquet suffix so pandas can infer the
                    # engine; atomicity comes from the final os.replace.
                    tmp = "%s.%d.tmp.parquet" % (fpath, _time.time_ns())
                    v.to_parquet(tmp); _os.replace(tmp, fpath)  # atomic sidecar
                    m = {"name": str(name), "type": tnames[name], "kind": "parquet",
                         "file": relf, "bytes": int(_os.path.getsize(fpath))}
                    try: m["shape"] = [int(x) for x in getattr(v, "shape", ())]
                    except Exception: pass
                    pq_meta.append(m)
                except Exception as e:
                    dillable[name] = v  # no pyarrow / unsupported dtype → dill fallback
                    skipped.append({"name": str(name),
                                    "reason": "parquet:" + str(e)[:100],
                                    "fell_back_to": "dill"})
                else:
                    try:  # head-rows preview for recall (phase 2)
                        if isinstance(v, _pd.DataFrame):
                            prev = _json.dumps(v.head(5).to_dict("records"), default=str)[:600]
                        else:
                            prev = _json.dumps({"head": v.head(5).tolist()}, default=str)[:600]
                        previews[name] = prev
                    except Exception: pass
            else:
                dillable[name] = v
        if len(previews) > 8:  # keep the manifest lean
            previews = dict(list(previews.items())[:8])

        _dill = None
        try:
            import dill as _dill
        except Exception:
            for k in list(dillable):
                skipped.append({"name": str(k), "reason": "dill not installed"})
            dillable.clear()

        buf, state_path = b"", _os.path.join(_dir, "state.dill")
        if dillable:
            attempt = dict(dillable)
            while True:
                try:
                    buf = _dill.dumps(attempt)
                    break
                except Exception as e:
                    reason = "%s: %s" % (type(e).__name__, str(e)[:120])
                    if not attempt or len(dillable) - len(attempt) >= 300:
                        skipped.append({"name": "<%d vars>" % len(attempt), "reason": "dill:" + reason})
                        buf = b""
                        break
                    victim = None
                    for k in list(attempt):
                        try: _dill.dumps({k: attempt[k]})
                        except Exception:
                            victim = k; break
                    if victim is None:
                        skipped.append({"name": "<%d vars>" % len(attempt), "reason": "dill:" + reason})
                        buf = b""
                        break
                    del attempt[victim]
                    skipped.append({"name": str(victim), "reason": "dill:" + reason})
            if buf: _atomic_write(state_path, buf)

        vars_meta = list(pq_meta)
        if buf and 'attempt' in locals():
            for name in sorted(attempt.keys(), key=lambda k: str(k)):
                vars_meta.append({"name": str(name), "type": tnames.get(name, "?"),
                                  "kind": "dill"})

        manifest = {"ts": int(_time.time()), "vars": vars_meta,
                    "previews": previews, "state_dill_bytes": int(len(buf))}
        _atomic_write(_os.path.join(_dir, "manifest.json"),
                      _json.dumps(manifest, default=str).encode("utf-8"))

        # meta.json — validated on restore; written LAST so a snapshot only
        # becomes visible once it is complete (no silent half-states).
        try:
            _packages = {}
            for _m in ("dill", "pandas", "pyarrow", "numpy"):
                try:
                    _mod = __import__(_m)
                    _packages[_m] = str(getattr(_mod, "__version__", "?"))
                except Exception: pass
            _env_diff = {"set": {}, "dropped": []}
            # Never persist secret-looking values into meta.json: a snapshot
            # dir may outlive the session and be browsable by other local
            # users. Record the name only (restore leaves it untouched).
            _SECRET_HINTS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD",
                             "AUTH", "CREDENTIAL", "PRIVATE")
            for _k, _v in _os.environ.items():
                if _env_baseline.get(_k) != _v:
                    if any(_h in _k.upper() for _h in _SECRET_HINTS):
                        continue
                    _env_diff["set"][_k] = str(_v)[:500]
            for _k in _env_baseline:
                if _k not in _os.environ:
                    _env_diff["dropped"].append(str(_k))
        except Exception:
            _packages, _env_diff = {}, {"set": {}, "dropped": []}
        meta = {"epoch": int(_epoch), "ts": int(_time.time()),
                "py_version": _platform.python_version(),
                "packages": _packages,
                "cwd": _os.getcwd(),
                "env_diff": _env_diff,
                "strip_list": skipped[:100]}
        _atomic_write(_os.path.join(_dir, "meta.json"),
                      _json.dumps(meta, default=str).encode("utf-8"))

        eid = "kernstate-%d" % _time.time_ns()
        ledged = _ledger_append(eid, {"dir": _dir, "vars": vars_meta[:40],
                                      "previews": previews})
        s = {"ok": True, "dir": _dir, "epoch": int(_epoch), "vars": len(vars_meta),
             "parquet_vars": len(pq_meta), "dill_bytes": int(len(buf)),
             "skipped": [str(x.get("name")) for x in skipped][:20],
             "ledgered": ledged}
        print(_json.dumps(s))
        return s
    except Exception as e:
        err = {"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:300])}
        try: print(_json.dumps(err))
        except Exception: pass
        return err
_pi_ks_snap()
del _pi_ks_snap
"""

RESTORE_CODE = """\
def _pi_ks_restore(_dir=__DIR__, _ledger_file=__LEDGER__):
    import json as _json, os as _os, time as _time, platform as _platform

    def _finish(s):
        try: print(_json.dumps(s))
        except Exception: pass
        return s

    def _ledger_append(eid, content):
        if not _ledger_file: return False
        try:
            line = _json.dumps({"ts": int(_time.time()), "id": eid,
                                "kind": "kernel_state", "role": "system",
                                "content": {**content, "restored_at": int(_time.time())}},
                               default=str) + chr(10)
            if len(line) > 4500:
                line = _json.dumps({"ts": int(_time.time()), "id": eid,
                                    "kind": "kernel_state", "role": "system",
                                    "content": {"dir": content.get("dir"),
                                                "vars": (content.get("vars") or [])[:12],
                                                "restored_at": int(_time.time())}},
                                   default=str) + chr(10)
            try:  # dedupe against the ledger tail
                size = _os.path.getsize(_ledger_file)
                with open(_ledger_file, "rb") as f:
                    if size > 262144: f.seek(-262144, 2)
                    if ('"%s"' % eid) in f.read().decode("utf-8", "replace"): return False
            except OSError: pass
            with open(_ledger_file, "a", encoding="utf-8") as f:
                f.write(line)
            return True
        except Exception:
            return False

    try:
        mpath = _os.path.join(_dir, "manifest.json")
        if not _os.path.exists(mpath):
            return _finish({"ok": False,
                            "error": "no snapshot manifest at %s (was a snapshot taken?)" % mpath})
        with open(mpath, "r", encoding="utf-8") as f:
            manifest = _json.load(f)

        # meta.json carries epoch/versions/cwd/env/strip-list. Absent → legacy
        # snapshot: restore what we can, but flag it — never a silent half-state.
        meta, degraded = {}, []
        meta_path = _os.path.join(_dir, "meta.json")
        if _os.path.exists(meta_path):
            try:
                with open(meta_path, "r", encoding="utf-8") as f:
                    meta = _json.load(f)
            except Exception as e:
                degraded.append("meta.json unreadable: %s: %s" % (type(e).__name__, str(e)[:120]))
                meta = {}
        else:
            degraded.append("legacy snapshot: meta.json missing (no epoch/version/cwd validation)")

        # Version validation — mismatches degrade (warn + continue), never abort:
        # dill payloads of plain data usually survive minor version drift.
        if meta:
            want_py = str(meta.get("py_version") or "")
            if want_py and ".".join(want_py.split(".")[:2]) != ".".join(_platform.python_version().split(".")[:2]):
                degraded.append("python %s snapshot restored under %s" % (want_py, _platform.python_version()))
            for pkg, want in (meta.get("packages") or {}).items():
                try:
                    _mod = __import__(pkg)
                    have = str(getattr(_mod, "__version__", "?"))
                    if str(want).split(".")[0] != have.split(".")[0]:
                        degraded.append("%s %s snapshot restored under %s" % (pkg, want, have))
                except Exception:
                    degraded.append("package %s (snapshot: %s) not importable now" % (pkg, want))

        # Tool-state syncing: kernel cwd + agent-mutated env vars ride in meta.
        cwd_restored = False
        want_cwd = meta.get("cwd") if meta else None
        if want_cwd and _os.path.isdir(str(want_cwd)):
            try:
                _os.chdir(str(want_cwd)); cwd_restored = True
            except Exception as e:
                degraded.append("chdir(%s) failed: %s" % (want_cwd, str(e)[:100]))
        env_diff = (meta.get("env_diff") or {}) if meta else {}
        for k, v in (env_diff.get("set") or {}).items():
            try: _os.environ[str(k)] = str(v)
            except Exception: pass
        for k in env_diff.get("dropped") or []:
            try: _os.environ.pop(str(k), None)
            except Exception: pass

        user_ns = get_ipython().user_ns
        restored, failed = [], []

        spath = _os.path.join(_dir, "state.dill")
        if _os.path.exists(spath):
            try:
                import dill as _dill
                with open(spath, "rb") as f: state = _dill.load(f)
                if not isinstance(state, dict): raise ValueError("dump is not a mapping")
                for k, v in state.items():
                    ks = str(k)
                    if ks.startswith("_"): continue  # never resurrect privates
                    user_ns[ks] = v; restored.append(ks)
            except Exception as e:
                failed.append({"what": "state.dill",
                               "reason": "%s: %s" % (type(e).__name__, str(e)[:200])})
        for e in manifest.get("vars") or []:
            if not isinstance(e, dict) or e.get("kind") != "parquet" or not e.get("file"):
                continue
            name = str(e["name"])
            try:
                import pandas as _pd
                user_ns[name] = _pd.read_parquet(_os.path.join(_dir, str(e["file"])))
                restored.append(name)
            except Exception as ex:
                failed.append({"what": name,
                               "reason": "%s: %s" % (type(ex).__name__, str(ex)[:150])})

        eid = "kernstate-restore-%d" % int(manifest.get("ts") or 0)
        ledged = _ledger_append(eid, {"dir": _dir,
                                      "vars": [v for v in (manifest.get("vars") or []) if isinstance(v, dict)][:40],
                                      "previews": manifest.get("previews") or {},
                                      "restored_count": len(set(restored))})
        return _finish({"ok": True, "dir": _dir, "count": len(set(restored)),
                        "restored": sorted(set(restored))[:50],
                        "failed": failed[:20], "ledgered": ledged,
                        "epoch": meta.get("epoch"),
                        "degraded": degraded[:20],
                        "cwd_restored": cwd_restored,
                        "strip_list": (meta.get("strip_list") or [])[:50]})
    except Exception as e:
        return _finish({"ok": False,
                        "error": "%s: %s" % (type(e).__name__, str(e)[:300])})
_pi_ks_restore()
del _pi_ks_restore
"""


def _embed_state_arg(value):
    """Python literal for a snapshot/restore template placeholder."""
    return "None" if value is None else json.dumps(value)


def state_code(template: str, dir_path: str | Path, ledger_file: str | None,
               epoch: int = 1, env_baseline: dict | None = None) -> str:
    code = template.replace("__DIR__", _embed_state_arg(str(dir_path)))
    code = code.replace("__LEDGER__", _embed_state_arg(ledger_file))
    code = code.replace("__EPOCH__", _embed_state_arg(int(epoch)))
    # Env baseline = the sidecar process environment (inherited from pi) —
    # the kernel's diff against it is the "agent-mutated env vars" set.
    return code.replace("__ENV_BASELINE__", _embed_state_arg(env_baseline or {}))


def log(msg: str) -> None:
    print(f"[sidecar] {msg}", file=sys.stderr, flush=True)


def strip_ansi(text: str) -> str:
    return CSI_RE.sub("", text)


def km_kernel_pid(km: KernelManager | None) -> int | None:
    """Kernel process pid via the local provisioner (jupyter_client 8/9 compatible)."""
    proc = getattr(getattr(km, "provisioner", None), "process", None)
    return getattr(proc, "pid", None) or None


def pid_alive(pid: int) -> bool:
    if IS_WINDOWS:
        # os.kill(pid, 0) is NOT a liveness probe on Windows — CPython
        # emulates unlisted signals there via TerminateProcess, so signal 0
        # would KILL the target. psutil.pid_exists is the safe check.
        import psutil
        return psutil.pid_exists(pid)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def pid_ppid(pid: int) -> int | None:
    """Parent pid — /proc on POSIX (field 4 of stat, parsed after the comm
    field; comm may contain spaces/parens, so split after the last ')'),
    psutil on Windows (no /proc there)."""
    if IS_WINDOWS:
        import psutil
        try:
            return psutil.Process(pid).ppid()
        except psutil.Error:
            return None
    try:
        data = Path(f"/proc/{pid}/stat").read_text()
        return int(data[data.rindex(")") + 1:].split()[1])
    except (OSError, ValueError, IndexError):
        return None


def _terminate_windows(pid: int, timeout: float = 5.0) -> bool:
    """Terminate a Windows process and confirm it died. Returns True only
    once the process is gone (terminate, then hard kill as fallback)."""
    import psutil
    try:
        proc = psutil.Process(pid)
    except psutil.NoSuchProcess:
        return True  # already gone — nothing to sweep
    try:
        proc.terminate()
    except psutil.NoSuchProcess:
        return True
    except psutil.Error:
        pass  # fall through to wait/kill attempts
    try:
        proc.wait(timeout=timeout)
        return True
    except psutil.NoSuchProcess:
        return True
    except psutil.TimeoutExpired:
        pass  # ignored terminate — escalate to a hard kill
    except psutil.Error:
        return False
    try:
        proc.kill()
    except psutil.NoSuchProcess:
        return True
    except psutil.Error:
        return False
    try:
        proc.wait(timeout=timeout)
        return True
    except psutil.NoSuchProcess:
        return True
    except (psutil.TimeoutExpired, psutil.Error):
        return False


def sweep_stale_kernel(outdir: Path) -> None:
    """Kill a kernel orphaned by a previous sidecar that was SIGKILLed."""
    pid_file = outdir / "kernel.pid"
    try:
        pid = int(pid_file.read_text().strip())
    except (OSError, ValueError):
        pid_file.unlink(missing_ok=True)
        return
    if pid_alive(pid):
        ppid = pid_ppid(pid)
        # Orphan = reparented to init (POSIX), or parent gone/uninspectable.
        # Windows does not reparent — a dead parent leaves a STALE ppid — so
        # there "ppid not alive" also marks orphaned.
        orphan = ppid is None or ppid == 1 or (IS_WINDOWS and not pid_alive(ppid))
        if orphan:
            if IS_WINDOWS:
                if _terminate_windows(pid):
                    log(f"swept orphaned kernel pid {pid}")
                else:
                    # Never claim a sweep that did not happen: leave the pid
                    # file so the next sidecar boot retries, and say so.
                    log(f"failed to sweep orphaned kernel pid {pid} — leaving pid file")
                    return
            else:
                os.kill(pid, signal.SIGKILL)
                log(f"swept orphaned kernel pid {pid}")
    pid_file.unlink(missing_ok=True)


class Sidecar:
    def __init__(self, cwd: str, outdir: Path):
        self.cwd = cwd
        self.outdir = outdir
        self.km: KernelManager | None = None
        self.kc = None
        self.booted = False
        self.image_n = 0
        self._send_lock = threading.Lock()
        self._shutdown_done = False
        self._interrupt_requested: set[str] = set()
        self.current_run_id: str | None = None

    # ── Protocol plumbing ──────────────────────────────────────────────

    def send(self, obj: dict) -> None:
        line = json.dumps(obj)
        with self._send_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def boot(self) -> None:
        log(f"booting python3 kernel (cwd={self.cwd})")
        self.km = KernelManager(kernel_name="python3")
        if not IS_WINDOWS:
            # libzmq's IPC transport is POSIX-only; on Windows keep
            # jupyter_client's default (tcp over localhost) — equivalent for
            # a kernel on the same machine.
            self.km.transport = "ipc"
        try:
            self.km.start_kernel(cwd=self.cwd)
        except TypeError:  # older jupyter_client without cwd kwarg
            self.km.start_kernel()
        self.kc = self.km.client()
        self.kc.start_channels()
        self.kc.wait_for_ready(timeout=READY_TIMEOUT)
        self.booted = True
        pid = km_kernel_pid(self.km)
        (self.outdir / "kernel.pid").write_text(str(pid or ""))
        log(f"kernel ready (pid={pid})")
        pre = self.run_code("<boot>", PREAMBLE, 30.0)
        if pre["status"] != "ok":
            log(f"preamble status={pre['status']} (best-effort, continuing)")

    def final_shutdown(self) -> None:
        if self._shutdown_done:
            return
        self._shutdown_done = True
        self.booted = False
        if self.kc:
            try:
                self.kc.stop_channels()
            except Exception:
                pass
        if self.km:
            try:
                self.km.shutdown_kernel(now=True)
            except Exception:
                pass
        log("kernel shut down")

    def _interrupt_kernel_process(self) -> None:
        """SIGINT the kernel directly (process group, then bare pid).

        Mirrors LocalProvisioner.send_signal but bypasses jupyter_client's
        run_sync(async) plumbing, which leaves its coroutine unawaited when
        called from the reader thread (observed on jupyter_client 8.9 /
        CPython 3.14t). A plain os.kill is thread-safe and loop-free.
        """
        assert self.km is not None
        prov = getattr(self.km, "provisioner", None)
        proc = getattr(prov, "process", None)
        if proc is None:
            raise RuntimeError("no kernel process")
        if IS_WINDOWS:
            if proc.pid is None:
                raise RuntimeError("no kernel pid")
            # jupyter_client's launcher starts the kernel with
            # CREATE_NEW_PROCESS_GROUP on Windows, so CTRL_BREAK_EVENT
            # reaches it (ipykernel maps the console break to
            # KeyboardInterrupt). A successful os.kill() does NOT prove the
            # break was delivered, so grace-wait and then escalate to
            # CTRL_C_EVENT rather than returning on the first send —
            # mirroring the POSIX path (SIGINT only, never a hard kill).
            for sig in (signal.CTRL_BREAK_EVENT, signal.CTRL_C_EVENT):
                try:
                    os.kill(proc.pid, sig)
                except OSError:
                    pass  # try the next signal
                time.sleep(0.5)  # grace period for the interrupt to land
            return
        pgid = getattr(prov, "pgid", None)
        if pgid and hasattr(os, "killpg"):
            try:
                os.killpg(pgid, signal.SIGINT)
                return
            except OSError:
                pass  # fall through to a bare signal
        proc.send_signal(signal.SIGINT)

    # ── Media capture (rich outputs never cross as data) ───────────────

    def _save_media(self, data: dict, images: list[str]) -> None:
        for mime, ext in MIME_EXT.items():
            raw = data.get(mime)
            if raw is None:
                continue
            try:
                if isinstance(raw, str) and mime != "image/svg+xml":
                    raw = base64.b64decode(raw)
                if not isinstance(raw, (str, bytes)):
                    continue
                self.image_n += 1
                path = self.outdir / f"py-{self.image_n}.{ext}"
                path.write_bytes(raw.encode("utf-8") if isinstance(raw, str) else raw)
                images.append(str(path))
            except Exception as exc:
                log(f"media save failed ({mime}): {exc}")

    # ── The execute loop ───────────────────────────────────────────────

    def run_code(self, rid: str, code: str, timeout: float) -> dict:
        assert self.kc is not None and self.km is not None
        t0 = time.monotonic()
        self.current_run_id = rid
        msg_id = self.kc.execute(code, allow_stdin=False, store_history=False)

        parts: dict[str, list[str]] = {"stdout": [], "stderr": []}
        lens = {"stdout": 0, "stderr": 0}
        stream_capped = False
        result_text: str | None = None
        images: list[str] = []
        err: tuple[str, str, list[str]] | None = None
        reply: dict | None = None
        saw_idle = False
        interrupted = False
        deadline = time.monotonic() + timeout

        def add_stream(name: str, text: str) -> None:
            nonlocal stream_capped
            if lens[name] >= MAX_STREAM_CHARS:
                stream_capped = True
                return
            room = MAX_STREAM_CHARS - lens[name]
            parts[name].append(text[:room])
            lens[name] += min(len(text), room)
            if len(text) > room:
                stream_capped = True
            # Live preview for the TS layer's onUpdate — tail only, cheap.
            self.send({
                "id": rid, "event": "stream", "name": name,
                "text": text[-PREVIEW_CHARS:],
            })

        while True:
            now = time.monotonic()
            if now > deadline:
                if not interrupted:
                    log("execution timeout -> interrupting kernel")
                    try:
                        self._interrupt_kernel_process()
                    except Exception as exc:
                        log(f"interrupt failed: {exc}")
                    interrupted = True
                    deadline = now + INTERRUPT_GRACE
                else:
                    log("uninterruptible after grace -> reporting")
                    return self._run_response(
                        rid, "uninterruptible", parts, lens, stream_capped,
                        result_text, images, err, time.monotonic() - t0,
                        interrupted=True,
                    )

            # Shell channel: the authoritative completion signal.
            if reply is None:
                try:
                    while True:
                        msg = self.kc.get_shell_msg(timeout=POLL / 2)
                        if msg.get("parent_header", {}).get("msg_id") == msg_id:
                            reply = msg
                            break
                except queue.Empty:
                    pass

            # IOPub: streams/results/media — parent-filtered.
            try:
                while True:
                    msg = self.kc.get_iopub_msg(timeout=POLL / 2)
                    if msg.get("parent_header", {}).get("msg_id") != msg_id:
                        continue
                    mtype = msg["header"]["msg_type"]
                    content = msg.get("content", {})
                    if mtype == "stream":
                        add_stream(content.get("name", "stdout"), content.get("text", ""))
                    elif mtype == "execute_result":
                        data = content.get("data", {})
                        if isinstance(data.get("text/plain"), str):
                            result_text = data["text/plain"]
                        self._save_media(data, images)
                    elif mtype == "display_data":
                        data = content.get("data", {})
                        if isinstance(data.get("text/plain"), str):
                            add_stream("stdout", data["text/plain"])
                        self._save_media(data, images)
                    elif mtype == "error":
                        err = (
                            content.get("ename", "Error"),
                            content.get("evalue", ""),
                            content.get("traceback") or [],
                        )
                    elif mtype == "status" and content.get("execution_state") == "idle":
                        saw_idle = True
            except queue.Empty:
                pass

            if not self.km.is_alive():
                self.send({"event": "kernel_dead"})
                return self._run_response(
                    rid, "dead", parts, lens, stream_capped,
                    result_text, images, err, time.monotonic() - t0,
                )

            if reply is not None and saw_idle:
                break

        # Map the collected state to a status.
        reply_status = (reply or {}).get("content", {}).get("status", "ok")
        status = "ok"
        if reply_status == "error":
            status = "error"
        elif reply_status == "abort":
            status = "aborted"
        if interrupted and status == "error" and err and err[0] == "KeyboardInterrupt":
            status = "timeout"
        elif rid in self._interrupt_requested and status == "error" and err and err[0] == "KeyboardInterrupt":
            status = "aborted"
        self._interrupt_requested.discard(rid)

        return self._run_response(
            rid, status, parts, lens, stream_capped,
            result_text, images, err, time.monotonic() - t0,
        )

    def _run_response(self, rid, status, parts, lens, stream_capped,
                      result_text, images, err, dur, interrupted=False) -> dict:
        self.current_run_id = None
        resp: dict = {
            "id": rid,
            "ok": status in ("ok", "aborted", "timeout"),
            "status": status,
            "stdout": "".join(parts["stdout"]),
            "stderr": "".join(parts["stderr"]),
            "duration_ms": int(dur * 1000),
        }
        if lens["stdout"] or lens["stderr"] or stream_capped:
            resp["chars"] = {"stdout": lens["stdout"], "stderr": lens["stderr"]}
        if stream_capped:
            resp["stream_capped"] = True
        if result_text is not None:
            resp["result"] = result_text
        if images:
            resp["images"] = images
        if err is not None:
            resp["ename"] = err[0]
            resp["evalue"] = err[1]
            resp["traceback"] = strip_ansi("\n".join(err[2]))
        if interrupted:
            resp["interrupted"] = True
        return resp

    # ── Other ops ──────────────────────────────────────────────────────

    def do_vars(self, rid: str) -> dict:
        if not self.booted:
            return {"id": rid, "ok": False, "status": "dead"}
        r = self.run_code(rid, VARS_CODE, 30.0)
        if r["status"] != "ok":
            return r
        try:
            items = json.loads(r["stdout"].strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"id": rid, "ok": True, "status": "ok",
                    "total": None, "vars": None, "raw": r["stdout"][:2000]}
        return {
            "id": rid, "ok": True, "status": "ok",
            "total": len(items),
            "vars": items[:VARS_CAP],
            "vars_truncated": len(items) > VARS_CAP,
        }

    # ── kernel-state snapshot / restore (phase 1) ────────────────

    def do_snapshot(self, rid: str, req: dict) -> dict:
        if not self.booted:
            return {"id": rid, "ok": False, "status": "dead", "error": "sidecar already dead"}
        d = str(req.get("dir") or (self.outdir / "kernel-state"))
        # Env baseline = this process's environment (inherited from pi); the
        # kernel's diff against it is the "agent-mutated env vars" set that
        # restore re-applies (tool-state syncing).
        code = state_code(SNAPSHOT_CODE, d, req.get("ledgerFile"),
                          epoch=int(req.get("epoch") or 1),
                          env_baseline=dict(os.environ))
        r = self.run_code(rid, code, float(req.get("timeout", 600.0)))
        return {"id": rid, **self._parse_state_result(r)}

    def do_restore(self, rid: str, req: dict) -> dict:
        if not self.booted:
            return {"id": rid, "ok": False, "status": "dead", "error": "sidecar already dead"}
        d = str(req.get("dir") or (self.outdir / "kernel-state"))
        code = state_code(RESTORE_CODE, d, req.get("ledgerFile"))
        r = self.run_code(rid, code, float(req.get("timeout", 300.0)))
        return {"id": rid, **self._parse_state_result(r)}

    @staticmethod
    def _parse_state_result(r: dict) -> dict:
        """Extract the single JSON summary line printed by a state template."""
        stdout = r.get("stdout") or ""
        for line in reversed(stdout.strip().splitlines()):
            t = line.strip()
            if not t.startswith("{"):
                continue
            try:
                return {**json.loads(t), "status": r.get("status", "ok")}
            except ValueError:
                pass  # not JSON — keep scanning (e.g. a repr line above it)
        err = stdout.strip() or (r.get("stderr") or "").strip()
        return {"ok": False, "error": f"no state summary in output: {err[:500]}",
                "status": r.get("status", "unknown")}

    def do_restart(self, rid: str) -> dict:
        log("restarting kernel on request")
        self.final_shutdown()
        self._shutdown_done = False
        self.image_n = 0
        self._interrupt_requested.clear()
        try:
            self.boot()
        except Exception as exc:
            self.send({"event": "boot_error", "error": f"{type(exc).__name__}: {exc}"})
            return {"id": rid, "ok": False, "status": "dead"}
        return {"id": rid, "ok": True, "status": "ok", "restarted": True,
                "kernel_pid": km_kernel_pid(self.km)}

    def do_interrupt(self, rid: str) -> dict:
        # Runs on the reader thread — must act immediately, not queue behind
        # the busy cell.
        if not self.booted or not self.km:
            return {"id": rid, "ok": False, "status": "dead"}
        try:
            # Attribute the interrupt to the cell currently running (if any)
            # so run_code maps the resulting KeyboardInterrupt to "aborted".
            if self.current_run_id:
                self._interrupt_requested.add(self.current_run_id)
            self._interrupt_kernel_process()
            return {"id": rid, "ok": True, "status": "ok"}
        except Exception as exc:
            return {"id": rid, "ok": False, "status": "error", "error": str(exc)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cwd", required=True, help="kernel working directory")
    parser.add_argument("--outdir", required=True, help="directory for rich-media artifacts")
    args = parser.parse_args()

    cwd = os.path.abspath(args.cwd)
    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    os.chdir(cwd)  # kernel subprocess inherits our cwd
    sweep_stale_kernel(outdir)

    sidecar = Sidecar(cwd, outdir)
    atexit.register(sidecar.final_shutdown)
    signal.signal(signal.SIGTERM, lambda _s, _f: sys.exit(0))
    signal.signal(signal.SIGINT, lambda _s, _f: sys.exit(0))

    try:
        sidecar.boot()
    except Exception as exc:
        log(f"boot failed: {type(exc).__name__}: {exc}")
        sidecar.send({"event": "boot_error", "error": f"{type(exc).__name__}: {exc}"})
        return 1
    sidecar.send({"event": "ready", "kernel_pid": km_kernel_pid(sidecar.km)})

    # Reader thread: parses stdin; "interrupt" is handled inline (the main
    # thread never reads stdin while blocked inside run_code). Everything
    # else goes on the work queue. EOF (parent died) becomes a None
    # sentinel — the orphan guard.
    work: queue.Queue = queue.Queue()

    def reader() -> None:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError:
                sidecar.send({"id": None, "ok": False, "status": "error",
                              "error": "malformed json line"})
                continue
            if req.get("op") == "interrupt":
                sidecar.send(sidecar.do_interrupt(req.get("id", "?")))
            else:
                work.put(req)
        work.put(None)

    threading.Thread(target=reader, name="stdin-reader", daemon=True).start()

    try:
        while True:
            req = work.get()
            if req is None or req.get("op") == "shutdown":
                if req is not None:
                    sidecar.send({"id": req.get("id"), "ok": True, "status": "ok"})
                break
            rid = req.get("id", "?")
            op = req.get("op")
            if op == "run":
                resp = sidecar.run_code(rid, str(req.get("code", "")),
                                        float(req.get("timeout", 120.0)))
            elif op == "vars":
                resp = sidecar.do_vars(rid)
            elif op in ("snapshot", "restore"):
                handler = sidecar.do_snapshot if op == "snapshot" else sidecar.do_restore
                resp = handler(rid, req)
            elif op == "restart":
                resp = sidecar.do_restart(rid)
            else:
                resp = {"id": rid, "ok": False, "status": "error",
                        "error": f"unknown op: {op}"}
            sidecar.send(resp)
    finally:
        sidecar.final_shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
