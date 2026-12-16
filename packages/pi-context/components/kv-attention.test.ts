import { describe, expect, it } from "vitest";
import {
	scoreSlot,
	rankSlots,
	shouldSuggest,
	formatSuggestion,
	formatRankedLine,
	RECENCY_HALF_LIFE_MS,
	WEIGHTS,
	SUGGEST_THRESHOLD,
	type SlotMeta,
} from "./kv-attention.js";

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const base: SlotMeta = { label: "research", timestamp: NOW - HOUR, cwd: "/proj/a", pendingSteps: 0 };

describe("scoreSlot", () => {
	it("fresh same-project slot with saturated pending work scores near 1", () => {
		const s = scoreSlot({ ...base, pendingSteps: 5 }, "/proj/a", NOW);
		expect(s.score).toBeGreaterThan(0.85);
		expect(s.projectMatch).toBe(true);
		expect(s.reasons.join(" ")).toContain("same project");
		expect(s.reasons.join(" ")).toContain("in-flight");
	});

	it("recency decays with the half-life", () => {
		const fresh = scoreSlot(base, "/other", NOW).score;
		const weekOld = scoreSlot({ ...base, timestamp: NOW - RECENCY_HALF_LIFE_MS }, "/other", NOW).score;
		const monthOld = scoreSlot({ ...base, timestamp: NOW - 30 * DAY }, "/other", NOW).score;
		expect(weekOld).toBeLessThan(fresh);
		expect(monthOld).toBeLessThan(weekOld);
		// one half-life → recency signal exactly 0.5
		expect(weekOld).toBeCloseTo(WEIGHTS.recency * 0.5, 5);
	});

	it("project match adds the project weight only when cwd equals", () => {
		const match = scoreSlot({ ...base, pendingSteps: 0 }, "/proj/a", NOW).score;
		const noMatch = scoreSlot({ ...base, pendingSteps: 0 }, "/proj/b", NOW).score;
		expect(match - noMatch).toBeCloseTo(WEIGHTS.project, 5);
	});

	it("pending steps saturate at 5 and restore habit at 5", () => {
		const p3 = scoreSlot({ ...base, pendingSteps: 3 }, "/x", NOW).score;
		const p5 = scoreSlot({ ...base, pendingSteps: 5 }, "/x", NOW).score;
		const p9 = scoreSlot({ ...base, pendingSteps: 9 }, "/x", NOW).score;
		expect(p5 - p3).toBeCloseTo(WEIGHTS.pending * 0.4, 5);
		expect(p9).toBeCloseTo(p5, 5);

		const r2 = scoreSlot({ ...base, restoreCount: 2 }, "/x", NOW).score;
		const r5 = scoreSlot({ ...base, restoreCount: 5 }, "/x", NOW).score;
		const r9 = scoreSlot({ ...base, restoreCount: 9 }, "/x", NOW).score;
		expect(r5 - r2).toBeCloseTo(WEIGHTS.habit * 0.6, 5);
		expect(r9).toBeCloseTo(r5, 5);
	});

	it("lastRestored overrides the recency anchor", () => {
		const old = scoreSlot({ ...base, timestamp: NOW - 30 * DAY }, "/x", NOW).score;
		const revived = scoreSlot(
			{ ...base, timestamp: NOW - 30 * DAY, lastRestored: NOW - HOUR },
			"/x",
			NOW,
		).score;
		expect(revived).toBeGreaterThan(old);
	});

	it("missing metadata degrades gracefully (no cwd, no steps)", () => {
		const s = scoreSlot({ label: "bare", timestamp: NOW }, "", NOW);
		expect(s.score).toBeGreaterThan(0);
		expect(s.projectMatch).toBe(false);
		expect(s.reasons.join(" ")).not.toContain("same project");
	});
});

describe("rankSlots", () => {
	it("ranks same-project + pending above stale other-project slots", () => {
		const metas: SlotMeta[] = [
			{ label: "stale", timestamp: NOW - 30 * DAY, cwd: "/proj/b" },
			{ label: "hot", timestamp: NOW - HOUR, cwd: "/proj/a", pendingSteps: 2 },
			{ label: "middling", timestamp: NOW - DAY, cwd: "/proj/b" },
		];
		const ranked = rankSlots(metas, "/proj/a", NOW);
		expect(ranked[0].label).toBe("hot");
		expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
		expect(ranked[2].label).toBe("stale");
	});

	it("ties break by newer last touch", () => {
		const metas: SlotMeta[] = [
			{ label: "older", timestamp: NOW - 2 * HOUR, cwd: "/x" },
			{ label: "newer", timestamp: NOW - HOUR, cwd: "/x" },
		];
		expect(rankSlots(metas, "/x", NOW)[0].label).toBe("newer");
	});
});

describe("shouldSuggest", () => {
	const hot: SlotMeta = { label: "hot", timestamp: NOW - HOUR, cwd: "/proj/a", pendingSteps: 2 };

	it("suggests a fresh same-project slot with in-flight work", () => {
		const ranked = rankSlots([hot], "/proj/a", NOW);
		expect(shouldSuggest(ranked[0], [hot])).toBe(true);
	});

	it("stays silent for other projects", () => {
		const ranked = rankSlots([{ ...hot, cwd: "/proj/b" }], "/proj/a", NOW);
		expect(shouldSuggest(ranked[0], [{ ...hot, cwd: "/proj/b" }])).toBe(false);
	});

	it("stays silent when nothing is in flight", () => {
		const done: SlotMeta = { ...hot, pendingSteps: 0 };
		const ranked = rankSlots([done], "/proj/a", NOW);
		expect(shouldSuggest(ranked[0], [done])).toBe(false);
	});

	it("stays silent when the top slot is below threshold", () => {
		const cold: SlotMeta = { ...hot, timestamp: NOW - 60 * DAY };
		const ranked = rankSlots([cold], "/proj/a", NOW);
		expect(ranked[0].score).toBeLessThan(SUGGEST_THRESHOLD);
		expect(shouldSuggest(ranked[0], [cold])).toBe(false);
	});

	it("handles an empty ranking", () => {
		expect(shouldSuggest(undefined, [])).toBe(false);
	});
});

describe("formatters", () => {
	it("formatSuggestion names the label and the resume command", () => {
		const s = scoreSlot({ label: "hot", timestamp: NOW - HOUR, cwd: "/proj/a", pendingSteps: 2 }, "/proj/a", NOW);
		const text = formatSuggestion(s);
		expect(text).toContain("hot");
		expect(text).toContain("/cc resume hot");
	});

	it("formatRankedLine marks the top slot with a star", () => {
		const s = scoreSlot(base, "/proj/a", NOW);
		expect(formatRankedLine(s, 0)).toContain("★");
		expect(formatRankedLine(s, 1)).not.toContain("★");
		expect(formatRankedLine(s, 0)).toMatch(/\d+%/);
	});
});
