import { describe, expect, it } from "vitest";
import { buildManifestLayout } from "../manifest-layout.js";

// Exercises the two-layer Living Manifest layout (manifest-layout.ts).
// The absolute-index contract is the critical invariant: every absIdx/range
// refers to positions in the FULL ledger array (kernel-sync list is 1:1 with
// ledger rows), while kernel_state rows are filtered from rendering only.

type E = Record<string, unknown>;
const row = (over: E): E => over;
const OPTS = { maxBlocks: 32, detailCount: 20 };

describe("buildManifestLayout — kernel_state filtering (fix a)", () => {
	it("kernel_state rows never appear in any layer, but their indexes still count", () => {
		const entries: E[] = [
			row({ id: "u1", role: "user", blockId: "blk-a", content: "first task" }),
			row({ kind: "kernel_state", id: "ks1", role: "system", content: { dir: "/x" } }),
			row({ id: "t1", role: "toolResult", blockId: "blk-a", content: "output" }),
			row({ kind: "kernel_state", id: "ks2", role: "system", content: { dir: "/y" } }),
		];
		// detailCount 1 → detail = [idx 2]; blk-a (0..2) straddles → mapped.
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 1 });
		const all = JSON.stringify(layout);
		expect(all).not.toContain("kernel_state");
		expect(all).not.toContain("ks1");
		// absIdx 1 and 3 are skipped in rendering — the block range still spans the
		// FULL array: first member 0, last member 2 (ks2 at 3 is not a member).
		const block = layout.mapRows.find((r) => r.kind === "block") as any;
		expect(block.firstIdx).toBe(0);
		expect(block.lastIdx).toBe(2);
	});

	it("detail rows skip kernel_state — the newest content entries are detailed even when snapshots interleave", () => {
		const entries: E[] = [
			row({ id: "u0", role: "user", blockId: "blk-a", content: "old" }),
			row({ kind: "kernel_state", id: "ks", role: "system", content: {} }),
			row({ id: "u1", role: "user", blockId: "blk-b", content: "new1" }),
			row({ kind: "kernel_state", id: "ks2", role: "system", content: {} }),
			row({ id: "u2", role: "user", blockId: "blk-b", content: "new2" }),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 2 });
		expect(layout.detailRows.map((r: any) => r.absIdx)).toEqual([2, 4]); // ks2 skipped
	});
});

describe("buildManifestLayout — block grouping (fix b)", () => {
	const entries: E[] = [
		row({ id: "u1", role: "user", blockId: "blk-a", content: "set up the tray widget" }),
		row({ id: "t1", role: "toolResult", blockId: "blk-a", content: "widget files listed" }),
		row({ id: "a1", role: "assistant", blockId: "blk-a", content: "thinking about layout" }),
		row({ id: "u2", role: "user", blockId: "blk-b", content: "add rollback support" }),
		row({ id: "t2", role: "toolResult", blockId: "blk-b", content: "diff applied" }),
		row({ id: "u3", role: "user", blockId: "blk-c", content: "polish the service menu" }),
		row({ id: "t3", role: "toolResult", blockId: "blk-c", content: "menu works" }),
	];

	it("groups by blockId with inclusive ranges and anchor = first user turn", () => {
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 2 });
		expect(layout.mode).toBe("blocks");
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		// blk-c is fully inside the detail region (last 2 entries) → not in the map.
		expect(blocks.map((b) => b.blockId)).toEqual(["blk-a", "blk-b"]);
		expect(blocks[0]).toMatchObject({ firstIdx: 0, lastIdx: 2, count: 3, role: "USER" });
		expect(blocks[1]).toMatchObject({ firstIdx: 3, lastIdx: 4, count: 2, role: "USER" });
	});

	it("anchor falls back to assistant when the block has no user turn", () => {
		const e2: E[] = [
			row({ id: "a1", role: "assistant", blockId: "blk-x", content: "assistant opened" }),
			row({ id: "t1", role: "toolResult", blockId: "blk-x", content: "out" }),
		];
		const layout = buildManifestLayout(e2, { maxBlocks: 32, detailCount: 0 });
		const block = layout.mapRows[0] as any;
		expect(block.role).toBe("ASSISTANT");
	});

	it("a block straddling the detail boundary is listed in the map AND partially detailed", () => {
		// detailCount 1 → the NEWEST content entry (idx 6) is detailed; blk-c
		// (5..6) straddles — idx 5 has no detail row, so blk-c stays mapped.
		// blk-a/blk-b sit entirely below the boundary → mapped.
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 1 });
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks.map((b) => b.blockId)).toEqual(["blk-a", "blk-b", "blk-c"]);
		expect(layout.detailRows.map((r: any) => r.absIdx)).toEqual([6]);
	});

	it("out-of-band rows splitting a block's file contiguity do not split membership", () => {
		const e2: E[] = [
			row({ id: "u1", role: "user", blockId: "blk-a", content: "one" }),
			row({ kind: "summary", id: "s1", role: "janitor-digest", sourceIds: ["u1"], text: "digest of early work" }),
			row({ id: "t1", role: "toolResult", blockId: "blk-a", content: "two" }),
		];
		const layout = buildManifestLayout(e2, { maxBlocks: 32, detailCount: 0 });
		const block = layout.mapRows.find((r) => r.kind === "block") as any;
		expect(block).toMatchObject({ blockId: "blk-a", firstIdx: 0, lastIdx: 2, count: 2 }); // summary not a member
	});

	it("summary rows become map rows wherever they sit (never detail in blocks mode)", () => {
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 20 });
		// no summaries in this fixture → none expected
		expect(layout.mapRows.filter((r) => r.kind === "summary")).toEqual([]);
		const e2: E[] = [
			row({ kind: "summary", id: "s1", role: "janitor-digest", sourceIds: ["u1", "t1"], text: "early session digest" }),
			row({ id: "u1", role: "user", blockId: "blk-a", content: "task" }),
		];
		const l2 = buildManifestLayout(e2, { maxBlocks: 32, detailCount: 20 });
		const summary = l2.mapRows.find((r) => r.kind === "summary") as any;
		expect(summary).toMatchObject({ absIdx: 0, sourceCount: 2 });
		expect(l2.detailRows.every((r: any) => r.kind === "detail")).toBe(true);
	});
});

describe("buildManifestLayout — legacy + folding", () => {
	it("no blockIds anywhere → flat mode (old behavior, kernel_state filtered, summaries in-window)", () => {
		const entries: E[] = [
			row({ id: "u1", role: "user", content: "old entry" }),
			row({ kind: "kernel_state", id: "ks", role: "system", content: {} }),
			row({ kind: "summary", id: "s1", role: "janitor-digest", sourceIds: ["u1"], text: "digest" }),
			row({ id: "u2", role: "user", content: "new entry" }),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 3 });
		expect(layout.mode).toBe("flat");
		expect(layout.mapRows).toEqual([]);
		const kinds = layout.detailRows.map((r: any) => r.absIdx);
		expect(kinds).toEqual([0, 2, 3]); // ks at 1 skipped
		expect(layout.detailRows.some((r: any) => r.kind === "summary")).toBe(true);
	});

	it("mixed ledger folds the blockless prefix into one pseudo-block", () => {
		const entries: E[] = [
			row({ id: "u1", role: "user", content: "legacy 1" }),
			row({ id: "u2", role: "user", content: "legacy 2" }),
			row({ id: "u3", role: "user", blockId: "blk-a", content: "modern" }),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 0 });
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks.map((b) => b.blockId)).toEqual(["legacy-prefix", "blk-a"]);
		expect(blocks[0]).toMatchObject({ firstIdx: 0, lastIdx: 1, count: 2 });
	});

	it("folds the OLDEST blocks beyond maxBlocks and reports their entry count", () => {
		const entries: E[] = Array.from({ length: 10 }, (_, i) =>
			row({ id: `u${i}`, role: "user", blockId: `blk-${i}`, content: `task ${i}` }));
		// detailCount 1 → blk-9's only entry (idx 9) is detailed, so blk-9 is not a
		// map candidate; 9 blocks compete for 4 slots → the oldest 5 fold.
		const layout = buildManifestLayout(entries, { maxBlocks: 4, detailCount: 1 });
		expect(layout.foldedBlocks).toBe(5);
		expect(layout.foldedEntries).toBe(5);
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks.map((b) => b.blockId)).toEqual(["blk-5", "blk-6", "blk-7", "blk-8"]); // newest kept; blk-9 visible via Layer B
	});

	it("near-dup marks: all-dup blocks flagged, detail rows carry their dupOf", () => {
		const entries: E[] = [
			row({ id: "u1", role: "user", blockId: "blk-a", content: "canonical build log" }),
			row({ id: "u2", role: "user", blockId: "blk-b", content: "re-run build log" }),
		];
		const dups = { "u2": { of: "u1", cos: 0.94 } };
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 0, dups });
		const blkB = layout.mapRows.find((r) => (r as any).blockId === "blk-b") as any;
		expect(blkB.allDup).toBe(true);
		const blkA = layout.mapRows.find((r) => (r as any).blockId === "blk-a") as any;
		expect(blkA.allDup).toBe(false);
	});

	it("run-collapse: consecutive blocks with identical anchor gist+role merge into one row", () => {
		// The live failure shape: progress-buffer re-injections archived as many
		// tiny blocks with the SAME "Task state re-injection" gist.
		const entries: E[] = Array.from({ length: 6 }, (_, i) =>
			row({ id: `a${i}`, role: "assistant", blockId: `blk-${i}`, content: "Task state re-injection. Step #9 is in progress" }));
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 0 });
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({ firstIdx: 0, lastIdx: 5, count: 6, mergedBlocks: 6 });
	});

	it("run-collapse breaks on gist change (step transitions are signal, not echo)", () => {
		const entries: E[] = [
			row({ id: "a0", role: "assistant", blockId: "blk-0", content: "Task state. Step #9 in progress" }),
			row({ id: "a1", role: "assistant", blockId: "blk-1", content: "Task state. Step #9 in progress" }),
			row({ id: "a2", role: "assistant", blockId: "blk-2", content: "Task state. Step #10 in progress" }),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 0 });
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toMatchObject({ mergedBlocks: 2, lastIdx: 1 });
		expect(blocks[1]).toMatchObject({ mergedBlocks: 1, firstIdx: 2 });
	});

	it("run-collapse: a summary row between similar blocks breaks the run", () => {
		const entries: E[] = [
			row({ id: "a0", role: "assistant", blockId: "blk-0", content: "same state" }),
			row({ kind: "summary", id: "s1", role: "janitor-digest", sourceIds: ["a0"], text: "digest boundary" }),
			row({ id: "a1", role: "assistant", blockId: "blk-1", content: "same state" }),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 32, detailCount: 0 });
		expect(layout.mapRows.filter((r) => r.kind === "block")).toHaveLength(2);
		expect(layout.mapRows.filter((r) => r.kind === "summary")).toHaveLength(1);
	});

	it("run-collapse happens BEFORE folding — echo runs cannot crowd real blocks out of the map", () => {
		// 40 identical echo blocks + 5 distinct blocks; maxBlocks 8. Collapsing
		// first yields 1 echo row + 5 distinct = 6 rows → nothing folds.
		const entries: E[] = [
			...Array.from({ length: 40 }, (_, i) =>
				row({ id: `e${i}`, role: "assistant", blockId: `echo-${i}`, content: "Task state re-injection. Step #9" })),
			...Array.from({ length: 5 }, (_, i) =>
				row({ id: `d${i}`, role: "user", blockId: `real-${i}`, content: `distinct milestone ${i}` })),
		];
		const layout = buildManifestLayout(entries, { maxBlocks: 8, detailCount: 0 });
		const blocks = layout.mapRows.filter((r) => r.kind === "block") as any[];
		expect(blocks).toHaveLength(6); // 1 collapsed echo run + 5 distinct
		expect(layout.foldedBlocks).toBe(0);
		expect(blocks[0]).toMatchObject({ mergedBlocks: 40, count: 40 });
	});

	it("digest rows are bounded: only the newest maxDigests stay in Layer A, older ones fold", () => {
		// Healthy-janitor shape: ~1 digest per few archived entries, unbounded
		// without the cap (the residual issue — summaries "never fold").
		const entries: E[] = [];
		for (let i = 0; i < 10; i++) {
			entries.push(row({ id: `u${i}`, role: "user", blockId: `blk-${i}`, content: `task ${i}` }));
			entries.push(row({ kind: "summary", id: `s${i}`, role: "janitor-digest", sourceIds: [`u${i}`], text: `digest ${i}` }));
		}
		const layout = buildManifestLayout(entries, { maxBlocks: 32, maxDigests: 3, detailCount: 0 });
		const digests = layout.mapRows.filter((r) => r.kind === "summary") as any[];
		expect(digests).toHaveLength(3);
		expect(digests.map((d) => d.gist)).toEqual(["digest 7", "digest 8", "digest 9"]); // newest kept
		expect(layout.foldedDigests).toBe(7);
	});

	it("identical blocks separated only by a FOLDED digest merge; a KEPT digest still breaks the run", () => {
		const mk = (withDigest: boolean): E[] => {
			const e: E[] = [
				row({ id: "a0", role: "assistant", blockId: "blk-0", content: "same state" }),
				row({ kind: "summary", id: "s0", role: "janitor-digest", sourceIds: ["a0"], text: "digest" }),
				row({ id: "a1", role: "assistant", blockId: "blk-1", content: "same state" }),
			];
			return withDigest ? e : e.filter((x) => x.kind !== "summary");
		};
		// maxDigests 1 → digest kept → boundary → two block rows.
		const kept = buildManifestLayout(mk(true), { maxBlocks: 32, maxDigests: 1, detailCount: 0 });
		expect(kept.mapRows.filter((r) => r.kind === "block")).toHaveLength(2);
		// maxDigests 0 → digest folded → blocks adjacent → merge into one run.
		const folded = buildManifestLayout(mk(true), { maxBlocks: 32, maxDigests: 0, detailCount: 0 });
		expect(folded.mapRows.filter((r) => r.kind === "block")).toHaveLength(1);
		expect(folded.foldedDigests).toBe(1);
	});

	it("empty ledger → empty layout, no throw", () => {
		const layout = buildManifestLayout([], OPTS);
		expect(layout.mode).toBe("flat"); // no blocks → flat
		expect(layout.detailRows).toEqual([]);
	});
});
