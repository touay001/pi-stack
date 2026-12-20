import { describe, expect, it, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import {
	appendLedgerEntries,
	buildKernelSyncCode,
	computeSyncPlan,
	ledgerPathForSession,
	ledgerStats,
} from "../layer-kernel-offload.js";

// House idiom: real fs against the production ledger dir via unique session
// ids (never a live session's file), afterEach unlink; pure functions driven
// directly. computeSyncPlan is the entire decision surface of the incremental
// kernel sync — index.ts only contributes the watermark map + lifecycle resets.

let seq = 0;
const created = new Set<string>();
function freshSession(tag: string): string {
	const id = `${tag}${process.pid}_${seq++}`;
	created.add(id);
	return id;
}
function seedRows(n: number, start = 0): string[] {
	return Array.from({ length: n }, (_, i) =>
		JSON.stringify({ id: `m-${start + i}`, role: "user", content: "x".repeat(50) }));
}

afterEach(() => {
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* already gone */ }
	}
});

describe("computeSyncPlan — decision table", () => {
	const rows = [{ id: "a" }, { id: "b" }, { id: "c" }] as Array<Record<string, unknown>>;

	it("empty ledger → skip regardless of watermark", () => {
		expect(computeSyncPlan([], undefined).mode).toBe("skip");
		expect(computeSyncPlan([], 3).mode).toBe("skip");
	});

	it("undefined watermark (fresh process / kernel reboot) → full", () => {
		const p = computeSyncPlan(rows, undefined);
		expect(p.mode).toBe("full");
		if (p.mode === "full") expect(p.entries).toHaveLength(3);
	});

	it("watermark 0 → full (append against a missing name would NameError)", () => {
		expect(computeSyncPlan(rows, 0).mode).toBe("full");
	});

	it("watermark == length → skip (the unchanged-ledger case: no push at all)", () => {
		expect(computeSyncPlan(rows, 3).mode).toBe("skip");
	});

	it("0 < watermark < length → append carrying the exact ledger suffix", () => {
		const p = computeSyncPlan(rows, 1);
		expect(p.mode).toBe("append");
		if (p.mode === "append") {
			expect(p.from).toBe(1);
			expect(p.delta).toEqual(rows.slice(1));
		}
	});

	it("append boundary: watermark length-1 sends just the last row", () => {
		const p = computeSyncPlan(rows, 2);
		expect(p.mode).toBe("append");
		if (p.mode === "append") expect(p.delta).toEqual([rows[2]]);
	});

	it("watermark > length (ledger shrunk) → full reset of the baseline", () => {
		expect(computeSyncPlan(rows.slice(0, 1), 3).mode).toBe("full");
	});
});

describe("ledgerStats — cached row count + byte size", () => {
	it("absent ledger → zeros (no throw)", () => {
		const s = ledgerStats(freshSession("ks-none"));
		expect(s.rows).toBe(0);
		expect(s.bytes).toBe(0);
	});

	it("rows + bytes track the production append path", () => {
		const id = freshSession("ks-stats");
		const file = ledgerPathForSession(id);

		appendLedgerEntries(file, seedRows(3));
		const s1 = ledgerStats(id);
		expect(s1.rows).toBe(3);
		expect(s1.bytes).toBe(fs.statSync(file).size);

		// growth after an out-of-band-style append (janitor summary / kernel_state row)
		appendLedgerEntries(file, [JSON.stringify({ kind: "summary", id: "summary-abc", role: "janitor-digest", text: "d".repeat(40) })]);
		const s2 = ledgerStats(id);
		expect(s2.rows).toBe(4);
		expect(s2.bytes).toBe(fs.statSync(file).size);
	});
});

describe("buildKernelSyncCode — generated cell must exec in real Python", () => {
	const hasPython = (() => {
		try { execFileSync("python3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
	})();
	const runCell = (cells: string[]) => {
		const script = cells.join("\n") + "\nimport json as _j; print(_j.dumps(_v))";
		return JSON.parse(execFileSync("python3", ["-c", script], { encoding: "utf8" }));
	};

	it.skipIf(!hasPython)("full: JSON true/false/null in toolCall args round-trip (was NameError)", () => {
		const rows = [{
			id: "m-1", role: "assistant",
			content: [{ type: "toolCall", name: "x", arguments: { verbose: true, dryRun: false, limit: null, note: 'say "hi"\nthen café ☃' } }],
		}] as Array<Record<string, unknown>>;
		const code = buildKernelSyncCode("_v", computeSyncPlan(rows, undefined));
		expect(code).toContain("json").toContain("loads");
		expect(runCell([code!])).toEqual(rows);
	});

	it.skipIf(!hasPython)("append: += extends the same list in order", () => {
		const rows = [{ id: "a" }, { id: "b" }, { id: "c" }] as Array<Record<string, unknown>>;
		// First push assigns only the first row (watermark 0/undefined = full
		// of what existed then); second push appends the suffix from watermark 1.
		const full = buildKernelSyncCode("_v", computeSyncPlan(rows.slice(0, 1), undefined))!;
		const append = buildKernelSyncCode("_v", computeSyncPlan(rows, 1))!;
		expect(runCell([full, append])).toEqual(rows);
	});

	it("skip → null; invalid varName → null", () => {
		expect(buildKernelSyncCode("_v", computeSyncPlan([], undefined))).toBeNull();
		expect(buildKernelSyncCode("bad; import os", computeSyncPlan([{ id: "a" }], undefined))).toBeNull();
	});
});
