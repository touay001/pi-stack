import { describe, expect, it } from "vitest";
import { AUTO_COMPACT_DEFAULTS, AutoCompactGate } from "../auto-compact-gate";

// Fixed epoch base — the gate takes explicit timestamps (no Date.now() in tests).
const T0 = 1_700_000_000_000;
const S = 1_000; // one second, ms

describe("AutoCompactGate", () => {
	it("allows the first firing on a cold instance (nothing recorded yet)", () => {
		const g = new AutoCompactGate();
		expect(g.evaluate(T0)).toEqual({ allowed: true });
	});

	it("denies a second firing inside the cooldown", () => {
		const g = new AutoCompactGate();
		g.recordFiring(T0);
		expect(g.evaluate(T0 + S)).toEqual({ allowed: false, reason: "cooldown" });
	});

	it("allows again exactly at the cooldown boundary", () => {
		const g = new AutoCompactGate();
		g.recordFiring(T0);
		expect(g.evaluate(T0 + AUTO_COMPACT_DEFAULTS.cooldownMs)).toEqual({ allowed: true });
	});

	it("denies with max-per-session after the cap, even long past multiple cooldowns", () => {
		const g = new AutoCompactGate();
		for (let i = 0; i < AUTO_COMPACT_DEFAULTS.maxPerSession; i++) {
			g.recordFiring(T0 + i * (AUTO_COMPACT_DEFAULTS.cooldownMs + S)); // each firing spaced a full cooldown apart
		}
		const farLater = T0 + AUTO_COMPACT_DEFAULTS.maxPerSession * 5 * AUTO_COMPACT_DEFAULTS.cooldownMs;
		expect(g.evaluate(farLater)).toEqual({ allowed: false, reason: "max-per-session" }); // cap outlives gaps
	});

	it("respects custom constructor config over defaults", () => {
		const g = new AutoCompactGate({ cooldownMs: 1_000, maxPerSession: 2 });
		g.recordFiring(T0);
		expect(g.evaluate(T0 + S)).toEqual({ allowed: true }); // 1s gap ≥ custom 1s cooldown (default would deny)
		g.recordFiring(T0 + S);
		const farLater = T0 + 10 * AUTO_COMPACT_DEFAULTS.cooldownMs;
		expect(g.evaluate(farLater)).toEqual({ allowed: false, reason: "max-per-session" }); // custom cap of 2 applies
	});

	it("recordFiring advances both the count and the cooldown anchor in one call", () => {
		const g = new AutoCompactGate();
		g.recordFiring(T0 + 5 * S);
		expect(g.evaluate(T0 + 6 * S)).toEqual({ allowed: false, reason: "cooldown" }); // anchored at T0+5s, not T0
	});

	it("a failed firing (recorded but compact never succeeded) still consumes the slot", () => {
		const g = new AutoCompactGate();
		g.recordFiring(T0); // caller records BEFORE ctx.compact — a failure must not tight-retry
		expect(g.evaluate(T0 + AUTO_COMPACT_DEFAULTS.cooldownMs - S)).toEqual({ allowed: false, reason: "cooldown" });
	});

	it("exposes firings/cap for the footer's `auto F/C` budget readout", () => {
		const g = new AutoCompactGate({ maxPerSession: 2 });
		expect(g.cap).toBe(2);
		expect(g.firings).toBe(0); // armed but never fired
		g.recordFiring(T0);
		g.recordFiring(T0 + AUTO_COMPACT_DEFAULTS.cooldownMs + S); // spaced — both consume slots
		expect(g.firings).toBe(2); // consumed == cap → footer shows auto 2/2 while evaluate() denies
		expect(g.evaluate(T0 + 10 * AUTO_COMPACT_DEFAULTS.cooldownMs)).toEqual({ allowed: false, reason: "max-per-session" });
	});
});
