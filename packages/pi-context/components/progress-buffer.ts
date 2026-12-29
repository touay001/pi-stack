/**
 * Progress Buffer — persistent task state for small-context models.
 *
 * Implements the "session progress buffer" design (see ~/.pi/PROGRESS_BUFFER.md):
 * externalizes plan/task state to durable storage so a model running with a
 * small context window (-c 32768 behind llama-swap) stays oriented across
 * turns, compactions, crashes, and reloads.
 *
 * Three cooperating pieces:
 *
 *   1. `progress` tool — the single writer. The LLM plans (add), works
 *      (start), and finishes (complete) steps via tool calls. State rides in
 *      tool-result `details`, so branch/fork/navigate reconstruct the correct
 *      state for that point in history automatically (same pattern as the
 *      official todo.ts example).
 *
 *   2. Compact renderer — a few-line [TASK STATE] view injected as an
 *      ephemeral context message before EVERY LLM call via the `context`
 *      event. That handler receives a structuredClone of the message list and
 *      its result affects only the outgoing provider payload: nothing is
 *      persisted, nothing accumulates. Decision-relevant state for ~30 tokens
 *      instead of re-reading a transcript that compaction just threw away.
 *
 *   3. Disk mirror — `<sessionFile>.progress.json`, atomically written
 *      (tmp + rename, mirroring session-manager's own persistence pattern)
 *      after every mutation. Read-only consumers (the planned Plasma plasmoid,
 *      scripts, a human with `cat`) watch this file with
 *      inotify/QFileSystemWatcher. The extension itself never reads it back:
 *      the session JSONL is the source of truth, so torn reads can only ever
 *      affect the mirror's readers, and the atomic rename means they see
 *      either the old or the new file, never a half-written one.
 *
 *   4. Deterministic compaction — the `session_before_compact` handler returns
 *      a ready-made CompactionResult, so pi NEVER issues its default giant
 *      same-model summarization request (the biggest LLM call possible, fired
 *      when VRAM is most stressed — the root of the interrupted-compaction /
 *      overflow-retry / llama-restart cascade on this hardware). The summary
 *      is rendered from structured state (steps + file ops + last request);
 *      everything pi would have summarized away is first appended verbatim to
 *      `<sessionFile>.archive.jsonl` (size-capped: past
 *      PROGRESS_ARCHIVE_MAX_BYTES it rotates to `.archive.1.jsonl`, one old
 *      generation kept — older content remains in the session JSONL cold
 *      tier). Compaction becomes an instant state
 *      merge with nothing to interrupt.
	 *      Note: on this stack pi-native auto-compaction is disabled (compaction.enabled=false)
	 *      — this handler is a safety net for manual /compact or if re-enabled; the few
	 *      half-window models.json entries that remain just add extra headroom when it fires.
	 *      Anti-loop hardening (2026-09-08, two live ×N loops): carried-forward
	 *      prior summaries are marked HISTORICAL (a stale plan baked into summary text
	 *      can never be cleared by `progress reset`); an empty buffer with compacted
	 *      history injects a live `[TASK STATE] 0 steps` contradiction; and idempotent
	 *      no-op mutations — `reset` on an empty buffer ("Cleared 0 steps." ×N),
	 *      `start` on an in-progress step ("Started #1 …" ×N), `complete` on a done
	 *      step — return escalating informative text instead of constant results,
	 *      because a repeated zero-news result is pattern-completion loop fuel.
 *
 *   5. `recall` tool — faults archived detail back into context on demand
 *      (keyword search over the archive, falling back to the session JSONL
 *      itself). Completes the memory hierarchy: context (hot) → archive
 *      (warm, retrievable) → session JSONL (cold, lossless). A `digest` mode
 *      is wired to an optional PROGRESS_DIGEST_URL endpoint (e.g. a resident
 *      CPU-side 3B llama-server); unset → grep mode, zero external deps.
 *
 * Ops surface (one tool, action-based — cheaper in tokens than six separate
 * tool schemas): add / start / complete / notes / artifact / verify / get /
 * next / list / summary / reset. Maps 1:1 to the design doc's add_step, start_step,
 * complete_step, get_step, next_pending, summary. `verify` is the one
 * exception: an artifact-existence check recorded separately from the
 * reported status — it never changes `status`, never blocks `complete`.
 * Readers derive freshness from the mirror's `updatedAt` (last mutation);
 * there is no heartbeat.
 *
 * Loaded from ~/.pi/agent/extensions/ (auto-discovered).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rename, writeFile, mkdir, appendFile, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// ─── Data model ─────────────────────────────────────────────────────────────

/** Artifact-existence check recorded separately from the model's reported
 * `status`. `present`/`missing` mean every / some recorded artifact paths
 * were stat()-ed; `none` means no artifacts were recorded; `unchecked`
 * means the check itself could not complete (e.g. a non-ENOENT error).
 * This says nothing about whether the work is correct — only whether the
 * paths exist at `checkedAt`. Absent on steps never verified, and cleared
 * when a new artifact is recorded or a done step is reopened. */
export interface ArtifactVerification {
	kind: "artifact_existence";
	status: "present" | "missing" | "none" | "unchecked";
	checkedAt: string; // ISO 8601
	missing: string[];
}

export interface Step {
	id: number;
	title: string;
	notes?: string;
	status: "pending" | "in_progress" | "done";
	/** Ids of steps that must be `done` before this one can start. */
	depends_on: number[];
	created_at: string; // ISO 8601, from new Date().toISOString()
	completed_at?: string;
	artifacts?: string[];
	verification?: ArtifactVerification;
}

interface ProgressDetails {
	/** Details format version — bump on breaking shape changes; reconstruct() guards on it. */
	v: 1;
	/** Snapshot of the full state after this action — what reconstruction replays. */
	action: string;
	steps: Step[];
	nextId: number;
	error?: string;
}

/** Shape of the on-disk mirror (`<sessionFile>.progress.json`). */
export interface ProgressMirror {
	version: 1;
	sessionId: string;
	/** Absent in --no-session mode, where there is no session JSONL to mirror beside. */
	sessionFile?: string;
	cwd: string;
	updatedAt: string;
	nextId: number;
	steps: Step[];
}

// ─── Tool parameters ────────────────────────────────────────────────────────
// Hand-written TypeBox-style JSON schema objects (what Type.Object() produces).
// Avoids a runtime bare-specifier import of "typebox", which is not guaranteed
// to resolve from ~/.pi/agent/extensions/ — only type-only imports are safe
// there (house style; see context-gauge.ts / change-context.ts).

const ProgressParams = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: [
				"add",
				"start",
				"complete",
				"notes",
				"artifact",
				"verify",
				"get",
				"next",
				"list",
				"summary",
				"reset",
			],
			description:
				"add(title, depends_on?, notes?) → new pending step; " +
				"start(id) → mark in_progress; complete(id) → mark done; " +
				"notes(id, notes) → replace notes; artifact(id, path) → append artifact; " +
				"verify(id) → check artifact existence (reported status unchanged); " +
				"get(id) → full detail; next() → next unblocked pending step; " +
				"list() → all steps; summary() → counts; reset() → clear all",
		},
		title: { type: "string", description: "Step title (for add)" },
		id: { type: "number", description: "Step id (for start/complete/notes/artifact/verify/get)" },
		depends_on: { type: "array", items: { type: "number" }, description: "Dependency step ids (for add)" },
		notes: { type: "string", description: "Notes text (for add/notes)" },
		artifact: { type: "string", description: "Artifact path, e.g. file produced (for artifact)" },
	},
	required: ["action"],
} as const;

// ─── Pure helpers (no pi dependencies — trivially testable) ─────────────────

function nowIso(): string {
	return new Date().toISOString();
}

function findStep(steps: Step[], id: number): Step | undefined {
	return steps.find((s) => s.id === id);
}

/**
 * Missing dependency ids — the model WILL feed bad ids (design doc, known
 * issue #2: seed module raised StopIteration here). We never throw; callers
 * report and carry on.
 */
function missingDeps(steps: Step[], step: Step): number[] {
	return step.depends_on.filter((dep) => !findStep(steps, dep));
}

/** Ids of dependencies that exist but are not yet done. */
function unfinishedDeps(steps: Step[], step: Step): number[] {
	return step.depends_on.filter((dep) => {
		const d = findStep(steps, dep);
		return d !== undefined && d.status !== "done";
	});
}

/**
 * Stat-check recorded artifact paths relative to `cwd` (absolute paths
 * pass through `resolve` unchanged). Best-effort and never throws: an
 * ENOENT/ENOTDIR is a confirmed miss; any other error marks the whole
 * check `unchecked` (the check could not complete), while confirmed misses
 * are still reported in `missing`.
 */
export async function checkArtifactExistence(artifacts: string[], cwd: string): Promise<ArtifactVerification> {
	const checkedAt = nowIso();
	if (artifacts.length === 0) return { kind: "artifact_existence", status: "none", checkedAt, missing: [] };
	const missing: string[] = [];
	let hadError = false;
	for (const artifact of artifacts) {
		try {
			await stat(resolve(cwd, artifact));
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") missing.push(artifact);
			else hadError = true;
		}
	}
	const status = hadError ? "unchecked" : missing.length > 0 ? "missing" : "present";
	return { kind: "artifact_existence", status, checkedAt, missing };
}

/** Age of a mirror write in ms, or null when either timestamp is unparseable. */
export function mirrorAgeMs(updatedAt: string, now: Date | number | string = Date.now()): number | null {
	const parsed = Date.parse(updatedAt);
	const nowMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now);
	if (!Number.isFinite(parsed) || !Number.isFinite(nowMs)) return null;
	return nowMs - parsed;
}

/** Stale when the mirror's age exceeds `thresholdMs` (strictly). Null when
 *  the mirror is absent, `updatedAt` is unparseable, or the threshold is
 *  not a finite non-negative number. Reader picks the threshold — the
 *  mirror itself carries no freshness flag and no heartbeat. */
export function isMirrorStale(
	mirror: Pick<ProgressMirror, "updatedAt"> | null,
	now: Date | number | string = Date.now(),
	thresholdMs: number,
): boolean | null {
	if (!mirror || !Number.isFinite(thresholdMs) || thresholdMs < 0) return null;
	const age = mirrorAgeMs(mirror.updatedAt, now);
	return age === null ? null : age > thresholdMs;
}

/**
 * The next workable step: first `pending` whose dependencies are all done.
 * Missing dep ids make the step unworkable (defensive — see missingDeps) but
 * are also surfaced by `next` so the model can fix the plan.
 */
function nextPending(steps: Step[]): { step: Step; blockers: number[] } | undefined {
	for (const step of steps) {
		if (step.status !== "pending") continue;
		const blockers = [...missingDeps(steps, step), ...unfinishedDeps(steps, step)];
		if (blockers.length === 0) return { step, blockers };
	}
	return undefined;
}

/**
 * Compact decision-relevant render — the small-context enabler. One line per
 * thing that matters THIS call: active work, what's next, recent completions.
 * Returns undefined when there is nothing to say (zero token cost when the
 * tool is unused). Full detail stays behind the `get` action.
 */
export function renderCompact(steps: Step[]): string | undefined {
	if (steps.length === 0) return undefined;

	const done = steps.filter((s) => s.status === "done");
	const active = steps.filter((s) => s.status === "in_progress");
	const pending = steps.filter((s) => s.status === "pending");

	const lines: string[] = [];
	lines.push(
		`[TASK STATE] ${steps.length} steps: ${done.length} done, ${active.length} active, ${pending.length} pending`,
	);

	for (const s of active.slice(0, 3)) {
		lines.push(`NOW  #${s.id} ${truncate(s.title, 72)}`);
	}

	if (active.length === 0) {
		const next = nextPending(steps);
		if (next) {
			lines.push(`NOW  none active — next is #${next.step.id} (call progress action "start")`);
		}
	}

	// Up to two upcoming steps, dependency-annotated.
	let shown = 0;
	for (const s of pending) {
		if (shown >= 2) break;
		const blockers = [...missingDeps(steps, s), ...unfinishedDeps(steps, s)];
		const dep = blockers.length > 0 ? ` (blocked by ${fmtIds(blockers)})` : "";
		lines.push(`NEXT #${s.id} ${truncate(s.title, 60)}${dep}`);
		shown++;
	}

	const recent = done.slice(-3).map((s) => `#${s.id}`);
	if (recent.length > 0) {
		lines.push(`DONE ${recent.join(" ")}`);
	}

	return lines.join("\n");
}

function fmtIds(ids: number[]): string {
	return [...new Set(ids)].map((id) => `#${id}`).join(",");
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ─── Compaction: archive + deterministic summary ────────────────────────────

/** One appended JSON line per compaction event in `<sessionFile>.archive.jsonl`. */
interface ArchiveEvent {
	ts: string;
	sessionId: string;
	reason: string;
	tokensBefore: number;
	/** Raw AgentMessage[] pi is discarding (messagesToSummarize + turnPrefix). Lossless. */
	messages: unknown[];
}

/**
 * Per-session archive cap. At/over the cap the current file rotates to
 * `.archive.1.jsonl` — one old generation kept, the previous generation
 * dropped (its content still lives verbatim in the session JSONL cold tier,
 * so nothing retrievable is lost; recall searches both generations + the
 * JSONL anyway). Env-tunable, default 64 MiB.
 */
const ARCHIVE_MAX_BYTES = (() => {
	const n = Number(process.env.PROGRESS_ARCHIVE_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? n : 64 * 1024 * 1024;
})();

/** Current + rotated archive paths for a session file. */
/**
 * Archive paths for a session, or null when there is no session file at all
 * (--no-session mode) — in that case there is no JSONL to archive beside.
 */
export function archivePaths(sessionFile: string | undefined): [string, string] | null {
	if (!sessionFile) return null;
	return [`${sessionFile}.archive.jsonl`, `${sessionFile}.archive.1.jsonl`];
}

/**
 * Disk-mirror path for a session file (`<sessionFile>.progress.json`), or
 * null when there is no session file (--no-session mode). Single owner for
 * this derivation — gates and other read-only consumers must use it instead
 * of re-templating the suffix, or the two would drift.
 */
export function mirrorPathForSessionFile(sessionFile: string | undefined): string | null {
	return sessionFile ? `${sessionFile}.progress.json` : null;
}

/**
 * Read + validate the disk mirror for a session file. Never throws: no
 * session file, missing file, corrupt JSON, or wrong shape all return null,
 * which callers treat as "no evidence — allow". The mirror is a read-only
 * convenience (the session JSONL is the source of truth), so a torn or stale
 * read must never gate a tool call.
 */
export async function readProgressMirror(sessionFile: string | undefined): Promise<ProgressMirror | null> {
	const target = mirrorPathForSessionFile(sessionFile);
	if (!target) return null;
	try {
		const parsed = JSON.parse(await readFile(target, "utf8")) as Partial<ProgressMirror>;
		if (parsed.version !== 1 || !Array.isArray(parsed.steps)) return null;
		return parsed as ProgressMirror;
	} catch {
		return null;
	}
}

/** Control-flow marker: the archive step has nowhere to write. */
class NoSessionFileError extends Error {}

/** recall's tool result: text for the model, small structured detail for the UI. */
function recallResult(
	text: string,
	details: { query: string; pool: number; matches: number },
): { content: Array<{ type: "text"; text: string }>; details: typeof details } {
	return { content: [{ type: "text", text }], details };
}

// Serialize archive mutations (rotation check + append). One pi process is
// already sequential (pi awaits the session_before_compact handler before it
// proceeds); this queue guards two processes continuing the same session and
// any future concurrency, where interleaved multi-chunk appends could tear
// JSONL lines.
let archiveQueue: Promise<void> = Promise.resolve();
function enqueueArchiveWrite(job: () => Promise<void>): Promise<void> {
	const run = archiveQueue.then(job, job);
	archiveQueue = run.catch(() => {});
	return run;
}

/** The subset of CompactionPreparation the summary builder needs (test-friendly). */
interface PreparationLike {
	tokensBefore: number;
	previousSummary?: string;
	messagesToSummarize: unknown[];
	turnPrefixMessages?: unknown[];
	fileOps?: { read?: Iterable<string>; written?: Iterable<string>; edited?: Iterable<string> };
}

/** Loose AgentMessage view — archive messages arrive as unknown from JSONL too. */
type AnyMessage = {
	role?: string;
	content?: string | Array<{ type?: string; text?: string; name?: string; arguments?: unknown }>;
};

/**
 * Flatten any AgentMessage shape to searchable/summary text. Text blocks pass
 * through; toolUse calls contribute name + compact args; thinking is skipped
 * (large, low signal for retrieval).
 */
export function messageToText(msg: AnyMessage): string {
	const parts: string[] = [];
	const content = msg.content;
	if (typeof content === "string") {
		parts.push(content);
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
			else if (block.type === "toolUse" && typeof block.name === "string") {
				parts.push(`tool ${block.name} ${safeJson(block.arguments).slice(0, 200)}`);
			}
		}
	}
	return parts.join("\n");
}

function safeJson(v: unknown): string {
	try {
		return JSON.stringify(v) ?? "";
	} catch {
		return "";
	}
}

/** Last verbatim user request among the messages about to be discarded. */
function lastUserRequest(messages: unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as AnyMessage;
		if (m?.role === "user") {
			const text = messageToText(m).trim();
			if (text) return text;
		}
	}
	return undefined;
}

/**
 * The deterministic compaction summary — a render, not a generation. Built
 * from structured state the extension already owns; replaces pi's giant
 * same-model summarization call entirely. Detail lives on in the archive
 * (recall tool) and session JSONL, so this only has to carry orientation.
 */
export function buildDeterministicSummary(steps: Step[], prep: PreparationLike): string {
	const lines: string[] = [
		"[COMPACTED CONTEXT — deterministic state summary. Full discarded detail is archived;",
		"retrieve it with the recall tool when needed.]",
		"",
		"## Task state",
		renderCompact(steps) ?? "No steps tracked in the progress buffer for this session.",
		"",
	];

	const open = steps.filter((s) => s.status !== "done");
	if (open.length > 0) {
		lines.push("## Open steps");
		for (const s of open) {
			lines.push(`#${s.id} [${s.status}] ${s.title}`);
			if (s.notes) lines.push(`  notes: ${truncate(s.notes, 300)}`);
			if (s.artifacts?.length) lines.push(`  artifacts: ${s.artifacts.join(", ")}`);
			if (s.verification) lines.push(`  verification: ${s.verification.kind} ${s.verification.status} (checked ${s.verification.checkedAt})`);
		}
		lines.push("");
	}
	const doneSteps = steps.filter((s) => s.status === "done");
	if (doneSteps.length > 0) {
		lines.push(`## Completed steps: ${doneSteps.map((s) => `#${s.id} ${s.title}`).join("; ")}`, "");
	}

	const files = [
		prep.fileOps?.edited ? ["edited", [...prep.fileOps.edited]] : undefined,
		prep.fileOps?.written ? ["written", [...prep.fileOps.written]] : undefined,
		prep.fileOps?.read ? ["read", [...prep.fileOps.read]] : undefined,
	].filter((e): e is [string, string[]] => e !== undefined && e[1].length > 0);
	if (files.length > 0) {
		lines.push("## Files touched since last compaction");
		for (const [label, list] of files) lines.push(`${label}: ${list.join(", ")}`);
		lines.push("");
	}

	const lastReq = lastUserRequest([...prep.messagesToSummarize, ...(prep.turnPrefixMessages ?? [])]);
	if (lastReq) {
		lines.push("## Last user request (verbatim)", truncate(lastReq, 400), "");
	}

	if (prep.previousSummary) {
		// Marked historical (post-compaction reset loop, 2026-09-08): the prior
		// summary is carried verbatim from the previous compaction, so its step
		// lists can describe a plan the live buffer has since dropped or reset.
		// Without the supersession marker it masquerades as live state — and the
		// model kept trying (and failing) to clear it with progress reset,
		// because reset can never touch summary text.
		lines.push(
			"## Prior summary (historical record, carried forward — superseded by the live Task state above; its step lists are stale)",
			truncate(prep.previousSummary, 1500),
			"",
		);
	}

	return lines.join("\n");
}

// ─── Recall: search the archive (fallback: session JSONL) ───────────────────

interface ScoredMatch {
	text: string;
	role: string;
	ts: string;
	eventIdx: number;
	score: number;
}

function scoreText(text: string, terms: string[]): number {
	const lower = text.toLowerCase();
	let score = 0;
	for (const term of terms) {
		let from = 0;
		for (;;) {
			const at = lower.indexOf(term, from);
			if (at === -1) break;
			score += 1;
			from = at + term.length;
		}
	}
	return score;
}

function excerptAround(text: string, terms: string[], radius = 350): string {
	const lower = text.toLowerCase();
	let at = -1;
	for (const term of terms) {
		const found = lower.indexOf(term);
		if (found !== -1 && (at === -1 || found < at)) at = found;
	}
	if (at === -1) return truncate(text, radius * 2);
	const start = Math.max(0, at - radius);
	const end = Math.min(text.length, at + radius);
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/**
 * Parse archive JSONL (both generations) and session JSONL lines into flat
 * searchable messages. Current archive first (newest discarded material),
 * then the rotated generation, then the session file itself (cold tier,
 * entries carry .message).
 */
async function loadSearchableMessages(sessionFile: string): Promise<ScoredMatch[]> {
	const out: ScoredMatch[] = [];
	const sources: Array<[string, string]> = [];
	// `sessionFile` is typed non-null here (recall guards on it upstream); `?? []`
	// keeps archivePaths' nullable return from leaking into the loop.
	for (const p of archivePaths(sessionFile) ?? []) {
		const content = await readFile(p, "utf8").catch(() => "");
		if (content.trim()) sources.push(["archive", content]);
	}
	const session = await readFile(sessionFile, "utf8").catch(() => "");
	if (session.trim()) sources.push(["session", session]);

	for (const [source, content] of sources) {
		let eventIdx = 0;
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue; // torn tail line — tolerate
			}
			// archive event: {messages:[...]}; session entry: {message:{...}} or message-shaped
			const messages: unknown[] =
				source === "archive"
					? ((parsed as ArchiveEvent).messages ?? [])
					: (parsed as { message?: unknown }).message
						? [(parsed as { message: unknown }).message]
						: [];
			for (const raw of messages) {
				const m = raw as AnyMessage;
				const text = m ? messageToText(m).trim() : "";
				if (!text) continue;
				out.push({
					text,
					role: m?.role ?? "?",
					ts: (parsed as { ts?: string }).ts ?? source,
					eventIdx: eventIdx,
					score: 0,
				});
			}
			eventIdx++;
		}
	}
	return out;
}

// ─── Extension factory ──────────────────────────────────────────────────────

export function progressBuffer(pi: ExtensionAPI): void {
	// In-memory canonical state for THIS branch; reconstructed from the
	// session's tool-result details on start / branch switch.
	let steps: Step[] = [];
	let nextId = 1;
	// Consecutive no-op mutation calls, keyed by action (anti-loop): idempotent
	// no-ops used to return CONSTANT text — "Cleared 0 steps." (reset on empty,
	// ×N loop 2026-09-08), "Started #1 …" (start on in-progress, ×N loop same
	// day). With the surrounding context also unchanged, the model re-issued
	// the same call turn after turn. The escalated result text must CHANGE with
	// repetition; any successful mutation clears the streak. Read-only actions
	// (get/list/next/summary) deliberately leave it alone — an informational
	// read between two identical no-ops must not mask an ongoing loop.
	let noOpStreak = 0;
	let noOpAction: string | null = null;

	// ── Disk mirror ─────────────────────────────────────────────────────

	function mirrorPath(ctx: ExtensionContext): string | null {
		// Sibling of the session JSONL, per-session by construction:
		//   ~/.pi/agent/sessions/--<munged-cwd>/2026-08-15-093000_<id>.jsonl.progress.json
		// null while the session has no persisted file yet (getSessionFile()
		// undefined) — templating that would write "undefined.progress.json"
		// into the CWD, which is exactly the stray file found in the repo root
		// 2026-11-14: mirror writes are skipped instead.
		const sessionFile = ctx.sessionManager.getSessionFile();
		return sessionFile ? `${sessionFile}.progress.json` : null;
	}

	/**
	 * Atomic mirror write: tmp file then rename (rename is atomic on the same
	 * filesystem — the same dance session-manager's persistence uses).
	 * Best-effort: the mirror is a read-only convenience for external
	 * viewers, never a source of truth, so failures are logged, not thrown.
	 *
	 * Concurrency (live 2026-11-06): resume-refresh and a progress tool
	 * result can fire writeMirror concurrently. With ONE shared tmp path the
	 * first rename consumed the file and the second died ENOENT — so each
	 * write gets a unique tmp name AND writes serialize through a promise
	 * chain (latest state wins, no interleaving).
	 */
	let mirrorSeq = 0;
	let mirrorChain: Promise<void> = Promise.resolve();
	function writeMirror(ctx: ExtensionContext): Promise<void> {
		const run = async (): Promise<void> => {
			try {
				const target = mirrorPath(ctx);
				if (!target) return; // no session file yet — nothing to mirror beside
				const tmp = `${target}.tmp-${process.pid}-${mirrorSeq++}`;
				const mirror: ProgressMirror = {
					version: 1,
					sessionId: ctx.sessionManager.getSessionId(),
					sessionFile: ctx.sessionManager.getSessionFile(),
					cwd: ctx.sessionManager.getCwd(),
					updatedAt: nowIso(),
					nextId,
					steps,
				};
				await mkdir(dirname(target), { recursive: true });
				await writeFile(tmp, `${JSON.stringify(mirror, null, 2)}\n`, "utf8");
				await rename(tmp, target);
			} catch (err) {
				console.error("[progress-buffer] mirror write failed:", err instanceof Error ? err.message : err);
			}
		};
		mirrorChain = mirrorChain.then(run, run);
		return mirrorChain;
	}

	// ── Reconstruction (session JSONL is the source of truth) ───────────

	/**
	 * Replay the branch's latest `progress` tool-result details snapshot.
	 * Snapshots are complete states, so only the last one on the branch
	 * matters. Handles resume after crash/reload and branch switching.
	 */
	function reconstruct(ctx: ExtensionContext): void {
		steps = [];
		nextId = 1;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			const msg = (entry as { message?: { role?: string; toolName?: string; details?: unknown } }).message;
			if (!msg || msg.role !== "toolResult" || msg.toolName !== "progress") continue;
			const details = msg.details as ProgressDetails | undefined;
			// v undefined = pre-versioning entries (same shape as v1) — accepted.
			// An unknown future v is skipped rather than misparsed: reconstruction
			// degrades to empty state (re-plannable), never garbage.
			if (details && (details.v === undefined || details.v === 1) && Array.isArray(details.steps)) {
				steps = details.steps;
				nextId = details.nextId ?? steps.length + 1;
			}
		}
	}

	// ── UI sugar (TUI only; harmless no-ops otherwise) ──────────────────

	function updateStatus(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		// setWidget with placement "belowEditor": the step counter renders
		// under the input editor, not in the status strip above it (setStatus
		// has no placement option and always lands above the editor).
		if (steps.length === 0) {
			ctx.ui.setWidget("progress", undefined, { placement: "belowEditor" });
			return;
		}
		const done = steps.filter((s) => s.status === "done").length;
		const active = steps.find((s) => s.status === "in_progress");
		const label = active ? `▣ #${active.id} ` : "";
		ctx.ui.setWidget(
			"progress",
			[ctx.ui.theme.fg("accent", `${label}${done}/${steps.length}`)],
			{ placement: "belowEditor" }
		);
	}

	// ── Lifecycle ───────────────────────────────────────────────────────

	pi.on("session_start", async (_event, ctx) => {
		reconstruct(ctx);
		updateStatus(ctx);
		// Refresh the mirror on resume too: external viewers should not have
		// to outlive a stale file from before a crash.
		await writeMirror(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Branch switch → replay that branch's state.
		reconstruct(ctx);
		updateStatus(ctx);
		await writeMirror(ctx);
	});

	// ── Deterministic compaction: archive, then hand pi a ready result ───

	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, reason, signal } = event;
		if (signal.aborted) return undefined;

		const discarded = [...preparation.messagesToSummarize, ...(preparation.turnPrefixMessages ?? [])];

		// 1. Archive what pi is about to discard — append-only, best-effort,
		//    serialized and rotated past ARCHIVE_MAX_BYTES. On failure the data
		//    still lives in the session JSONL (cold tier), and recall falls
		//    back to searching that, so we never block.
		try {
			const paths = archivePaths(ctx.sessionManager.getSessionFile());
			if (!paths) throw new NoSessionFileError();
			const [target, rotated] = paths;
			const entry: ArchiveEvent = {
				ts: nowIso(),
				sessionId: ctx.sessionManager.getSessionId(),
				reason,
				tokensBefore: preparation.tokensBefore,
				messages: discarded,
			};
			const line = `${JSON.stringify(entry)}\n`;
			await enqueueArchiveWrite(async () => {
				const size = await stat(target).then(
					(s) => s.size,
					() => 0,
				);
				if (size >= ARCHIVE_MAX_BYTES) {
					// Drop the previous generation (still in the session JSONL),
					// promote current → rotated, start fresh.
					await rename(target, rotated).catch(() => {});
				}
				await mkdir(dirname(target), { recursive: true });
				await appendFile(target, line, "utf8");
			});
		} catch (err) {
			if (err instanceof NoSessionFileError) {
				// --no-session mode: there is nothing to archive into. Not a failure —
				// recall still has the live session JSONL as its fallback source.
				console.error("[progress-buffer] no session file (--no-session mode): archive skipped");
			} else {
				console.error(
					"[progress-buffer] archive append failed (session JSONL remains the cold tier):",
					err instanceof Error ? err.message : err,
				);
			}
		}

		// 2. Deterministic summary — no LLM call, nothing to interrupt.
		const summary = buildDeterministicSummary(steps, preparation);

		// 3. Returning a CompactionResult makes pi skip its default giant
		//    same-model summarization request entirely.
		return {
			compaction: {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: { fromProgressBuffer: true, archivedMessages: discarded.length },
			},
		};
	});

	// ── The compact renderer: inject fresh state before every LLM call ──

	pi.on("context", (event) => {
		// Anti-ghost (post-compaction reset loop, 2026-09-08): with an empty
		// buffer there is normally nothing to say — but if this session has
		// compacted or branched, the immutable summary text still lists the OLD
		// plan's steps and would be the ONLY progress-state signal in the prompt.
		// Inject a live contradiction so the model never tries to "re-clear"
		// state that exists only as history.
		let text = renderCompact(steps);
		if (text === undefined) {
			const hasSummaries = event.messages.some((m) => {
				const role = (m as { role?: string }).role;
				return role === "compactionSummary" || role === "branchSummary";
			});
			if (hasSummaries) {
				text = "[TASK STATE] 0 steps — buffer is empty. Step lists inside compaction/branch summaries are HISTORICAL; do not re-clear or act on them.";
			}
		}
		if (text === undefined) return;

		// Defensive strip: if a `pi-stack.progress_buffer` custom message ever
		// reaches the message list (e.g. injected by some other path and
		// persisted), drop it so renders cannot accumulate. The type is
		// namespaced so a foreign extension using a bare "progress_buffer"
		// customType is not stomped.
		const cleaned = event.messages.filter((m) => (m as { customType?: string }).customType !== "pi-stack.progress_buffer");

		// role "custom" projects to a user-role message in convertToLlm().
		// display: false keeps it out of the TUI transcript. Because emitContext
		// operates on a structuredClone, this message is ephemeral: the next
		// LLM call re-renders from live state instead of trusting a stale copy.
		cleaned.push({
			role: "custom",
			customType: "pi-stack.progress_buffer",
			content: text,
			display: false,
			timestamp: Date.now(),
		});
		return { messages: cleaned };
	});

	// ── The single writer: the `progress` tool ───────────────────────────

	pi.registerTool({
		name: "progress",
		label: "Progress",
		description:
			"Durable task/plan state for long multi-step work. add steps when planning, " +
			"start the step you begin working on, complete it when done. Current state is " +
			"re-injected as [TASK STATE] each turn, so it survives compaction and reloads. " +
			"Prefer this over re-deriving the plan from the transcript.",
		promptSnippet:
			"progress — durable multi-step task state (add/start/complete/verify/get/next); current state is re-injected each turn",
		promptGuidelines: [
			"For multi-step tasks, first create steps with the progress tool, then start each step before working on it and complete it when finished.",
			"The [TASK STATE] block in context is the live plan status — trust it and keep it current instead of re-reading old transcript.",
			"Park details you will need later in step notes/artifacts; use recall to retrieve compacted-away detail instead of guessing.",
			"Call verify(id) after recording artifacts when you want artifact existence checked separately from completion; verify never changes the reported status.",
		],
		parameters: ProgressParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			/** Marks a real state change — clears the no-op streak (see its decl). */
			const mutationSucceeded = () => { noOpAction = null; noOpStreak = 0; };
			const done = async (
				text: string,
				action: string,
				error?: string,
			) => {
				const details: ProgressDetails = { v: 1, action, steps: [...steps], nextId, error };
				// Keep tool text compact — it stays in LLM context on this branch.
				const content = [{ type: "text" as const, text: error ? `Error: ${error}\n${text}` : text }];
				updateStatus(ctx);
				await writeMirror(ctx);
				return { content, details };
			};

			switch (params.action) {
				case "add": {
					if (!params.title?.trim()) return done("title required", "add", "title required");
					const step: Step = {
						id: nextId++,
						title: params.title.trim(),
						status: "pending",
						depends_on: params.depends_on ?? [],
						created_at: nowIso(),
						...(params.notes ? { notes: params.notes } : {}),
					};
						steps.push(step);
						// Report unknown dependency ids instead of failing silently —
						// the model feeds bad ids sometimes, it should get them back.
						const bad = missingDeps(steps, step);
						const warn = bad.length > 0 ? ` (warning: unknown dep ids ${fmtIds(bad)})` : "";
						mutationSucceeded();
						return done(`Added #${step.id}: ${step.title}${warn}`, "add");
				}

				case "start": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "start", `#${params.id} not found`);
					if (step.status === "in_progress") {
						// Anti-loop ("Started #1" ×N incident, 2026-09-08): starting an
						// already-started step is a no-op whose constant result anchored
						// a live loop — the model re-issued `start 1` turn after turn
						// and never proceeded to the actual work. Say what the state
						// IS, and escalate so identical calls stop returning identical
						// text. (Starting a DONE step is a real reopen — no no-op.)
						noOpStreak = noOpAction === "start" ? noOpStreak + 1 : 1;
						noOpAction = "start";
						return done(
							noOpStreak <= 1
								? `Already in progress — no change: #${step.id} ${step.title}. The plan is set up; do not call start again — proceed with this step's actual work.`
								: `#${step.id} has been in_progress the whole time — start called ${noOpStreak} times in a row with zero state change. STOP: go execute the step's work instead of re-calling start.`,
							"start",
						);
					}
					mutationSucceeded();
					step.status = "in_progress";
					step.completed_at = undefined;
					step.verification = undefined;
					const blockers = unfinishedDeps(steps, step);
					const warn = blockers.length > 0 ? ` (warning: deps not done: ${fmtIds(blockers)})` : "";
					return done(`Started #${step.id}: ${step.title}${warn}`, "start");
				}

				case "complete": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "complete", `#${params.id} not found`);
					if (step.status === "done") {
						// Anti-loop — same shape as start/reset no-ops: completing an
						// already-done step returned constant text; a repeated result
						// with no state delta is loop fuel.
						noOpStreak = noOpAction === "complete" ? noOpStreak + 1 : 1;
						noOpAction = "complete";
						const after = nextPending(steps);
						const afterTxt = after ? ` Next: #${after.step.id} ${truncate(after.step.title, 48)}.` : " No pending steps remain.";
						return done(
							noOpStreak <= 1
								? `Already done — no change: #${step.id} ${step.title}.${afterTxt}`
								: `#${step.id} was already complete — complete called ${noOpStreak} times in a row with zero state change. STOP: move to the next step or report results.`,
							"complete",
						);
					}
					mutationSucceeded();
					step.status = "done";
					step.completed_at = nowIso();
					const next = nextPending(steps);
					const nextTxt = next ? ` Next: #${next.step.id} ${truncate(next.step.title, 48)}.` : " No pending steps remain.";
					return done(`Completed #${step.id}: ${step.title}.${nextTxt}`, "complete");
				}

				case "notes": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "notes", `#${params.id} not found`);
					step.notes = params.notes ?? "";
					mutationSucceeded();
					return done(`Notes updated on #${step.id}`, "notes");
				}

				case "artifact": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "artifact", `#${params.id} not found`);
					if (!params.artifact?.trim()) return done("artifact path required", "artifact", "artifact path required");
					step.artifacts = [...(step.artifacts ?? []), params.artifact.trim()];
					step.verification = undefined;
					mutationSucceeded();
					return done(`Artifact added to #${step.id}: ${params.artifact.trim()}`, "artifact");
				}

				case "verify": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "verify", `#${params.id} not found`);
					const verification = await checkArtifactExistence(step.artifacts ?? [], ctx.sessionManager.getCwd());
					step.verification = verification;
					mutationSucceeded();
					const detail =
						verification.status === "present" ? `${step.artifacts?.length ?? 0} artifact(s) present`
							: verification.status === "missing" ? `missing: ${verification.missing.join(", ")}`
							: verification.status === "none" ? "no artifacts recorded"
							: "check could not complete";
					return done(
						`Verified #${step.id}: artifact_existence ${verification.status} (${detail}; checked ${verification.checkedAt}) — reported status unchanged: ${step.status}.`,
						"verify",
					);
				}

				case "get": {
					const step = findStep(steps, params.id ?? -1);
					if (!step) return done(`#${params.id} not found`, "get", `#${params.id} not found`);
					return done(describeStep(steps, step), "get");
				}

				case "next": {
					const next = nextPending(steps);
					if (!next) {
						const pending = steps.filter((s) => s.status === "pending");
						if (pending.length === 0) return done("No pending steps.", "next");
						const blocked = pending
							.map((s) => `#${s.id} blocked by ${fmtIds([...missingDeps(steps, s), ...unfinishedDeps(steps, s)])}`)
							.join("; ");
						return done(`No unblocked step. ${blocked}`, "next");
					}
					// Also show what's blocked right behind it, for planning.
					const after = nextPending(steps.filter((s) => s.id !== next.step.id));
					const afterTxt = after ? ` Then: #${after.step.id}.` : "";
					return done(`Next: #${next.step.id} ${next.step.title}.${afterTxt} Call start to begin it.`, "next");
				}

				case "list": {
					if (steps.length === 0) return done("No steps. Use add.", "list");
					const lines = steps.map((s) => {
						const mark = s.status === "done" ? "x" : s.status === "in_progress" ? ">" : " ";
						return `[${mark}] #${s.id} ${truncate(s.title, 60)}`;
					});
					return done(lines.join("\n"), "list");
				}

				case "summary": {
					if (steps.length === 0) return done("No steps.", "summary");
					const by = (st: Step["status"]) => steps.filter((s) => s.status === st).map((s) => `#${s.id}`);
					return done(
						`${steps.length} steps — done: ${by("done").join(" ") || "none"}; ` +
							`active: ${by("in_progress").join(" ") || "none"}; ` +
							`pending: ${by("pending").join(" ") || "none"}`,
						"summary",
					);
				}

				case "reset": {
					const count = steps.length;
					if (count === 0) {
						// Anti-loop (post-compaction reset loop, 2026-09-08): the old
						// constant "Cleared 0 steps." carried zero information. With a
						// stale plan baked into the compaction summary (which reset can
						// never touch), the model kept re-clearing a buffer that was
						// already empty. Say what the state IS, and escalate on
						// repetition so consecutive identical calls stop returning
						// identical text.
						noOpStreak = noOpAction === "reset" ? noOpStreak + 1 : 1;
						noOpAction = "reset";
						return done(
							noOpStreak <= 1
								? "Buffer already empty — 0 steps to clear. Nothing to reset; any steps shown in compaction summaries are historical (use add to plan new work)."
								: `Buffer still empty — reset called ${noOpStreak} times in a row with nothing to clear. STOP resetting: the live plan buffer IS empty and step lists in old summaries are stale history. Next action: add a new plan or continue the task.`,
							"reset",
						);
					}
					mutationSucceeded();
					steps = [];
					nextId = 1;
					return done(`Cleared ${count} steps.`, "reset");
				}

				default:
					return done(`Unknown action: ${params.action}`, params.action, `unknown action: ${params.action}`);
			}
		},
	});

	// ── The recall tool: fault archived detail back into context ────────

	pi.registerTool({
		name: "recall",
		label: "Recall",
		description:
			"Search conversation detail that was compacted out of context (pre-compaction archive, " +
			"falling back to the full session file). Use when [TASK STATE] or the compacted summary " +
			"references prior work whose details you need. Returns scored excerpts around the matches.",
		promptSnippet:
			"recall — keyword-search compacted-away conversation detail (prior decisions, abandoned attempts, file history)",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Space-separated search terms (case-insensitive)" },
				limit: { type: "number", description: "Max excerpts to return (default 5)" },
				mode: {
					type: "string",
					enum: ["grep", "digest"],
					description:
						"grep: return excerpts (default). digest: condense excerpts via PROGRESS_DIGEST_URL endpoint if configured; falls back to grep.",
				},
			},
			required: ["query"],
		} as const,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const query = (params.query ?? "").trim();
			if (!query) {
				return recallResult("Error: query required", { query, pool: 0, matches: 0 });
			}
			const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
			const limit = Math.min(Math.max(params.limit ?? 5, 1), 10);

			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) {
				// --no-session mode: nothing persisted, nothing archived — recall has no source.
				return recallResult("No session file for this session (--no-session mode) — nothing to recall.", {
					query,
					pool: 0,
					matches: 0,
				});
			}
			const pool = await loadSearchableMessages(sessionFile);
			if (pool.length === 0) {
				return recallResult("Nothing archived yet for this session.", { query, pool: 0, matches: 0 });
			}

			const matches = pool
				.map((m) => ({ ...m, score: scoreText(m.text, terms) }))
				.filter((m) => m.score > 0)
				.sort((a, b) => b.score - a.score || b.eventIdx - a.eventIdx)
				.slice(0, limit);

			if (matches.length === 0) {
				return recallResult(`No matches for '${query}' in ${pool.length} archived messages.`, {
					query,
					pool: pool.length,
					matches: 0,
				});
			}

			const excerpts = matches.map((m) => `[${m.ts} · ${m.role}]\n${excerptAround(m.text, terms)}`);
			let text =
				`${matches.length} match(es) for '${query}' (searched ${pool.length} archived messages):\n\n` +
				excerpts.join("\n---\n");

			// Optional digest endpoint (e.g. resident CPU-side 3B llama-server).
			// Any failure degrades to plain excerpts — never blocks recall.
			if (params.mode === "digest" && process.env.PROGRESS_DIGEST_URL) {
				try {
					const res = await fetch(process.env.PROGRESS_DIGEST_URL, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ query, excerpts }),
						signal: AbortSignal.timeout(30_000),
					});
					if (res.ok) {
						const digest = await res.text();
						if (digest.trim()) {
							text = `Digest of ${matches.length} matches for '${query}':\n\n${digest.trim()}`;
						}
					}
				} catch {
					text += "\n\n(digest endpoint unavailable — returned raw excerpts)";
				}
			}

			// Hard cap: this output goes back INTO context.
			return recallResult(truncate(text, 4000), { query, pool: pool.length, matches: matches.length });
		},
	});

	// ── Human-facing command ────────────────────────────────────────────

	pi.registerCommand("progress", {
		description: "Show task progress state and the mirror file path",
		handler: async (_args, ctx) => {
			const render = renderCompact(steps) ?? "No steps yet — ask the agent to plan with the progress tool.";
			const mirror = mirrorPath(ctx);
			ctx.ui.notify(`${render}\nmirror: ${mirror ?? "(none — session not persisted yet)"}`, "info");
		},
	});
}

function describeStep(steps: Step[], step: Step): string {
	const deps = step.depends_on.length
		? `\ndepends_on: ${step.depends_on.map((d) => `#${d} (${findStep(steps, d)?.status ?? "missing"})`).join(", ")}`
		: "";
	const notes = step.notes ? `\nnotes: ${step.notes}` : "";
	const artifacts = step.artifacts?.length ? `\nartifacts: ${step.artifacts.join(", ")}` : "";
	const verification = step.verification
		? `\nverification: ${step.verification.kind} ${step.verification.status} (checked ${step.verification.checkedAt}${step.verification.missing.length ? `; missing: ${step.verification.missing.join(", ")}` : ""})`
		: "";
	return `#${step.id} [${step.status}] ${step.title}${deps}${notes}${artifacts}${verification}\ncreated: ${step.created_at}${step.completed_at ? ` · completed: ${step.completed_at}` : ""}`;
}
