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
 *             (4k+1.5k head/tail caps, full output to a log file), cell
 *             bookkeeping, zombie guards. MECHANISM (process lifecycle,
 *             JSON-lines protocol, op serialization, client-side op budgets)
 *             lives in sidecar-client.ts.
 *   sidecar.py — mechanism: jupyter_client speaks ZMQ/HMQ to the kernel;
 *             exposed as JSON lines over stdio so this file needs zero npm
 *             dependencies (house rule: only node builtins resolve at
 *             runtime).
 *
 * ONE kernel per pi runtime: this module drives getSharedSidecarClient() —
 * the SAME singleton as kernel-context-store.ts and context-budget — so the
 * `python` tool, the `_ctxstore_*` variables and the offload-ledger mirror
 * all live in one kernel process (jiti caches by resolved path). Before the
 * 2026-09-01 unification this file spawned its own sidecar, which silently
 * forked the architecture in two: the model's DataFrames lived in a kernel
 * the budget extension never saw, and kernel-state snapshots (taken on the
 * shared sidecar) could only ever capture underscore-skipped emptiness.
 *
 * Lifecycle: the kernel boots lazily on the first tool call (bound to the
 * session cwd) and cleanup rides on `session_shutdown` (this is the first
 * extension here to use it) plus a process "exit" hook; if pi itself dies
 * without cleanup (even SIGKILL), the sidecar's stdin-EOF orphan guard
 * reaps the kernel.
 *
 * Loaded as a package entry: root package.json pi.extensions →
 * packages/kernel/index.ts.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFile, mkdir } from "node:fs/promises";
import { log } from "@pi-context/core/lib/log.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	clampTimeout,
	fmtBytes,
	getSharedSidecarClient,
	headTail,
	TIMEOUT_DEFAULT,
	TIMEOUT_MAX,
	TIMEOUT_MIN,
	VENV_PY,
	type RunResponse,
	type VarsResponse,
} from "@pi-context/core/kernel/sidecar-client.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/** Per-cell cap for the full-output log (sidecar caps streams at 2 MB). */
const MAX_LOG_CHARS = 512 * 1024;

// ─── The shared kernel client (one sidecar/kernel per pi runtime) ────────────

const client = getSharedSidecarClient();

/** Last seen ExtensionContext — drives the TUI widget and log-path lookup. */
let lastCtx: ExtensionContext | null = null;
/** Cells executed through THIS tool (the shared kernel also runs sync cells). */
let cells = 0;
/** True once the model has run a cell — drives fresh-boot notices. */
let hasRunOnce = false;
/** Set when a replacement boot discards a kernel the model had used. */
let announceFreshBoot = false;

// A replacement boot discards a kernel the model may have used — flag it so
// the next run result tells the model its variables are gone. The listener
// fires on every boot of the shared sidecar (whoever triggered it): if the
// model had run cells, the fresh kernel has lost them regardless.
client.onBoot(() => {
	announceFreshBoot = hasRunOnce;
	updateWidget();
});
client.onExit(() => updateWidget());

function sessionFileOf(ctx: ExtensionContext | null): string | undefined {
	try {
		return ctx?.sessionManager?.getSessionFile();
	} catch {
		return undefined;
	}
}

function outdirFor(ctx: ExtensionContext): string {
	const sessionFile = sessionFileOf(ctx);
	return sessionFile
		? `${sessionFile}.pyout.d`
		: join(tmpdir(), `pi-kernel-${ctx.sessionManager.getSessionId()}`);
}

function logPathFor(ctx: ExtensionContext | null): string | undefined {
	const sessionFile = sessionFileOf(ctx);
	return sessionFile ? `${sessionFile}.pyout.log` : undefined;
}

async function ensure(ctx: ExtensionContext): Promise<void> {
	lastCtx = ctx;
	await client.ensure({
		workdir: ctx.sessionManager.getCwd() || ctx.cwd,
		outdir: outdirFor(ctx),
		notify: (m) => {
			try {
				ctx.ui.notify(m, "info");
			} catch {
				/* daemon mode has no dialogs */
			}
		},
	});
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

// ─── Token discipline ────────────────────────────────────────────────────────

async function appendCellLog(header: string, body: string): Promise<void> {
	const logPath = logPathFor(lastCtx);
	if (!logPath) return;
	try {
		await mkdir(dirname(logPath), { recursive: true });
		const capped =
			body.length > MAX_LOG_CHARS ? `${body.slice(0, MAX_LOG_CHARS)}\n…[log capped]` : body;
		await appendFile(logPath, `\n=== ${header} ===\n${capped}\n`, "utf8");
	} catch (err) {
		log.error("[kernel] pyout.log append failed:", err instanceof Error ? err.message : err);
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
	if (!client.isAlive()) {
		return "Kernel: not running. It boots automatically on the first `run` (state persists across calls).";
	}
	const lines = [
		`Kernel: alive · pid ${client.kernelPid ?? "?"} · ${cells} cell(s) executed`,
		`workdir: ${client.workdir ?? "?"}`,
		`artifacts dir: ${client.outdir ?? "?"}`,
	];
	const log = logPathFor(lastCtx);
	if (log) lines.push(`full-output log: ${log}`);
	lines.push(`venv: ${VENV_PY}`);
	return lines.join("\n");
}

// ─── UI sugar (TUI only; no-ops elsewhere — daemon tolerance) ────────────────

function updateWidget(): void {
	const ctx = lastCtx;
	if (!ctx) return;
	// ctx goes stale after session replacement/reload — touching it throws
	// instead of answering the question.
	let mode: string | undefined;
	try {
		mode = ctx.mode;
	} catch {
		lastCtx = null;
		return;
	}
	if (mode !== "tui") return;
	try {
		if (!client.isAlive()) {
			ctx.ui.setWidget("kernel", undefined, { placement: "belowEditor" });
			return;
		}
		ctx.ui.setWidget("kernel", [ctx.ui.theme.fg("accent", `● py ${cells}`)], {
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

	await ensure(ctx);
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
	// client.interrupt() bypasses the op queue on purpose (must act mid-run).
	const onAbort = () => {
		void client.interrupt();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	let resp: RunResponse;
	try {
		resp = await client.run(code, timeout, onStream);
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}

	cells++;
	hasRunOnce = true;
	updateWidget();

	await appendCellLog(
		`${new Date().toISOString()} cell ${cells} → ${resp.status}`,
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
	await ensure(ctx);
	const resp = await client.vars();
	details.status = resp.status;
	if (!resp.ok) return errResult(`Error: vars failed (${resp.status}).`, details, `vars: ${resp.status}`);
	const capped = headTail(formatVars(resp));
	details.truncated = capped.truncated;
	return { content: [{ type: "text", text: capped.text }], details };
}

async function doReset(ctx: ExtensionContext, details: KernelDetails): Promise<ToolResult> {
	await ensure(ctx);
	const resp = await client.restart();
	cells = 0;
	hasRunOnce = false; // doReset's own response already announces the wipe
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
	if (!client.isAlive()) {
		return { content: [{ type: "text", text: "No kernel is running." }], details };
	}
	const resp = await client.interrupt();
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
				client.markDead();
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
					await ensure(ctx);
					const resp = await client.vars();
					ctx.ui.notify(headTail(formatVars(resp)).text, "info");
				} else if (sub === "reset") {
					await ensure(ctx);
					const resp = await client.restart();
					cells = 0;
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
	// Killing the SHARED client is correct: its kernel backs the python
	// tool, the context store and the budget ledger mirror alike.
	pi.on("session_shutdown", async (_event, ctx) => {
		await client.kill();
		updateWidget();
	});

	pi.on("session_start", async (_event, ctx) => {
		// Defensive: never inherit a sidecar from a replaced session in the
		// same instance. Rebind lastCtx to the fresh ctx the runtime passes
		// in — the captured one is stale after replacement.
		lastCtx = ctx;
		await client.kill();
		updateWidget();
	});

	// Belt-and-braces for graceful exits session_shutdown might miss.
	// (SIGKILL-of-pi needs no hook: the sidecar reaps the kernel on stdin EOF.)
	process.on("exit", () => client.endStdinAndTerm());
}
