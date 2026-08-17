/**
 * Persistent IPython kernel — the state layer of the dual-layer memory
 * architecture (ARCDOC-2026-PI-IPYKERNEL), companion to progress-buffer.ts.
 *
 * The LLM context window stays linguistic: variables, dataframes, models
 * and loaded data live in an out-of-band IPython kernel process and are
 * referenced by name, never dumped into the token stream. Only metadata
 * (shapes, heads, summaries) crosses the boundary.
 *
 * Shape (see sidecar.py for the other half):
 *
 *   index.ts  (this file) — policy: tool surface, token discipline
 *             (4k+1.5k head/tail caps, full output to a log file), lazy
 *             per-session lifecycle, venv bootstrap, zombie guards.
 *   sidecar.py — mechanism: jupyter_client speaks ZMQ/HMQ to the kernel;
 *             exposed as JSON lines over stdio so this file needs zero npm
 *             dependencies (house rule: only node builtins resolve at
 *             runtime from ~/.pi/agent/extensions/).
 *
 * Lifecycle: the kernel boots lazily on the first tool call and is bound to
 * the session cwd. Cleanup rides on `session_shutdown` (this is the first
 * extension here to use it) plus a process "exit" hook; if pi itself dies
 * without cleanup (even SIGKILL), the sidecar's stdin-EOF orphan guard
 * reaps the kernel.
 *
 * Loaded from ~/.pi/agent/extensions/kernel/ (subdir index.ts discovery).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// ─── Constants ───────────────────────────────────────────────────────────────

const TIMEOUT_DEFAULT = 120;
const TIMEOUT_MIN = 1;
const TIMEOUT_MAX = 600;
/** Tool-result text budget (chars) — this lands in a 32k-token context. */
const OUT_HEAD = 4000;
const OUT_TAIL = 1500;
const READY_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 3_000;
const BOOTSTRAP_TIMEOUT_MS = 300_000;
/** Per-cell cap for the full-output log (sidecar caps streams at 2 MB). */
const MAX_LOG_CHARS = 512 * 1024;

const HERE = (() => {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		// jiti fallback if import.meta.url is unavailable
		return join(homedir(), ".pi", "agent", "extensions", "kernel");
	}
})();
const VENV_DIR = join(HERE, "venv");
const VENV_PY = join(VENV_DIR, "bin", "python");
const SIDECAR = join(HERE, "sidecar.py");
const REQS = join(HERE, "requirements.txt");

// ─── Sidecar protocol types ──────────────────────────────────────────────────

interface RunResponse {
	id: string;
	ok: boolean;
	status: "ok" | "error" | "timeout" | "aborted" | "uninterruptible" | "dead";
	stdout: string;
	stderr: string;
	result?: string;
	ename?: string;
	evalue?: string;
	traceback?: string;
	images?: string[];
	stream_capped?: boolean;
	duration_ms?: number;
	interrupted?: boolean;
}

interface VarsEntry {
	name: string;
	type: string;
	bytes?: number;
	shape?: Array<number | string>;
}

interface VarsResponse {
	id: string;
	ok: boolean;
	status: string;
	total?: number | null;
	vars?: VarsEntry[] | null;
	vars_truncated?: boolean;
	raw?: string;
}

interface KernelDetails {
	action: string;
	status?: string;
	durationMs?: number;
	truncated?: boolean;
	stdoutChars?: number;
	resultChars?: number;
	images?: string[];
	error?: string;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: KernelDetails };

// ─── Module state (one sidecar per extension runtime = per session) ─────────

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	onUpdate?: (text: string) => void;
}

interface SidecarState {
	proc: ChildProcess;
	pending: Map<string, Pending>;
	seq: number;
	workdir: string;
	outdir: string;
	logPath: string | undefined;
	kernelPid: number | null;
	dead: boolean;
	cells: number;
	readyResolve?: () => void;
	readyReject?: (e: Error) => void;
}

let sc: SidecarState | null = null;
let bootPromise: Promise<SidecarState> | null = null;
/** Serializes run/vars/reset ops; interrupt bypasses (must act mid-run). */
let opQueue: Promise<unknown> = Promise.resolve();
let lastCtx: ExtensionContext | null = null;
/** True once any cell has run in this runtime — drives fresh-boot notices. */
let hasRunOnce = false;
/** Set when a replacement boot discards a kernel the model had used. */
let announceFreshBoot = false;

function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const run = opQueue.then(fn, fn);
	opQueue = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

function clampTimeout(raw: unknown): number {
	const n = Math.floor(typeof raw === "number" && Number.isFinite(raw) ? raw : TIMEOUT_DEFAULT);
	return Math.min(Math.max(n, TIMEOUT_MIN), TIMEOUT_MAX);
}

function fmtBytes(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "?";
	if (n < 1024) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let v = n;
	let i = -1;
	do {
		v /= 1024;
		i++;
	} while (v >= 1024 && i < units.length - 1);
	return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

// ─── Venv bootstrap (first use only) ─────────────────────────────────────────

function runCmd(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
	return new Promise((resolve) => {
		let stderr = "";
		let settled = false;
		const done = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code, stderr });
		};
		let proc: ChildProcess;
		try {
			proc = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
		} catch (err) {
			resolve({ code: -1, stderr: String(err) });
			return;
		}
		const timer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				/* already gone */
			}
			done(-1);
		}, timeoutMs);
		proc.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
			if (stderr.length > 8000) stderr = stderr.slice(-8000);
		});
		proc.on("error", (err) => {
			stderr += err.message;
			done(-1);
		});
		proc.on("close", (code) => done(code ?? -1));
	});
}

/**
 * uv with the system interpreter first; if wheels are missing there
 * (e.g. pyzmq on a very fresh CPython), uv with a managed 3.12; finally
 * plain python3 -m venv. Each failed attempt is wiped before the next.
 */
async function bootstrapVenv(ctx: ExtensionContext): Promise<void> {
	if (existsSync(VENV_PY)) return;
	const notify = (m: string) => {
		try {
			ctx.ui.notify(m, "info");
		} catch {
			/* daemon mode has no dialogs */
		}
	};
	console.error("[kernel] first use: bootstrapping venv at", VENV_DIR);
	notify("[python tool] First use: creating the kernel venv (~1 min, one-time).");

	const tries: Array<[string, string[], boolean]> = [
		["uv", ["venv", VENV_DIR], true],
		["uv", ["venv", "--python", "3.12", VENV_DIR], true],
		["python3", ["-m", "venv", VENV_DIR], false],
	];
	let lastErr = "no attempt ran";
	for (const [cmd, base, isUv] of tries) {
		const created = await runCmd(cmd, base, 120_000);
		if (created.code !== 0) {
			lastErr = `${cmd} ${base.join(" ")}: ${created.stderr.slice(-400)}`;
			await rm(VENV_DIR, { recursive: true, force: true });
			continue;
		}
		const installed = isUv
			? await runCmd("uv", ["pip", "install", "--python", VENV_PY, "-r", REQS], BOOTSTRAP_TIMEOUT_MS)
			: await runCmd(VENV_PY, ["-m", "pip", "install", "-r", REQS], BOOTSTRAP_TIMEOUT_MS);
		if (installed.code === 0 && existsSync(VENV_PY)) {
			notify("[python tool] Kernel venv ready.");
			return;
		}
		lastErr = `install (${cmd}): ${installed.stderr.slice(-600)}`;
		await rm(VENV_DIR, { recursive: true, force: true });
	}
	throw new Error(`venv bootstrap failed — last error: ${lastErr}`);
}

// ─── Sidecar lifecycle ───────────────────────────────────────────────────────

async function killSidecar(): Promise<void> {
	const cur = sc;
	sc = null;
	if (!cur) return;
	const err = new Error("kernel sidecar stopped");
	for (const [, p] of cur.pending) p.reject(err);
	cur.pending.clear();
	cur.readyReject?.(err);
	if (cur.proc.exitCode !== null) {
		updateWidget();
		return;
	}
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			try {
				cur.proc.kill("SIGKILL");
			} catch {
				/* already gone */
			}
			resolve();
		}, KILL_GRACE_MS);
		cur.proc.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		try {
			cur.proc.stdin?.end();
			cur.proc.kill("SIGTERM");
		} catch {
			/* already gone — timer still resolves us */
		}
	});
	updateWidget();
}

async function bootSidecar(ctx: ExtensionContext): Promise<SidecarState> {
	// If this runtime already ran cells, its next kernel is a replacement —
	// the model must be told the variables it remembers are gone.
	announceFreshBoot = hasRunOnce;
	await killSidecar();
	await bootstrapVenv(ctx);

	const workdir = ctx.sessionManager.getCwd() || ctx.cwd;
	const sessionFile = ctx.sessionManager.getSessionFile();
	const outdir = sessionFile
		? `${sessionFile}.pyout.d`
		: join(tmpdir(), `pi-kernel-${ctx.sessionManager.getSessionId()}`);
	const logPath = sessionFile ? `${sessionFile}.pyout.log` : undefined;
	await mkdir(outdir, { recursive: true });

	const state: SidecarState = {
		proc: spawn(VENV_PY, [SIDECAR, "--cwd", workdir, "--outdir", outdir], {
			cwd: HERE,
			stdio: ["pipe", "pipe", "pipe"],
		}),
		pending: new Map(),
		seq: 0,
		workdir,
		outdir,
		logPath,
		kernelPid: null,
		dead: false,
		cells: 0,
	};
	sc = state;

	const ready = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`kernel sidecar not ready after ${READY_TIMEOUT_MS / 1000}s`)),
			READY_TIMEOUT_MS,
		);
		state.readyResolve = () => {
			clearTimeout(timer);
			resolve();
		};
		state.readyReject = (err) => {
			clearTimeout(timer);
			reject(err);
		};
	});

	const rl = createInterface({ input: state.proc.stdout! });
	rl.on("line", (line) => {
		if (!line.trim()) return;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			console.error("[kernel] unparseable sidecar line:", line.slice(0, 200));
			return;
		}
		if (obj.event === "ready") {
			state.kernelPid = (obj.kernel_pid as number | null) ?? null;
			state.readyResolve?.();
			return;
		}
		if (obj.event === "boot_error") {
			state.readyReject?.(new Error(String(obj.error ?? "boot_error")));
			return;
		}
		if (obj.event === "kernel_dead") {
			state.dead = true;
			updateWidget();
			return;
		}
		const id = obj.id as string | undefined;
		if (id && obj.event === "stream") {
			state.pending.get(id)?.onUpdate?.(String(obj.text ?? ""));
			return;
		}
		if (id) {
			const p = state.pending.get(id);
			if (p) {
				state.pending.delete(id);
				p.resolve(obj);
			}
			return;
		}
	});

	state.proc.stderr?.on("data", (d: Buffer) => {
		for (const l of d.toString().split("\n")) {
			if (l.trim()) console.error("[kernel]", l);
		}
	});

	state.proc.on("exit", (code) => {
		state.dead = true;
		const err = new Error(`kernel sidecar exited (code ${code})`);
		for (const [, p] of state.pending) p.reject(err);
		state.pending.clear();
		state.readyReject?.(err);
		updateWidget();
	});

	await ready;
	updateWidget();
	return state;
}

async function ensureSidecar(ctx: ExtensionContext): Promise<SidecarState> {
	lastCtx = ctx;
	if (sc && !sc.dead && sc.proc.exitCode === null) return sc;
	if (!bootPromise) {
		bootPromise = bootSidecar(ctx).finally(() => {
			bootPromise = null;
		});
	}
	return bootPromise;
}

function request<T>(state: SidecarState, op: string, extra: Record<string, unknown> = {}, onUpdate?: (text: string) => void): Promise<T> {
	const id = `op${++state.seq}`;
	return new Promise<T>((resolve, reject) => {
		if (state.dead || state.proc.exitCode !== null || !state.proc.stdin?.writable) {
			reject(new Error("kernel sidecar is not running"));
			return;
		}
		state.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onUpdate });
		const line = JSON.stringify({ id, op, ...extra });
		state.proc.stdin!.write(`${line}\n`, (err) => {
			if (err) {
				state.pending.delete(id);
				reject(new Error(`failed writing to sidecar: ${err.message}`));
			}
		});
	});
}

// ─── Token discipline ────────────────────────────────────────────────────────

function headTail(text: string): { text: string; truncated: boolean } {
	if (text.length <= OUT_HEAD + OUT_TAIL) return { text, truncated: false };
	const omitted = text.length - OUT_HEAD - OUT_TAIL;
	return {
		text:
			`${text.slice(0, OUT_HEAD)}\n\n… [${omitted} chars omitted — ` +
			`full output in the .pyout.log file (see python action "status")] …\n\n${text.slice(-OUT_TAIL)}`,
		truncated: true,
	};
}

async function appendCellLog(state: SidecarState, header: string, body: string): Promise<void> {
	if (!state.logPath) return;
	try {
		await mkdir(dirname(state.logPath), { recursive: true });
		const capped =
			body.length > MAX_LOG_CHARS ? `${body.slice(0, MAX_LOG_CHARS)}\n…[log capped]` : body;
		await appendFile(state.logPath, `\n=== ${header} ===\n${capped}\n`, "utf8");
	} catch (err) {
		console.error("[kernel] pyout.log append failed:", err instanceof Error ? err.message : err);
	}
}

// ─── Formatting ──────────────────────────────────────────────────────────────

function formatRun(resp: RunResponse): string {
	const parts: string[] = [];
	switch (resp.status) {
		case "timeout":
			parts.push(
				"⏱ Execution exceeded the timeout and was interrupted. Kernel state is preserved — " +
					"variables still exist. If this legitimately needs longer, retry with a larger `timeout` (max 600).",
			);
			break;
		case "uninterruptible":
			parts.push(
				'⚠ The cell could not be interrupted and the kernel may still be busy. Use python action "reset" to force a fresh kernel (all variables lost).',
			);
			break;
		case "dead":
			parts.push(
				"⚠ The kernel died mid-execution. A fresh kernel starts automatically on the next run — all variables are lost.",
			);
			break;
		case "aborted":
			parts.push("Interrupted by request (kernel state preserved).");
			break;
	}
	if (resp.stdout.trim()) parts.push(`stdout:\n${resp.stdout.trimEnd()}`);
	if (resp.stderr.trim()) parts.push(`stderr:\n${resp.stderr.trimEnd()}`);
	if (resp.result !== undefined && resp.result.trim()) parts.push(`Out: ${resp.result.trimEnd()}`);
	if (resp.status === "error") {
		const tb =
			resp.traceback?.trim() ||
			[resp.ename, resp.evalue].filter(Boolean).join(": ") ||
			"unknown error";
		parts.push(`Traceback:\n${tb}`);
	}
	if (resp.images?.length) parts.push(`artifacts written: ${resp.images.join(", ")}`);
	if (resp.stream_capped) parts.push("(stream hit the 2 MB sidecar cap; see the log file)");
	parts.push(`[${((resp.duration_ms ?? 0) / 1000).toFixed(1)}s · ${resp.status}]`);
	return parts.join("\n\n");
}

function formatVars(resp: VarsResponse): string {
	if (!resp.vars) return resp.raw ?? "Kernel namespace is empty.";
	const total = resp.total ?? resp.vars.length;
	const totalBytes = resp.vars.reduce((acc, v) => acc + (v.bytes ?? 0), 0);
	const lines = resp.vars.map((v) => {
		const shape = v.shape ? ` [${v.shape.join("×")}]` : "";
		const size = v.bytes ? ` (${fmtBytes(v.bytes)})` : "";
		return `${v.name}: ${v.type}${shape}${size}`;
	});
	const more = total > resp.vars.length ? `\n… ${total - resp.vars.length} more` : "";
	return `Kernel namespace — ${total} vars, ~${fmtBytes(totalBytes)}:\n${lines.join("\n")}${more}`;
}

function statusText(): string {
	if (!sc || sc.dead || sc.proc.exitCode !== null) {
		return "Kernel: not running. It boots automatically on the first `run` (state persists across calls).";
	}
	const lines = [
		`Kernel: alive · pid ${sc.kernelPid ?? "?"} · ${sc.cells} cell(s) executed`,
		`workdir: ${sc.workdir}`,
		`artifacts dir: ${sc.outdir}`,
	];
	if (sc.logPath) lines.push(`full-output log: ${sc.logPath}`);
	lines.push(`venv: ${VENV_PY}`);
	return lines.join("\n");
}

// ─── UI sugar (TUI only; no-ops elsewhere — daemon tolerance) ────────────────

function updateWidget(): void {
	const ctx = lastCtx;
	if (!ctx || ctx.mode !== "tui") return;
	try {
		if (!sc || sc.dead || sc.proc.exitCode !== null) {
			ctx.ui.setWidget("kernel", undefined, { placement: "belowEditor" });
			return;
		}
		ctx.ui.setWidget("kernel", [ctx.ui.theme.fg("accent", `● py ${sc.cells}`)], {
			placement: "belowEditor",
		});
	} catch {
		/* setWidget/theme can be absent in daemon mode */
	}
}

// ─── Action implementations (shared by tool and /python command) ────────────

function errResult(text: string, details: KernelDetails, error?: string): ToolResult {
	details.error = error ?? text.replace(/^Error:\s*/, "");
	return { content: [{ type: "text", text }], details };
}

async function doRun(
	params: { code?: string; timeout?: number },
	signal: AbortSignal | undefined,
	onUpdate: ((partial: ToolResult) => void) | undefined,
	ctx: ExtensionContext,
	details: KernelDetails,
): Promise<ToolResult> {
	const code = params.code?.trim();
	if (!code) return errResult("Error: `code` is required for action run.", details, "code required");
	const timeout = clampTimeout(params.timeout);

	const state = await serialize(() => ensureSidecar(ctx));
	const fresh = announceFreshBoot;
	announceFreshBoot = false;

	// Live output preview — throttled, tail-only.
	let streamBuf = "";
	let lastEmit = 0;
	const onStream = (text: string) => {
		if (!onUpdate) return;
		streamBuf = (streamBuf + text).slice(-600);
		const now = Date.now();
		if (now - lastEmit > 500) {
			lastEmit = now;
			onUpdate({ content: [{ type: "text", text: `…${streamBuf}` }], details: { action: "run", status: "streaming" } });
		}
	};

	// Abort (user cancel) → interrupt the cell, not the kernel: state survives.
	const onAbort = () => {
		void request(state, "interrupt").catch(() => undefined);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	let resp: RunResponse;
	try {
		resp = await serialize(() => request<RunResponse>(state, "run", { code, timeout }, onStream));
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}

	state.cells++;
	hasRunOnce = true;
	if (resp.status === "dead") state.dead = true;
	updateWidget();

	await appendCellLog(
		state,
		`${new Date().toISOString()} cell ${state.cells} → ${resp.status}`,
		[
			`code:\n${code}`,
			resp.stdout ? `stdout:\n${resp.stdout}` : "",
			resp.stderr ? `stderr:\n${resp.stderr}` : "",
			resp.result !== undefined ? `result: ${resp.result}` : "",
			resp.traceback ? `traceback:\n${resp.traceback}` : "",
		]
			.filter(Boolean)
			.join("\n"),
	);

	const capped = headTail(formatRun(resp));
	const text = fresh
		? `ℹ Kernel was started fresh — previous variables (if any) are gone.\n\n${capped.text}`
		: capped.text;

	details.status = resp.status;
	details.durationMs = resp.duration_ms;
	details.truncated = capped.truncated;
	details.stdoutChars = resp.stdout.length;
	details.resultChars = resp.result?.length;
	details.images = resp.images;
	return { content: [{ type: "text", text }], details };
}

async function doVars(ctx: ExtensionContext, details: KernelDetails): Promise<ToolResult> {
	const state = await serialize(() => ensureSidecar(ctx));
	const resp = await serialize(() => request<VarsResponse>(state, "vars"));
	details.status = resp.status;
	if (!resp.ok) return errResult(`Error: vars failed (${resp.status}).`, details, `vars: ${resp.status}`);
	const capped = headTail(formatVars(resp));
	details.truncated = capped.truncated;
	return { content: [{ type: "text", text: capped.text }], details };
}

async function doReset(ctx: ExtensionContext, details: KernelDetails): Promise<ToolResult> {
	const state = await serialize(() => ensureSidecar(ctx));
	const resp = await serialize(() =>
		request<{ ok: boolean; status: string; error?: string; kernel_pid?: number | null }>(state, "restart"),
	);
	state.cells = 0;
	hasRunOnce = false; // doReset's own response already announces the wipe
	if (typeof resp.kernel_pid === "number") state.kernelPid = resp.kernel_pid;
	state.dead = !resp.ok;
	updateWidget();
	if (!resp.ok) {
		return errResult(
			"Error: kernel restart failed. The next run attempts a fresh boot.",
			details,
			`restart: ${resp.status}`,
		);
	}
	details.status = "ok";
	return { content: [{ type: "text", text: "Kernel restarted — namespace cleared, fresh interpreter." }], details };
}

async function doInterrupt(details: KernelDetails): Promise<ToolResult> {
	if (!sc || sc.dead || sc.proc.exitCode !== null) {
		return { content: [{ type: "text", text: "No kernel is running." }], details };
	}
	// Bypasses the op queue on purpose: must act while a run is in flight.
	const resp = await request<{ ok: boolean; error?: string }>(sc, "interrupt").catch((err: Error) => ({
		ok: false,
		error: err.message,
	}));
	if (!resp.ok) return errResult(`Error: interrupt failed (${resp.error}).`, details, resp.error);
	details.status = "ok";
	return { content: [{ type: "text", text: "Interrupt signal sent — the running cell stops; kernel state is preserved." }], details };
}

// ─── Extension factory ───────────────────────────────────────────────────────

const PythonParams = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: ["run", "vars", "status", "interrupt", "reset"],
			description:
				"run(code, timeout?) → execute code in the persistent kernel (variables survive between calls); " +
				"vars() → list kernel variables (name/type/size/shape); status() → kernel info; " +
				"interrupt() → stop the running cell; reset() → fresh kernel (wipes ALL variables)",
		},
		code: { type: "string", description: "Python source to execute (for run)" },
		timeout: {
			type: "number",
			description: `Run timeout in seconds, ${TIMEOUT_MIN}-${TIMEOUT_MAX} (default ${TIMEOUT_DEFAULT}); on timeout the cell is interrupted and kernel state survives`,
		},
	},
	required: ["action"],
} as const;

export default function pythonKernel(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "python",
		label: "Python",
		description:
			"Persistent IPython kernel: variables, imports and loaded data survive between calls. " +
			"Keep large data in kernel variables and reference it by name; only summaries (shape, head, dtypes) " +
			"should be returned to the conversation — output is capped. Prefer this over bash for Python work.",
		promptSnippet:
			"python — persistent IPython kernel (run/vars/status/interrupt/reset): variables and loaded data survive between calls",
		promptGuidelines: [
			"Prefer the python tool over bash for Python work: its kernel keeps variables, imports and loaded data alive between calls.",
			"Keep large data in kernel variables and return only summaries (shape, head, dtypes); never print whole datasets — output is truncated.",
			'On timeout a cell is interrupted automatically and kernel state survives; use action "reset" only to deliberately wipe all variables.',
		],
		parameters: PythonParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<ToolResult> {
			const details: KernelDetails = { action: params.action };
			try {
				switch (params.action) {
					case "run":
						return await doRun(params, signal, onUpdate, ctx, details);
					case "vars":
						return await doVars(ctx, details);
					case "reset":
						return await doReset(ctx, details);
					case "interrupt":
						return await doInterrupt(details);
					case "status":
						return { content: [{ type: "text", text: statusText() }], details };
					default:
						return errResult(`Error: unknown action: ${params.action}`, details, `unknown action`);
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				// Sidecar/kernel death is recoverable: the next run re-boots.
				if (sc) sc.dead = true;
				return errResult(
					`Error: ${msg}\nThe kernel is marked down; the next run boots a fresh one (variables lost). ` +
						`Check /python for status if this repeats.`,
					details,
					msg,
				);
			}
		},
	});

	pi.registerCommand("python", {
		description: "Kernel extension: status (default) | vars | reset",
		handler: async (args: string, ctx: ExtensionContext) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("Agent is busy — try again when idle.", "warning");
				return;
			}
			const sub = args.trim().split(/\s+/)[0] ?? "";
			try {
				if (sub === "vars") {
					const state = await serialize(() => ensureSidecar(ctx));
					const resp = await serialize(() => request<VarsResponse>(state, "vars"));
					ctx.ui.notify(headTail(formatVars(resp)).text, "info");
				} else if (sub === "reset") {
					const state = await ensureSidecar(ctx);
					const resp = await serialize(() => request<{ ok: boolean }>(state, "restart"));
					state.cells = 0;
					ctx.ui.notify(resp.ok ? "Kernel restarted — namespace cleared." : "Kernel restart failed; next run re-boots.", resp.ok ? "info" : "error");
				} else {
					ctx.ui.notify(statusText(), "info");
				}
			} catch (err) {
				ctx.ui.notify(`python: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	// ── Lifecycle ───────────────────────────────────────────────────────

	// First extension in this directory to use session_shutdown: fires on
	// quit, /reload, and every session replacement, and is AWAITED before
	// the runtime is torn down — the clean kill point for the sidecar.
	pi.on("session_shutdown", async () => {
		await killSidecar();
	});

	pi.on("session_start", async () => {
		// Defensive: state is per-runtime, but never inherit a sidecar from
		// a replaced session in the same instance.
		await killSidecar();
	});

	// Belt-and-braces for graceful exits session_shutdown might miss.
	// (SIGKILL-of-pi needs no hook: the sidecar reaps the kernel on stdin EOF.)
	process.on("exit", () => {
		if (sc) {
			try {
				sc.proc.stdin?.end();
			} catch {
				/* already gone */
			}
			try {
				sc.proc.kill("SIGTERM");
			} catch {
				/* already gone */
			}
		}
	});
}
