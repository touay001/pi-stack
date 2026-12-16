/**
 * KV attention manager — relevance ranking for saved `/cc` KV slots.
 *
 * Problem: `/cc` can save unlimited labelled KV contexts, but the user has no
 * way to know which one is worth restoring when a new session starts (or when
 * switching back to interrupted work). `/cc list` sorts by save time only.
 *
 * Solution: score every saved slot on four signals and rank by the weighted
 * sum, so "what should I resume?" has a deterministic answer:
 *
 *   1. Recency        — exponential decay from last touch (save or restore),
 *                       half-life RECENCY_HALF_LIFE_MS.
 *   2. Project match  — the slot was saved from the same cwd we're in now.
 *   3. In-flight work — pending (non-done) progress steps recorded at save time;
 *                       unfinished work is the strongest "restore me" signal.
 *   4. Restore habit  — slots the user keeps coming back to are relevant.
 *
 * Pure module: no fs, no network, no pi imports — everything testable in
 * isolation. change-context.ts maps its manifest/session-tag records into
 * SlotMeta and renders the output.
 */

/** Slots older than this decay to half weight. One week. */
export const RECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** Weight of each signal in the final score (must sum to 1). */
export const WEIGHTS = {
	recency: 0.4,
	project: 0.3,
	pending: 0.2,
	habit: 0.1,
} as const;

/** Auto-suggest gate: a slot must clear this to be surfaced unprompted. */
export const SUGGEST_THRESHOLD = 0.5;

/** Pending steps saturate the signal at this count. */
const PENDING_SATURATION = 5;
/** Restores saturate the habit signal at this count. */
const HABIT_SATURATION = 5;

/** One saved slot, reduced to what scoring needs. */
export interface SlotMeta {
	label: string;
	/** Save time (ms epoch). */
	timestamp: number;
	/** Project cwd captured at save time, if known. */
	cwd?: string;
	/** Non-done progress steps recorded at save time. */
	pendingSteps?: number;
	/** How many times this slot has been restored. */
	restoreCount?: number;
	/** Last restore time (ms epoch); falls back to timestamp. */
	lastRestored?: number;
}

export interface ScoredSlot {
	label: string;
	/** Weighted relevance in [0, 1]. */
	score: number;
	/** Age of last touch in ms. */
	ageMs: number;
	projectMatch: boolean;
	/** Human-readable per-signal reasons, newest signal first. */
	reasons: string[];
}

function decay(ageMs: number): number {
	if (ageMs <= 0) return 1;
	return Math.pow(0.5, ageMs / RECENCY_HALF_LIFE_MS);
}

function humanAge(ageMs: number): string {
	const mins = Math.floor(ageMs / 60_000);
	if (mins < 1) return "just now";
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}d ago`;
	return `${Math.floor(days / 7)}w ago`;
}

/** Score a single slot against the live cwd at time `now`. */
export function scoreSlot(meta: SlotMeta, liveCwd: string, now: number = Date.now()): ScoredSlot {
	const lastTouch = meta.lastRestored ?? meta.timestamp;
	const ageMs = Math.max(0, now - lastTouch);
	const recency = decay(ageMs);
	const projectMatch = Boolean(liveCwd && meta.cwd && meta.cwd === liveCwd);
	const pending = Math.min(1, (meta.pendingSteps ?? 0) / PENDING_SATURATION);
	const habit = Math.min(1, (meta.restoreCount ?? 0) / HABIT_SATURATION);

	const score =
		WEIGHTS.recency * recency +
		WEIGHTS.project * (projectMatch ? 1 : 0) +
		WEIGHTS.pending * pending +
		WEIGHTS.habit * habit;

	const reasons: string[] = [`saved ${humanAge(now - meta.timestamp)}`];
	if (projectMatch) reasons.push("same project");
	const p = meta.pendingSteps ?? 0;
	if (p > 0) reasons.push(`${p} in-flight step${p === 1 ? "" : "s"}`);
	const r = meta.restoreCount ?? 0;
	if (r > 0) reasons.push(`restored ${r}×`);
	if (meta.lastRestored && meta.lastRestored !== meta.timestamp) {
		reasons.push(`last restored ${humanAge(now - meta.lastRestored)}`);
	}

	return { label: meta.label, score, ageMs, projectMatch, reasons };
}

/** Rank slots by score (desc); ties break by last touch (newer first). */
export function rankSlots(metas: SlotMeta[], liveCwd: string, now: number = Date.now()): ScoredSlot[] {
	return metas
		.map((m) => scoreSlot(m, liveCwd, now))
		.sort((a, b) => b.score - a.score || a.ageMs - b.ageMs);
}

/**
 * Whether the top-ranked slot deserves an unprompted suggestion on session
 * start: must be from the current project AND carry in-flight work AND clear
 * the threshold. Everything else stays silent.
 */
export function shouldSuggest(top: ScoredSlot | undefined, metas: SlotMeta[], threshold = SUGGEST_THRESHOLD): boolean {
	if (!top || top.score < threshold) return false;
	const meta = metas.find((m) => m.label === top.label);
	return Boolean(meta && top.projectMatch && (meta.pendingSteps ?? 0) > 0);
}

/** One-line notification text for the session-start suggestion. */
export function formatSuggestion(top: ScoredSlot): string {
	return `KV context "${top.label}" from this project is waiting (${top.reasons.join(", ")}) — resume with: /cc resume ${top.label}`;
}

/** Compact ranked line for `/cc suggest` / `/cc list`. */
export function formatRankedLine(slot: ScoredSlot, rank: number): string {
	const pct = Math.round(slot.score * 100);
	const star = rank === 0 ? "★" : " ";
	return `  ${star} ${String(rank + 1).padStart(2)}. ${slot.label.padEnd(24)} ${String(pct).padStart(3)}%  ${slot.reasons.join(" · ")}`;
}
