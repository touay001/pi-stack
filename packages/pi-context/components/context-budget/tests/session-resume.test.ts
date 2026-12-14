import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";

import { planResumeWindow, shouldSnapshot } from "../session-resume.js";
import {
	OFFLOAD_DIR,
	bumpEpoch,
	ledgerPathForSession,
	offloadStaleTurns,
	readEpoch,
	snapshotDirForSession,
} from "../layer-kernel-offload.js";

// Session-resume primitives (kernel state persistence Phases 1+2):
// epoch store, token-first resume window planning, snapshot rate gate.

let seq = 0;
const created = new Set<string>();

function makeSession(tag: string): string {
	const id = `resume${tag}${process.pid}_${seq++}`;
	created.add(id);
	fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
	return id;
}

/** One conversation unit = lead message + trailing toolResults. */
function unit(leadTs: number, role: string, chars: number, toolResults = 0) {
	const msgs: Array<Record<string, unknown>> = [
		{ role, timestamp: leadTs, content: "x".repeat(chars) },
	];
	for (let i = 0; i < toolResults; i++) {
		msgs.push({ role: "toolResult", timestamp: leadTs + i + 1, content: "y".repeat(chars) });
	}
	return msgs;
}

afterEach(() => {
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* absent */ }
		try { fs.unlinkSync(ledgerPathForSession(id).replace(/\.jsonl$/, ".epoch.json")); } catch { /* absent */ }
	}
	created.clear();
});

describe("planResumeWindow — token-first tail window, whole units only", () => {
	it("keeps the whole tail when everything fits the budget and unit cap", () => {
		const msgs = [...unit(1, "user", 100), ...unit(2, "assistant", 100, 2), ...unit(5, "user", 100)];
		const plan = planResumeWindow(msgs, { maxUnits: 10, tokenBudget: 1_000_000 });
		expect(plan.totalUnits).toBe(3);
		expect(plan.keptUnits).toBe(3);
		expect(plan.droppedTokens).toBe(0);
	});

	it("never splits a unit: trailing toolResults stay with their lead message", () => {
		// 3 units; budget fits ~1.5 units → keep newest 2 whole (newest unconditional),
		// drop the oldest — never a partial unit.
		const msgs = [...unit(1, "assistant", 4000, 2), ...unit(10, "assistant", 4000, 1), ...unit(20, "user", 400)];
		const plan = planResumeWindow(msgs, { maxUnits: 10, tokenBudget: 3000 });
		expect(plan.keptUnits).toBe(2); // the 400-char unit + one 4000×2 unit… see below
		expect(plan.keptUnits).toBeLessThan(plan.totalUnits);
		expect(plan.droppedTokens).toBeGreaterThan(0);
		// kept + dropped accounts for every archivable token exactly once
		// (each message estimates max(1, round(chars/4)) tokens — all ≥ 1 here)
		expect(plan.keptTokens + plan.droppedTokens).toBe(Math.round((4000 * 3 + 4000 * 2 + 400) / 4));
	});

	it("the newest unit survives even when it alone exceeds the budget (never amputate the live turn)", () => {
		const msgs = unit(1, "assistant", 40_000, 4); // one huge unit
		const plan = planResumeWindow(msgs, { maxUnits: 10, tokenBudget: 100 });
		expect(plan.keptUnits).toBe(1);
		expect(plan.droppedTokens).toBe(0);
		expect(plan.keptTokens).toBeGreaterThan(100);
	});

	it("enforces the maxUnits cap even when the token budget is huge", () => {
		const msgs = [
			...unit(1, "user", 10), ...unit(2, "assistant", 10), ...unit(3, "user", 10),
			...unit(4, "assistant", 10), ...unit(5, "user", 10),
		];
		const plan = planResumeWindow(msgs, { maxUnits: 2, tokenBudget: 1_000_000 });
		expect(plan.keptUnits).toBe(2);
		expect(plan.droppedTokens).toBeGreaterThan(0);
	});

	it("skips system rows and the ephemeral manifest custom rows", () => {
		const msgs = [
			{ role: "system", timestamp: 0, content: "x".repeat(10_000) },
			{ role: "custom", customType: "pi-stack.context_budget_manifest", timestamp: 1, content: [{ type: "text", text: "x".repeat(10_000) }] },
			...unit(2, "user", 100),
		];
		const plan = planResumeWindow(msgs, {
			maxUnits: 10, tokenBudget: 100, skipCustomType: "pi-stack.context_budget_manifest",
		});
		expect(plan.totalUnits).toBe(1); // system + manifest are not resumable units
		expect(plan.keptUnits).toBe(1);
	});

	it("handles empty conversations", () => {
		const plan = planResumeWindow([], { maxUnits: 10, tokenBudget: 1000 });
		expect(plan).toEqual({ totalUnits: 0, keptUnits: 0, keptTokens: 0, droppedTokens: 0 });
	});
});

describe("planResumeWindow — first-units pin arithmetic", () => {
	it("pinned head units count as kept even when the tail walk would drop them", () => {
		const msgs = [
			...unit(1, "user", 100), ...unit(2, "user", 100), ...unit(3, "user", 100),
			...unit(4, "user", 100), ...unit(5, "user", 100),
		];
		const plan = planResumeWindow(msgs, { maxUnits: 1, tokenBudget: 1_000_000, pinFirstUnits: 2 });
		// tail keeps u4; u3,u2 dropped; u1,u0 pinned-kept
		expect(plan.keptUnits).toBe(3);
		expect(plan.droppedTokens).toBe(50); // exactly the two middle units (200 chars ÷ 4 each)
	});

	it("without the pin the same input keeps only the tail (back-compat)", () => {
		const msgs = [
			...unit(1, "user", 100), ...unit(2, "user", 100), ...unit(3, "user", 100),
			...unit(4, "user", 100), ...unit(5, "user", 100),
		];
		const plan = planResumeWindow(msgs, { maxUnits: 1, tokenBudget: 1_000_000 });
		expect(plan.keptUnits).toBe(1);
	});

	it("the token budget never vetoes a pinned unit", () => {
		const msgs = [...unit(1, "assistant", 4000), ...unit(5, "user", 400)];
		const plan = planResumeWindow(msgs, { maxUnits: 1, tokenBudget: 10, pinFirstUnits: 1 });
		expect(plan.keptUnits).toBe(2); // newest + pinned head, despite the 10-token budget
		expect(plan.droppedTokens).toBe(0);
	});

	it("pins overlapping an already-kept tail never double-count", () => {
		const msgs = [...unit(1, "user", 100), ...unit(2, "user", 100)];
		const plan = planResumeWindow(msgs, { maxUnits: 10, tokenBudget: 1_000_000, pinFirstUnits: 2 });
		expect(plan.keptUnits).toBe(2); // == totalUnits, not 4
	});

	it("pin larger than the unit count clamps to totalUnits", () => {
		const plan = planResumeWindow([...unit(1, "user", 100)], { maxUnits: 1, tokenBudget: 10, pinFirstUnits: 5 });
		expect(plan.keptUnits).toBe(1);
	});
});

describe("shouldSnapshot — activity-based rate gate", () => {
	it("fires immediately when no snapshot has ever run", () => {
		expect(shouldSnapshot(1000, undefined, 60_000)).toBe(true);
	});
	it("blocks inside the min-gap window", () => {
		expect(shouldSnapshot(1000, 999, 60_000)).toBe(false);
	});
	it("fires once the gap has fully elapsed (inclusive boundary)", () => {
		expect(shouldSnapshot(61_000, 1000, 60_000)).toBe(true);
		expect(shouldSnapshot(60_999, 1000, 60_000)).toBe(false);
	});
});

describe("epoch store — Phase 1 ledger stamping", () => {
	it("sessions start at epoch 1 and bump atomically", () => {
		const sid = makeSession("epoch");
		expect(readEpoch(sid)).toBe(1);
		expect(bumpEpoch(sid, "test")).toBe(2);
		expect(readEpoch(sid)).toBe(2);
		expect(bumpEpoch(sid, "test2")).toBe(3);
		expect(readEpoch(sid)).toBe(3);
	});

	it("offloaded ledger rows carry the epoch current at write time", () => {
		const sid = makeSession("stamp");
		const msgs = [
			...unit(1, "user", 800), ...unit(2, "assistant", 800, 1),
			...unit(5, "user", 800), ...unit(6, "assistant", 800, 1),
			...unit(9, "user", 800), ...unit(10, "assistant", 800, 1),
		];
		offloadStaleTurns(msgs, sid, 1, null, 10); // keep the last unit, archive the rest
		const lines = fs.readFileSync(ledgerPathForSession(sid), "utf8").split("\n").filter((l) => l.trim());
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			const row = JSON.parse(line);
			expect(row.epoch).toBe(readEpoch(sid)); // epoch 1 — no snapshot has bumped it yet
		}
		bumpEpoch(sid, "snapshot");
		expect(readEpoch(sid)).toBe(2); // rows written from now on would carry 2
	});

	it("snapshot dirs live beside the ledger under OFFLOAD_DIR", () => {
		const sid = makeSession("dir");
		expect(snapshotDirForSession(sid)).toContain(OFFLOAD_DIR);
		expect(snapshotDirForSession(sid)).toContain("-snapshots");
	});
});
