/**
 * Floor guard — why the mitigation cascade can never "win" on some sessions, and how to stop it from losing forever.
 *
 * The deficit is measured against `mitigationTargetLine` (default 45% of effective capacity). But part of every prompt is UNTRIMMABLE by design:
 *   - L1/L4 exempt the recent window (last N units — no token cap on the L4 side), pinned head units and recall-hot turns;
 *   - system prompt + Living Manifest + tool schemas ride along in provider usage but are never part of the message view we can trim.
 * In long, tool-heavy sessions on small-window models that floor alone can sit ABOVE the target line — no number of offload waves will ever clear it (observed live: deficit 26k → L1 freed ~5.7k, one wave archived ~1.6k, residual stuck at ~18.8k every call; anti-loop guard re-arming its cooldown each cycle).
 *
 * This module makes the target line FLOOR-AWARE (pure arithmetic — index.ts owns message walking and per-session state):
 *   achievableLine = max(targetLine, protectedTokens + overheadEstimate) + hysteresis buffer.
 * Deficit vs that line converges to its true minimum; at the floor there is nothing left to launch, so launches stop instead of looping. The cheap L1/L2 trims still run every call (the safety contract — stubs are per-call and skipping them re-exposes raw fat results); only their activation logging goes quiet while bound.
 *
 * `OverheadTracker` estimates the non-message overhead (system + manifest + tools): provider-anchored usage minus our message-view estimate, with decay so a post-/compact drop isn't masked by a stale high value and a hard cap so estimator drift can never swallow capacity.
 */

/** Hysteresis buffer added on top of max(targetLine, floor) — keeps ±estimator-noise jitter from re-launching waves for dust at the exact boundary. */
export function floorHysteresisTokens(effectiveCapacity: number): number {
	return Math.floor(Math.max(256, effectiveCapacity * 0.02));
}

/**
 * The line this call can ACTUALLY reach: never below the configured target line (the normal case), but raised to cover un-trimmable content when that floor sits above it. `protectedTokens` must be estimated with the SAME estimator as the deficit driver so both sides of the subtraction are commensurable.
 */
export function achievableLine(
	targetLine: number,
	protectedTokens: number,
	overheadEstimate: number,
	effectiveCapacity: number,
): number {
	const floor = Math.max(0, protectedTokens) + Math.max(0, overheadEstimate);
	return Math.max(targetLine, floor) + floorHysteresisTokens(effectiveCapacity);
}

/**
 * B′ floor-bound ENTRY: no wave archived this call, not already bound, still over the CONFIGURED
 * line pre-mitigation, yet at/below the achievable line post-mitigation — terminal for the offload
 * layers. Covers BOTH flavors: (a) the protected floor sits above the line, or (b) everything is
 * protected/stale-free and L1 converged within hysteresis. Flavor only matters for B″ (below).
 */
export function floorBoundEntry(
	waveArchivedTurns: number,
	alreadyBound: boolean,
	rawDeficit: number,
	dynamicDeficit: number,
): boolean {
	return waveArchivedTurns === 0 && !alreadyBound && rawDeficit > 0 && dynamicDeficit <= 0;
}

/**
 * The un-trimmable floor (protected units + system/manifest/tools overhead) at or above the
 * configured target line — the incident shape where NO offload wave can ever clear the deficit.
 * Inputs are clamped at zero like achievableLine()'s, so the two sides stay commensurable.
 */
export function floorAboveTargetLine(floorTokens: number, overheadTokens: number, targetLine: number): boolean {
	return Math.max(0, floorTokens) + Math.max(0, overheadTokens) >= targetLine;
}

/** Inputs to shouldAutoCompactOnEntry — everything the B″ trigger decision needs, nothing else. */
export interface AutoCompactEntryInputs {
	/** Turns archived by actual L4 waves this call (a flush-only archive reports 0). */
	waveArchivedTurns: number;
	alreadyBound: boolean;
	/** Deficit vs the CONFIGURED target line, pre-mitigation. */
	rawDeficit: number;
	/** Deficit vs the floor-aware achievable line, post-mitigation. */
	dynamicDeficit: number;
	floorTokens: number;
	overheadTokens: number;
	targetLine: number;
	/** Current utilization at decision time (anchored/estimated tokens ÷ effective capacity, 0–1). */
	utilization: number;
	/** Utilization gate line — B″ fires only at/above it. Resolved from autoCompact.triggerUtilization
	 *  (defaults to the budget-manager's critical threshold), so large-window sessions don't compact at
	 *  ~45% utilization just because the protected floor sits above the mitigation target line. */
	minUtilization: number;
}

/**
 * B″ trigger: floor-bound ENTRY where the floor itself is the problem (floor ≥ target line)
 * AND actual utilization has reached the gate line.
 *
 * The L1-converged-alone flavor (floor < line, deficit tamed by per-call stubs — the DESIGNED
 * normal steady state of a long tool-heavy session) enters bound state but must NOT fire:
 * pi's programmatic compact() aborts the in-flight turn WITHOUT retrying it (manual-compaction
 * semantics, willRetry=false), so firing there would kill a healthy turn to fix a prompt that
 * per-call stubbing already keeps tamed. Regression-pinned in tests/floor-guard.test.ts.
 *
 * The utilization gate is the large-window counterpart of that same discipline: on a 128K window
 * the protected floor (recent window + pinned head + system/manifest/tools overhead) sits above
 * the 45% target line at only ~40–47% real utilization — firing there rewrites session storage for
 * a prompt nowhere near capacity, and burns scarce per-session fire budget so marathon sessions end
 * up with no automatic escape when the model loops (manual /compact becomes the only way out).
 */
export function shouldAutoCompactOnEntry(i: AutoCompactEntryInputs): boolean {
	return (
		floorBoundEntry(i.waveArchivedTurns, i.alreadyBound, i.rawDeficit, i.dynamicDeficit) &&
		floorAboveTargetLine(i.floorTokens, i.overheadTokens, i.targetLine) &&
		i.utilization >= i.minUtilization
	);
}

/** Per-session estimator for non-message prompt overhead: provider usage − message-view tokens, with decay so a post-/compact drop isn't masked by a stale high value and a hard cap (fraction of effective capacity) so estimator drift can never swallow it. */
export class OverheadTracker {
	private fraction = 0.25;
	private estimate = 0;
	private cap = 1024;

	/** Re-derive the hard cap from current effective capacity (call each context event — model switches change it). */
	setCap(effectiveCapacityTokens: number): void {
		this.cap = Math.max(1024, Math.floor(effectiveCapacityTokens * this.fraction));
	}

	get value(): number {
		return this.estimate;
	}

	/** Fold in one call's observation: `provider` (anchored usage incl. system/manifest/tools) vs our message-view estimate. A positive gap is fresh evidence and wins outright; a null/non-positive gap decays the stored value 10% per call so it tracks manifest growth but forgets after compaction. */
	record(providerTokens: number | null, viewTokens: number): void {
		// Only a strictly POSITIVE gap is evidence: a view fatter than provider
		// usage says nothing about overhead (the gap is confounded by trimming),
		// and treating 0 as evidence would zero the estimate on every fat
		// re-clone call — the decay path exists exactly for that case.
		const gap = providerTokens !== null && providerTokens >= 0 ? providerTokens - viewTokens : NaN;
		if (Number.isFinite(gap) && gap > 0) this.estimate = Math.min(this.cap, Math.floor(gap));
		else if (this.estimate > 0) {
			this.estimate = Math.floor(this.estimate * 0.9); // decay — forgets a stale pre-/compact high value
			if (this.estimate < 256) this.estimate = 0;       // noise floor: stop tracking dust
		}
	}

	reset(): void {
		this.estimate = 0;
	}
}
