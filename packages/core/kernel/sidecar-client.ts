/**
 * Persistent IPython kernel — shared sidecar client.
 *
 * Extracted from kernel/index.ts so multiple extensions can drive ONE kernel
 * process (house rule: one sidecar per runtime). The split:
 *
 *   sidecar-client.ts (this file) — MECHANISM: venv bootstrap, sidecar
 *             lifecycle, JSON-lines protocol, op serialization, output
 *             discipline constants (head/tail caps).
 *   kernel/index.ts — POLICY for the `python` tool: formatting, widget,
 *             per-cell logging, tool/command registration.
 *   kernel-context-store.ts — POLICY for the budget hybrid offload
 *             (ARCHITECTURE.md "Kernel-Persistent Hybrid Offload"): named
 *             `_ctxstore_*` variables preloaded during low-pressure windows.
 *
 * All policy modules (kernel/index.ts, kernel-context-store.ts,
 * context-budget) import getSharedSidecarClient(); jiti caches by resolved
 * path, so they receive the SAME singleton and therefore drive ONE kernel
 * process. Boot listeners let each react to fresh boots (kernel/index.ts
 * announces variable loss to the model; the store re-caches its objects).
 *
 * Orphan guard unchanged: if pi dies without cleanup (even SIGKILL), the
 * sidecar reaps its own kernel on stdin EOF.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rm, rename, cp } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { log } from "../lib/log.js";

// ─── Constants (shared policy) ───────────────────────────────────────────────

export const TIMEOUT_DEFAULT = 120;
export const TIMEOUT_MIN = 1;
export const TIMEOUT_MAX = 600;
/** Tool-result text budget (chars) — this lands in a 32k-token context. */
export const OUT_HEAD = 4000;
export const OUT_TAIL = 1500;
const READY_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 3_000;
const BOOTSTRAP_TIMEOUT_MS = 300_000;

const HERE = (() => {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		// jiti fallback if import.meta.url is unavailable
		return join(homedir(), ".pi", "agent", "extensions", "kernel");
	}
})();
/**
 * Resolve the kernel venv dir per XDG default (~/.local/state) or
 * $XDG_STATE_HOME when set — OUTSIDE the package so pi's update path (which
 * runs `git clean -fdx` on installed packages) can't wipe it. Mirrors
 * resolveOffloadDir() in layer-kernel-offload.ts. A legacy venv previously
 * built inside the package (join(HERE, "venv")) is moved into place once by
 * migrateLegacyVenv(). Exported so tests/tools can locate it.
 */
export function resolveVenvDir(): string {
	const base = process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim() !== ""
		? process.env.XDG_STATE_HOME
		: join(homedir(), ".local", "state");
	return join(base, "pi_stack", "venv");
}

/**
 * Interpreter inside a venv dir — bin/python on POSIX, Scripts/python.exe on
 * Windows (both `uv venv` and `python -m venv` lay out that way). Owned here
 * so bootstrap/migrate/spawn can never disagree about where python lives.
 */
export function venvPython(venvDir: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32"
		? join(venvDir, "Scripts", "python.exe")
		: join(venvDir, "bin", "python");
}

// Back-compat const for any caller that reads VENV_DIR as a plain string.
export const VENV_DIR = resolveVenvDir();
export const VENV_PY = venvPython(VENV_DIR);

/**
 * Parameterized core of migrateLegacyVenv — exported for tests. Moves
 * `legacy` to `target` unless a staged venv already occupies `target`
 * (venv interpreter present) — in which case BOTH are left untouched: overwriting
 * a staged venv through the cross-device cp fallback union-merges two venvs
 * into a corrupt hybrid (duplicate dists, mismatched site-packages), which
 * is strictly worse than leaving the regenerable legacy copy in place.
 */
export async function migrateLegacyVenvAt(
	legacy: string,
	target: string,
): Promise<"moved" | "skipped-absent" | "skipped-staged"> {
	if (!existsSync(legacy)) return "skipped-absent"; // already out of package — nothing to migrate
	if (existsSync(venvPython(target))) {
		log.warn("[kernel] staged venv already present — leaving legacy in-package venv in place:", legacy);
		return "skipped-staged";
	}
	mkdirSync(dirname(target), { recursive: true });
	try {
		await rename(legacy, target); // move preserves internal symlinks/pyvenv.cfg
	} catch {
		// cross-device — fall back to copy then remove
		await cp(legacy, target, { recursive: true });
		await rm(legacy, { recursive: true, force: true });
	}
	log.error("[kernel] migrated legacy in-package venv →", target);
	return "moved";
}

/** One-time move of a legacy in-package venv (join(HERE,"venv")) into the XDG state dir. Safe to call repeatedly: no-op unless a legacy package-dir venv exists, and never clobbers an already-staged venv. Best-effort — bootstrapVenv() rebuilds if it can't migrate. */
let _legacyVenvMigrated = false;
export async function migrateLegacyVenv(): Promise<void> {
	if (_legacyVenvMigrated) return;
	_legacyVenvMigrated = true;
	try {
		await migrateLegacyVenvAt(join(HERE, "venv"), VENV_DIR);
	} catch (err) {
		// Best-effort; bootstrapVenv() builds a fresh one at the end.
		log.warn(`[kernel] legacy venv migration skipped: ${String(err)}`);
	}
}

export const SIDECAR = join(HERE, "sidecar.py");

export const REQS = join(HERE, "requirements.txt");

// ─── Sidecar protocol types ──────────────────────────────────────────────────

export interface RunResponse {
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

export interface VarsEntry {
	name: string;
	type: string;
	bytes?: number;
	shape?: Array<number | string>;
}

export interface VarsResponse {
	id: string;
	ok: boolean;
	status: string;
	total?: number | null;
	vars?: VarsEntry[] | null;
	vars_truncated?: boolean;
	raw?: string;
}

/** Summary of a kernel-state snapshot (sidecar `snapshot` op). */
export interface SnapshotResponse {
	id: string;
	ok: boolean;
	status: string;
	dir?: string;
	epoch?: number;
	vars?: number;
	parquet_vars?: number;
	dill_bytes?: number;
	skipped?: string[];
	ledgered?: boolean;
	error?: string;
}

/** Summary of a kernel-state restore (sidecar `restore` op). */
export interface RestoreReport {
	id: string;
	ok: boolean;
	status: string;
	dir?: string;
	count?: number;
	restored?: string[];
	failed?: Array<{ what: string; reason: string }>;
	ledgered?: boolean;
	epoch?: number | null;
	/** Version/cwd/meta warnings — restore proceeded, but not pristine. */
	degraded?: string[];
	cwd_restored?: boolean;
	/** Objects excluded at snapshot time (modules, open handles, …). */
	strip_list?: Array<{ name: string; reason: string }>;
	error?: string;
}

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
	/** Artifact directory the sidecar writes images into (mirrors EnsureParams). */
	outdir: string;
	dead: boolean;
	kernelPid: number | null;
	/** Consecutive run ops the sidecar reported "uninterruptible" — a C-level block that ignores SIGINT wedges the op queue, so a streak means wedged (see UNINTERRUPTIBLE_DEAD_STREAK). */
	uninterruptibleStreak: number;
	readyResolve?: () => void;
	readyReject?: (e: Error) => void;
}

export interface EnsureParams {
	workdir: string;
	/** Artifact directory the sidecar writes images into (required). */
	outdir: string;
	notify?: (msg: string) => void;
}

// ─── Output discipline helpers (shared) ──────────────────────────────────────

export function clampTimeout(raw: unknown): number {
	const n = Math.floor(typeof raw === "number" && Number.isFinite(raw) ? raw : TIMEOUT_DEFAULT);
	return Math.min(Math.max(n, TIMEOUT_MIN), TIMEOUT_MAX);
}

export function headTail(text: string): { text: string; truncated: boolean } {
	if (text.length <= OUT_HEAD + OUT_TAIL) return { text, truncated: false };
	const omitted = text.length - OUT_HEAD - OUT_TAIL;
	return {
		text:
			`${text.slice(0, OUT_HEAD)}\n\n… [${omitted} chars omitted — ` +
			`full output in the .pyout.log file (see python action "status")] …\n\n${text.slice(-OUT_TAIL)}`,
		truncated: true,
	};
}

export function fmtBytes(n: number): string {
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
 * First-use venv creation at VENV_DIR + install of the shipped REQS.
 * uv with the system interpreter first; if wheels are missing there
 * (e.g. pyzmq on a very fresh CPython), uv with a managed 3.12; finally
 * plain `python3` (or `python` on Windows) -m venv. Each failed attempt is wiped before the next.
 * Exported so kernel/index.ts (the python tool) shares the same venv and
 * bootstrap path instead of carrying a private copy.
 */
export async function bootstrapVenv(notify?: (msg: string) => void): Promise<void> {
	// Move a legacy in-package venv into the XDG state dir BEFORE checking for
	// an existing one, so we never rebuild a venv that was just relocated.
	await migrateLegacyVenv();
	if (existsSync(VENV_PY)) return;
	const say = (m: string) => {
		try {
			notify?.(m);
		} catch {
			/* daemon mode has no dialogs */
		}
	};
	log.error("[kernel] first use: bootstrapping venv at", VENV_DIR);
	say("[python tool] First use: creating the kernel venv (~1 min, one-time).");

	// `python3` does not exist on Windows — the launcher there is `python`.
	const pyLauncher = process.platform === "win32" ? "python" : "python3";
	const tries: Array<[string, string[], boolean]> = [
		["uv", ["venv", VENV_DIR], true],
		["uv", ["venv", "--python", "3.12", VENV_DIR], true],
		[pyLauncher, ["-m", "venv", VENV_DIR], false],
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
			say("[python tool] Kernel venv ready.");
			return;
		}
		lastErr = `install (${cmd}): ${installed.stderr.slice(-600)}`;
		await rm(VENV_DIR, { recursive: true, force: true });
	}
	throw new Error(`venv bootstrap failed — last error: ${lastErr}`);
}

// ─── The shared client ───────────────────────────────────────────────────────

type BootListener = (info: { fresh: boolean; workdir: string }) => void;
type ExitListener = (code: number | null) => void;

/** Python-side deadline per op, in SECONDS — mirrors sidecar.py defaults so a client that never passes an explicit timeout still gets the same bound. */
const PY_OP_TIMEOUT_S: Record<string, number> = {
	run: 120,
	vars: 30,
	restart: 60,
	interrupt: 10,
	snapshot: 600,
	restore: 300,
};
/** Added to the python deadline for the CLIENT-side budget. Covers INTERRUPT_GRACE (sidecar.py, 15 s) — a timed-out op still gets one interrupt + grace before it is reported "uninterruptible" — plus scheduling margin on both ends of the pipe. */
const CLIENT_TIMEOUT_SLACK_MS = 25_000;
/**
 * Consecutive "uninterruptible" run responses before the sidecar is marked dead.
 * A cell blocking at C level ignores SIGINT: the kernel stays busy, every queued
 * op times out client-side (~timeout + slack each) and the sidecar keeps reporting
 * uninterruptible — a ~2-minute-per-call retry loop until a manual reset. Two is
 * enough: the first already cost interrupt + grace, the second confirms wedged
 * (a merely slow cell resolves "ok" and resets the streak). Marking dead routes
 * recovery through the normal path: next ensure() boots fresh, onBoot fires, and
 * kernel/index.ts announces "previous variables are gone" when cells had run.
 */
const UNINTERRUPTIBLE_DEAD_STREAK = 2;

export class SidecarClient {
	private sc: SidecarState | null = null;
	private bootPromise: Promise<SidecarState> | null = null;
	/** Serializes run/vars/reset ops; interrupt bypasses (must act mid-run). */
	private opQueue: Promise<unknown> = Promise.resolve();
	/** True once any cell has run through this client. */
	private hasRunOnce = false;
	private bootListeners: BootListener[] = [];
	private exitListeners: ExitListener[] = [];

	onBoot(listener: BootListener): void {
		this.bootListeners.push(listener);
	}

	onExit(listener: ExitListener): void {
		this.exitListeners.push(listener);
	}

	isAlive(): boolean {
		// Same triple the request fast-fail uses (:request's entry check) — a
		// proc whose stdin pipe closed can never accept another op, and callers
		// (ensure/kernel status) gate fresh boots on THIS predicate. Without the
		// stdin term, isAlive() kept reporting true while every request
		// fast-failed "not running".
		return !!this.sc && !this.sc.dead && this.sc.proc.exitCode === null && this.sc.proc.stdin?.writable === true;
	}

	get kernelPid(): number | null {
		return this.sc?.kernelPid ?? null;
	}

	get workdir(): string | undefined {
		return this.sc?.workdir;
	}

	get outdir(): string | undefined {
		return this.sc?.outdir;
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.opQueue.then(fn, fn);
		this.opQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async ensure(params: EnsureParams): Promise<void> {
		if (this.isAlive()) return;
		await this.serialize(async () => {
			if (this.isAlive()) return;
			if (!this.bootPromise) {
				this.bootPromise = this.boot(params).finally(() => {
					this.bootPromise = null;
				});
			}
			await this.bootPromise;
		});
	}

	async run(code: string, timeout: number, onUpdate?: (text: string) => void): Promise<RunResponse> {
		const state = await this.ensureState();
		this.hasRunOnce = true;
		const resp = await this.serialize(() =>
			this.request<RunResponse>(state, "run", { code, timeout }, onUpdate),
		);
		if (resp.status === "dead") state.dead = true;
		// Uninterruptible-streak escalation (wedged-cell guard): see UNINTERRUPTIBLE_DEAD_STREAK.
		if (resp.status === "uninterruptible") {
			state.uninterruptibleStreak++;
			if (state.uninterruptibleStreak >= UNINTERRUPTIBLE_DEAD_STREAK && !state.dead) {
				state.dead = true;
				log.error(
					`[kernel] ${state.uninterruptibleStreak} consecutive uninterruptible cells — marking sidecar dead; next run boots a fresh kernel (previous variables are gone)`,
				);
			}
		} else if (resp.status === "ok") {
			state.uninterruptibleStreak = 0; // real progress — the kernel was slow, not wedged
		}
		return resp;
	}

	async vars(): Promise<VarsResponse> {
		const state = await this.ensureState();
		return this.serialize(() => this.request<VarsResponse>(state, "vars"));
	}

	/**
	 * Snapshot the kernel's user namespace to `dir` (dill + parquet sidecars +
	 * manifest.json + meta.json). Serialized like run/vars; the sidecar executes
	 * the snapshot template inside the kernel.
	 */
	async snapshot(opts: { dir: string; ledgerFile?: string | null; epoch?: number; timeout?: number }): Promise<SnapshotResponse> {
		const state = await this.ensureState();
		return this.serialize(() => this.request<SnapshotResponse>(state, "snapshot", { ...opts }));
	}

	/** Restore a snapshot produced by `snapshot` back into the kernel namespace. */
	async restore(opts: { dir: string; ledgerFile?: string | null; timeout?: number }): Promise<RestoreReport> {
		const state = await this.ensureState();
		return this.serialize(() => this.request<RestoreReport>(state, "restore", { ...opts }));
	}

	async restart(): Promise<{ ok: boolean; status: string; error?: string; kernel_pid?: number | null }> {
		const state = await this.ensureState();
		const resp = await this.serialize(() =>
			this.request<{ ok: boolean; status: string; error?: string; kernel_pid?: number | null }>(state, "restart"),
		);
		if (typeof resp.kernel_pid === "number" && this.sc) this.sc.kernelPid = resp.kernel_pid;
		if (this.sc && !resp.ok) this.sc.dead = true;
		this.hasRunOnce = false; // a restart wipes the namespace
		return resp;
	}

	/** Bypasses the op queue on purpose: must act while a run is in flight. */
	async interrupt(): Promise<{ ok: boolean; error?: string }> {
		if (!this.sc || this.sc.dead || this.sc.proc.exitCode !== null) {
			return { ok: false, error: "kernel is not running" };
		}
		return this.request<{ ok: boolean; error?: string }>(this.sc, "interrupt").catch((err: Error) => ({
			ok: false,
			error: err.message,
		}));
	}

	async kill(): Promise<void> {
		const cur = this.sc;
		this.sc = null;
		if (!cur) return;
		const err = new Error("kernel sidecar stopped");
		for (const [, p] of cur.pending) p.reject(err);
		cur.pending.clear();
		cur.readyReject?.(err);
		if (cur.proc.exitCode !== null) return;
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
	}

	/** For the belt-and-braces process-exit hook in kernel/index.ts. */
	endStdinAndTerm(): void {
		if (!this.sc) return;
		try {
			this.sc.proc.stdin?.end();
		} catch {
			/* already gone */
		}
		try {
			this.sc.proc.kill("SIGTERM");
		} catch {
			/* already gone */
		}
	}

	markDead(): void {
		if (this.sc) this.sc.dead = true;
	}

	// ── internals ────────────────────────────────────────────────────────

	private async ensureState(): Promise<SidecarState> {
		if (this.sc && !this.sc.dead && this.sc.proc.exitCode === null && this.sc.proc.stdin?.writable === true) return this.sc;
		throw new Error("kernel sidecar is not running — call ensure() first");
	}

	private async boot(params: EnsureParams): Promise<SidecarState> {
		// A replacement boot discards a kernel the model may have used —
		// listeners decide how to announce/rebuild (fresh flag).
		const fresh = this.hasRunOnce;
		await this.kill();
		await bootstrapVenv(params.notify);

		const state: SidecarState = {
			proc: spawn(VENV_PY, [SIDECAR, "--cwd", params.workdir, "--outdir", params.outdir], {
				cwd: HERE,
				stdio: ["pipe", "pipe", "pipe"],
			}),
			pending: new Map(),
			seq: 0,
			workdir: params.workdir,
			outdir: params.outdir,
			dead: false,
			kernelPid: null,
			uninterruptibleStreak: 0,
		};
		this.sc = state;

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
				log.error("[kernel] unparseable sidecar line:", line.slice(0, 200));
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
			}
		});

		state.proc.stderr?.on("data", (d: Buffer) => {
			for (const l of d.toString().split("\n")) {
				if (l.trim()) log.error("[kernel]", l);
			}
		});

		// Spawn failure (ENOENT — e.g. the venv symlink points at a uv-managed
		// interpreter that was momentarily removed by an upgrade). Without this
		// listener Node turns the async 'error' event into an uncaughtException
		// and kills pi; instead surface it as a normal boot failure.
		state.proc.on("error", (err) => {
			const spawnErr = new Error(`kernel sidecar failed to start: ${err.message} (${VENV_PY})`);
			log.error("[kernel]", spawnErr.message);
			state.dead = true;
			for (const [, p] of state.pending) p.reject(spawnErr);
			state.pending.clear();
			state.readyReject?.(spawnErr);
		});

		state.proc.on("exit", (code) => {
			state.dead = true;
			const err = new Error(`kernel sidecar exited (code ${code})`);
			for (const [, p] of state.pending) p.reject(err);
			state.pending.clear();
			state.readyReject?.(err);
			for (const l of this.exitListeners) {
				try {
					l(code);
				} catch {
					/* listener errors must not break the exit path */
				}
			}
		});

		await ready;
		for (const l of this.bootListeners) {
			try {
				l({ fresh, workdir: params.workdir });
			} catch (err) {
				log.error("[kernel] boot listener failed:", err instanceof Error ? err.message : err);
			}
		}
		return state;
	}

	private async request<T>(
		state: SidecarState,
		op: string,
		extra: Record<string, unknown> = {},
		onUpdate?: (text: string) => void,
	): Promise<T> {
		const id = `op${++state.seq}`;
		const base = new Promise<T>((resolve, reject) => {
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
		// Client-side budget — the python deadline alone is not a bound on THIS
		// promise: run_code only returns after interrupt + grace, and a wedged
		// dispatcher would otherwise hold every serialized op (and whatever pi
		// awaits behind it) indefinitely. The late reply for an abandoned id is
		// harmless — the pending map absorbs it on arrival; death rejects all.
		const pyS = typeof extra.timeout === "number" && Number.isFinite(extra.timeout)
			? Math.max(0.5, extra.timeout as number)
			: (PY_OP_TIMEOUT_S[op] ?? 120);
		const budgetMs = pyS * 1000 + CLIENT_TIMEOUT_SLACK_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const to = new Promise<never>((_, rej) => {
			timer = setTimeout(
				() => rej(new Error(`sidecar ${op} timed out after ${(budgetMs / 1000).toFixed(0)}s (client budget)`)),
				budgetMs,
			);
		});
		try {
			return await Promise.race([base, to]);
		} finally {
			clearTimeout(timer!);
		}
	}
}

// ---------------------------------------------------------------------------
// Runtime-wide singleton: kernel/index.ts and kernel-context-store.ts both
// import this, so both drive the same sidecar/kernel process.
// ---------------------------------------------------------------------------

let shared: SidecarClient | null = null;

export function getSharedSidecarClient(): SidecarClient {
	if (!shared) shared = new SidecarClient();
	return shared;
}
