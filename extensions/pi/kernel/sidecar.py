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
      itself SIGKILLed is swept (orphan detection via /proc/<pid> ppid==1).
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


def log(msg: str) -> None:
    print(f"[sidecar] {msg}", file=sys.stderr, flush=True)


def strip_ansi(text: str) -> str:
    return CSI_RE.sub("", text)


def km_kernel_pid(km: KernelManager | None) -> int | None:
    """Kernel process pid via the local provisioner (jupyter_client 8/9 compatible)."""
    proc = getattr(getattr(km, "provisioner", None), "process", None)
    return getattr(proc, "pid", None) or None


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def pid_ppid(pid: int) -> int | None:
    """Parent pid via /proc — field 4 of stat, parsed after the comm field
    (comm may contain spaces/parens, so split after the last ')')."""
    try:
        data = Path(f"/proc/{pid}/stat").read_text()
        return int(data[data.rindex(")") + 1:].split()[1])
    except (OSError, ValueError, IndexError):
        return None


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
        if ppid is None or ppid == 1:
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
