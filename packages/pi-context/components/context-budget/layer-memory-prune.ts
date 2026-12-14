/**
 * Pi extension helper: Layer 2 — priority-based memory pruning.
 *
 * ARCHITECTURE.md §4.3 Layer 2: when the budget is tight, remove
 * lowest-priority memory injections from the outgoing request. Two
 * properties make this safe:
 *
 *   - Reversible on next memory refresh: pruning only shapes the ephemeral
 *     per-request `context` view. The memory store itself is untouched, so
 *     once the budget recovers the next render re-injects everything.
 *   - Priority-driven, not purely LRU: §7 lists recency, access frequency,
 *     and task relevance as candidate signals. This module implements the
 *     first two as a weighted score; task-relevance hooks in as an optional
 *     static boost (index.ts marks items it knows are active).
 *
 * Framework-light like the other layers: pure functions + a bounded access
 * ledger, no pi imports. index.ts maps real memory injections onto
 * MemoryItem and applies the result to the context view.
 */
import { countTokens } from "./token-counter.js";

// ---------------------------------------------------------------------------
// Item model & priority scoring
// ---------------------------------------------------------------------------

export interface MemoryItem {
	/** Stable identifier (memory file path, entry id, …) */
	id: string;
	content: string;
	/** Epoch ms when the item was injected into this session's context */
	injectedAt: number;
	/** Epoch ms of the most recent observed access (default: injection time) */
	lastAccessedAt?: number;
	/** Observed access count this session (default: 1) */
	accessCount?: number;
	/** Never prune (e.g. the active task's memories, security policies) */
	protected?: boolean;
}

export interface PruneOptions {
	/** Items scoring below this are candidates (0–1, default 0.35) */
	priorityThreshold?: number;
	/** Stop once this many tokens are freed (default: prune all eligible) */
	tokensToFree?: number;
	/** Model id for char→token conversion of savings */
	modelId?: string;
	/** Override "now" for deterministic tests */
	now?: number;
	/** Recency half-life in ms (default 30 min; config memoryPruning.recencyHalfLifeMinutes) */
	recencyHalfLifeMs?: number;
}

export interface PruneResult {
	kept: MemoryItem[];
	pruned: MemoryItem[];
	tokensFreed: number;
}

/** Recency half-life: an untouched memory loses half its recency score per 30 min. */
const RECENCY_HALF_LIFE_MS = 30 * 60 * 1000;
/** Weighting between signals (§7: recency + access frequency). */
const WEIGHT_RECENCY = 0.6;
const WEIGHT_FREQUENCY = 0.4;
/** Static boost for items index.ts flagged as task-relevant. */
const TASK_RELEVANCE_BOOST = 0.25;

/**
 * Priority score in [0, 1+boost]. Higher = keep.
 * recency: exponential decay since last access.
 * frequency: log-scaled access count, normalized at ~10 accesses.
 */
export function scoreMemory(item: MemoryItem, now: number, halfLifeMs = RECENCY_HALF_LIFE_MS): number {
	if (item.protected) return 1 + TASK_RELEVANCE_BOOST;

	const lastAccess = item.lastAccessedAt ?? item.injectedAt;
	const age = Math.max(0, now - lastAccess);
	const recency = Math.pow(0.5, age / halfLifeMs);

	const accesses = Math.max(1, item.accessCount ?? 1);
	const frequency = Math.min(1, Math.log2(1 + accesses) / Math.log2(11));

	return WEIGHT_RECENCY * recency + WEIGHT_FREQUENCY * frequency;
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------


/**
 * Select which memories to prune. Strategy: score every item, sort ascending
 * (lowest priority first), drop below-threshold items until tokensToFree is
 * met. Protected items are never touched. Deterministic tie-break on id so
 * repeated renders don't oscillate between equal-score items.
 */
export function pruneMemories(items: MemoryItem[], options: PruneOptions = {}): PruneResult {
	const now = options.now ?? Date.now();
	const threshold = options.priorityThreshold ?? 0.35;
	const halfLifeMs = options.recencyHalfLifeMs ?? RECENCY_HALF_LIFE_MS;
	const tokensToFree = options.tokensToFree ?? Number.POSITIVE_INFINITY;

	const scored = items
		.map((item) => ({ item, score: scoreMemory(item, now, halfLifeMs) }))
		.sort((a, b) => a.score - b.score || a.item.id.localeCompare(b.item.id));

	const kept: MemoryItem[] = [];
	const pruned: MemoryItem[] = [];
	let tokensFreed = 0;

	for (const { item, score } of scored) {
		const eligible = !item.protected && score < threshold && tokensFreed < tokensToFree;
		if (eligible) {
			pruned.push(item);
			tokensFreed += countTokens(item.content, options.modelId ?? "");
		} else {
			kept.push(item);
		}
	}

	return { kept, pruned, tokensFreed };
}

// ---------------------------------------------------------------------------
// Bounded access ledger — index.ts records observed accesses here so scores
// reflect live session behavior, not just injection order.
// ---------------------------------------------------------------------------

const MAX_TRACKED_DEFAULT = 500;
let ledgerCap = MAX_TRACKED_DEFAULT;
/** Override the access-ledger cap (config memoryPruning.maxTrackedAccesses). */
export function setAccessLedgerCap(maxEntries: number): void {
	if (Number.isFinite(maxEntries) && maxEntries > 0) ledgerCap = Math.floor(maxEntries);
}
const accessLedger = new Map<string, { lastAccessedAt: number; accessCount: number }>();

export function recordMemoryAccess(id: string, now = Date.now()): void {
	const entry = accessLedger.get(id);
	if (entry) {
		entry.lastAccessedAt = now;
		entry.accessCount += 1;
	} else {
		if (accessLedger.size >= ledgerCap) {
			// Drop the oldest-touched entry to stay bounded.
			let oldestId: string | null = null;
			let oldestAt = Number.POSITIVE_INFINITY;
			for (const [key, value] of accessLedger) {
				if (value.lastAccessedAt < oldestAt) {
					oldestAt = value.lastAccessedAt;
					oldestId = key;
				}
			}
			if (oldestId) accessLedger.delete(oldestId);
		}
		accessLedger.set(id, { lastAccessedAt: now, accessCount: 1 });
	}
}

/** Merge ledger observations onto freshly-loaded items before scoring. */
export function withLedgerData(items: MemoryItem[]): MemoryItem[] {
	return items.map((item) => {
		const entry = accessLedger.get(item.id);
		if (!entry) return item;
		return {
			...item,
			lastAccessedAt: Math.max(item.lastAccessedAt ?? 0, entry.lastAccessedAt),
			accessCount: Math.max(item.accessCount ?? 1, entry.accessCount),
		};
	});
}

export function clearAccessLedger(): void {
	accessLedger.clear();
}
