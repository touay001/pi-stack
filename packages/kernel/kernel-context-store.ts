/**
 * Pi extension: Kernel-Persistent Context Store — the hybrid offload half of
 * ARCHITECTURE.md ("Emergent Insight: Kernel-Persistent Hybrid Offload").
 *
 * Converts the persistent IPython kernel (already running for the `python`
 * tool) into a lightweight structured context store: high-fidelity objects
 * live in named kernel variables, resident in RAM across turns, and only
 * metadata crosses into the LLM context. This COMPLEMENTS the context budget
 * manager (which governs what gets injected per request) — it does not
 * replace it:
 *
 *   budget manager: decides what enters each request under pressure
 *   context store:  keeps verbatim source material behind the scenes so
 *                   "compression" doesn't mean "loss"
 *
 * Convention: every stored object is a kernel variable named
 * `_ctxstore_<name>` — visible in `python vars`, identifiable by prefix,
 * protected from casual reuse by the model.
 *
 * Sharing the kernel: this extension imports the SAME sidecar-client
 * singleton as kernel/index.ts (jiti caches by resolved path), so both
 * drive one kernel process. A boot listener auto-caches the project file
 * tree on every fresh boot — the doc's "pre-load critical objects during
 * init/low-pressure windows" without forcing a kernel boot on sessions
 * that never use Python.
 *
 * Tradeoffs honored from the doc: RAM grows linearly with cached objects
 * (hence `drop`), and there is no automatic relevance scoring (curation is
 * deliberate — the model decides what enters the store).
 *
 * Entry of @pi-context/kernel (packages/kernel/kernel-context-store.ts).
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	clampTimeout,
	fmtBytes,
	getSharedSidecarClient,
	headTail,
	type VarsEntry,
	type VarsResponse,
} from "@pi-context/core/kernel/sidecar-client.js";

// ─── Constants ───────────────────────────────────────────────────────────────

const STORE_PREFIX = "_ctxstore_";
const NAME_RE = /^[a-z][a-z0-9_]{0,40}$/;
const TREE_MAX_DIRS = 4000;
/** Dirs never worth indexing. */
const TREE_SKIP = "{'.git','node_modules','venv','.venv','__pycache__','dist','build','.cache','target'}";

const client = getSharedSidecarClient();

// ─── Store introspection ─────────────────────────────────────────────────────

function storeEntries(resp: VarsResponse): VarsEntry[] {
	return (resp.vars ?? []).filter((v) => v.name.startsWith(STORE_PREFIX));
}

function formatStore(entries: VarsEntry[]): string {
	if (entries.length === 0) return "Context store: empty (nothing cached under _ctxstore_*).";
	const totalBytes = entries.reduce((acc, v) => acc + (v.bytes ?? 0), 0);
	const lines = entries.map((v) => {
		const shape = v.shape ? ` [${v.shape.join("×")}]` : "";
		const size = v.bytes ? ` (${fmtBytes(v.bytes)})` : "";
		return `${v.name.slice(STORE_PREFIX.length)}: ${v.type}${shape}${size}`;
	});
	return `Context store — ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ~${fmtBytes(totalBytes)}:\n${lines.join("\n")}`;
}

// ─── Auto preload: project structure map on every fresh boot ────────────────

/**
 * One-time-per-boot file tree cache (pure stdlib, so it works on any kernel
 * the sidecar boots). Runs fire-and-forget: a failure only means the tree
 * isn't cached — never breaks the model's own python call.
 */
async function cacheProjectTree(workdir: string): Promise<void> {
	const code = [
		"import os",
		"_tree = {}",
		`_skip = ${TREE_SKIP}`,
		"_root = os.getcwd()",
		"for _dirpath, _dirnames, _filenames in os.walk(_root):",
		"    _dirnames[:] = [d for d in _dirnames if d not in _skip]",
		"    _rel = os.path.relpath(_dirpath, _root)",
		"    _tree['.' if _rel == '.' else _rel] = sorted(_filenames)[:200]",
		`    if len(_tree) >= ${TREE_MAX_DIRS}: break`,
		"_ctxstore_project_tree = _tree",
		"len(_ctxstore_project_tree)",
	].join("\n");
	try {
		const resp = await client.run(code, 60);
		if (resp.status === "ok") {
			console.info(`[context-store] cached project tree (${String(resp.result ?? "?")} dirs) from ${workdir}`);
		} else {
			console.warn(`[context-store] project tree cache skipped (${resp.status})`);
		}
	} catch (err) {
		console.warn("[context-store] project tree cache failed:", err instanceof Error ? err.message : err);
	}
}

client.onBoot(({ workdir }) => {
	void cacheProjectTree(workdir);
});

// ─── Action implementations ──────────────────────────────────────────────────

interface StoreDetails {
	action: string;
	status?: string;
	varName?: string;
	truncated?: boolean;
	error?: string;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: StoreDetails };

function err(text: string, details: StoreDetails, error?: string): ToolResult {
	details.error = error ?? text;
	return { content: [{ type: "text", text }], details };
}

function validateName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const name = raw.trim().toLowerCase();
	if (!NAME_RE.test(name)) return null;
	return STORE_PREFIX + name;
}

async function ensure(ctx: ExtensionContext): Promise<void> {
	const workdir = ctx.sessionManager.getCwd() || ctx.cwd;
	const sessionFile = ctx.sessionManager.getSessionFile();
	// tmpdir(), not "/tmp": on Windows "/tmp" is a drive-rooted path (C:\tmp)
	// that needs admin rights to create, so the fallback is broken there.
	const outdir = sessionFile ? `${sessionFile}.pyout.d` : join(tmpdir(), `pi-kernel-${ctx.sessionManager.getSessionId()}`);
	await client.ensure({ workdir, outdir, notify: (m) => ctx.ui.notify(m, "info") });
}

async function doSave(
	params: { name?: string; code?: string },
	ctx: ExtensionContext,
	details: StoreDetails,
): Promise<ToolResult> {
	const varName = validateName(params.name);
	if (!varName) return err("Error: `name` must match [a-z][a-z0-9_]{0,40}.", details);
	const code = params.code?.trim();
	if (!code) return err("Error: `code` required — the Python that builds the object to cache.", details);

	await ensure(ctx);
	// The model's code assigns the variable; we verify it landed and report
	// its footprint so the RAM tradeoff stays visible.
	const wrapped = `${code}\nassert '${varName}' in dir(), 'code must assign ${varName}'\n('stored', type(${varName}).__name__)`;
	const resp = await client.run(wrapped, clampTimeout(undefined));
	details.status = resp.status;
	if (resp.status !== "ok") {
		const tb = resp.traceback?.trim() || [resp.ename, resp.evalue].filter(Boolean).join(": ") || resp.status;
		return err(`Error: save failed (${resp.status}):\n${tb}`, details, resp.status);
	}
	details.varName = varName;
	const vars = await client.vars();
	const entry = storeEntries(vars).find((v) => v.name === varName);
	const size = entry?.bytes ? ` · ${fmtBytes(entry.bytes)}` : "";
	const shape = entry?.shape ? ` · shape ${entry.shape.join("×")}` : "";
	return {
		content: [{ type: "text", text: `Stored ${varName} (${String(resp.result ?? "?")}${size}${shape}). It survives across turns; query it by name instead of rebuilding.` }],
		details,
	};
}

async function doQuery(
	params: { name?: string; code?: string; timeout?: number },
	ctx: ExtensionContext,
	details: StoreDetails,
): Promise<ToolResult> {
	const varName = validateName(params.name);
	if (!varName) return err("Error: `name` must match [a-z][a-z0-9_]{0,40}.", details);
	const code = params.code?.trim();
	if (!code) return err("Error: `code` required — the Python that reads the cached object.", details);

	await ensure(ctx);
	// Presence check first: after a kernel restart the store is gone and the
	// model should re-save, not stare at a NameError.
	const wrapped = `assert '${varName}' in dir(), '${varName} is gone (kernel restarted?) — re-save it with context_store save'\n${code}`;
	const resp = await client.run(wrapped, clampTimeout(params.timeout));
	details.status = resp.status;
	details.varName = varName;
	if (resp.status !== "ok") {
		const tb = resp.traceback?.trim() || [resp.ename, resp.evalue].filter(Boolean).join(": ") || resp.status;
		return err(`Error: query failed (${resp.status}):\n${tb}`, details, resp.status);
	}
	const parts: string[] = [];
	if (resp.stdout.trim()) parts.push(`stdout:\n${resp.stdout.trimEnd()}`);
	if (resp.stderr.trim()) parts.push(`stderr:\n${resp.stderr.trimEnd()}`);
	if (resp.result !== undefined && resp.result.trim()) parts.push(`Out: ${resp.result.trimEnd()}`);
	const capped = headTail(parts.join("\n\n") || "(no output — did you print/return a summary?)");
	details.truncated = capped.truncated;
	return { content: [{ type: "text", text: capped.text }], details };
}

async function doList(ctx: ExtensionContext, details: StoreDetails): Promise<ToolResult> {
	await ensure(ctx);
	const resp = await client.vars();
	if (!resp.ok) return err(`Error: vars failed (${resp.status}).`, details, resp.status);
	details.status = resp.status;
	const text = formatStore(storeEntries(resp));
	return { content: [{ type: "text", text }], details };
}

async function doDrop(params: { name?: string }, ctx: ExtensionContext, details: StoreDetails): Promise<ToolResult> {
	const varName = validateName(params.name);
	if (!varName) return err("Error: `name` must match [a-z][a-z0-9_]{0,40}.", details);
	await ensure(ctx);
	const resp = await client.run(`del ${varName}\n('dropped', '${varName}')`, 30);
	details.status = resp.status;
	details.varName = varName;
	if (resp.status !== "ok") {
		const tb = resp.traceback?.trim() || [resp.ename, resp.evalue].filter(Boolean).join(": ") || resp.status;
		return err(`Error: drop failed (${resp.status}):\n${tb}`, details, resp.status);
	}
	return { content: [{ type: "text", text: `Dropped ${varName} — RAM released.` }], details };
}

function doStatus(details: StoreDetails): ToolResult {
	details.status = "ok";
	const lines = client.isAlive()
		? [
				`Context store: kernel alive · pid ${client.kernelPid ?? "?"} · workdir ${client.workdir ?? "?"}`,
				"Entries are kernel variables prefixed _ctxstore_ — list them with action list.",
				"project_structure_map auto-caches as _ctxstore_project_tree on every kernel boot.",
			]
		: ["Context store: kernel not running — it boots on first use (save/query/list)."];
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

// ─── Extension factory ───────────────────────────────────────────────────────

const StoreParams = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: ["save", "query", "list", "drop", "status"],
			description:
				"save(name, code) → run code that assigns _ctxstore_<name>, caching the object in the persistent kernel; " +
				"query(name, code) → run code against the cached object (return/print a SUMMARY); " +
				"list() → show stored entries with sizes; drop(name) → release RAM; status() → store info",
		},
		name: { type: "string", description: "Store entry name ([a-z][a-z0-9_]{0,40}); stored as _ctxstore_<name>" },
		code: { type: "string", description: "Python source; for save it must assign _ctxstore_<name>" },
		timeout: { type: "number", description: "Run timeout in seconds for query (default 120, max 600)" },
	},
	required: ["action"],
} as const;

export default function kernelContextStore(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "context_store",
		label: "Context Store",
		description:
			"Persistent kernel-resident storage for high-fidelity context: cache large/important objects as named " +
			"_ctxstore_* variables (they survive across turns and never enter the prompt unless queried), then " +
			"query them by name and return only summaries. Use before heavy compaction or when data would otherwise " +
			"be re-loaded repeatedly. The project file tree is auto-cached as _ctxstore_project_tree.",
		promptSnippet:
			"context_store — kernel-resident cache (save/query/list/drop): keep large objects out of the context window, query by name",
		promptGuidelines: [
			"Before expensive recomputation or heavy file loads, check context_store list — the object may already be cached (_ctxstore_*).",
			"When you build something costly (parsed data, file maps, intermediate results), save it with context_store so it survives compaction; query returns summaries, not the whole object.",
			"Use _ctxstore_project_tree for file-layout questions instead of re-scanning the tree.",
			"Drop store entries you are done with — they hold RAM until the kernel resets.",
		],
		parameters: StoreParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<ToolResult> {
			const details: StoreDetails = { action: params.action };
			try {
				switch (params.action) {
					case "save":
						return await doSave(params, ctx, details);
					case "query":
						return await doQuery(params, ctx, details);
					case "list":
						return await doList(ctx, details);
					case "drop":
						return await doDrop(params, ctx, details);
					case "status":
						return doStatus(details);
					default:
						return err(`Error: unknown action: ${params.action}`, details);
				}
			} catch (caught) {
				const msg = caught instanceof Error ? caught.message : String(caught);
				client.markDead();
				return err(
					`Error: ${msg}\nThe kernel is marked down; the next call boots a fresh one (store entries lost).`,
					details,
					msg,
				);
			}
		},
	});

	pi.registerCommand("store", {
		description: "Context store: list entries (default) | status",
		handler: async (args: string, ctx: ExtensionContext) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("Agent is busy — try again when idle.", "warning");
				return;
			}
			const sub = args.trim().split(/\s+/)[0] ?? "";
			try {
				if (sub === "status") {
					ctx.ui.notify(doStatus({ action: "status" }).content[0].text, "info");
					return;
				}
				await ensure(ctx);
				const resp = await client.vars();
				ctx.ui.notify(formatStore(storeEntries(resp)), "info");
			} catch (err) {
				ctx.ui.notify(`store: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	// Kernel cleanup is owned by kernel/index.ts (session_shutdown + process
	// exit). This extension deliberately registers no kill path of its own:
	// the shared sidecar is one process per runtime, and the python tool may
	// still need it.
}
