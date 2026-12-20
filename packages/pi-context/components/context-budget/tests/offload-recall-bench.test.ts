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
//
// Timings are printed, not asserted — they depend on the host disk/CPU. The
// assertions only check the harness made real progress.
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

const sessionIds: string[] = [];

describe.skipIf(!BENCH)("offload/recall latency bench", () => {
	afterEach(() => {
		invalidateLedgerCache();
		for (const sid of sessionIds.splice(0)) {
			try { fs.unlinkSync(ledgerPathForSession(sid)); } catch { /* already gone */ }
		}
	});

	it("drain + recall timings at 50/200/500 turns", () => {
		const rows: string[] = [];
		for (const n of [50, 200, 500]) {
			const sid = `bench-latency-${n}-${Date.now()}`;
			sessionIds.push(sid);

			// Offload: production caller loop. The timed span matches the
			// instrumented offloadT0 window in index.ts (wave + filter +
			// bookkeeping).
			let working = makeTurns(n) as never[];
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
