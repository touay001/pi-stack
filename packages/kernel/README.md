# kernel/ — Persistent IPython Tool

Implements ARCDOC-2026-PI-IPYKERNEL ("Persistent IPython Kernel Extension"):
the **state layer** of the dual-layer memory architecture. The LLM context
window stays linguistic; variables, dataframes, models and loaded data live
in an out-of-band IPython kernel and are referenced by name. Only metadata
(shapes, heads, summaries) crosses the token boundary — the companion
progress-buffer.ts owns the linguistic layer.

## Files

| File | Role |
|---|---|
| `index.ts` | pi extension (policy): `python` tool, token discipline, lifecycle |
| `sidecar.py` | jupyter_client helper (mechanism): JSON lines over stdio |
| `requirements.txt` | `jupyter_client`, `ipykernel` |
| `venv/` | auto-created on first use (uv, falls back to `python3 -m venv`) |

Discovered via subdir `index.ts` rule; `venv/` is never scanned by the loader.

## Tool: `python`

| Action | Effect |
|---|---|
| `run(code, timeout?)` | Execute code; **state persists between calls**. Timeout 1–600 s (default 120); on timeout the cell is interrupted and state survives |
| `vars` | Kernel namespace as metadata: name, type, size, shape (biggest first) |
| `status` | Alive/pid/cells, workdir, artifact dir, log path |
| `interrupt` | Stop the running cell (user abort wires here automatically) |
| `reset` | Fresh kernel — wipes ALL variables (the zombie-dataframe escape hatch) |

Command: `/python` (status), `/python vars`, `/python reset`. A `● py N`
widget shows cell count while the kernel is alive (TUI only).

## Token discipline (small-context stack)

- Tool-result text capped at **4000 head + 1500 tail chars**; full output
  appended to `<sessionFile>.pyout.log` per cell (capped at 512 KB).
- Rich media (png/jpg/svg/pdf) → files in `<sessionFile>.pyout.d/`; only
  paths are returned.
- Preamble sets pandas display options so bare `df` reprs stay small.
- Sidecar caps stream accumulation at 2 MB per channel (infinite-print guard).

## Lifecycle & guardrails

- **Lazy boot** on first tool call, bound to the session cwd; per-session
  (per extension runtime). Boot ≈ 2–4 s.
- **Cleanup**: `session_shutdown` (quit/reload/session replacement, awaited
  by pi) + a process `exit` hook. If pi dies without cleanup — even SIGKILL —
  the sidecar reaps the kernel on stdin EOF, and a stale `kernel.pid` sweep
  covers a SIGKILLed sidecar itself.
- **Interrupts** bypass the op queue via a sidecar reader thread and signal
  the kernel's process group directly (jupyter_client's `run_sync(async)`
  wrapper leaves coroutines unawaited when called off the main thread —
  observed on jupyter_client 8.9 / CPython 3.14t).
- Uninterruptible cells (timeout + interrupt grace both exceeded) report
  `uninterruptible`; the tool text directs the model to `reset`.
- A dead kernel re-boots on the next `run`, prefixed with a
  "previous variables are gone" notice.

## First use

The venv bootstraps itself on the first `run` (uv preferred; retries with a
managed Python 3.12 if wheels are missing on the system interpreter; falls
back to `python3 -m venv` + pip). One-time, ~1 min. If two sessions race the
very first bootstrap simultaneously, rerun the tool after one finishes.

## Testing

- Sidecar protocol: pipe JSON lines — see `../tmp/` harnesses
  (`sidecar-protocol-test.py`, `sidecar-orphan-test.py` patterns).
- Extension matrix: `node ../tmp/kernel-harness.mjs` (mock pi/ctx; covers
  boot, persistence, error/abort/timeout, truncation + log, media, reset,
  session_shutdown, fresh-boot notice).
