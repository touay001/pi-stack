import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BudgetState, ContextBudgetManager } from "../budget-manager";
import type { ManagerConfig } from "../budget-manager";
import { applyModelOverrides, loadConfig } from "../config";

// The manager resolves thresholds per-model through config.ts (single source of
// truth). Tests resolve the SAME way and pick utilization points strictly inside
// each band so they stay valid if a user config file tweaks the defaults.
const MODEL = "test-model-x9"; // cannot startsWith any shipped override id
const TH = () => applyModelOverrides(loadConfig(), MODEL).thresholds;

function makeManager(overrides: Partial<ManagerConfig> = {}): ContextBudgetManager {
	return new ContextBudgetManager({ sessionId: "state-machine-test", modelId: MODEL, ...overrides });
}

/** Drive anchored utilization to `frac` of effective capacity (the real transition driver in index.ts is syncFromUsage). */
function drive(mgr: ContextBudgetManager, frac: number): void {
	mgr.syncFromUsage(Math.round(frac * mgr.effectiveCapacity));
}

// Band interior points relative to resolved thresholds.
const uWarn = () => (TH().warning + TH().critical) / 2; // strictly in WARNING band
const uCrit = () => (TH().critical + 1) / 2; // strictly above CRITICAL line
const uHyst = () => (TH().recoveryLine + TH().warning) / 2; // hysteresis band: >= recovery, < warning
const uSafe = () => TH().recoveryLine * 0.9; // strictly below the recovery gate

let consoleSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
	consoleSpy = vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => consoleSpy.mockClear());
afterAll(() => consoleSpy.mockRestore());

describe("effective capacity formula", () => {
	it("applies output reserve then safety margin (binary-exact values)", () => {
		const m = makeManager({ contextWindow: 100_000, outputReserveTokens: 20_000, safetyMarginPct: 0.25 });
		expect(m.effectiveCapacity).toBe(60_000); // floor((100000-20000) * 0.75)

		const m2 = makeManager({ contextWindow: 131_072, outputReserveTokens: 0, safetyMarginPct: 0 });
		expect(m2.effectiveCapacity).toBe(131_072); // no reserve, zero margin → full window

		const m3 = makeManager({ contextWindow: 5_000, outputReserveTokens: 9_000, safetyMarginPct: 0.5 });
		expect(m3.effectiveCapacity).toBe(0); // over-reserved clamps to zero, never negative
	});

	it("exposes mitigationTargetLine as floor(effCap × target)", () => {
		const m = makeManager({ contextWindow: 100_000, outputReserveTokens: 20_000, safetyMarginPct: 0.25 });
		expect(m.mitigationTargetLine).toBe(Math.floor(60_000 * TH().mitigationTarget));
	});

	it("guards division by zero when capacity is exhausted", () => {
		const m = makeManager({ contextWindow: 1_000, outputReserveTokens: 2_000 });
		expect(m.currentUtilization()).toBe(0); // cap === 0 → utilization 0, no NaN/Infinity
	});
});

describe("upward transitions are immediate on breach", () => {
	it("NORMAL → WARNING when crossing the warning line", () => {
		const m = makeManager();
		expect(m.getState()).toBe(BudgetState.NORMAL);
		drive(m, uWarn());
		expect(m.getState()).toBe(BudgetState.WARNING);
	});

	it("NORMAL → CRITICAL directly on a huge jump (skips WARNING)", () => {
		const m = makeManager();
		drive(m, uCrit());
		expect(m.getState()).toBe(BudgetState.CRITICAL);
	});

	it("WARNING → CRITICAL when the critical line is crossed", () => {
		const m = makeManager();
		drive(m, uWarn()); // WARNING first…
		drive(m, uCrit()); // …then breach critical
		expect(m.getState()).toBe(BudgetState.CRITICAL);
	});

	it("a pre-breach value never enters WARNING from NORMAL", () => {
		const m = makeManager();
		drive(m, uHyst()); // between recovery and warning lines: still safe-side of entry gate
		expect(m.getState()).toBe(BudgetState.NORMAL);
	});
});

describe("downward transitions require the hysteresis gate", () => {
	it("WARNING holds while utilization stays above the recovery line (no flapping)", () => {
		const m = makeManager();
		drive(m, uWarn()); // → WARNING
		expect(m.getState()).toBe(BudgetState.WARNING);
		drive(m, uHyst()); // dropped a lot but still ≥ recoveryLine
		expect(m.getState()).toBe(BudgetState.WARNING);
	});

	it("WARNING exits to NORMAL only below the recovery line", () => {
		const m = makeManager();
		drive(m, uWarn()); // → WARNING on entry
		expect(m.getState()).toBe(BudgetState.WARNING);
		drive(m, TH().recoveryLine + (TH().warning - TH().recoveryLine) * 0.25); // still inside hysteresis band: hold
		expect(m.getState()).toBe(BudgetState.WARNING);
		drive(m, uSafe()); // deep clearance → exit
		expect(m.getState()).toBe(BudgetState.NORMAL);
	});

	it("CRITICAL drops to WARNING as soon as utilization falls below the critical line (current semantics)", () => {
		const m = makeManager();
		drive(m, uCrit()); // CRITICAL
		expect(m.getState()).toBe(BudgetState.CRITICAL);
		drive(m, uWarn()); // below critical but above recovery → WARNING, not NORMAL
		expect(m.getState()).toBe(BudgetState.WARNING);
	});

	it("CRITICAL holds while utilization stays at/above the critical line", () => {
		const m = makeManager();
		drive(m, uCrit());
		drive(m, TH().critical + 0.02); // still breaching
		expect(m.getState()).toBe(BudgetState.CRITICAL);
	});

	it("CRITICAL can exit straight to NORMAL on deep clearance", () => {
		const m = makeManager();
		drive(m, uCrit());
		drive(m, uSafe());
		expect(m.getState()).toBe(BudgetState.NORMAL);
	});
});

describe("anchoring semantics (syncFromUsage / syncPostMitigation)", () => {
	it("null usage preserves the previous anchor instead of zeroing it", () => {
		const m = makeManager();
		drive(m, uWarn()); // WARNING at ~mid band
		const utilBefore = m.currentUtilization();
		m.syncFromUsage(null); // provider returned no count this turn
		expect(m.getState()).toBe(BudgetState.WARNING);
		expect(m.currentUtilization()).toBeCloseTo(utilBefore, 10);
	});

	it("reportedWindow rescales capacity and utilization", () => {
		const m = makeManager({ contextWindow: 100_000 });
		drive(m, uWarn()); // WARNING under the 100k window
		expect(m.getState()).toBe(BudgetState.WARNING);

		const tokens = Math.round(uSafe() * m.effectiveCapacity);
		m.syncFromUsage(tokens, 50_000); // same token count, half the window → doubled utilization
		expect(m.effectiveCapacity).toBeLessThan(100_000);
		expect(m.currentUtilization()).toBeGreaterThan(uSafe());
	});

	it("syncPostMitigation sets the anchor unconditionally and re-evaluates state", () => {
		// HERMETIC: the state expectation is derived from the RESOLVED thresholds, not
		// from the shipped defaults. loadConfig() reads a live user config, and this
		// machine ships mitigationTarget 0.70 > recoveryLine 0.65 — so clearing to the
		// target line stops the deficit loop but does NOT cross the hysteresis gate.
		// Asserting NORMAL there encoded an assumption about a user's config file.
		const m = makeManager();
		drive(m, uCrit()); // CRITICAL first…
		const tokens = Math.round(TH().mitigationTarget * m.effectiveCapacity);
		m.syncPostMitigation(tokens); // …waves cleared to the deficit target line
		expect(m.currentUtilization()).toBeCloseTo(tokens / m.effectiveCapacity, 10); // anchor set unconditionally
		const targetCrossesRecovery = TH().mitigationTarget < TH().recoveryLine;
		expect(m.getState()).toBe(targetCrossesRecovery ? BudgetState.NORMAL : BudgetState.WARNING);
	});
});

describe("evaluatePreRequest: anchored vs estimator path + deficit exposure", () => {
	it("anchored snapshot → tier3, no estimation, exact deficit against mitigationTargetLine", async () => {
		const m = makeManager();
		drive(m, uCrit()); // CRITICAL via the real driver

		const tokens = Math.round(uCrit() * m.effectiveCapacity);
		const ev = await m.evaluatePreRequest({ tokens }, []);
		expect(ev.anchored).toBe(true);
		expect(ev.estimation.tierUsed).toBe("tier3");
		expect(ev.state).toBe(BudgetState.CRITICAL);
		expect(ev.mitigation).toBe("layers1to3");
		expect(ev.recommendCompaction).toBe(true); // CRITICAL state OR util ≥ critical line — both true here
		expect(ev.deficitTokens).toBe(Math.max(0, tokens - m.mitigationTargetLine));
		expect(ev.deficitTokens).toBeGreaterThan(0);
	});

	it("deficit loop contract: after mitigation waves clear below the target line, deficit is 0 and compaction stops", async () => {
		const m = makeManager();
		drive(m, uCrit()); // CRITICAL, large deficit…
		let ev = await m.evaluatePreRequest({ tokens: Math.round(uCrit() * m.effectiveCapacity) }, []);
		expect(ev.deficitTokens).toBeGreaterThan(0);

		m.syncPostMitigation(Math.floor(m.mitigationTargetLine)); // index.ts calls this with the post-wave count
		ev = await m.evaluatePreRequest({ tokens: m.mitigationTargetLine }, []);
		// The LOOP contract is DEFICIT-driven: at the target line the deficit is 0, so
		// compaction stops — independent of whether that line also crosses the recovery
		// gate. Whether it does depends on the user's thresholds (defaults say yes:
		// 0.45 < 0.65; this machine's live config says no: 0.70 > 0.65), so the state
		// assertion is derived rather than hard-coded.
		expect(ev.deficitTokens).toBe(0);
		expect(ev.recommendCompaction).toBe(false);
		expect(ev.state).toBe(TH().mitigationTarget < TH().recoveryLine ? BudgetState.NORMAL : BudgetState.WARNING);

		// …and the hysteresis exit is a separate step: clear BELOW the recovery gate and
		// the state does leave CRITICAL/WARNING. This is the half the old test conflated
		// with "deficit == 0".
		m.syncPostMitigation(Math.round(uSafe() * m.effectiveCapacity));
		expect(m.getState()).toBe(BudgetState.NORMAL);
	});

	it("no snapshot → local estimator path (cold start, no provider yet)", async () => {
		const m = makeManager();
		const ev = await m.evaluatePreRequest(undefined, [
			{ name: "system", content: "x".repeat(4_000) },
			{ name: "user", lengthHint: 123 },
		]);
		expect(ev.anchored).toBe(false);
		expect(ev.estimation.totalEstimatedTokens).toBeGreaterThan(0);
		expect(Number.isFinite(ev.utilization)).toBe(true);
		expect(ev.deficitTokens).toBeGreaterThanOrEqual(0);
	});

	it("mitigation tier mapping follows state (WARNING → layer1, NORMAL → none)", async () => {
		const m = makeManager();
		drive(m, uWarn()); // WARNING
		let ev = await m.evaluatePreRequest({ tokens: Math.round(uWarn() * m.effectiveCapacity) }, []);
		expect(ev.mitigation).toBe("layer1");

		drive(m, uSafe()); // back to NORMAL
		ev = await m.evaluatePreRequest({ tokens: Math.round(uSafe() * m.effectiveCapacity) }, []);
		expect(ev.mitigation).toBe("none");
	});
});

describe("living manifest registry", () => {
	it("empty registry → empty markdown, zero cumulative offload", () => {
		const m = makeManager();
		expect(m.getLivingManifestMarkdown()).toBe("");
		expect(m.getCumulativeOffloadedTokens()).toBe(0);
	});

	it("registering items accumulates tokens and renders pointer rows", () => {
		const m = makeManager();
		m.registerManifestItem("_ctxstore_df_a[3]", "dataframe 12x40", 120);
		m.registerManifestItem("_ctxstore_log_b[7]", "log tail slice", 340);
		expect(m.getCumulativeOffloadedTokens()).toBe(460);

		const md = m.getLivingManifestMarkdown();
		expect(md).toContain("LIVING MANIFEST");
		expect(md).toContain("`_ctxstore_df_a[3]`");
		expect(md).toContain("_ctxstore_log_b[7]");
	});

	it("re-registering a pointer replaces its row (Map key); cumulative total still accumulates (current semantics)", () => {
		const m = makeManager();
		m.registerManifestItem("_ctxstore_x[1]", "v1", 100);
		m.registerManifestItem("_ctxstore_x[1]", "v2-updated", 90); // same key → Map.set replaces the row
		const md = m.getLivingManifestMarkdown();
		expect(md.match(/_ctxstore_x\[1\]/g)).toHaveLength(1);
		expect(md).toContain("v2-updated");
		expect(m.getCumulativeOffloadedTokens()).toBe(190); // += is unconditional: current behavior, documented here
	});

	it("setCumulativeOffloadedTokens rejects negative values but accepts zero/positive", () => {
		const m = makeManager();
		m.registerManifestItem("_ctxstore_a[0]", "g", 460);
		m.setCumulativeOffloadedTokens(-5); // ignored → keeps 460
		expect(m.getCumulativeOffloadedTokens()).toBe(460);
		m.setCumulativeOffloadedTokens(10);
		expect(m.getCumulativeOffloadedTokens()).toBe(10);
	});
});
