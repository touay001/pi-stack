/**
 * session-summaries-core — pure logic for the Session Summariser extension.
 *
 * Cross-session, session-level memory: one small JSON per closed session under
 *   $XDG_STATE_HOME/pi_stack/session_summaries/<project-hash>/<YYYY-MM-DD>-<session>.json
 * so a new session can read "maps" of past sessions (what state they ended in)
 * before ever touching raw transcript terrain. See docs/Session-Summariser-Extension.md.
 *
 * Deliberately NO pi imports — unit-testable in isolation, same contract as
 * learning-core.ts: atomic writes (tmp + rename), corrupt files are skipped /
 * tolerated and never crash a session. The extension wrapper (Phase 2) resolves
 * live paths (session file, offload ledger) and calls these pure functions.
 */

import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { scoreMatch, termsOf, projectHash } from "./learning-core.js";
import { INFRA_DEFAULTS, infraEndpoint } from "@pi-context/core/lib/optional-infra.js";

// ── Schema v1 ───────────────────────────────────────────────────────────────

export interface TaskStateCore {
	/** Steps finished before the session ended (= resolved_items). */
	done: Array<{ id: number; title: string }>;
	/** Steps left unfinished (= blockers_and_todo), in step-id order. */
	open: Array<{ id: number; title: string; status: "pending" | "in_progress"; notes?: string }>;
	/** Artifact paths recorded via progress, deduped, first-seen order. */
	artifacts: string[];
}

export interface SessionSummary {
	version: 1;
	session_id: string;
	project_path: string; // cwd at shutdown
	started_at?: string; // ISO — best effort
	ended_at: string; // ISO
	model?: string; // last active model id, if cheaply known

	// deterministic core (always written — no LLM)
	task_state: TaskStateCore;
	offload_stats?: { ledger_entries: number; bytes: number }; // cold-tier pointer
	session_file: string; // raw JSONL path (may be pruned later — readers must tolerate absence)

	// optional LLM half (Phase 3, config-gated)
	executive_summary?: string;
	key_decisions?: string[];
}

/** Minimal structural view of the progress-buffer disk mirror (<sessionFile>.progress.json). */
interface MirrorStep {
	id: number;
	title: string;
	notes?: string;
	status: "pending" | "in_progress" | "done";
	artifacts?: string[];
}

// ── Paths ───────────────────────────────────────────────────────────────────

export function defaultSummariesRoot(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
	return path.join(xdg, "pi_stack", "session_summaries");
}

/** Filenames must survive any session id — keep the safe charset only. */
export function safeSessionKey(id: string): string {
	return (id || "unknown").replace(/[^A-Za-z0-9._-]/g, "-") || "unknown";
}

export function summaryFileName(endedAtIso: string, sessionId: string): string {
	const day = endedAtIso.slice(0, 10) || "undated"; // YYYY-MM-DD prefix of an ISO stamp
	return `${day}-${safeSessionKey(sessionId)}.json`;
}

export function projectDir(root: string, cwd: string): string {
	return path.join(root, projectHash(cwd));
}

// ── Deterministic extraction (no LLM) ───────────────────────────────────────

/** Read the progress mirror next to a session JSONL. Missing/corrupt → null (never throws). */
export async function loadMirror(sessionFile: string): Promise<{ steps: MirrorStep[] } | null> {
	try {
		const raw = await readFile(`${sessionFile}.progress.json`, "utf8");
		const parsed = JSON.parse(raw) as { steps?: unknown };
		if (!parsed || !Array.isArray(parsed.steps)) return null;
		return {
			steps: (parsed.steps as MirrorStep[]).filter(
				(s) => s && typeof s.id === "number" && typeof s.title === "string",
			),
		};
	} catch {
		return null; // no mirror yet, or corrupt — the summary is still worth writing
	}
}

export function extractTaskState(steps: MirrorStep[] = []): TaskStateCore {
	const done: TaskStateCore["done"] = [];
	const open: TaskStateCore["open"] = [];
	const artifacts: string[] = [];
	for (const s of [...steps].sort((a, b) => a.id - b.id)) {
		if (s.status === "done") done.push({ id: s.id, title: s.title });
		else open.push(s.notes ? { id: s.id, title: s.title, status: s.status, notes: s.notes } : { id: s.id, title: s.title, status: s.status });
		for (const a of s.artifacts ?? []) if (!artifacts.includes(a)) artifacts.push(a);
	}
	return { done, open, artifacts };
}

/** Count lines + bytes of an offload ledger JSONL. Missing file → undefined. */
export async function ledgerStats(ledgerPath: string): Promise<{ ledger_entries: number; bytes: number } | undefined> {
	try {
		const st = await stat(ledgerPath);
		if (!st.isFile()) return undefined;
		const raw = await readFile(ledgerPath, "utf8");
		const entries = raw.split("\n").filter((l) => l.trim().length > 0).length;
		return { ledger_entries: entries, bytes: st.size };
	} catch {
		return undefined;
	}
}

export interface BuildInput {
	sessionId: string;
	cwd: string;
	sessionFile: string;
	startedAt?: string;
	model?: string;
	mirrorSteps?: MirrorStep[] | null; // pass loadMirror(...).steps, or omit to skip
	ledgerPath?: string; // optional — stats are best effort
	executiveSummary?: string;
	keyDecisions?: string[];
	nowIso?: string; // injectable for tests
}

export async function buildSummary(input: BuildInput): Promise<SessionSummary> {
	const [taskState, offloadStats] = await Promise.all([
		Promise.resolve(extractTaskState(input.mirrorSteps ?? [])),
		input.ledgerPath ? ledgerStats(input.ledgerPath) : Promise.resolve(undefined),
	]);
	return {
		version: 1,
		session_id: input.sessionId,
		project_path: input.cwd,
		started_at: input.startedAt,
		ended_at: input.nowIso ?? new Date().toISOString(),
		model: input.model,
		task_state: taskState,
		offload_stats: offloadStats,
		session_file: input.sessionFile,
		executive_summary: input.executiveSummary,
		key_decisions: input.keyDecisions,
	};
}

// ── IO (atomic) ─────────────────────────────────────────────────────────────

export async function saveSummary(root: string, cwd: string, summary: SessionSummary): Promise<string> {
	const dir = projectDir(root, cwd);
	await mkdir(dir, { recursive: true });
	const target = path.join(dir, summaryFileName(summary.ended_at, summary.session_id));
	const tmp = `${target}.tmp`;
	await writeFile(tmp, JSON.stringify(summary, null, 2), "utf8");
	await rename(tmp, target); // atomic on POSIX — readers never see a partial file
	return target;
}

export async function loadSummariesForProject(root: string, cwd: string): Promise<SessionSummary[]> {
	let names: string[] = [];
	try {
		names = await readdir(projectDir(root, cwd));
	} catch {
		return []; // no summaries for this project yet — normal on first run
	}
	const out: SessionSummary[] = [];
	for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
		try {
			const parsed = JSON.parse(await readFile(path.join(projectDir(root, cwd), name), "utf8")) as SessionSummary;
			if (parsed && parsed.version === 1 && typeof parsed.session_id === "string") out.push(parsed);
		} catch {
			// corrupt/partial file — skip it, never crash the session over one bad summary
		}
	}
	return out.sort((a, b) => a.ended_at.localeCompare(b.ended_at)); // newest last → [at(-1)] = latest
}

/** Search across ALL projects (or just `cwd`'s when given). Deterministic term scoring — no LLM. */
export async function searchSummaries(
	root: string,
	query: string,
	cwd?: string,
): Promise<Array<{ path: string; summary: SessionSummary; score: number }>> {
	const dirs = cwd ? [projectDir(root, cwd)] : await listProjectDirs(root);
	const terms = termsOf(query);
	if (terms.length === 0) return [];
	const hits: Array<{ path: string; summary: SessionSummary; score: number }> = [];
	for (const dir of dirs) {
		let names: string[] = [];
		try {
			names = await readdir(dir);
		} catch {
			continue;
		}
		for (const name of names.filter((n) => n.endsWith(".json"))) {
			const p = path.join(dir, name);
			let s: SessionSummary;
			try {
				s = JSON.parse(await readFile(p, "utf8")) as SessionSummary;
			} catch {
				continue;
			}
			if (!s || s.version !== 1) continue;
			const score = scoreMatch(summaryText(s), terms); // (haystack, needleTerms)
			if (score > 0) hits.push({ path: p, summary: s, score });
		}
	}
	return hits.sort((a, b) => b.score - a.score);
}

async function listProjectDirs(root: string): Promise<string[]> {
	try {
		const entries = await readdir(root, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
	} catch {
		return [];
	}
}

/** Everything a keyword search should see in a summary. */
function summaryText(s: SessionSummary): string {
	const t = s.task_state;
	return [
		s.executive_summary ?? "",
		...(s.key_decisions ?? []),
		...t.done.map((d) => d.title),
		...t.open.flatMap((o) => [o.title, o.notes ?? ""]),
	].join(" ");
}

// ── Bootstrap renderer (the <200-token payoff) ─────────────────────────────

const BOOTSTRAP_MAX_CHARS = 500; // hard cap — this block rides into EVERY session's context

/**
 * Render the "[PREV SESSION]" bootstrap block for a new session. Continuity
 * matters most, so under pressure we drop `done` detail first and ALWAYS keep:
 * header line + open steps (the todo handoff) + the detail pointer path.
 */
export function renderBootstrap(summary: SessionSummary, summaryPath?: string): string {
	const day = summary.ended_at.slice(0, 10);
	const headline = truncate(summary.executive_summary ?? headlineFromTaskState(summary), 96);
	const lines: string[] = [`[PREV SESSION] ${day}${summary.model ? ` · ${summary.model}` : ""} — "${headline}"`];

	for (const o of summary.task_state.open.slice(0, 5)) {
		lines.push(`• open #${o.id}: ${truncate(o.title + (o.notes ? ` (${o.notes})` : ""), 80)}`);
	}
	const doneTitles = summary.task_state.done.map((d) => d.title).join("; ");
	if (doneTitles) lines.push(`• done: ${truncate(doneTitles, Math.max(40, BOOTSTRAP_MAX_CHARS - 260))}`);

	const detailParts = [summaryPath ?? "", summary.session_file].filter(Boolean);
	lines.push(`• detail: ${detailParts.join(" · ") || "no files recorded"}`);

	let out = lines.join("\n");
	if (out.length > BOOTSTRAP_MAX_CHARS) {
		// last-resort trim: keep header + open bullets + pointer, drop everything between
		const head = lines[0];
		const tail = lines[lines.length - 1];
		const budget = Math.max(80, BOOTSTRAP_MAX_CHARS - head.length - tail.length - 2); // −2 for the join newlines
		out = [head, truncate(lines.slice(1, -1).join("\n"), budget), tail].filter(Boolean).join("\n");
	}
	return out;
}

function headlineFromTaskState(s: SessionSummary): string {
	const nDone = s.task_state.done.length;
	const nOpen = s.task_state.open.length;
	if (s.session_id && nDone + nOpen === 0) return "session closed — no tracked tasks";
	return `${nDone} task${nDone === 1 ? "" : "s"} done, ${nOpen} left open`;
}

function truncate(s: string, max: number): string {
	s = s.replace(/\s+/g, " ").trim();
	return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

// ---------------------------------------------------------------------------
// Optional LLM executive summary (Phase 3) — pure helpers; the fetch lives in
// the extension so this module stays import-safe and unit-testable without I/O.
// ---------------------------------------------------------------------------

/** Parsed result of an LLM executive-summary call. */
export interface LlmSummaryResult {
	executive_summary?: string;
	key_decisions?: string[];
}

const MAX_LLM_SUMMARY_CHARS = 2000; // hard cap: this text re-enters future prompts

/** Deterministic prompt built from the deterministic core summary. */
export function buildLlmPrompt(summary: SessionSummary): string {
	const lines: string[] = [];
	lines.push("You are writing a compact handoff note for an AI coding agent resuming work in this project.");
	lines.push(`Project: ${summary.project_path}`);
	if (summary.task_state.done.length > 0) lines.push(`Completed steps:\n${summary.task_state.done.map((s) => `- ${s}`).join("\n")}`);
	if (summary.task_state.open.length > 0) lines.push(`Open steps:\n${summary.task_state.open.map((s) => `- ${s}`).join("\n")}`);
	if (summary.task_state.artifacts.length > 0) lines.push(`Artifacts produced:\n${summary.task_state.artifacts.map((a) => `- ${a}`).join("\n")}`);
	if (summary.offload_stats) {
		lines.push(`Offloaded context ledger: ${summary.offload_stats.ledger_entries} entries (${summary.offload_stats.bytes} bytes).`);
	}
	if (summary.task_state.done.length === 0 && summary.task_state.open.length === 0) {
		lines.push("No tracked task state was recorded for this session.");
	}
	lines.push("");
	lines.push('Respond with JSON only: {"executive_summary": "2-4 sentences", "key_decisions": ["short string, at most 5"]}.');
	return lines.join("\n");
}

/**
 * Parse an LLM response into the summary fields. Tries strict JSON first,
 * then a lenient brace-scan for a JSON object embedded in prose; falls back to
 * treating the whole (cleaned) text as the executive summary. Null only when
 * nothing usable came back.
 */
export function parseLlmResponse(raw: string): LlmSummaryResult | null {
	const text = raw.trim();
	if (!text) return null;

	let parsed: { executive_summary?: unknown; key_decisions?: unknown } | undefined;
	try {
		parsed = JSON.parse(text);
	} catch {
		// Lenient: find the first balanced {...} block and try that.
		const start = text.indexOf("{");
		if (start >= 0) {
			let depth = 0;
			for (let i = start; i < text.length; i++) {
				if (text[i] === "{") depth++;
				else if (text[i] === "}") {
					depth--;
					if (depth === 0) {
						try { parsed = JSON.parse(text.slice(start, i + 1)); } catch { /* keep undefined */ }
						break;
					}
				}
			}
		}
	}

	if (parsed && typeof parsed === "object") {
		const summary =
			typeof parsed.executive_summary === "string" ? parsed.executive_summary.trim() : "";
		let decisions: string[] = [];
		if (Array.isArray(parsed.key_decisions)) {
			decisions = parsed.key_decisions
				.filter((d): d is string => typeof d === "string")
				.map((d) => d.trim())
				.filter(Boolean)
				.slice(0, 5);
		}
		if (!summary && decisions.length === 0) return null;
		return {
			...(summary ? { executive_summary: summary.slice(0, MAX_LLM_SUMMARY_CHARS) } : {}),
			...(decisions.length > 0 ? { key_decisions: decisions } : {}),
		};
	}

	// Plain-text fallback: the model ignored the JSON instruction.
	const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
	if (!cleaned) return null;
	return { executive_summary: cleaned.slice(0, MAX_LLM_SUMMARY_CHARS) };
}

/**
 * Default local LLM endpoint (llama-swap / llama-server, OpenAI-compatible).
 *
 * Not owned here — it is the optional-infra registry's `chatCompletionsUrl`
 * (env PI_INFRA_CHAT_COMPLETIONS_URL → llama-infra's stack.env → default), so
 * session summaries work with no llama-swap installed: the resolver can return
 * "" and the summariser skips the LLM tier instead of dialing a dead port.
 */
export const DEFAULT_LLMSUMMARY_ENDPOINT = INFRA_DEFAULTS.chatCompletionsUrl;

// ---------------------------------------------------------------------------

/** One-line rendering for `sessions list` output. */
export function renderSummaryLine(s: SessionSummary): string {
	const t = s.task_state;
	return `${s.ended_at.slice(0, 16).replace("T", " ")} · ${safeSessionKey(s.session_id)} — done=${t.done.length} open=${t.open.length}${s.executive_summary ? ` — "${truncate(s.executive_summary, 72)}"` : ""}`;
}
