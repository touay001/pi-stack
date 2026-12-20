import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import {
	offloadStaleTurns,
	markRecalled,
	ledgerPathForSession,
} from "../layer-kernel-offload.js";

// Merge-block alignment + first-unit pinning — driven through the production
// offload path (real ledger writes, unique session ids, afterEach unlink).
// Token sizing: messagePayloadTokens = ceil-ish chars/4, so `tok(n)` builds a
// message of ~n estimated tokens.

let seq = 0;
const created = new Set<string>();
function freshSession(tag: string): string {
	const id = `${tag}${process.pid}_${seq++}`;
	created.add(id);
	return id;
}
const tok = (n: number) => "x".repeat(n * 4);
function msg(role: string, tokens: number, ts: number) {
	return { role, content: tok(tokens), timestamp: ts };
}
function readRows(sessionId: string): Array<Record<string, unknown>> {
	const raw = fs.readFileSync(ledgerPathForSession(sessionId), "utf8");
	return raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

afterEach(() => {
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* already gone */ }
	}
});

describe("merge-block alignment (minBlockTokens)", () => {
	it("coalesces adjacent small units into threshold-sized chronological blocks", () => {
		const sid = freshSession("blk-merge");
		// 12 stale units × 120 tokens; keepRecent 2 → 10 stale. Greedy 256-close:
		// blocks of 3 units (360 ≥ 256) → 3 blocks (9 units), trailing 1 unit (120) parks.
		const messages = Array.from({ length: 12 }, (_, i) => msg("user", 120, 1000 + i));
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);

		expect(res.archivedIds.size).toBe(9);
		expect(res.blocks).toBe(3);

		const rows = readRows(sid);
		expect(rows).toHaveLength(9);
		// rows are chronological; blockId changes exactly every 3 rows, format blk-<12hex>
		const ids = rows.map((r) => String(r.blockId));
		for (const id of ids) expect(id).toMatch(/^blk-[0-9a-f]{12}$/);
		expect(new Set(ids).size).toBe(3);
		expect(ids[0]).toBe(ids[1]); expect(ids[1]).toBe(ids[2]);
		expect(ids[2]).not.toBe(ids[3]);
		// strict chronological layout — archived ids are the OLDEST 9, tail 3 kept
		expect(res.archivedIds.has("user-1000")).toBe(true);
		expect(res.archivedIds.has("user-1011")).toBe(false);
	});

	it("never splits a unit: a lead and its toolResults share one blockId", () => {
		const sid = freshSession("blk-unit");
		const messages: any[] = [
			msg("user", 400, 1),          // u0 — big enough alone
			{ role: "assistant", content: [{ type: "toolCall", arguments: { a: 1 } }], timestamp: 2 },
			{ role: "toolResult", content: tok(400), timestamp: 3 },
			msg("user", 400, 4),          // u2
			msg("user", 400, 5),          // u3 (recent window)
			msg("user", 400, 6),          // u4 (recent window)
		];
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);
		// stale = u0(400), u1(≈402), u2(400) — each ≥256 alone → 3 single-unit blocks
		expect(res.blocks).toBe(3);
		const rows = readRows(sid);
		expect(rows).toHaveLength(4); // user, assistant, toolResult, user
		// assistant + its toolResult must be in the SAME block (tool-call invariant)
		const asst = rows.find((r) => r.role === "assistant")!;
		const tr = rows.find((r) => r.role === "toolResult")!;
		expect(tr.blockId).toBe(asst.blockId);
	});

	it("parks sub-threshold runs instead of archiving dust", () => {
		const sid = freshSession("blk-park");
		const messages = [msg("user", 100, 1), msg("user", 100, 2), msg("user", 400, 3), msg("user", 400, 4)];
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);
		// stale = u0,u1 = 200 tokens total < 256 → the whole run parks
		expect(res.archivedIds.size).toBe(0);
		expect(res.blocks).toBe(0);
		expect(res.tokensRemoved).toBe(0);
		expect(fs.existsSync(ledgerPathForSession(sid))).toBe(false);
	});

	it("a parked run grows into a full block on the next wave (remerge)", () => {
		const sid = freshSession("blk-regrow");
		let messages = [msg("user", 100, 1), msg("user", 100, 2), msg("user", 400, 3), msg("user", 400, 4)];
		let res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);
		expect(res.blocks).toBe(0); // 200 tokens of stale — parks
		// one more unit goes stale; the run now reaches 300 ≥ 256
		messages = [...messages, msg("user", 100, 5)];
		// (keepRecent still protects the last TWO units → stale = u0,u1,u2)
		res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);
		expect(res.blocks).toBe(1);
		expect(res.archivedIds.size).toBe(3);
	});

	it("recall-hot splits runs — nothing archives across the protection gap", () => {
		const sid = freshSession("blk-hot");
		const messages = [msg("user", 120, 1), msg("user", 120, 2), msg("user", 120, 3), msg("user", 120, 4), msg("user", 400, 5), msg("user", 400, 6)];
		// u1 hot → runs [u0](120 parks) and [u2,u3](240 parks) → nothing archives
		markRecalled(sid, ["user-2"]);
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 0);
		expect(res.blocks).toBe(0);
		expect(res.archivedIds.size).toBe(0);
	});

	it("minBlockTokens=0 disables alignment — every unit is its own block (historical behavior)", () => {
		const sid = freshSession("blk-off");
		const messages = Array.from({ length: 5 }, (_, i) => msg("user", 50, 10 + i));
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 0, 0);
		expect(res.archivedIds.size).toBe(3);
		expect(res.blocks).toBe(3);
		const ids = readRows(sid).map((r) => String(r.blockId));
		expect(new Set(ids).size).toBe(3);
	});

	it("batchSize counts BLOCKS, not units", () => {
		const sid = freshSession("blk-batch");
		const messages = Array.from({ length: 9 }, (_, i) => msg("user", 300, 20 + i)); // each unit ≥256 alone
		const res = offloadStaleTurns(messages, sid, 2, null, 2, 256, 0); // only 2 blocks per wave
		expect(res.blocks).toBe(2);
		expect(res.archivedIds.size).toBe(2);
	});
});

describe("first-units pin (pinFirstUnits)", () => {
	it("the oldest unit is never archived, even under a full-pressure wave", () => {
		const sid = freshSession("pin-basic");
		const messages = [msg("user", 2000, 1), msg("user", 100, 2), msg("user", 100, 3), msg("user", 100, 4)];
		const res = offloadStaleTurns(messages, sid, 0, null, 10, 0, 1); // keepRecent 0, pin 1
		expect(res.archivedIds.has("user-1")).toBe(false); // task anchor survives
		expect(res.archivedIds.has("user-2")).toBe(true);
		expect(res.archivedIds.has("user-4")).toBe(true);
		const roles = readRows(sid).map((r) => r.id);
		expect(roles).not.toContain("user-1");
	});

	it("pin=2 protects the first two units", () => {
		const sid = freshSession("pin-two");
		const messages = Array.from({ length: 6 }, (_, i) => msg("user", 300, 30 + i));
		const res = offloadStaleTurns(messages, sid, 0, null, 10, 0, 2);
		expect(res.archivedIds.has("user-30")).toBe(false);
		expect(res.archivedIds.has("user-31")).toBe(false);
		expect(res.archivedIds.has("user-32")).toBe(true);
	});

	it("pin composes with block merging (pinned head excluded before runs form)", () => {
		const sid = freshSession("pin-blk");
		const messages = [msg("user", 120, 1), ...Array.from({ length: 6 }, (_, i) => msg("user", 120, 2 + i))];
		// pin 1 → u0 out; remaining stale merge as usual
		const res = offloadStaleTurns(messages, sid, 2, null, 10, 256, 1);
		expect(res.archivedIds.has("user-1")).toBe(false);
		// 5 stale units × 120 → blocks of 3 (u1,u2,u3) + parked run (u4,u5)
		expect(res.blocks).toBe(1);
		expect(res.archivedIds.size).toBe(3);
	});
});

describe("serializeForLedger fast path + blob extraction (perf fix B)", () => {
	const blobDirOf = (sid: string) => `${ledgerPathForSession(sid).replace(/\.jsonl$/, "")}-blobs`;

	it("stores text-only object content verbatim — no deep-copy round-trip needed", () => {
		const sid = freshSession("fastpath");
		const nested: unknown[] = [
			{ type: "text", text: "plain output" },
			{ type: "thinking", thinking: "reasoning trace" },
		];
		// user-role (standalone units) + minBlockTokens=0 so a small payload isn't parked as dust
		const messages = [{ role: "user", content: nested, timestamp: 5 } as any];
		const res = offloadStaleTurns(messages, sid, 0, null, 10, 0, 0);
		expect(res.archivedIds.size).toBe(1);
		// fast path returns the source object directly — final stringify is identical
		expect(readRows(sid)[0].content).toEqual(nested);
	});

	it("still extracts >64KB base64 payloads to side files with $blob pointers", () => {
		const sid = freshSession("blobs");
		try {
			const blobData = "A".repeat(70_000); // matches the base64 charset, exceeds 65,536 chars
			const messages = [{ role: "user", content: [
				{ type: "text", text: "image attached" },
				{ type: "image", data: blobData },
			], timestamp: 7 } as any]; // user pastes an image — standalone unit (toolResult role would be skipped)
			// minBlockTokens=0: post-extraction the payload is a small pointer (would park otherwise)
			const res = offloadStaleTurns(messages, sid, 0, null, 10, 0, 0);
			expect(res.archivedIds.size).toBe(1);

			const data = (readRows(sid)[0].content as any[])[1]?.data;
			expect(typeof data?.$blob).toBe("string"); // pointer in the ledger…
			expect(data?.chars).toBe(blobData.length);
			// …full fidelity lives in the side file
			const blobFile = fs.readFileSync((data as any).$blob, "utf8");
			expect(blobFile).toBe(blobData);
		} finally {
			fs.rmSync(blobDirOf(sid), { recursive: true, force: true }); // afterEach only unlinks ledgers
		}
	});
});

describe("ledger write failure — never report unpersisted ids", () => {
	it("returns empty archivedIds/tokens/blocks when appendLedgerEntries throws", () => {
		const sid = freshSession("write-fail");
		const file = ledgerPathForSession(sid);
		// A directory at the ledger path makes every append throw (EISDIR).
		fs.mkdirSync(file, { recursive: true });
		try {
			const messages = Array.from({ length: 4 }, (_, i) => msg("user", 400, 100 + i));
			const res = offloadStaleTurns(messages, sid, 2, null, 10, 0, 0);
			expect(res.archivedIds.size).toBe(0);
			expect(res.tokensRemoved).toBe(0);
			expect(res.blocks).toBe(0);
		} finally {
			fs.rmdirSync(file);
		}
	});
});
