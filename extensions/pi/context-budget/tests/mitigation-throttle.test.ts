import { describe, expect, it } from "vitest";
import { ANTI_LOOP_DEFAULTS, MitigationThrottle } from "../mitigation-throttle";

// Fixed epoch base — the throttle takes explicit timestamps (no Date.now() in tests).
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
		const t = new MitigationThrottle();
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
		const t = new MitigationThrottle();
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
		const t = new MitigationThrottle();
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak - 1; i++) t.recordPass(T0 + i * S, 480); // streak 2 of 3
		t.recordPass(T0 + 5_000, 0); // converged → disengage
		expect(t.evaluate(T0 + 6_000, 500)).toEqual({ allowed: true }); // no cooldown despite being "inside" the would-be window

		const t2 = new MitigationThrottle();
		for (let i = 1; i <= ANTI_LOOP_DEFAULTS.maxStallStreak; i++) t2.recordPass(T0 + i * S, 480); // full cooldown engaged
		t2.recordPass(T0 + 5_000, 0); // converged mid-cooldown → cleared immediately
		expect(t2.evaluate(T0 + 6_000, 500)).toEqual({ allowed: true });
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
		const t = new MitigationThrottle({ minGapMs: 500 });
		t.recordPass(T0, 480);
		expect(t.evaluate(T0 + 499, 500)).toEqual({ allowed: false, reason: "min-gap" });
		expect(t.evaluate(T0 + 500, 500)).toEqual({ allowed: true });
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
