/**
 * Anti-loop guard for Layer-4 (kernel offload) launches — mid #2 code-level safeguards.
 *
 * Why this exists: the observed loop class was rapid, repeated mitigation waves across
 * consecutive calls that never converged on the target line (each wave archived a few
 * stale turns, usage reported still over budget next call, another wave fired). The
 * within-call cascade cap (`CONFIG.MAX_OFFLOAD_WAVES`) and ledger dedup already stop
 * intra-pass repetition; this class stops CROSS-PASS repetition:
 *   1. min-gap      — a new L4 launch is suppressed if the previous recorded pass ran
 *                     less than `minGapMs` ago (and overflow hasn't deepened).
 *   2. stall detect — N consecutive passes that fail to clear the deficit enter a
 *                     cooldown window during which launches are denied outright.
 *
 * Safety contract (why only L4 is gated): L1/L2 trims run on per-call clones and are
 * cheap in-memory stubs/prunes. Blocking them would re-expose raw fat tool results to
 * the provider — exactly what caused the documented NORMAL-state oscillation bug. So
 * this guard may suppress a heavy disk-writing launch, never an in-memory trim. And it
 * can NEVER starve real overflow: any call whose deficit has deepened by ≥25% since the
 * last recorded pass bypasses both min-gap and cooldown (deepening means skipping is now
 * harmful, not loop-y). Converging passes reset everything immediately.
 */

export type SuppressionReason = "min-gap" | "min-calls" | "stall-cooldown";

export interface ThrottleVerdict { allowed: boolean; reason?: SuppressionReason }

export interface AntiLoopConfig { minGapMs?: number; deepeningFactor?: number; maxStallStreak?: number; cooldownMs?: number; minPassCalls?: number }

/** Tunables — raise `minGapMs`/`cooldownMs` if offload waves still feel chatty. */
export const ANTI_LOOP_DEFAULTS = Object.freeze({
    minGapMs: 20_000,        // min wall-clock gap between recorded L4 passes
    deepeningFactor: 1.25,   // deficit growth ≥ this × previous residual → bypass guard
    maxStallStreak: 3,       // consecutive non-converging passes before cooldown engages
    cooldownMs: 90_000,      // how long a stalled session's L4 launches stay suppressed
    minPassCalls: 4,         // min LLM CALLS between non-deepening L4 passes (see below)
});

/** One instance per sessionId (callers key them in a Map). Pure — no I/O, injectable clock. */
export class MitigationThrottle {
    private readonly minGapMs: number;
    private readonly deepeningFactor: number;
    private readonly maxStallStreak: number;
    private readonly cooldownMs: number;
    private readonly minPassCalls: number;

    /** Timestamp of the most recent recorded pass (a launch that archived ≥1 turn). */
    private lastPassAtMs = 0;
    /** Residual deficit after that pass, in tokens (-1 = no pass recorded yet). */
    private lastDeficitAfterTokens = -1;
    /** Consecutive non-converging passes since the last convergence. */
    private stallStreak = 0;
    /** Cooldown window end (epoch ms); launches denied until then unless deepening. */
    private cooldownUntilMs = 0;
    /** LLM calls evaluated since the last recorded pass (prefix-cache batching).
     *
     * minGapMs alone could not stop the observed single-row wave cadence: every
     * wave cleared the (small, re-opened) deficit — a "convergence" that resets
     * the streak — and inter-request wall-clock always exceeded 20 s on a
     * stalled local model. Counting CALLS instead batches the waves: under
     * sustained pressure a wave fires at most every `minPassCalls` requests
     * (archiving a larger merged block each time), so the prompt prefix (and
     * with it llama.cpp's LCP cache) breaks at wave boundaries at most a
     * quarter as often. Bounded overshoot: the deficit may grow between waves,
     * but any ≥25% deepening bypasses this guard, and hard overflow (a
     * capacity threat) never reaches it. */
    private callsSinceLastPass = 0;

    constructor(cfg: AntiLoopConfig = {}) {
        const d = ANTI_LOOP_DEFAULTS;
        this.minGapMs = cfg.minGapMs ?? d.minGapMs;
        this.deepeningFactor = cfg.deepeningFactor ?? d.deepeningFactor;
        this.maxStallStreak = cfg.maxStallStreak ?? d.maxStallStreak;
        this.cooldownMs = cfg.cooldownMs ?? d.cooldownMs;
        this.minPassCalls = cfg.minPassCalls ?? d.minPassCalls;
    }

    /** Call BEFORE launching L4 waves. `deficitTokens` is the residual deficit vs the
     *  mitigation target line (≤0 means no overflow → always allowed).
     *  `hardOverflow` (capacity threatened) bypasses every suppression. */
    evaluate(nowMs: number, deficitTokens: number, hardOverflow = false): ThrottleVerdict {
        this.callsSinceLastPass += 1;
        if (deficitTokens <= 0) return { allowed: true }; // nothing to guard against
        if (hardOverflow) return { allowed: true };

        // Deepening = the deficit GREW vs a previous UNRESOLVED residual (>0).
        // Against a converged pass (residual 0) a fresh small deficit is NOT
        // deepening — it is exactly the re-opened-deficit oscillation this
        // guard exists to batch (the old `>= 0 * factor` form was always true
        // after convergence, which is why min-gap never held in practice).
        const deepening = this.lastDeficitAfterTokens > 0 &&
            deficitTokens >= this.lastDeficitAfterTokens * this.deepeningFactor;

        // Cooldown takes precedence over min-gap, but a genuinely deepening overflow
        // always wins — the guard must never keep real overflow unmitigated.
        if (nowMs < this.cooldownUntilMs) {
            return deepening ? { allowed: true } : { allowed: false, reason: "stall-cooldown" };
        }
        if (this.lastPassAtMs > 0 && nowMs - this.lastPassAtMs < this.minGapMs) {
            return deepening ? { allowed: true } : { allowed: false, reason: "min-gap" };
        }
        if (this.lastPassAtMs > 0 && this.callsSinceLastPass < this.minPassCalls) {
            return deepening ? { allowed: true } : { allowed: false, reason: "min-calls" };
        }
        return { allowed: true };
    }

    /** Call AFTER a pass that actually archived ≥1 turn (no-op passes must NOT be
     *  recorded — they consume neither gap nor streak). `deficitAfterTokens` is the
     *  residual deficit after the waves. Returns true iff this call ENTERED cooldown,
     *  so callers can log the loop warning exactly once per engagement. */
    recordPass(nowMs: number, deficitAfterTokens: number): boolean {
        this.lastPassAtMs = nowMs;
        this.callsSinceLastPass = 0;
        let enteredCooldown = false;

		if (deficitAfterTokens > 0) {
			this.stallStreak += 1;
			if (this.stallStreak >= this.maxStallStreak && nowMs >= this.cooldownUntilMs) {
				this.cooldownUntilMs = nowMs + this.cooldownMs;
				enteredCooldown = true;
			}
		} else {
			// Converged: disengage the guard entirely.
			this.stallStreak = 0;
			this.cooldownUntilMs = 0;
		}

		this.lastDeficitAfterTokens = deficitAfterTokens;
		return enteredCooldown;
	}
}
