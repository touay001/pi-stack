import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import { OFFLOAD_DIR, appendLedgerEntries, getOffloadedIds, ledgerPathForSession, readLedgerEntries } from "../layer-kernel-offload.js";

// Exercises the H3-lite/M5 fix: mtime+size-gated snapshot cache for the JSONL
// ledger. The behavioural contract is "reads are always correct" — caching is
// an implementation detail, so every test asserts values, not internals.

const created = new Set<string>();

function makeSession(tag: string): string {
    const id = `ledgercache${tag}${process.pid}`; // unique per run, stable within a test
    created.add(id);
    fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
    return id;
}

function appendEntry(sessionId: string, id: string): void {
    // Route through the production write path so torn-tail self-healing is exercised.
    const line = JSON.stringify({ ts: Date.now(), id, role: "user", content: [{ type: "text", text: `entry ${id}` }] });
    appendLedgerEntries(ledgerPathForSession(sessionId), [line]);
}

afterEach(() => {
    for (const s of created) fs.rmSync(ledgerPathForSession(s), { force: true });
    created.clear();
});

describe("getOffloadedIds / readLedgerEntries (cached ledger reads)", () => {
	it("returns empty results when no ledger file exists", () => {
		const id = makeSession("fresh");
		expect(getOffloadedIds(id).size).toBe(0);
		expect(readLedgerEntries(id)).toEqual([]);
	});

	it("reflects all entries and ids, in chronological order", () => {
		const id = makeSession("a");
		appendEntry(id, "m1");
		appendEntry(id, "m2");
		appendEntry(id, "m3");
		expect([...getOffloadedIds(id)]).toEqual(["m1", "m2", "m3"]); // Set preserves insertion order
		const entries = readLedgerEntries(id);
		expect(entries.map((e) => e.id)).toEqual(["m1", "m2", "m3"]);
	});

	it("returns identical values across repeated reads without file changes (cache reuse is transparent)", () => {
		const id = makeSession("b");
		appendEntry(id, "x1");
		expect([...getOffloadedIds(id)]).toEqual(["x1"]);
		expect(readLedgerEntries(id).map((e) => e.id)).toEqual(["x1"]);
		expect([...getOffloadedIds(id)]).toEqual(["x1"]); // second call — same values even if served from cache
	});

	it("sees appends on the next read (mtime/size invalidation), including rapid successive waves", () => {
		const id = makeSession("c");
		appendEntry(id, "w1a");
		expect([...getOffloadedIds(id)]).toEqual(["w1a"]);
		appendEntry(id, "w2b"); // second wave immediately after — may land in the same mtime tick; size must catch it
		expect([...getOffloadedIds(id)]).toEqual(["w1a", "w2b"]);
	});

	it("does not corrupt or drop entries when only mtime changes (no content change)", () => {
		const id = makeSession("d");
		appendEntry(id, "t1");
		expect([...getOffloadedIds(id)]).toEqual(["t1"]);
		const file = ledgerPathForSession(id);
		fs.utimesSync(file, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000)); // mtime-only churn → cache miss → re-parse same content
		expect([...getOffloadedIds(id)]).toEqual(["t1"]);
	});

	it("returns empty again after the file is deleted (no stale snapshot served)", () => {
		const id = makeSession("e");
		appendEntry(id, "gone");
		expect(getOffloadedIds(id).size).toBe(1);
		fs.rmSync(ledgerPathForSession(id));
		expect(getOffloadedIds(id).size).toBe(0); // ENOENT must invalidate the cache entry
	});

	it("skips torn trailing lines from a crashed write and recovers on next append", () => {
		const id = makeSession("f");
		appendEntry(id, "ok1");
		fs.appendFileSync(ledgerPathForSession(id), '{"ts":1,"id":"torn","role":"user"'); // no closing brace — simulates crash mid-write
		expect([...getOffloadedIds(id)]).toEqual(["ok1"]);
		const entries = readLedgerEntries(id);
		expect(entries.map((e) => e.id)).toEqual(["ok1"]);
		// Next production write detects the unterminated tail and terminates it first,
		// so ok2 lands on its own line; the torn fragment stays in place but is skipped by parsing.
		appendEntry(id, "ok2");
		expect([...getOffloadedIds(id)]).toEqual(["ok1", "ok2"]);
	});

	it("handles entries without an id field and non-object lines gracefully", () => {
		const id = makeSession("g");
		appendEntry(id, "good");
		fs.appendFileSync(ledgerPathForSession(id), JSON.stringify({ ts: 1 }) + "\nnot-json\n" + JSON.stringify(["array"]) + "\n");
		expect([...getOffloadedIds(id)]).toEqual(["good"]);
	});

	it("returns independent wrappers per call (mutating a result does not affect later reads)", () => {
		const id = makeSession("h");
		appendEntry(id, "iso1");
		const first = getOffloadedIds(id);
		first.add("injected"); // caller mutation must not leak into the shared snapshot
		expect(getOffloadedIds(id).has("injected")).toBe(false);
		readLedgerEntries(id).push({ id: "fake" } as Record<string, unknown>);
		expect(readLedgerEntries(id)).toHaveLength(1);
	});

	it("reads beyond 2000 lines (M5: the old slice(-2000) cap is gone)", () => {
		const id = makeSession("big");
		const file = ledgerPathForSession(id);
		for (let i = 1; i <= 2005; i++) fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), id: `b${i}`, role: "user", content: [] }) + "\n");
		expect(getOffloadedIds(id).size).toBe(2005);
		const entries = readLedgerEntries(id);
		expect(entries.length).toBe(2005);
		expect(entries[0].id).toBe("b1"); // oldest entry still present — previously dropped by the cap
	});
});
