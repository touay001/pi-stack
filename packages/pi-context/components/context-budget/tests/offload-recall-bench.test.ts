// Latency bench for the L4 offload + budget.recall hot paths — the two costs
// the context-budget extension adds to a turn (everything else is model time).
//
// Gated: skipped in normal suite runs. Enable with:
//   PI_STACK_BENCH=1 vitest run tests/offload-recall-bench.test.ts
//
// Mirrors the production shapes:
//   - offload: the index.ts caller loop (wave → filter archived ids out of the
//     working set → repeat until a wave archives nothing). The first version of
//     this bench passed the same array every wave; offloadStaleTurns dedupes
//     against the ledger, so waves 2..N were no-ops and the "drain" measured
//     nothing. The archivedTotal assertion below pins that down.
//   - recall: readLedgerEntries + readDupMap + searchSessionLedger, measured
//     cold (cache invalidated → full parse + haystack build) and hot (stat-hit
//     cache + memoized haystacks — the common case).
//   - recall batching (§round-trip reduction): the REAL budget.recall execute,
//     booted against a capture-only fake pi (same pattern as
//     progress-compaction-loop.test.ts), batched ids[]/queries[] vs N
//     individual calls. The tool-side ms are near-equal — the win is calls
//     5→1 / 3→1, i.e. one model generation instead of five/three.
//
// Timings are printed, not asserted — they depend on the host disk/CPU. The
// assertions only check the harness made real progress and the batch contract
// (every requested id delivered, batch annotation present).
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import { performance } from "node:perf_hooks";
import {
	offloadStaleTurns,
	searchSessionLedger,
	readLedgerEntries,
	invalidateLedgerCache,
	ledgerPathForSession,
	stableMsgId,
	UNTRACKED_MSG,
} from "../layer-kernel-offload.js";
import { readDupMap } from "../dedup.js";
import { contextBudget } from "../index.js";

const BENCH = process.env.PI_STACK_BENCH === "1";

interface BenchMsg {
	role: "user" | "assistant";
	content: string;
	timestamp: number;
}

/** ~2KB/turn turns: messagePayloadTokens ≈ chars/4 ≈ 500 tokens, so every unit
 *  independently clears minBlockTokens (256) — one block per unit, like real
 *  tool-heavy turns. */
function makeTurns(n: number, charsPer = 2000): BenchMsg[] {
	const msgs: BenchMsg[] = [];
	for (let i = 0; i < n; i++) {
		msgs.push({
			role: i % 2 === 0 ? "user" : "assistant",
			content: `turn ${i} discussion about config and code ` + "x".repeat(charsPer),
			timestamp: 1_700_000_000_000 + i,
		});
	}
	return msgs;
}

function timeIt(fn: () => void): number {
	const t0 = performance.now();
	fn();
	return performance.now() - t0;
}

/** Production caller loop: wave → filter archived ids → repeat until empty. */
function drainLedger(msgs: BenchMsg[], sid: string): { drainMs: number; calls: number; archivedTotal: number } {
	let working = msgs as never[];
	let drainMs = 0;
	let calls = 0;
	let archivedTotal = 0;
	for (;;) {
		calls++;
		let archived = 0;
		drainMs += timeIt(() => {
			const res = offloadStaleTurns(working, sid, 2, null, 10, 256, 0);
			archived = res.archivedIds.size;
			archivedTotal += archived;
			if (archived > 0) {
				working = working.filter((m) => !res.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
			}
		});
		if (archived === 0 || calls > 500) break;
	}
	return { drainMs, calls, archivedTotal };
}

const sessionIds: string[] = [];

function cleanupSessions() {
	invalidateLedgerCache();
	for (const sid of sessionIds.splice(0)) {
		try { fs.unlinkSync(ledgerPathForSession(sid)); } catch { /* already gone */ }
	}
}

describe.skipIf(!BENCH)("offload/recall latency bench", () => {
	afterEach(cleanupSessions);

	it("drain + recall timings at 50/200/500 turns", () => {
		const rows: string[] = [];
		for (const n of [50, 200, 500]) {
			const sid = `bench-latency-${n}-${Date.now()}`;
			sessionIds.push(sid);

			// Offload: production caller loop. The timed span matches the
			// instrumented offloadT0 window in index.ts (wave + filter +
			// bookkeeping).
			const { drainMs, calls, archivedTotal } = drainLedger(makeTurns(n), sid);

			// Harness sanity: keepRecent=2 stays in context, everything else
			// archives. A stalled drain (the original bug) fails here instead
			// of printing plausible-looking garbage.
			expect(archivedTotal).toBe(n - 2);
			const entries = readLedgerEntries(sid).length;
			expect(entries).toBe(n - 2);

			// Recall COLD: invalidate cache → full JSONL parse + haystack build
			// + scoring (mirrors the tool's load→search sequence).
			invalidateLedgerCache();
			const coldLoadMs = timeIt(() => { readLedgerEntries(sid); readDupMap(sid); });
			const coldSearchMs = timeIt(() => { searchSessionLedger(sid, "turn 42 config"); });

			// Recall HOT: stat-hit cache + memoized haystacks (the common case).
			const hotLoadMs = timeIt(() => { readLedgerEntries(sid); readDupMap(sid); });
			const hotSearchMs = timeIt(() => { searchSessionLedger(sid, "turn 42 config"); });

			rows.push(
				`turns=${String(n).padStart(3)} entries=${String(entries).padStart(3)} | ` +
				`offload drain=${drainMs.toFixed(1)}ms (${calls} waves, ~${(drainMs / calls).toFixed(2)}ms/wave) | ` +
				`recall cold: load=${coldLoadMs.toFixed(1)}ms search=${coldSearchMs.toFixed(1)}ms | ` +
				`recall hot: load=${hotLoadMs.toFixed(3)}ms search=${hotSearchMs.toFixed(3)}ms`,
			);
		}
		console.log("\n=== offload/recall latency bench (2KB/turn, keepRecent=2, batch=10) ===");
		for (const r of rows) console.log(r);
	});
});

describe.skipIf(!BENCH)("budget.recall batching — real execute (capture-only pi)", () => {
	afterEach(cleanupSessions);

	it("batched ids[]/queries[] vs N individual calls", async () => {
		// Boot the extension against a capture-only fake pi — no pi runtime
		// needed; SidecarClient is lazy (constructor spawns nothing) and init
		// only registers handlers/tools.
		const tools: Array<Record<string, any>> = [];
		const pi = {
			on: () => {},
			registerTool: (t: Record<string, any>) => tools.push(t),
			registerCommand: () => {},
			sendUserMessage: () => {},
		};
		contextBudget(pi as any);
		const recall = tools.find((t) => t.name === "budget.recall");
		expect(recall).toBeDefined();

		const ctxFor = (sid: string) => ({ sessionManager: { getSessionId: () => sid } }) as any;
		const call = async (sid: string, params: Record<string, unknown>): Promise<string> => {
			const res = await recall!.execute("bench-call", params, null, null, ctxFor(sid));
			return res.content[0].text as string;
		};

		const N = 500;
		// Two independent sessions: recall-copy / hot-TTL state is per-session,
		// so the individual vs batched comparison can't contaminate itself.
		const sidInd = `bench-batch-ind-${Date.now()}`;
		const sidBat = `bench-batch-bat-${Date.now()}`;
		sessionIds.push(sidInd, sidBat);
		expect(drainLedger(makeTurns(N), sidInd).archivedTotal).toBe(N - 2);
		expect(drainLedger(makeTurns(N), sidBat).archivedTotal).toBe(N - 2);

		const ids = readLedgerEntries(sidInd).slice(0, 5).map((e) => String(e.id));
		expect(ids.length).toBe(5);

		// ── ids: 5 individual calls vs 1 batched call ──
		let indIdsMs = 0;
		for (const id of ids) {
			const t0 = performance.now();
			const text = await call(sidInd, { id });
			indIdsMs += performance.now() - t0;
			expect(text).toContain(id);
		}
		const t0b = performance.now();
		const batIdsText = await call(sidBat, { ids });
		const batIdsMs = performance.now() - t0b;
		expect(batIdsText).toContain("batch: 5 ids");
		for (const id of ids) expect(batIdsText).toContain(id);

		// ── queries: 3 individual calls vs 1 batched call ──
		const queries = ["turn 100", "turn 200", "turn 300"];
		let indQMs = 0;
		for (const q of queries) {
			const t0 = performance.now();
			const text = await call(sidInd, { query: q });
			indQMs += performance.now() - t0;
			expect(text).toContain("Recalled");
		}
		const t0q = performance.now();
		const batQText = await call(sidBat, { queries });
		const batQMs = performance.now() - t0q;
		expect(batQText).toContain("batch: 3 queries");

		console.log(
			`\n=== budget.recall batching (${N}-turn ledger, ${N - 2} entries) ===\n` +
			`ids:     5 individual calls = ${indIdsMs.toFixed(2)}ms total | 1 batched call = ${batIdsMs.toFixed(2)}ms | model round-trips 5 → 1\n` +
			`queries: 3 individual calls = ${indQMs.toFixed(2)}ms total | 1 batched call = ${batQMs.toFixed(2)}ms | model round-trips 3 → 1`,
		);
	});
});
