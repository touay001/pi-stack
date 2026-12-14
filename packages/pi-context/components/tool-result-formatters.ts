/**
 * tool-result-formatters — type-aware cleaning/truncation of tool results
 * at result time (`tool_result` hook).
 *
 * Design borrowed from catlain/pi-context-manager (MIT) — its formatter
 * chain (bash ANSI-strip, web truncation, error cleanup) — adapted to this
 * stack's lossless-preservation rule: anything omitted from the in-context
 * copy is stashed raw under XDG state, and the stub names the path (same
 * discipline as layer-tool-truncate's re-fetch pointers).
 *
 * Scope (v1):
 *   - bash/powershell: strip ANSI escapes + collapse blank-line runs
 *     (lossless cleaning — ANSI carries no information for the model).
 *   - web_fetch/web_search: head/tail truncation for large pages.
 *   - any isError result above the gate: head/tail squeeze (verbose stacks).
 *   - everything else (read/grep/find/ls/…): untouched — budget-driven
 *     layer-tool-truncate already owns those under pressure.
 *
 * Gate: results below MIN_FORMAT_CHARS pass through completely untouched,
 * so small outputs never pay the formatting/stash overhead.
 *
 * House rule: node-builtins only at runtime (see context-budget/
 * token-counter.ts header).
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Knobs
// ---------------------------------------------------------------------------

/** Below this the result is never touched (chars). */
export const MIN_FORMAT_CHARS = 2000;
const WEB_HEAD = 4000;
const WEB_TAIL = 1500;
const ERR_HEAD = 2500;
const ERR_TAIL = 800;
/** Raw stashes kept on disk (mirrors payload-recorder's prune). */
export const MAX_RAW_FILES = 200;
const WEB_TOOLS = new Set(["web_fetch", "web_search"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

// ---------------------------------------------------------------------------
// Pure cleaners
// ---------------------------------------------------------------------------

// CSI sequences (colors/cursor/erase) + OSC (titles/hyperlinks) + simple Fe.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[>=]/g;

export function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

/** Collapse runs of 4+ newlines (3+ blank lines) down to 2. */
export function collapseBlankLines(s: string): string {
	return s.replace(/\n{4,}/g, "\n\n\n");
}

// ---------------------------------------------------------------------------
// Raw stash (lossless preservation of omitted content)
// ---------------------------------------------------------------------------

export function stashDir(): string {
	const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(base, "pi-stack", "raw-results");
}

function rawFiles(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((f) => /^raw-\d+-/.test(f))
			.sort();
	} catch {
		return [];
	}
}

function nextRawNum(dir: string): number {
	const files = rawFiles(dir);
	const last = files[files.length - 1];
	return last ? parseInt(last.slice(4, 8), 10) + 1 : 1;
}

/**
 * Write the raw result to the stash dir and prune oldest beyond `maxFiles`.
 * Returns the absolute path. Caller appends it to the in-context stub.
 */
export function stashRaw(dir: string, toolName: string, text: string, maxFiles = MAX_RAW_FILES): string {
	mkdirSync(dir, { recursive: true });
	const files = rawFiles(dir);
	if (files.length >= maxFiles) {
		for (const f of files.slice(0, files.length - maxFiles + 1)) {
			try {
				rmSync(join(dir, f), { force: true });
			} catch {
				/* best effort */
			}
		}
	}
	const num = String(nextRawNum(dir)).padStart(4, "0");
	const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
	const path = join(dir, `raw-${num}-${safeTool}.txt`);
	writeFileSync(path, text);
	return path;
}

// ---------------------------------------------------------------------------
// Format decision (pure — unit-testable without pi)
// ---------------------------------------------------------------------------

export interface FormatDecision {
	text: string;
	changed: boolean;
	kind: "skip" | "shell-clean" | "web-truncate" | "error-squeeze";
}

export function formatToolResult(toolName: string, content: string, isError: boolean): FormatDecision {
	if (content.length < MIN_FORMAT_CHARS) return { text: content, changed: false, kind: "skip" };

	if (SHELL_TOOLS.has(toolName)) {
		const cleaned = collapseBlankLines(stripAnsi(content));
		return cleaned === content
			? { text: content, changed: false, kind: "skip" }
			: { text: cleaned, changed: true, kind: "shell-clean" };
	}

	if (WEB_TOOLS.has(toolName)) {
		const omitted = content.length - WEB_HEAD - WEB_TAIL;
		if (omitted <= 0) return { text: content, changed: false, kind: "skip" };
		return {
			text:
				`${content.slice(0, WEB_HEAD)}\n\n` +
				`… [web: ${omitted} chars omitted by tool-result-formatters] …\n\n` +
				`${content.slice(-WEB_TAIL)}`,
			changed: true,
			kind: "web-truncate",
		};
	}

	if (isError) {
		const omitted = content.length - ERR_HEAD - ERR_TAIL;
		if (omitted <= 0) return { text: content, changed: false, kind: "skip" };
		return {
			text:
				`${content.slice(0, ERR_HEAD)}\n\n` +
				`… [error: ${omitted} chars omitted by tool-result-formatters] …\n\n` +
				`${content.slice(-ERR_TAIL)}`,
			changed: true,
			kind: "error-squeeze",
		};
	}

	return { text: content, changed: false, kind: "skip" };
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export function toolResultFormatters(pi: ExtensionAPI): void {
	pi.on("tool_result", (event, _ctx) => {
		const parts = (event.content ?? []).filter((c: any) => c?.type === "text");
		if (!parts.length) return;
		const joined = parts.map((c: any) => c.text ?? "").join("\n");
		const d = formatToolResult(event.toolName, joined, event.isError);
		if (!d.changed) return;
		// Lossless: stash the raw result, name the path in the stub.
		const path = stashRaw(stashDir(), event.toolName, joined);
		const text = `${d.text}\n\n… [raw ${joined.length} chars preserved: ${path}] …`;
		// structuredContent must be re-passed: replacing content without it
		// drops the structured content (pi ToolResultEventResult contract).
		return {
			content: [{ type: "text", text }],
			structuredContent: event.structuredContent,
		};
	});
}
