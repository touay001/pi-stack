import { describe, expect, it } from "vitest";
import { countTokens } from "../token-counter.js";
import {
	renderStub,
	totalToolResultTokens,
	truncateToolResults,
	type ToolResultItem,
} from "../layer-tool-truncate.js";

// Coverage for §4.3 Layer 3 truncation. This function previously had ZERO
// tests while its freed-token accounting was being changed (perf review
// 2026-11-07: stub cost hoisted out of the victim loop). The contract pinned
// here is the one a regression would break: largest-first victim order,
// freed = Σ(original − stubCost) per victim, stop at tokensToFree, protected
// and sub-minVictim items untouched, and — critically — that the hoisted stub
// cost equals the per-victim cost the old code computed every iteration.

const MODEL = "claude-sonnet-4-5";

/** Deterministic filler of exactly `chars` characters. */
function text(chars: number): string {
	return "a".repeat(chars);
}

function item(id: string, chars: number, extra: Partial<ToolResultItem> = {}): ToolResultItem {
	return { id, toolName: "read", content: text(chars), sourceRef: `src/${id}.ts:1-80`, ...extra };
}

const BIG = 8000; // well above minVictimTokens at any ratio
const MID = 4000;

describe("truncateToolResults: victim selection", () => {
	it("truncates largest-first, not in input order", () => {
		const items = [item("small", MID), item("huge", BIG * 3), item("mid", BIG)];
		const res = truncateToolResults(items, { modelId: MODEL, tokensToFree: 1 });
		expect(res.truncatedIds).toEqual(["huge"]);
		expect(res.results.find((r) => r.id === "small")?.truncated).toBe(false);
	});

	it("walks the size-descending list until tokensToFree is met", () => {
		const items = [item("a", BIG), item("b", BIG * 2), item("c", BIG * 3)];
		const sized = items.map((i) => countTokens(i.content, MODEL));
		const all = truncateToolResults(items, { modelId: MODEL });
		// No target → every eligible victim is truncated, biggest first.
		expect(all.truncatedIds).toEqual(["c", "b", "a"]);

		// Target satisfied by the first victim only.
		const one = truncateToolResults(items, { modelId: MODEL, tokensToFree: sized[2] / 2 });
		expect(one.truncatedIds).toEqual(["c"]);

		// Exactly two victims: the target must exceed the LARGEST victim's net
		// gain (original − stub cost, so it is less than its raw token count)
		// but stay within the first two nets combined.
		const stubTokens = countTokens("x".repeat(800 + 400 + 160), MODEL);
		const netC = countTokens(items[2].content, MODEL) - stubTokens;
		const netB = countTokens(items[1].content, MODEL) - stubTokens;
		const two = truncateToolResults(items, {
			modelId: MODEL,
			tokensToFree: netC + 1,
		});
		expect(two.truncatedIds).toEqual(["c", "b"]);
		expect(two.tokensFreed).toBe(netC + netB);
	});

	it("never truncates protected items even when they are the largest", () => {
		const items = [item("current-turn", BIG * 3, { protected: true }), item("old", BIG)];
		const res = truncateToolResults(items, { modelId: MODEL });
		expect(res.truncatedIds).toEqual(["old"]);
		const cur = res.results.find((r) => r.id === "current-turn")!;
		expect(cur.truncated).toBe(false);
		expect(cur.finalContent).toBe(items[0].content);
	});

	it("skips items below minVictimTokens (not worth a stub)", () => {
		const items = [item("tiny", 200), item("old", BIG)];
		const res = truncateToolResults(items, { modelId: MODEL, minVictimTokens: 300 });
		expect(res.truncatedIds).toEqual(["old"]);

		// Raising the floor to exclude `old` truncates nothing at all.
		const none = truncateToolResults(items, {
			modelId: MODEL,
			minVictimTokens: countTokens(items[1].content, MODEL) + 1,
		});
		expect(none.truncatedIds).toEqual([]);
		expect(none.tokensFreed).toBe(0);
	});

	it("returns a passthrough view when nothing is eligible", () => {
		const items = [item("tiny", 100)];
		const res = truncateToolResults(items, { modelId: MODEL });
		expect(res.results[0].finalContent).toBe(items[0].content);
		expect(res.results[0].truncated).toBe(false);
	});
});

describe("truncateToolResults: freed-token accounting (hoisted stub cost)", () => {
	it("freed equals Σ(original − stubCost) and matches a per-victim recomputation", () => {
		const head = 800;
		const tail = 400;
		const items = [item("a", BIG), item("b", BIG * 2), item("c", BIG * 3)];
		const res = truncateToolResults(items, { modelId: MODEL, stubHeadChars: head, stubTailChars: tail });

		// The old per-victim loop: recompute the stub cost for EVERY victim.
		// The hoist must be bit-identical — this is the regression guard.
		let perVictim = 0;
		for (const i of items) {
			const stubCost = countTokens("x".repeat(head + tail + 160), MODEL);
			perVictim += Math.max(0, countTokens(i.content, MODEL) - stubCost);
		}
		expect(res.tokensFreed).toBe(perVictim);
		expect(res.tokensFreed).toBeGreaterThan(0);
	});

	it("stub cost depends only on (head, tail, modelId) — identical for every victim", () => {
		const items = [item("a", BIG), item("b", BIG * 4)];
		const a = truncateToolResults([items[0]], { modelId: MODEL });
		const b = truncateToolResults([items[1]], { modelId: MODEL });
		// Net gain per item = original − sameConstant.
		const netA = countTokens(items[0].content, MODEL) - a.tokensFreed;
		const netB = countTokens(items[1].content, MODEL) - b.tokensFreed;
		expect(netA).toBe(netB);
	});

	it("is monotonic: more victims frees more, and freed never exceeds the total", () => {
		const items = [item("a", BIG), item("b", BIG), item("c", BIG)];
		const one = truncateToolResults(items, { modelId: MODEL, tokensToFree: 1 });
		const all = truncateToolResults(items, { modelId: MODEL });
		expect(all.tokensFreed).toBeGreaterThan(one.tokensFreed);
		expect(all.tokensFreed).toBeLessThan(totalToolResultTokens(items, MODEL));
	});

	it("clamps at tokensToFree — overshoot is reported, not truncated away", () => {
		const items = [item("huge", BIG * 5)];
		const res = truncateToolResults(items, { modelId: MODEL, tokensToFree: 10 });
		// One victim is chosen; its net gain may exceed the target. The loop
		// stops after it — freed is the actual gain, not the requested amount.
		expect(res.truncatedIds).toEqual(["huge"]);
		expect(res.tokensFreed).toBeGreaterThan(10);
	});

	it("stops immediately when the target is already met (tokensToFree <= 0)", () => {
		const items = [item("huge", BIG * 3)];
		const res = truncateToolResults(items, { modelId: MODEL, tokensToFree: 0 });
		expect(res.truncatedIds).toEqual([]);
		expect(res.tokensFreed).toBe(0);
	});
});

describe("renderStub: re-fetch pointer", () => {
	it("keeps head and tail verbatim and names the omission with a pointer", () => {
		const it10 = item("f", 5000, { sourceRef: "src/f.ts:100-240" });
		const stub = renderStub(it10, 1234, 100, 50);
		expect(stub.startsWith(it10.content.slice(0, 100))).toBe(true);
		expect(stub.endsWith(it10.content.slice(-50))).toBe(true);
		expect(stub).toContain("1234 tokens");
		expect(stub).toContain("re-fetch: src/f.ts:100-240");
		expect(stub).toContain(`${5000 - 150} chars`);
	});

	it("notes the omission without a pointer when sourceRef is absent", () => {
		const noRef: ToolResultItem = { id: "x", toolName: "bash", content: text(5000) };
		const stub = renderStub(noRef, 99, 10, 10);
		expect(stub).toContain("99 tokens");
		expect(stub).not.toContain("re-fetch");
	});

	it("returns content unchanged when head+tail cover it (nothing to omit)", () => {
		const short = item("s", 300);
		expect(renderStub(short, 100, 800, 400)).toBe(short.content);
	});

	it("finalContent is the stub exactly for truncated ids", () => {
		const items = [item("f", BIG, { sourceRef: "src/f.ts:1-9" })];
		const res = truncateToolResults(items, { modelId: MODEL });
		const r = res.results[0];
		expect(r.truncated).toBe(true);
		expect(r.finalContent).toBe(renderStub(items[0], countTokens(items[0].content, MODEL)));
		expect(r.finalContent.length).toBeLessThan(items[0].content.length);
	});
});

describe("totalToolResultTokens", () => {
	it("sums estimates and is 0 for an empty set", () => {
		const items = [item("a", BIG), item("b", MID)];
		expect(totalToolResultTokens(items, MODEL)).toBe(
			countTokens(items[0].content, MODEL) + countTokens(items[1].content, MODEL),
		);
		expect(totalToolResultTokens([], MODEL)).toBe(0);
	});

	it("the truncation pass frees less than the aggregate it started from", () => {
		const items = [item("a", BIG), item("b", MID)];
		const total = totalToolResultTokens(items, MODEL);
		const res = truncateToolResults(items, { modelId: MODEL });
		expect(res.tokensFreed).toBeLessThan(total);
	});
});
