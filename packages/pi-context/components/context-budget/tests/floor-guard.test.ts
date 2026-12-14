import { describe, expect, it } from "vitest";
import {
	achievableLine,
	floorAboveTargetLine,
	floorBoundEntry,
	floorHysteresisTokens,
	OverheadTracker,
	shouldAutoCompactOnEntry,
} from "../floor-guard.js";

// Boundary behavior of the floor-aware achievable line (FLOOR-LOOP-FIX.md §3A).
// The contract: the line is never below the configured target (the normal
// case), rises to cover the un-trimmable floor when that floor sits above the
// target (the reported loop), and always carries a hysteresis buffer so
// estimator noise at the exact boundary can't re-launch waves for dust.
//
// The B″ predicates below pin the 2026-10-08 review fix: floor-bound ENTRY
// (B′) covers two flavors, but only the floor-above-line flavor may FIRE a
// programmatic compaction — the L1-converged-alone flavor is the designed
// normal steady state of a long tool-heavy session, and pi's compact() aborts
// the in-flight turn without retrying it.

const CAP = 25_650; // effectiveCapacity of the incident's small-window model
const TARGET = 11_542; // 45% mitigation target on CAP
const HYST = 513; // floor(max(256, 0.02 × CAP))

describe("floorHysteresisTokens", () => {
	it("is 2% of effective capacity on normal windows", () => {
		expect(floorHysteresisTokens(CAP)).toBe(513);
		expect(floorHysteresisTokens(200_000)).toBe(4000);
	});

	it("clamps to a 256-token minimum on tiny windows", () => {
		expect(floorHysteresisTokens(1000)).toBe(256); // 2% would be 20 — dust guard wins
		expect(floorHysteresisTokens(0)).toBe(256);
	});
});

describe("achievableLine", () => {
	it("floor < line: stays at the configured target (+ hysteresis)", () => {
		// Healthy long session — protected content well under the target.
		expect(achievableLine(TARGET, 5_000, 1_000, CAP)).toBe(TARGET + HYST);
	});

	it("floor > line: rises to the floor (+ hysteresis) — the reported bug's shape", () => {
		// Incident arithmetic: un-trimmable recent window + overhead above the
		// 45% target line. The deficit vs THIS line is the trimmable sliver,
		// not the unreachable 14.9k the old math demanded.
		const line = achievableLine(TARGET, 19_500, 2_500, CAP);
		expect(line).toBe(22_000 + HYST);
		expect(26_000 - line).toBeLessThan(26_000 - TARGET); // floor-aware deficit strictly smaller
	});

	it("floor == line: exact boundary still adds the hysteresis buffer", () => {
		const floor = TARGET; // protected + overhead exactly at the target
		expect(achievableLine(TARGET, floor, 0, CAP)).toBe(TARGET + HYST);
	});

	it("clamps negative protected/overhead inputs at zero", () => {
		expect(achievableLine(TARGET, -5_000, -1_000, CAP)).toBe(TARGET + HYST);
	});
});

describe("OverheadTracker", () => {
	it("a positive provider−view gap is fresh evidence and wins outright", () => {
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(9_000, 4_000);
		expect(t.value).toBe(5_000);
		t.record(7_000, 6_500);
		expect(t.value).toBe(500); // newer observation replaces, never merges
	});

	it("hard-caps the estimate at 25% of effective capacity (min 1024)", () => {
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(1_000_000, 1_000);
		expect(t.value).toBe(Math.floor(CAP * 0.25)); // drift can never swallow capacity
		const tiny = new OverheadTracker();
		tiny.setCap(100);
		tiny.record(1_000_000, 0);
		expect(tiny.value).toBe(1024); // floor of the cap
	});

	it("a non-positive gap is NOT evidence of zero overhead — it decays", () => {
		// The fat re-clone case: the per-call view is fatter than last
		// request's usage (stubs never persist). Treating that as evidence
		// would zero the estimate every call (floor-guard.ts record() contract).
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(9_000, 4_000); // estimate 5_000
		t.record(5_000, 8_000); // view fatter than provider — decay instead
		expect(t.value).toBe(4_500); // floor(5_000 × 0.9)
	});

	it("a null provider anchor decays the stored estimate", () => {
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(9_000, 4_000);
		t.record(null, 4_000);
		expect(t.value).toBe(4_500);
	});

	it("decays to the 256-token noise floor, then stops tracking dust", () => {
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(1_000, 200); // estimate 800
		t.record(null, 0); // 720
		t.record(null, 0); // 648
		t.record(null, 0); // 583
		t.record(null, 0); // 524
		t.record(null, 0); // 471
		t.record(null, 0); // 424
		t.record(null, 0); // 381
		t.record(null, 0); // 342
		t.record(null, 0); // 308
		t.record(null, 0); // 277
		t.record(null, 0); // 249 < 256 → 0
		expect(t.value).toBe(0);
	});

	it("reset() clears the estimate", () => {
		const t = new OverheadTracker();
		t.setCap(CAP);
		t.record(9_000, 4_000);
		t.reset();
		expect(t.value).toBe(0);
	});
});

describe("floorBoundEntry (B′ entry predicate)", () => {
	it("incident shape: no wave archived, not bound, over configured line, at/below achievable line", () => {
		// 18.8k residual over the configured line, deficit vs the floor-aware
		// line already ≤ 0 — nothing left to launch. Terminal.
		expect(floorBoundEntry(0, false, 18_822, 0)).toBe(true);
		expect(floorBoundEntry(0, false, 18_822, -513)).toBe(true); // converged within hysteresis
	});

	it("a wave that archived this call is healthy convergence, not entry", () => {
		expect(floorBoundEntry(4, false, 18_822, 0)).toBe(false);
	});

	it("already-bound sessions re-probe through the B′ re-engage leg, not entry", () => {
		expect(floorBoundEntry(0, true, 18_822, 0)).toBe(false);
	});

	it("under the configured line is the release leg, not entry", () => {
		expect(floorBoundEntry(0, false, 0, 0)).toBe(false);
	});

	it("a still-clearable deficit (dynamicDeficit > 0) has waves to run — not entry", () => {
		expect(floorBoundEntry(0, false, 18_822, 9_000)).toBe(false);
	});
});

describe("floorAboveTargetLine (B″ discriminator)", () => {
	it("incident shape: protected floor + overhead above the target line", () => {
		expect(floorAboveTargetLine(19_500, 2_500, TARGET)).toBe(true);
	});

	it("normal long session: floor + overhead comfortably below the line", () => {
		expect(floorAboveTargetLine(5_000, 1_500, TARGET)).toBe(false);
	});

	it("exact boundary counts as above (≥) — the floor IS the line", () => {
		expect(floorAboveTargetLine(10_042, 1_500, TARGET)).toBe(true);
	});

	it("clamps negative inputs at zero, commensurable with achievableLine()", () => {
		expect(floorAboveTargetLine(-5_000, 1_500, TARGET)).toBe(false); // 0 + 1500 < line
		expect(floorAboveTargetLine(-5_000, TARGET, TARGET)).toBe(true); // 0 + line ≥ line
	});
});

describe("shouldAutoCompactOnEntry (B″ trigger — 2026-10-08 review fix)", () => {
	it("flavor (a) floor ≥ line AT capacity pressure: FIRES — the incident, no wave can ever clear it", () => {
		expect(shouldAutoCompactOnEntry({
			waveArchivedTurns: 0,
			alreadyBound: false,
			rawDeficit: 18_822,
			dynamicDeficit: 0,
			floorTokens: 19_500,
			overheadTokens: 2_500,
			targetLine: TARGET,
			utilization: 0.93, // at/above the gate line — real capacity pressure
			minUtilization: 0.9,
		})).toBe(true);
	});

	it("REGRESSION: flavor (b) L1-converged normal session enters bound but NEVER fires", () => {
		// The false-positive path from the review: long tool-heavy session over
		// the target line, floor BELOW the line, per-call stubbing (tokensToFree
		// = MAX_SAFE_INTEGER) alone brought dynamicDeficit ≤ 0 → no L4 wave →
		// entry-shaped. Firing here would abort a healthy in-flight turn (pi's
		// manual compact never retries) to fix an already-tamed prompt.
		const inputs = {
			waveArchivedTurns: 0,
			alreadyBound: false,
			rawDeficit: 4_000,
			dynamicDeficit: 0,
			floorTokens: 5_000,
			overheadTokens: 1_500,
			targetLine: TARGET,
			utilization: 0.93, // high pressure — the gate is NOT what keeps this case quiet
			minUtilization: 0.9,
		};
		expect(floorBoundEntry(inputs.waveArchivedTurns, inputs.alreadyBound, inputs.rawDeficit, inputs.dynamicDeficit)).toBe(true); // B′ still enters (quiet, suppress L4)
		expect(shouldAutoCompactOnEntry(inputs)).toBe(false); // B″ must not fire
	});

	it("healthy convergence via a wave, and already-bound, never fire", () => {
		expect(shouldAutoCompactOnEntry({
			waveArchivedTurns: 4, alreadyBound: false, rawDeficit: 18_822, dynamicDeficit: 0,
			floorTokens: 19_500, overheadTokens: 2_500, targetLine: TARGET,
			utilization: 0.93, minUtilization: 0.9,
		})).toBe(false);
		expect(shouldAutoCompactOnEntry({
			waveArchivedTurns: 0, alreadyBound: true, rawDeficit: 18_822, dynamicDeficit: 0,
			floorTokens: 19_500, overheadTokens: 2_500, targetLine: TARGET,
			utilization: 0.93, minUtilization: 0.9,
		})).toBe(false);
	});

	it("REGRESSION (large window): floor ≥ line at ~47% utilization NEVER fires — the utilization gate", () => {
		// The reported shape on a 128K window: protected floor above the 45% target line while real
		// utilization is nowhere near capacity. Firing there rewrote session storage early and burned
		// scarce per-session fire budget, leaving marathon sessions with manual /compact as the only
		// escape when the model loops; B″ must now wait for the budget-manager's pressure line.
		expect(shouldAutoCompactOnEntry({
			waveArchivedTurns: 0,
			alreadyBound: false,
			rawDeficit: 18_822,
			dynamicDeficit: 0,
			floorTokens: 19_500,
			overheadTokens: 2_500,
			targetLine: TARGET,
			utilization: 0.47, // floor-bound at ~47% of a large window — healthy headroom remains
			minUtilization: 0.9,
		})).toBe(false);
	});

	it("gate is inclusive exactly AT the line", () => {
		expect(shouldAutoCompactOnEntry({
			waveArchivedTurns: 0, alreadyBound: false, rawDeficit: 18_822, dynamicDeficit: 0,
			floorTokens: 19_500, overheadTokens: 2_500, targetLine: TARGET,
			utilization: 0.9, minUtilization: 0.9,
		})).toBe(true);
	});
});
