/**
 * Learning Loop — pure core (no pi imports): data model, scoring, rendering,
 * and atomic store I/O. Kept dependency-free so it is unit-testable in
 * isolation; learning-loop.ts wires this to the extension API.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ─── Data model ─────────────────────────────────────────────────────────────

export type InstinctKind = "failure" | "pattern" | "preference" | "workflow";

/** Canonical kind list (used for the tool's JSON schema enum). */
export const INSTINCT_KINDS: readonly string[] = ["failure", "pattern", "preference", "workflow"] as const;

export interface Instinct {
	id: string; // short id, e.g. "i-0007"
	/** The rule itself — one or two sentences, imperative ("Map before reading"). */
	text: string;
	/** When this applies (optional context line). */
	situation?: string;
	kind: InstinctKind;
	/** 0..1. Starts at CONFIDENCE_START; +CONFIDENCE_BUMP per hit, capped. */
	confidence: number;
	hits: number;
	scope: "project" | "global";
	created_at: string; // ISO 8601
	last_seen: string; // ISO 8601
}

/** Shape of one on-disk store file (global.json or projects/<hash>.json). */
export interface InstinctFile {
	version: 1;
	nextId: number;
	instincts: Instinct[];
}

// ─── Tunables ───────────────────────────────────────────────────────────────

export const CONFIDENCE_START = 0.5;
export const CONFIDENCE_BUMP = 0.1;
export const CONFIDENCE_MAX = 0.95;
/** Hits required before `promote` will move an instinct to global scope. */
export const PROMOTE_HITS = 3;
/** Minimum keyword score for a user message to trigger [LEARNED] injection. */
export const INJECT_MIN_SCORE = 2;
const INJECT_MAX_ENTRIES = 3;
const INJECT_CHAR_CAP = 600;
const LIST_LINE_CAP = 120;

// ─── Storage paths (XDG) ────────────────────────────────────────────────────

export function learningRoot(env: NodeJS.ProcessEnv = process.env): string {
	// HOME when set (tests inject it); homedir() honours USERPROFILE on Windows,
	// where HOME is POSIX-only.
	const home = env.HOME || homedir();
	const base = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== "" ? env.XDG_STATE_HOME : join(home, ".local", "state");
	return join(base, "pi_stack", "learning");
}

export function projectHash(cwd: string): string {
	// Deterministic per-directory id; short so paths stay readable.
	return createHash("sha256").update(cwd).digest("hex").slice(0, 12);
}

export function storePath(root: string, scope: "global" | "project", cwd?: string): string {
	if (scope === "global") return join(root, "global.json");
	return join(root, "projects", `${projectHash(cwd ?? "")}.json`);
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

const STOPWORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has",
	"have", "how", "i", "in", "is", "it", "its", "of", "on", "or", "that", "the",
	"this", "to", "was", "we", "were", "what", "when", "which", "will", "with",
]);

export function termsOf(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/** Count of shared-term occurrences (progress-buffer scoring, simplified). */
export function scoreMatch(haystack: string, needleTerms: string[]): number {
	const lower = haystack.toLowerCase();
	let score = 0;
	for (const term of new Set(needleTerms)) {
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

/**
 * Similarity over term sets — the merge-don't-duplicate gate.
 * Max-containment (intersection / smaller set), not Jaccard: a lesson
 * re-stated with a few extra words must still merge into its original,
 * while genuinely distinct rules stay apart.
 */
export function termSimilarity(a: string, b: string): number {
	const ta = new Set(termsOf(a));
	const tb = new Set(termsOf(b));
	if (ta.size === 0 || tb.size === 0) return 0;
	let inter = 0;
	for (const t of ta) if (tb.has(t)) inter += 1;
	return inter / Math.min(ta.size, tb.size);
}

export const MERGE_SIMILARITY = 0.6;

/** Render the compact [LEARNED] block for context injection, or null. */
export function renderLearnedBlock(matches: Array<{ text: string; kind: InstinctKind; confidence: number }>): string | null {
	if (matches.length === 0) return null;
	const lines = matches.slice(0, INJECT_MAX_ENTRIES).map((m) => `• [${m.kind}] ${truncate(m.text, LIST_LINE_CAP)} (${Math.round(m.confidence * 100)}%)`);
	let out = `[LEARNED] Relevant lessons from past sessions (learn search for more):\n${lines.join("\n")}`;
	if (out.length > INJECT_CHAR_CAP) out = truncate(out, INJECT_CHAR_CAP);
	return out;
}

export function truncate(s: string, n: number): string {
	return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`;
}

// ─── Store I/O (atomic) ─────────────────────────────────────────────────────

export async function loadStore(path: string): Promise<InstinctFile> {
	try {
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw) as InstinctFile;
		if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.instincts)) return emptyStore();
		return parsed;
	} catch {
		return emptyStore(); // missing/corrupt → fresh store, never crash the session
	}
}

export function emptyStore(): InstinctFile {
	return { version: 1, nextId: 0, instincts: [] };
}

export async function saveStore(path: string, store: InstinctFile): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	await writeFile(tmp, JSON.stringify(store, null, "\t"), "utf8");
	await rename(tmp, path);
}
