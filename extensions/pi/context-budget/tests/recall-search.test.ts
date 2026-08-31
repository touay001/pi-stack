import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import {
	appendLedgerEntries,
	ledgerPathForSession,
	OFFLOAD_DIR,
	searchLedgerEntries,
	searchSessionLedger,
} from "../layer-kernel-offload.js";

// Exercises the term-tokenized ledger search behind budget.recall's `query`
// parameter. History: this was a whole-phrase substring match, and the exact
// failure below happened live — a query like "tray compactRepresentation
// rollback v0.9.2" returned "no offloaded entries matched" against a ledger
// holding 100+ rows containing each term individually.

// Ledger-shaped fixtures (same fields the offload writer emits).
const rows: Array<Record<string, unknown>> = [
    { ts: 1, id: "user-1", role: "user", blockId: "blk-aaa", content: "analyse the plasmoid project" },
    { ts: 2, id: "toolResult-2", role: "toolResult", blockId: "blk-aaa", content: [{ type: "text", text: "CompactRepresentation.qml — tray icon rollback" }] },
    { ts: 3, id: "assistant-3", role: "assistant", blockId: "blk-bbb", content: [{ type: "thinking", thinking: "the tray needs a service menu" }] },
    { ts: 4, id: "summary-4", kind: "summary", role: "janitor-digest", sourceIds: ["user-1"], text: "digest: tray icon wiring" },
];

describe("searchLedgerEntries — AND semantics (default path)", () => {
    it("matches entries containing every term, even when no row holds the whole phrase (the live failure)", () => {
        const res = searchLedgerEntries(rows, "tray compactRepresentation rollback");
        // No row contains the contiguous phrase "tray compactRepresentation rollback",
        // but row 2 contains all three terms scattered across its content.
        expect(res.mode).toBe("and");
        expect(res.matches.map((m) => m.id)).toEqual(["toolResult-2"]);
    });

    it("returns all rows that contain all terms, in ledger (chronological) order", () => {
        const res = searchLedgerEntries(rows, "tray");
        expect(res.mode).toBe("and");
        expect(res.matches.map((m) => m.id)).toEqual(["toolResult-2", "assistant-3", "summary-4"]);
    });

    it("matches terms against ids, roles and blockIds (substring, case-insensitive)", () => {
        expect(searchLedgerEntries(rows, "toolResult-2").matches.map((m) => m.id)).toEqual(["toolResult-2"]);
        expect(searchLedgerEntries(rows, "BLK-BBB").matches.map((m) => m.id)).toEqual(["assistant-3"]);
        expect(searchLedgerEntries(rows, "janitor-digest").matches.map((m) => m.id)).toEqual(["summary-4"]);
    });

    it("searches janitor digest rows via their text field (content is absent there)", () => {
        const res = searchLedgerEntries(rows, "digest wiring");
        expect(res.mode).toBe("and");
        expect(res.matches.map((m) => m.id)).toEqual(["summary-4"]);
    });
});

describe("searchLedgerEntries — OR fallback (loosened path)", () => {
    it("falls back to any-term matches, most term hits first, when nothing matches all terms", () => {
        // "rollback plasmoid": no row has both; toolResult-2 hits 1 (rollback),
        // user-1 hits 1 (plasmoid) — ranked by hits then chronological order.
        const res = searchLedgerEntries(rows, "rollback plasmoid");
        expect(res.mode).toBe("or");
        expect(res.matches.map((m) => m.id)).toEqual(["user-1", "toolResult-2"]);
    });

    it("ranks higher hit counts first within the OR pass", () => {
        const res = searchLedgerEntries(rows, "plasmoid tray icon nomatchterm");
        // summary-4 hits {tray, icon}=2, toolResult-2 hits {tray, icon}=2,
        // assistant-3 hits {tray}=1, user-1 hits {plasmoid}=1.
        expect(res.mode).toBe("or");
        const ids = res.matches.map((m) => m.id);
        expect(ids.indexOf("toolResult-2")).toBeLessThan(ids.indexOf("assistant-3"));
        expect(ids).not.toContain("nomatchterm");
    });
});

describe("searchLedgerEntries — edge behavior", () => {
    it("single-term queries keep plain-substring semantics and never report the OR fallback", () => {
        const hit = searchLedgerEntries(rows, "plasmoid");
        expect(hit.mode).toBe("and");
        const miss = searchLedgerEntries(rows, "quantum");
        expect(miss.mode).toBe("and"); // not "or" — the loosening note would be a lie for one term
        expect(miss.matches).toEqual([]);
    });

    it("blank / whitespace-only queries return mode empty with no matches", () => {
        expect(searchLedgerEntries(rows, "")).toEqual({ matches: [], mode: "empty" });
        expect(searchLedgerEntries(rows, "   ")).toEqual({ matches: [], mode: "empty" });
    });

    it("handles a null-ish query defensively", () => {
        expect(searchLedgerEntries(rows, null as unknown as string)).toEqual({ matches: [], mode: "empty" });
    });

	it("operates on an empty ledger without throwing", () => {
		expect(searchLedgerEntries([], "tray")).toEqual({ matches: [], mode: "and" });
	});
});

// ── Session-keyed search (haystack memoization) ─────────────────────────────
// searchSessionLedger caches the per-entry haystacks on the ledger read
// snapshot. The invariant that matters: memoization must NEVER serve stale
// results — an append between queries must be visible to the next query.

describe("searchSessionLedger — snapshot-cached search", () => {
	const created = new Set<string>();
	let seq = 0;
	function freshSession(tag: string): string {
		const id = `searchsnap${tag}${process.pid}_${seq++}`;
		created.add(id);
		fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
		return id;
	}

	afterEach(() => {
		for (const s of created) fs.rmSync(ledgerPathForSession(s), { force: true });
		created.clear();
	});

	it("absent ledger → no matches, no throw", () => {
		const s = freshSession("absent");
		expect(searchSessionLedger(s, "tray")).toEqual({ matches: [], mode: "and" });
	});

	it("blank query → mode empty (same as the pure form)", () => {
		const s = freshSession("blank");
		expect(searchSessionLedger(s, "   ")).toEqual({ matches: [], mode: "empty" });
	});

	it("repeated queries return identical results (stable cache)", () => {
		const s = freshSession("stable");
		appendLedgerEntries(ledgerPathForSession(s), [
			JSON.stringify({ id: "u-1", role: "user", content: "tray icon" }),
			JSON.stringify({ id: "u-2", role: "user", content: "tray rollback" }),
		]);
		const first = searchSessionLedger(s, "tray icon");
		const second = searchSessionLedger(s, "tray icon");
		expect(second).toEqual(first);
		expect(first.matches.map((m) => m.id)).toEqual(["u-1"]);
	});

	it("an append between queries invalidates the memoized haystacks (never stale)", () => {
		const s = freshSession("invalidate");
		appendLedgerEntries(ledgerPathForSession(s), [
			JSON.stringify({ id: "u-1", role: "user", content: "plasmoid work" }),
		]);
		expect(searchSessionLedger(s, "compactRepresentation").matches).toHaveLength(0); // primes the cache

		appendLedgerEntries(ledgerPathForSession(s), [
			JSON.stringify({ id: "u-2", role: "user", content: "compactRepresentation fix" }),
		]);
		const res = searchSessionLedger(s, "compactRepresentation");
		expect(res.mode).toBe("and");
		expect(res.matches.map((m) => m.id)).toEqual(["u-2"]); // fresh row found — no stale haystack reuse
	});

	it("multi-term AND + OR fallback semantics match the pure form on the same rows", () => {
		const s = freshSession("parity");
		appendLedgerEntries(ledgerPathForSession(s), rows.map((r) => JSON.stringify(r)));
		for (const q of ["tray compactRepresentation rollback", "rollback plasmoid", "quantum"]) {
			expect(searchSessionLedger(s, q)).toEqual(searchLedgerEntries(rows, q));
		}
	});
});
