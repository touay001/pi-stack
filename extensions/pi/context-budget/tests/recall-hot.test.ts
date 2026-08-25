import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import {
    HOT_TTL_MS,
    OFFLOAD_DIR,
    getHotRecalledIds,
    ledgerPathForSession,
    markRecalled,
    offloadStaleTurns,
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
