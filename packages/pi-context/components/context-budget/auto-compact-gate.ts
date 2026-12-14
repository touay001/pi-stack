/**
 * Rate gate for programmatic compaction (the "autoCompact" escape from floor-bound state).
 *
 * Why this exists: when a session is FLOOR-BOUND (un-trimmable context sits above the
 * mitigation target line, so no Layer-4 wave can clear the deficit), the only structural
 * fix is rewriting pi's session storage via ctx.compact() — what /compact does manually.
 * Floor-bound state persists across EVERY subsequent LLM call (the context handler
 * re-evaluates on each one), so an ungated trigger would fire a compaction per call:
 * the exact loop class this feature replaces, now aimed at session storage. This gate
 * bounds that with two independent limits:
 *   1. cooldown       — minimum wall-clock gap between firings. Sized to exceed any
 *                       realistic compact duration, so it doubles as the in-flight guard
 *                       (pi exposes no isCompacting() on ExtensionContext).
 *   2. max-per-session — hard cap on storage rewrites per process lifetime; beyond it a
 *                       human should decide (manual /compact remains available). A pi
 *                       restart grants fresh budget, consistent with floorBounds and the
 *                       other in-memory per-session state.
 *
 * Slot-consumption contract: recordFiring() is called BEFORE ctx.compact(), so a FAILED
 * compaction still consumes its slot — failures can only retry after the full cooldown,
 * never in a tight loop against a broken compact path.
 */

export type CompactGateReason = "cooldown" | "max-per-session";

export interface CompactVerdict { allowed: boolean; reason?: CompactGateReason }

export interface AutoCompactGateConfig { cooldownMs?: number; maxPerSession?: number }

/** Tunables — the floor must stay above worst-case compact duration (in-flight guard). */
export const AUTO_COMPACT_DEFAULTS = Object.freeze({
	cooldownMs: 10 * 60_000, // min wall-clock gap between firings; also the in-flight guard
	maxPerSession: 3,        // hard cap on storage rewrites per process lifetime
});

/** One instance per sessionId (callers key them in a Map). Pure — no I/O, injectable clock. */
export class AutoCompactGate {
	private readonly cooldownMs: number;
	private readonly maxPerSession: number;

	/** Timestamp of the most recent firing (-1 = none yet this process). */
	private lastFiringAtMs = -1;
	/** Total firings in this process lifetime for this session. */
	private firedCount = 0;

	constructor(cfg: AutoCompactGateConfig = {}) {
		const d = AUTO_COMPACT_DEFAULTS;
		this.cooldownMs = cfg.cooldownMs ?? d.cooldownMs;
		this.maxPerSession = cfg.maxPerSession ?? d.maxPerSession;
	}

	/** Firings consumed this process lifetime (successful or not) — the footer's `auto F/C` readout. */
	get firings(): number {
		return this.firedCount;
	}

	/** Configured per-process cap — the footer's `auto F/C` readout. */
	get cap(): number {
		return this.maxPerSession;
	}

	/** Call BEFORE flush+compact. The max cap is the permanent constraint and is checked
	 *  first; cooldown is the near-term one. The first firing is always allowed. */
	evaluate(nowMs: number): CompactVerdict {
		if (this.firedCount >= this.maxPerSession) return { allowed: false, reason: "max-per-session" };
		if (this.lastFiringAtMs >= 0 && nowMs - this.lastFiringAtMs < this.cooldownMs) {
			return { allowed: false, reason: "cooldown" };
		}
		return { allowed: true };
	}

	/** Call IMMEDIATELY after deciding to fire (before ctx.compact), so a failed compaction
	 *  still consumes the slot — no tight failure-retry loop. */
	recordFiring(nowMs: number): void {
		this.firedCount += 1;
		this.lastFiringAtMs = nowMs;
	}
}
