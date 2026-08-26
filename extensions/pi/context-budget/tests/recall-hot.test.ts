import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import {
    HOT_TTL_MS,
    RECALL_COPY_TTL_MS,
    OFFLOAD_DIR,
    getHotRecalledIds,
    getRecallCopies,
    ledgerPathForSession,
    markRecalled,
    markRecallCopy,
    offloadStaleTurns,
    partitionByLiveCopy,
} from "../layer-kernel-offload.js";

// Exercises the §recall-hot guard: entries fetched via budget.recall are "hot" — their original turns must not be re-offloaded while in active use. Behavioral contract: hot units survive an offload wave; non-hot stale units still get archived (control).

const created = new Set<string>();
let seq = 0;

function makeSession(tag: string): string {
    const id = `recallhot${tag}${process.pid}_${seq++}`;
    created.add(id);
    fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
    return id;
}

// Minimal context-visible message (unit lead). stableMsgId uses m.id.

afterEach(() => {
    for (const s of created) fs.rmSync(ledgerPathForSession(s), { force: true });
    created.clear();
});

describe("recall-hot registry (§recall-hot)", () => {
    it("marks ids as hot and returns them within TTL", () => {
        const now = 1_000_000;
        markRecalled("sA", ["id-1"], now);
        expect([...getHotRecalledIds("sA", now)]).toEqual(["id-1"]);
    });

    it("expires ids after HOT_TTL_MS (explicit clock)", () => {
        const now = 2_000_000;
        markRecalled("sB", ["id-x"], now);
        expect(getHotRecalledIds("sB", now + HOT_TTL_MS - 1).size).toBe(1); // still hot just before TTL
        expect([...getHotRecalledIds("sB", now + HOT_TTL_MS + 1)]).toEqual([]); // gone after TTL
    });

    it("keeps sessions isolated (prefix scoping)", () => {
        const now = 3_000_000;
        markRecalled("sC1", ["shared"], now);
        expect(getHotRecalledIds("sC2", now).size).toBe(0);
    });

    it("skips empty ids (defensive)", () => {
        const now = 4_000_000;
        markRecalled("sD", ["", "ok-1"], now);
        expect([...getHotRecalledIds("sD", now)]).toEqual(["ok-1"]);
    });
});

describe("offloadStaleTurns respects recall-hot (§recall-hot behavioral)", () => {
    // 4 archivable units, keepRecent=2 → the first two are stale victims.
    // Message id fields stay bare; ledger + markRecalled use stableMsgId = `${role}-${id}`.
    const bases = ["u0", "u1", "u2", "u3"];
    const ids = bases.map((b) => `user-${b}`);
    // Fresh per wave — offloadStaleTurns mutates the messages array in place.
    const msgsFor = () => bases.map((base, i) => ({ role: "user" as const, id: base, content: [{ type: "text", text: `payload-${i}` }] }));

    it("control: without hot marks both stale units are archived (fixture is non-vacuous)", () => {
        const s = makeSession("ctl");
        const res = offloadStaleTurns(msgsFor(), s, 2);
        expect(res.tokensRemoved).toBeGreaterThan(0);
        const lines = fs.readFileSync(ledgerPathForSession(s), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const archivedIds = new Set(lines.map((e: any) => e.id as string));
        expect(archivedIds.has(ids[0])).toBe(true); // stale unit 0 offloaded (no protection)
        expect(archivedIds.has(ids[1])).toBe(true); // stale unit 1 offloaded
    });

    it("hot-marked stale units survive an offload wave while non-hot ones are archived", () => {
        const s = makeSession("hot");
        markRecalled(s, [ids[0]]); // recall just re-fetched unit 0's turn — protect it
        const res = offloadStaleTurns(msgsFor(), s, 2);

        expect(res.tokensRemoved).toBeGreaterThan(0); // wave still made progress (unit 1)
        const lines = fs.readFileSync(ledgerPathForSession(s), "utf8").trim().split("\n");
        const archivedIds = new Set(lines.map((l: string) => JSON.parse(l).id as string));
        expect(archivedIds.has(ids[1])).toBe(true); // non-hot stale unit was offloaded
        expect(archivedIds.has(ids[0])).toBe(false); // hot unit protected
    });

    it("hot protection expires — a wave after TTL archives the previously-protected unit", () => {
        const s = makeSession("exp");
        markRecalled(s, [ids[0]], Date.now() - (HOT_TTL_MS + 1)); // already past TTL at wave time
        offloadStaleTurns(msgsFor(), s, 2);
        const lines = fs.readFileSync(ledgerPathForSession(s), "utf8").trim().split("\n");
        const archivedIds = new Set(lines.map((l: string) => JSON.parse(l).id as string));
        expect(archivedIds.has(ids[0])).toBe(true); // protection expired → unit 0 offloaded again
        expect(archivedIds.has(ids[1])).toBe(true);
    });
});

describe("recall-copy registry (§recall-copy)", () => {
    it("marks ids as having a live in-context copy and returns them within TTL", () => {
        const now = 5_000_000;
        markRecallCopy("csA", ["user-u1"], now);
        expect([...getRecallCopies("csA", now)]).toEqual(["user-u1"]);
    });

    it("expires copies after RECALL_COPY_TTL_MS (explicit clock)", () => {
        const now = 6_000_000;
        markRecallCopy("csB", ["toolResult-t9"], now);
        expect(getRecallCopies("csB", now + RECALL_COPY_TTL_MS - 1).size).toBe(1); // still live just before TTL
        expect([...getRecallCopies("csB", now + RECALL_COPY_TTL_MS + 1)]).toEqual([]); // gone after TTL — the tool-result message has likely aged out itself
    });

    it("keeps sessions isolated (prefix scoping)", () => {
        const now = 7_000_000;
        markRecallCopy("csC1", ["shared-id"], now);
        expect(getRecallCopies("csC2", now).size).toBe(0); // never leaks another session's copy state
    });

    it("skips empty ids (defensive)", () => {
        const now = 8_000_000;
        markRecallCopy("csD", ["", "ok-1"], now);
        expect([...getRecallCopies("csD", now)]).toEqual(["ok-1"]);
    });

    it("re-marking refreshes the timestamp (copy re-emitted → live again)", () => {
        const t0 = 9_000_000;
        markRecallCopy("csE", ["user-u2"], t0);
        // First copy would have expired…
        expect(getRecallCopies("csE", t0 + RECALL_COPY_TTL_MS + 1).size).toBe(0);
        // …but a second budget.recall emission re-marks it → live from the new timestamp
        markRecallCopy("csE", ["user-u2"], t0 + RECALL_COPY_TTL_MS + 5);
        // One full TTL after the ORIGINAL mark it would be gone — but alive until one TTL past the re-mark
        expect(getRecallCopies("csE", t0 + RECALL_COPY_TTL_MS * 2 - 1).size).toBe(1);
    });

    it("mark prunes expired entries map-wide (bounded across long-lived sessions)", () => {
        const t0 = 10_000_000;
        markRecallCopy("csOld", ["stale-entry"], t0);
        expect(getRecallCopies("csOld", t0).size).toBe(1);
        // A later mark in a different session prunes the expired one as part of its sweep
        markRecallCopy("csNew", ["fresh-entry"], t0 + RECALL_COPY_TTL_MS + 1);
        expect(getRecallCopies("csOld", t0 + RECALL_COPY_TTL_MS + 1).size).toBe(0); // pruned on the later mark
        expect([...getRecallCopies("csNew", t0 + RECALL_COPY_TTL_MS + 1)]).toEqual(["fresh-entry"]); // new entry survives its own sweep
    });
});

describe("partitionByLiveCopy (§recall-copy consumer)", () => {
    it("splits matches into live-copy pointers vs re-emission candidates", () => {
        const matches = [{ id: "a-1" }, { id: "b-2" }, { id: "c-3" }];
        const live = new Set(["b-2"]);
        const { alreadyInContext, needed } = partitionByLiveCopy(matches, live);
        expect(alreadyInContext.map((m) => m.id)).toEqual(["b-2"]);
        expect(needed.map((m) => m.id)).toEqual(["a-1", "c-3"]);
    });

    it("preserves chronological order within both partitions", () => {
        const matches = [{ id: "x-4" }, { id: "y-1" }, { id: "z-3" }, { id: "w-2" }];
        const live = new Set(["y-1", "w-2"]);
        const { alreadyInContext, needed } = partitionByLiveCopy(matches, live);
        expect(alreadyInContext.map((m) => m.id)).toEqual(["y-1", "w-2"]);
        expect(needed.map((m) => m.id)).toEqual(["x-4", "z-3"]);
    });

    it("coerces ids to strings (ledger ids are string-keyed in the registry)", () => {
        const { alreadyInContext, needed } = partitionByLiveCopy([{ id: 123 }], new Set(["123"]));
        expect(alreadyInContext).toHaveLength(1);
        expect(needed).toHaveLength(0);
    });

    it("returns everything as needed when the registry has no live copies", () => {
        const matches = [{ id: "a-1" }, { id: "b-2" }];
        const { alreadyInContext, needed } = partitionByLiveCopy(matches, new Set());
        expect(alreadyInContext).toHaveLength(0);
        expect(needed.map((m) => m.id)).toEqual(["a-1", "b-2"]);
    });

    it("handles empty match lists (no matches path is handled earlier, but the helper stays total)", () => {
        const { alreadyInContext, needed } = partitionByLiveCopy([], new Set(["a-1"]));
        expect(alreadyInContext).toEqual([]);
        expect(needed).toEqual([]);
    });

    it("composes with the TTL registry end-to-end (expired copies are re-emitted again)", () => {
        const t0 = 20_000_000;
        markRecallCopy("csPartition", ["user-p1", "user-p2"], t0);
        const matches = [{ id: "user-p1" }, { id: "user-p2" }, { id: "user-p3" }];
        // Within TTL: p1/p2 already in context
        const fresh = partitionByLiveCopy(matches, getRecallCopies("csPartition", t0 + 1000));
        expect(fresh.alreadyInContext.map((m) => m.id)).toEqual(["user-p1", "user-p2"]);
        expect(fresh.needed.map((m) => m.id)).toEqual(["user-p3"]);
        // Past TTL: everything needs re-emission again
        const aged = partitionByLiveCopy(matches, getRecallCopies("csPartition", t0 + RECALL_COPY_TTL_MS + 1));
        expect(aged.alreadyInContext).toHaveLength(0);
        expect(aged.needed).toHaveLength(3);
    });
});
