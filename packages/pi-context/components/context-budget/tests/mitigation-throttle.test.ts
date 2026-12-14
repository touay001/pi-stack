import { describe, expect, it } from "vitest";
import { ANTI_LOOP_DEFAULTS, MitigationThrottle } from "../mitigation-throttle";

// Fixed epoch base — the throttle takes explicit timestamps (no Date.now() in tests).
// RULE ISOLATION: evaluate() enforces three rules (min-gap, min-calls, stall-cooldown)
// and evaluate() itself increments the call counter. A test that wants to exercise one
// rule pins the others (minPassCalls: 1 removes the batcher; generous time spacing
// removes the gap). Tests written before the 2026-11-09 min-calls rework assumed
// one evaluate per pass was always allowed — that was the batcher, not a regression.
const T0 = 1_700_000_000_000;
const S = 1_000; // one second, ms

describe("MitigationThrottle", () => {
	it("allows the first launch on a cold instance (no pass recorded yet)", () => {
		const t = new MitigationThrottle();
		expect(t.evaluate(T0, 500)).toEqual({ allowed: true });
	});

	it("denies a second launch inside the min-gap with an unchanged deficit", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 480); // pass ran at T0, residual deficit 480 (non-converging)
		expect(t.evaluate(T0 + S, 500)).toEqual({ allowed: false, reason: "min-gap" });
	});

	it("allows again exactly at the gap boundary", () => {
		// minPassCalls: 1 isolates the min-GAP rule. With the shipped default (4) this
		// single evaluate() is the 1st call since the pass and the newer min-calls rule
		// denies first — correct behaviour, wrong rule under test.
		const t = new MitigationThrottle({ minPassCalls: 1 });
		t.recordPass(T0, 480);
		expect(t.evaluate(T0 + ANTI_LOOP_DEFAULTS.minGapMs, 500)).toEqual({ allowed: true });
	});

	it("bypasses the min-gap when overflow deepens by exactly the factor", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 500); // residual 500 → deepening threshold is 625 (≥)
		expect(t.evaluate(T0 + S, 625)).toEqual({ allowed: true });
	});

	it("does NOT bypass for growth below the factor", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 490); // threshold 612.5 — deficit 600 is "still over" but not deepening
		expect(t.evaluate(T0 + S, 600)).toEqual({ allowed: false, reason: "min-gap" });
	});

	it("always allows when there is no overflow (deficit ≤ 0), even right after a pass", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 480);
		expect(t.evaluate(T0 + S, 0)).toEqual({ allowed: true });
	});

	it("enters the stall cooldown after maxStallStreak consecutive non-converging passes", () => {
		const t = new MitigationThrottle();
		let entered = false;
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) {
			entered = t.recordPass(T0 + i * (ANTI_LOOP_DEFAULTS.minGapMs + S), 480);
		}
		expect(entered).toBe(true); // only the Nth pass reports engagement
		const duringCooldown = T0 + ANTI_LOOP_DEFAULTS.maxStallStreak * (ANTI_LOOP_DEFAULTS.minGapMs + S) + S;
		expect(t.evaluate(duringCooldown, 500)).toEqual({ allowed: false, reason: "stall-cooldown" });
	});

	it("cooldown expires after cooldownMs", () => {
		// minPassCalls: 1 isolates the cooldown-expiry boundary; otherwise the call
		// batcher denies the post-expiry launch with min-calls (correct, other rule).
		const t = new MitigationThrottle({ minPassCalls: 1 });
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) {
			t.recordPass(T0 + i * S, 480); // passes spaced < gap is fine for streak counting — recordPass has no gap rule
		}
		const expiredAt = T0 + ANTI_LOOP_DEFAULTS.maxStallStreak * S + ANTI_LOOP_DEFAULTS.cooldownMs; // cooldown was armed at the last pass (T0+3s)
		expect(t.evaluate(expiredAt - S, 500)).toEqual({ allowed: false, reason: "stall-cooldown" });
		expect(t.evaluate(expiredAt, 500)).toEqual({ allowed: true }); // boundary is inclusive (now < until denies)
	});

	it("a genuinely deepening overflow bypasses an ACTIVE cooldown", () => {
		const t = new MitigationThrottle();
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) t.recordPass(T0 + i * S, 480); // → cooldown until T0+3s+90s
		expect(t.evaluate(T0 + 5_000, 10_000)).toEqual({ allowed: true }); // far past the ×1.25 threshold (600) — real overflow growth always wins
	});

	it("deepening bypass uses the last recorded residual as its base", () => {
		const t = new MitigationThrottle();
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) t.recordPass(T0 + i * S, 480); // cooldown active, lastDeficit=480 → threshold 600
		expect(t.evaluate(T0 + 5_000, 599)).toEqual({ allowed: false, reason: "stall-cooldown" });
		expect(t.evaluate(T0 + 5_001, 600)).toEqual({ allowed: true }); // exactly at threshold (≥) → bypass
	});

	it("a converging pass resets the streak AND clears an active cooldown immediately", () => {
		// minPassCalls: 1 isolates the convergence-disengagement rule. Convergence
		// clears streak + cooldown, but the call-count batcher still gates the next
		// launch until `minPassCalls` requests passed — that is a deliberate second
		// guard (a converged wave may legitimately re-open next request; batching
		// decides when the next one is worth running).
		// The post-convergence launch must also clear min-gap: recordPass() moves
		// lastPassAtMs, so evaluating 1 s later is denied by min-gap regardless of the
		// cooldown. Space past the gap; the point still stands because the would-be
		// cooldown window (last stall + cooldownMs = T0+3s+90s = T0+93s) still covers
		// T0+5s+20s+1s = T0+26s — i.e. we are INSIDE the old window and it is off.
		const pastGap = 5_000 + ANTI_LOOP_DEFAULTS.minGapMs + S;
		const insideOldWindow = 5_000 + ANTI_LOOP_DEFAULTS.minGapMs + S < ANTI_LOOP_DEFAULTS.cooldownMs;
		expect(insideOldWindow).toBe(true); // the assertion below is only meaningful if so

		const t = new MitigationThrottle({ minPassCalls: 1 });
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak - 1; i++) t.recordPass(T0 + i * S, 480); // streak 2 of 3
		t.recordPass(T0 + 5_000, 0); // converged → disengage
		expect(t.evaluate(T0 + pastGap, 500)).toEqual({ allowed: true }); // no cooldown despite being "inside" the would-be window

		const t2 = new MitigationThrottle({ minPassCalls: 1 });
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) t2.recordPass(T0 + i * S, 480); // full cooldown engaged
		t2.recordPass(T0 + 5_000, 0); // converged mid-cooldown → cleared immediately
		expect(t2.evaluate(T0 + pastGap, 500)).toEqual({ allowed: true });
	});

	it("stalls after a convergence do not inherit the old streak", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 480); // stall 1
		t.recordPass(T0 + ANTI_LOOP_DEFAULTS.minGapMs, 0); // converged → reset
		t.recordPass(T0 + 2 * ANTI_LOOP_DEFAULTS.minGapMs, 480); // fresh stall 1 (not 3)
		expect(t.evaluate(T0 + 3 * ANTI_LOOP_DEFAULTS.minGapMs - S, 500)).toEqual({ allowed: false, reason: "min-gap" }); // still in min-gap, NOT cooldown
	});

	it("independent instances do not share state (per-session isolation)", () => {
		const a = new MitigationThrottle();
		const b = new MitigationThrottle();
		a.recordPass(T0, 480);
		expect(b.evaluate(T0 + S, 500)).toEqual({ allowed: true }); // B unaffected by A's pass
	});

	it("honors custom config (minGapMs override)", () => {
		// minPassCalls: 1 so this exercises the minGapMs override, not the call batcher.
		const t = new MitigationThrottle({ minGapMs: 500, minPassCalls: 1 });
		t.recordPass(T0, 480);
		expect(t.evaluate(T0 + 499, 500)).toEqual({ allowed: false, reason: "min-gap" });
		expect(t.evaluate(T0 + 500, 500)).toEqual({ allowed: true });
	});

	it("min-calls batches waves: allowed on the 4th call, denied before", () => {
		// The rule the wall-clock gap could not enforce: on a slow local model every
		// inter-request gap exceeds minGapMs, so gap-only logic never batched the
		// single-row wave cadence. Counting REQUESTS between passes does.
		const t = new MitigationThrottle();
		t.recordPass(T0, 480);
		const gap = ANTI_LOOP_DEFAULTS.minGapMs + S; // spaced far enough that only min-calls can deny
		for (let c = 1; c < ANTI_LOOP_DEFAULTS.minPassCalls; c++) {
			expect(t.evaluate(T0 + c * gap, 500)).toEqual({ allowed: false, reason: "min-calls" });
		}
		expect(t.evaluate(T0 + ANTI_LOOP_DEFAULTS.minPassCalls * gap, 500)).toEqual({ allowed: true });
	});

	it("deepening overflow bypasses min-calls too — batching must never strand real overflow", () => {
		const t = new MitigationThrottle();
		t.recordPass(T0, 400); // lastDeficit 400 → deepening threshold 500
		// Spaced past minGapMs, so min-gap cannot be the rule that fires.
		const gap = ANTI_LOOP_DEFAULTS.minGapMs + S;
		expect(t.evaluate(T0 + gap, 499)).toEqual({ allowed: false, reason: "min-calls" });
		expect(t.evaluate(T0 + 2 * gap, 500)).toEqual({ allowed: true }); // exactly at threshold → bypass
	});

	it("recordPass reports engagement exactly once — on the Nth consecutive stall", () => {
		const t = new MitigationThrottle();
		expect(t.recordPass(T0, 480)).toBe(false); // stall 1 of 3
		expect(t.recordPass(T0 + ANTI_LOOP_DEFAULTS.minGapMs, 480)).toBe(false); // stall 2 — no engagement yet
		expect(t.recordPass(T0 + 2 * ANTI_LOOP_DEFAULTS.minGapMs, 480)).toBe(true); // stall 3 → cooldown engaged (reported once)
	});

	it("exposes sane frozen defaults", () => {
		expect(ANTI_LOOP_DEFAULTS.minGapMs).toBeGreaterThan(0);
		expect(ANTI_LOOP_DEFAULTS.deepeningFactor).toBeGreaterThanOrEqual(1.25);
		expect(ANTI_LOOP_DEFAULTS.maxStallStreak).toBeGreaterThanOrEqual(2);
		expect(Object.isFrozen(ANTI_LOOP_DEFAULTS)).toBe(true);
	});
});
