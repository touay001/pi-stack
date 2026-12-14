import { describe, expect, it } from "vitest";
import { computeOutputClamp, estimatePayloadTokens, type OutputClampConfig } from "../output-clamp.js";

const CFG: OutputClampConfig = {
	outputTokenFloor: 4096,
	outputTokenCap: 32768,
	outputSafetyTokens: 2048,
	promptEstimateCorrection: 0.9,
};

/** Payload whose messages JSON-encode to roughly `tokens` tokens (chars/4). */
function payloadOf(tokens: number): { messages: unknown[] } {
	return { messages: [{ role: "user", content: "x".repeat(tokens * 4) }] };
}

describe("estimatePayloadTokens", () => {
	it("counts messages + tools + system with the correction factor", () => {
		const est = estimatePayloadTokens(
			{ messages: [{ role: "user", content: "x".repeat(4000) }], tools: [], system: undefined },
			0.9,
		);
		// JSON wrapper adds a few chars; 4000 chars → ~1000 tokens → ×0.9 ≈ 900±slack
		expect(est).toBeGreaterThan(850);
		expect(est).toBeLessThan(1000);
	});
});

describe("computeOutputClamp", () => {
	it("LIVE CASE: pi's clamp depressed to 18,793 by a thinking-inflated anchor → raised to the cap", () => {
		// Real prompt ~34k tokens; window 102,400; pi sent 18,793.
		const decision = computeOutputClamp(18_793, payloadOf(34_000), 102_400, CFG);
		expect(decision.fixed).not.toBeNull();
		expect(decision.fixed!).toBe(Math.min(CFG.outputTokenCap, decision.available));
		expect(decision.fixed!).toBeGreaterThan(18_793); // the truncated edit had room now
		expect(decision.fixed!).toBe(CFG.outputTokenCap); // 32,768 — headroom-limited by cap
	});

	it("post-offload collapse: max_tokens = 1 → raised to the real allowance", () => {
		const decision = computeOutputClamp(1, payloadOf(20_000), 102_400, CFG);
		expect(decision.fixed).toBe(CFG.outputTokenCap);
	});

	it("never LOWERS a healthy clamp (pi's value above the cap stands)", () => {
		// pi allows 60k; cap+available give 32,768 → no override.
		const decision = computeOutputClamp(60_000, payloadOf(30_000), 102_400, CFG);
		expect(decision.fixed).toBeNull();
	});

	it("genuinely full window → pi's clamp stands even if small", () => {
		// Prompt exceeds the window even after the 0.9 correction: available ≤ 0.
		const decision = computeOutputClamp(1, payloadOf(130_000), 102_400, CFG);
		expect(decision.available).toBeLessThanOrEqual(0);
		expect(decision.fixed).toBeNull();
	});

	it("unknown window → no override", () => {
		expect(computeOutputClamp(1, payloadOf(10_000), 0, CFG).fixed).toBeNull();
	});

	it("available below the cap caps at available (mid-load window)", () => {
		// 80k prompt in a 102.4k window → available ≈ 102400 − 72000 − 2048 ≈ 28k < cap.
		const decision = computeOutputClamp(1, payloadOf(80_000), 102_400, CFG);
		expect(decision.fixed).toBe(decision.available);
		expect(decision.fixed!).toBeLessThan(CFG.outputTokenCap);
	});
});
