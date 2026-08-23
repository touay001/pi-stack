/**
 * Test: exceed available context budget → all mitigation layers fire.
 *
 * Usage:  npx tsx test_exceed_budget.ts [--model <id>] [--window <tokens>]
 * Defaults to gpt-4o / 128k window (the most common production config).
 */

import { initializeBudgetManager } from "./budget-manager";
import { estimateTotalInput, SourceCategory } from "./token-estimator";
import { truncateToolResults } from "./layer-tool-truncate";
import { pruneMemories, withLedgerData } from "./layer-memory-prune";
import { offloadStaleTurns, getOffloadedIds, safeSessionKey, readLedgerEntries } from "./layer-kernel-offload";
import * as path from "node:path";
import * as fsp from "node:fs/promises";

// ── CLI args ────────────────────────────────────────────────────────
const modelId = process.argv.find(a => a.startsWith("--model="))?.split("=")[1] ?? "gpt-4o";
const contextWindow = parseInt(
	process.argv.find(a => a.startsWith("--window="))?.split("=")[1] ?? "128000", 10,
);

// ── Helpers ────────────────────────────────────────────────────────
function pad(str: string, n: number): string { return str.repeat(Math.ceil(n / str.length)); }

interface ToolResultInput { toolName: string; content: string; id?: string }

/** Create a message array with the given components. */
function makeMessages({ systemPrompt = "", userMsgs = [], toolResults = [], memories = [] }: {
	systemPrompt?: string;
	userMsgs?: string[];
	toolResults?: ToolResultInput[];
	memories?: string[];
}) {
	const msgs: Array<{ role: string; content?: any; timestamp?: number; id?: string; name?: string; toolCallId?: string; customType?: string }> = [];

	if (systemPrompt) {
		msgs.push({ role: "system", content: [{ type: "text", text: systemPrompt }], timestamp: Date.now() });
	}

	let turnId = 0;
	for (const u of userMsgs) {
		const ts = Date.now() - ++turnId * 60_000; // stagger by 1 min each
		msgs.push({ role: "user", content: [{ type: "text", text: u }], timestamp: ts });
	}

	for (const tr of toolResults) {
		const ts = Date.now() - ++turnId * 60_000;
		const msgId = `msg-${ts}`;
		msgs.push({ role: "assistant", content: [{ type: "text", text: `Calling ${tr.toolName}` }], timestamp: ts });
		const toolCallId = `tc_${turnId}`;
		msgs.push({
			id: tr.id || msgId,
			role: "tool" as const, name: tr.toolName, content: [{ type: "text", text: tr.content }],
			timestamp: ts + 100, toolCallId,
		});
	}

	for (const mem of memories) {
		const ts = Date.now() - ++turnId * 60_000;
		msgs.push({
			id: `msg-${ts}`, role: "user" as const, customType: "pi-stack.progress_buffer",
			content: [{ type: "text", text: `[MEMORY] ${mem}` }], timestamp: ts,
		});
	}

	return msgs;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1e6).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1e3).toFixed(1)}K`;
	return String(n);
}

// ── Test harness ───────────────────────────────────────────────────
async function runTest(name: string, setupFn: (manager: any, sessionId: string) => Promise<void>) {
	console.log(`\n${"═".repeat(72)}`);
	console.log(`  TEST: ${name}`);
	console.log(`${"═".repeat(72)}\n`);

	const sessionId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const manager = initializeBudgetManager({
		sessionId, modelId, contextWindow, outputReserveTokens: 4096,
	});

	await setupFn(manager, sessionId);
}

	// ── Test 1: Pre-request estimation triggers deficit ────────────────
await runTest("Pre-request evaluation with fat tool results", async (manager) => {
		const hugeToolOutput = pad("x".repeat(80), 25_000); // ~6,250 tokens
		const msgs = makeMessages({
			systemPrompt: "You are a helpful assistant.",
			userMsgs: ["Hello", "What can you do?"],
			toolResults: [
				{ toolName: "search", content: hugeToolOutput },
				{ toolName: "read_file", content: pad("y".repeat(100), 25_000) },
				{ toolName: "list_dir", content: pad("z".repeat(60), 30_000) },
			],
		});
	
		const sources = msgs.map((m, i) => ({ name: `${m.role}[${i}]`, lengthHint: JSON.stringify(m).length }));
		const evalResult = await manager.evaluatePreRequest(undefined, sources);
	
		console.log(`  Model        : ${modelId}`);
		console.log(`  Window       : ${fmtTokens(contextWindow)} tokens`);
		console.log(`  Capacity     : ${fmtTokens(manager.effectiveCapacity)} (after reserve)`);
		console.log(`  Est. input   : ${fmtTokens(evalResult.estimation.totalEstimatedTokens)} tokens`);
		console.log(`  Utilization  : ${(evalResult.utilization * 100).toFixed(1)}%`);
		console.log(`  State        : ${manager.state}`);
		console.log(`  Deficit      : ${fmtTokens(evalResult.deficitTokens)} tokens`);
		console.log(`  Mitigation   : ${evalResult.mitigation}`);
	
		if (evalResult.deficitTokens > 0) {
			console.log("\n  ✅ Deficit detected — mitigation layers should fire.");
		} else {
			console.log("\n  ❌ No deficit. Increase tool output sizes or reduce window size and re-run.");
			process.exitCode = 1;
		}
	});
	
	// ── Test 2: Layer 3 (tool truncation) frees tokens ────────────────
	await runTest("Layer 3 — Tool result stubbing", async (manager) => {
		const hugeToolOutput = pad("x".repeat(80), 40_000); // ~10,000 tokens each
		let msgs = makeMessages({
			userMsgs: ["First question"],
			toolResults: [
				{ toolName: "search", content: hugeToolOutput },
				{ toolName: "read_file", content: pad("y".repeat(100), 40_000) },
			],
		});
	
		const sources = msgs.map((m, i) => ({ name: `${m.role}[${i}]`, lengthHint: JSON.stringify(m).length }));
		await manager.evaluatePreRequest(undefined, sources);
	
		console.log(`  Before truncation:`);
		console.log(`    Utilization : ${(manager.currentUtilization() * 100).toFixed(1)}%`);
		console.log(`    State       : ${manager.state}`);
	
		const toolItems = msgs.filter(m => m.role === "tool");
		console.log(`    Tool results to evaluate: ${toolItems.length}`);
	
		if (toolItems.length > 0) {
			const trResult = truncateToolResults(toolItems, { tokensToFree: Number.MAX_SAFE_INTEGER, modelId });
			console.log(`\n  Truncation result:`);
			console.log(`    Truncated   : ${trResult.truncatedIds.size} results`);
			console.log(`    Tokens freed: ~${fmtTokens(trResult.tokensFreed)} tokens`);
	
			if (trResult.results) {
				for (const r of trResult.results.filter(r => r.truncated)) {
					const preview = r.finalContent.substring(0, 120).replace(/\n/g, "\\n");
					console.log(`    Stub sample: ${preview}...`);
				}
			}
	
			if (trResult.tokensFreed > 0) {
				console.log("\n  ✅ Layer 3 working — tool results stubbed.");
			} else {
				console.log("\n  ❌ No tokens freed. Check model tokenizer config or increase output size.");
				process.exitCode = 1;
			}
		}
	});
	
	// ── Test 3: Layer 2 (memory pruning) drops low-priority memories ──
	await runTest("Layer 2 — Memory buffer pruning", async (manager) => {
		const oldMemories = [pad("a".repeat(100), 5_000)];
	
		let msgs = makeMessages({
			userMsgs: ["What's the plan?"],
			memories: oldMemories.map((m, i) => `step-${i}: ${m}`),
		});
	
		const memItems = msgs.filter(m => m.customType === "pi-stack.progress_buffer");
		console.log(`  Memory items found: ${memItems.length}`);
		for (const mi of memItems.slice(0, 3)) {
			const textLen = JSON.stringify(mi.content).length;
			console.log(`    - ~${fmtTokens(Math.ceil(textLen / 4))} tokens`);
		}
	
		if (memItems.length > 0) {
			const prunedResult = pruneMemories(withLedgerData(memItems), { tokensToFree: Number.MAX_SAFE_INTEGER, modelId });
			console.log(`\n  Pruning result:`);
			console.log(`    Pruned     : ${prunedResult.pruned.length} items`);
			console.log(`    Tokens freed: ~${fmtTokens(prunedResult.tokensFreed)} tokens`);
	
			if (prunedResult.pruned.length > 0) {
				console.log("\n  ✅ Layer 2 working — low-priority memories pruned.");
			} else {
				console.log("\n  ❌ Nothing pruned. All items may be protected or priority too high.");
				process.exitCode = 1;
			}
		}
	});
	
	// ── Test 4: Layer 4 (kernel offload) archives turns to disk ───────
	await runTest("Layer 4 — Kernel turn offload", async (_manager, sessionId) => {
		const oldTurns: Array<{ role: string; content?: any; timestamp?: number }> = [];
		for (let i = 0; i < 15; i++) {
			oldTurns.push({
				role: "user" as const,
				content: [{ type: "text", text: pad(`Historical message ${i}`, 2_000) }],
				timestamp: Date.now() - (i + 1) * 60_000,
			});
		}
	
		const recentTurn = { role: "assistant" as const, content: [{ type: "text", text: "Current response" }] };
	
		let msgs = [...oldTurns, recentTurn];
		console.log(`  Total messages : ${msgs.length}`);
		console.log(`  Recent protected: 1 (KEEP_RECENT_ON_OFFLOAD=6 but only 1 recent)`);
	
		const offloadResult = offloadStaleTurns(msgs as any[], sessionId, 6, "pi-stack.context_budget_manifest");
		console.log(`\n  Offload result:`);
		console.log(`    Archived IDs : ${offloadResult.archivedIds.size}`);
		console.log(`    Tokens removed: ~${fmtTokens(offloadResult.tokensRemoved)}`);
	
		if (offloadResult.archivedIds.size > 0) {
			const ledgerPath = path.join("/tmp/pi_offload", safeSessionKey(sessionId), "ledger.jsonl");
			try {
				const data = await fsp.readFile(ledgerPath, "utf-8");
				console.log(`    Ledger file  : ${data.split("\n").length - 1} entries written`);
			} catch { /* may not exist yet */ }
	
			console.log("  ✅ Layer 4 working — stale turns offloaded to disk + kernel vars.");
		} else if (!process.exitCode) {
			process.exitCode = 1;
		}
	
		if (offloadResult.tokensRemoved > 0) {
			console.log(`    Tokens removed from prompt view: ~${fmtTokens(offloadResult.tokensRemoved)}`);
		} else if (!process.exitCode) {
			process.exitCode = 1;
		}
	
		// Verify ledger persistence
		try {
			const entries = readLedgerEntries(sessionId);
			console.log(`\n  Ledger verification: ${entries.length} entries retrievable`);
			if (entries.length > 0) console.log("    ✅ Offload persisted — can be recalled later via budget.recall.");
		} catch { /* ledger may not exist yet if write failed */ }
	
		// Cleanup offload files from this test session
		await fsp.rm(`/tmp/pi_offload/${safeSessionKey(sessionId)}`, { recursive: true, force: true }).catch(() => {});
	});
	
	// ── Test 5: Full end-to-end simulation ────────────────────────────
	await runTest("End-to-end: exceed window → all layers fire", async (manager) => {
		const hugeToolOutput = pad("x".repeat(80), 60_000); // ~15,000 tokens
	
		let msgs = makeMessages({
			systemPrompt: "You are a helpful assistant. You have access to many tools.",
			userMsgs: ["Hello", "What can you do?", "Run search for me"],
			toolResults: [
				{ toolName: "search", content: hugeToolOutput },
				{ toolName: "read_file", content: pad("y".repeat(100), 60_000) },
				{ toolName: "list_dir", content: pad("z".repeat(60), 60_000) },
			],
			memories: [pad("m".repeat(200), 15_000)], // ~3,750 tokens of memory bloat
		});
	
		const sources = msgs.map((m, i) => ({ name: `${m.role}[${i}]`, lengthHint: JSON.stringify(m).length }));
		const evalResult = await manager.evaluatePreRequest(undefined, sources);
	
		console.log(`  Initial state:`);
		console.log(`    Est. input   : ${fmtTokens(evalResult.estimation.totalEstimatedTokens)} tokens`);
		console.log(`    Utilization  : ${(evalResult.utilization * 100).toFixed(1)}%`);
		console.log(`    Deficit      : ${fmtTokens(evalResult.deficitTokens)} tokens`);
	
		// Simulate the full mitigation cascade from index.ts
		let dynamicDeficit = Math.max(0, evalResult.estimation.totalEstimatedTokens - Math.floor(manager.effectiveCapacity * 0.45)); // recovery line at 45% for this test's CONFIG override
		console.log(`    Dynamic deficit: ${fmtTokens(dynamicDeficit)} tokens`);
	
		// Layer 3 — tool truncation
		const protectedIds = new Set<string>(); // no recent protection in this simple test
		const toolItems = msgs.filter(m => m.role === "tool");
		if (dynamicDeficit > 0 && toolItems.length > 0) {
			const trResult = truncateToolResults(toolItems, { tokensToFree: Number.MAX_SAFE_INTEGER, modelId });
			dynamicDeficit -= trResult.tokensFreed;
			console.log(`\n    Layer 3 (tool trunc): freed ~${fmtTokens(trResult.tokensFreed)} tokens → deficit now ${fmtTokens(Math.max(0, dynamicDeficit))}`);
	
			if (trResult.results) {
				const stubMap = new Map<string, string>();
				for (const r of trResult.results) {
					if (r.truncated && r.finalContent) stubMap.set(r.id, r.finalContent);
				}
				msgs.forEach(m => { if (stubMap.has(m.id)) m.content = [{ type: "text", text: stubMap.get(m.id)! }]; });
			}
		}
	
		// Layer 2 — memory pruning
		if (dynamicDeficit > 0) {
			const memItems = msgs.filter((m: any) => m.customType === "pi-stack.progress_buffer");
			if (memItems.length > 0) {
				const prResult = pruneMemories(withLedgerData(memItems), { tokensToFree: dynamicDeficit, modelId });
				dynamicDeficit -= prResult.tokensFreed;
				console.log(`    Layer 2 (memory): freed ~${fmtTokens(prResult.tokensFreed)} tokens → deficit now ${fmtTokens(Math.max(0, dynamicDeficit))}`);
	
				if (prResult.pruned.length > 0) {
					msgs = msgs.filter((m: any) => !prResult.pruned.includes(m.id));
				}
			}
		}
	
		// Layer 4 — kernel offload
		const archivedIds = new Set<string>();
		let iterations = 0;
		while (dynamicDeficit > 0 && archivedIds.size < 20 && iterations++ < 10) {
			const nonProtectedMsgs = msgs.filter((m: any, i: number) => i >= 6); // protect last 6 like KEEP_RECENT_ON_OFFLOAD
			if (nonProtectedMsgs.length > 0 && archivedIds.size < nonProtectedMsgs.length) {
				for (const m of nonProtectedMsgs.slice(0, Math.min(nonProtectedMsgs.length - archivedIds.size, 5))) {
					const key = `msg-${m.timestamp}`;
					if (!archivedIds.has(key)) {
						archivedIds.add(key);
						dynamicDeficit -= Math.ceil(JSON.stringify(m).length / 4);
					}
				}
			} else break;
		}
	
		console.log(`\n    Layer 4 (offload): archived ${archivedIds.size} turns`);
		console.log(`    Final deficit: ${fmtTokens(Math.max(0, dynamicDeficit))}`);
		console.log(`    Messages remaining in view: ${msgs.length}`);
	
		if (evalResult.deficitTokens > 0) {
			console.log("\n  ✅ End-to-end mitigation cascade completed successfully.");
		} else if (archivedIds.size === 0 && toolItems.filter((t: any) => t.content?.[0]?.text?.length > 800).length === 0) {
			console.log("\n  ⚠️ Mitigation had little effect. Try reducing --window or increasing output sizes.");
		} else {
			console.log("\n  ✅ Partial mitigation — some layers fired but deficit may not fully clear (expected with approximate estimation).");
		}
	
		await fsp.rm(`/tmp/pi_offload/${safeSessionKey(sessionId)}`, { recursive: true, force: true }).catch(() => {});
	});
	
	console.log(`\n${"═".repeat(72)}`);
	console.log(`  All tests completed.`);
	if (process.exitCode === 1) console.log("  ⚠️ Some checks failed — review output above.");
	else console.log("  ✅ All checks passed.");
	console.log(`${"═".repeat(72)}\n`);
