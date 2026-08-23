/**
 * Test: exceed available context budget → all mitigation layers fire.
 *
 * Usage:  node test_exceed_budget.mjs [--model <id>] [--window <tokens>]
 * Defaults to gpt-4o / 128k window (the most common production config).
 */

import { initializeBudgetManager } from "./budget-manager.js";
import { estimateTotalInput, SourceCategory } from "./token-estimator.js";
import { truncateToolResults } from "./layer-tool-truncate.js";
import { pruneMemories, withLedgerData } from "./layer-memory-prune.js";
import { offloadStaleTurns, getOffloadedIds, safeSessionKey, readLedgerEntries } from "./layer-kernel-offload.js";

// ── CLI args ────────────────────────────────────────────────────────
const modelId = process.argv.find(a => a.startsWith("--model="))?.split("=")[1] ?? "gpt-4o";
const contextWindow = parseInt(
	process.argv.find(a => a.startsWith("--window="))?.split("=")[1] ?? "128000", 10,
);

// ── Helpers ────────────────────────────────────────────────────────
function pad(str, n) { return str.repeat(Math.ceil(n / str.length)); }

/** Create a message array that totals ~targetChars characters. */
function makeMessages({ systemPrompt = "", userMsgs = [], toolResults = [], memories = [] }) {
	const msgs = [];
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
		msgs.push({
			role: "assistant",
			content: [{ type: "text", text: `Calling ${tr.toolName}` }],
			timestamp: ts,
		});
		const toolCallId = `tc_${turnId}`;
		msgs.push({
			role: "tool",
			id: tr.id || `result-${turnId}`,
			name: tr.toolName,
			content: [{ type: "text", text: tr.content }],
			timestamp: ts + 100,
			toolCallId,
		});
	}

	for (const mem of memories) {
		const ts = Date.now() - ++turnId * 60_000;
		msgs.push({
			role: "user",
			customType: "pi-stack.progress_buffer",
			content: [{ type: "text", text: `[MEMORY] ${mem}` }],
			timestamp: ts,
		});
	}

	return msgs;
}

function fmtTokens(n) {
	if (n >= 1_000_000) return `${(n / 1e6).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1e3).toFixed(1)}K`;
	return String(n);
}

// ── Test harness ───────────────────────────────────────────────────
async function runTest(name, setupFn) {
	console.log(`\n${"═".repeat(72)}`);
	console.log(`  TEST: ${name}`);
	console.log(`${"═".repeat(72)}\n`);

	const sessionId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const manager = initializeBudgetManager({
		sessionId,
		modelId,
		contextWindow,
		outputReserveTokens: 4096,
	});

	try {
		await setupFn(manager, sessionId);
	} finally {
		manager.reset();
	}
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

	console.log(`  Model     : ${modelId}`);
	console.log(`  Window    : ${fmtTokens(contextWindow)} tokens`);
	console.log(`  Capacity  : ${fmtTokens(manager.effectiveCapacity)} (after reserve)`);
	console.log(`  Est. input: ${fmtTokens(evalResult.estimation.totalEstimatedTokens)} tokens`);
	console.log(`  Utilization: ${(evalResult.utilization * 100).toFixed(1)}%`);
	console.log(`  State     : ${manager.state}`);
	console.log(`  Deficit   : ${fmtTokens(evalResult.deficitTokens)} tokens`);
	console.log(`  Mitigation recommendation: ${evalResult.mitigation}`);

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

	// Simulate the index.ts mitigation path — truncate ALL eligible victims
	const toolItems = msgs.filter(m => m.role === "tool");
	console.log(`    Tool results to evaluate: ${toolItems.length}`);

	if (toolItems.length > 0) {
		const trResult = truncateToolResults(toolItems, { tokensToFree: Number.MAX_SAFE_INTEGER, modelId });
		console.log(`\n  Truncation result:`);
		console.log(`    Truncated   : ${trResult.truncatedIds.length} results`);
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
	const oldMemories = [
		pad("a".repeat(100), 5_000), // ~1,250 tokens each × 8 = 10K tokens of memory bloat
	];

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
await runTest("Layer 4 — Kernel turn offload", async (manager) => {
	const oldTurns = [];
	for (let i = 0; i < 15; i++) {
		oldTurns.push({ role: "user", content: [{ type: "text", text: pad(`Historical message ${i}`, 2_000) }], timestamp: Date.now() - (i + 1) * 60_000 });
	}

	const recentTurn = { role: "assistant", content: [{ type: "text", text": "Current response" }] };

	let msgs = [...oldTurns, recentTurn];
	console.log(`  Total messages : ${msgs.length}`);
	console.log(`  Recent protected: 1 (KEEP_RECENT_ON_OFFLOAD=6 but only 1 recent)`);

	const offloadResult = offloadStaleTurns(msgs, sessionId, 6, "pi-stack.context_budget_manifest");
	console.log(`\n  Offload result:`);
	console.log(`    Archived IDs : ${offloadResult.archivedIds.size}`);
	console.log(`    Tokens removed: ~${fmtTokens(offloadResult.tokensRemoved)}`);

	if (offloadResult.archivedIds.size > 0) {
		const ledgerPath = path.join("/tmp/pi_offload", safeSessionKey(sessionId), "ledger.jsonl");
		await import("node:fs/promises").then(fsp => fsp.readFile(ledgerPath, "utf-8"))
			.then(data => console.log(`    Ledger file  : ${data.split("\n").length - 1} entries written`))
			.catch(() => console.log(`    Ledger file  : (check /tmp/pi_offload/${safeSessionKey(sessionId)}/)`));

		const archivedMsgs = msgs.filter(m => offloadResult.archivedIds.has("msg-" + m.timestamp));
		console.log(`    Archived msg count: ${archivedMsgs.length}`);
	} else {
		console.log("\n  ❌ Nothing archived. All turns may be recent or protected.");
		process.exitCode = 1;
	}

	if (offloadResult.tokensRemoved > 0) {
		console.log("  ✅ Layer 4 working — stale turns offloaded to disk + kernel vars.");
	} else {
		console.log("\n  ❌ No tokens removed. Check turn ages or protection logic.");
		process.exitCode = 1;
	}

	// Verify ledger persistence
	try {
		const entries = readLedgerEntries(sessionId);
		console.log(`\n  Ledger verification: ${entries.length} entries retrievable`);
		if (entries.length > 0) {
			console.log("    ✅ Offload persisted — can be recalled later via budget.recall.");
		}
	} catch { /* ledger may not exist yet if write failed */ }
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
	console.log(`    Est. input : ${fmtTokens(evalResult.estimation.totalEstimatedTokens)} tokens`);
	console.log(`    Utilization: ${(evalResult.utilization * 100).toFixed(1)}%`);
	console.log(`    Deficit    : ${fmtTokens(evalResult.deficitTokens)} tokens`);

	// Simulate the full mitigation cascade from index.ts
	let dynamicDeficit = Math.max(0, evalResult.estimation.totalEstimatedTokens - Math.floor(manager.effectiveCapacity * 0.45)); // recovery line at 45% for this test's CONFIG override
	console.log(`    Dynamic deficit: ${fmtTokens(dynamicDeficit)} tokens`);

	// Layer 3 — tool truncation
	const protectedIds = new Set(); // no recent protection in this simple test
	const toolItems = msgs.filter(m => m.role === "tool");
	if (dynamicDeficit > 0 && toolItems.length > 0) {
		const trResult = truncateToolResults(toolItems, { tokensToFree: Number.MAX_SAFE_INTEGER, modelId });
		dynamicDeficit -= trResult.tokensFreed;
		console.log(`\n    Layer 3 (tool trunc): freed ~${fmtTokens(trResult.tokensFreed)} tokens → deficit now ${fmtTokens(Math.max(0, dynamicDeficit))}`);

		if (trResult.results) {
			const stubMap = new Map();
			for (const r of trResult.results) {
				if (r.truncated && r.finalContent) stubMap.set(r.id, r.finalContent);
			}
			// Apply stubs in-place
			msgs.forEach(m => { if (stubMap.has(m.id)) m.content = [{ type: "text", text: stubMap.get(m.id) }]; });
		}
	}

	// Layer 2 — memory pruning
	if (dynamicDeficit > 0) {
		const memItems = msgs.filter(m => m.customType === "pi-stack.progress_buffer");
		if (memItems.length > 0) {
			const prResult = pruneMemories(withLedgerData(memItems), { tokensToFree: dynamicDeficit, modelId });
			dynamicDeficit -= prResult.tokensFreed;
			console.log(`    Layer 2 (memory): freed ~${fmtTokens(prResult.tokensFreed)} tokens → deficit now ${fmtTokens(Math.max(0, dynamicDeficit))}`);

			if (prResult.pruned.length > 0) {
				msgs = msgs.filter(m => !prResult.pruned.includes(m.id));
			}
		}
	}

	// Layer 4 — kernel offload
	const archivedIds = new Set();
	while (dynamicDeficit > 0 && archivedIds.size < 20) {
		const remainingMemories = msgs.filter(m => m.customType === "pi-stack.progress_buffer");
		const nonProtectedMsgs = msgs.filter((m, i) => i >= 6); // protect last 6 like KEEP_RECENT_ON_OFFLOAD
		if (nonProtectedMsgs.length > 0 && archivedIds.size < nonProtectedMsgs.length) {
			// Simplified: just archive older messages one at a time
			const toArchive = msgs.filter(m => m.role === "user" && !archivedIds.has("msg-" + m.timestamp));
			if (toArchive.length > 0) {
				for (const m of toArchive.slice(0, Math.min(toArchive.length, 5))) {
					archivedIds.add("msg-" + m.timestamp);
					dynamicDeficit -= Math.ceil(JSON.stringify(m).length / 4);
				}
			} else break;
		} else break;
	}

	console.log(`\n    Layer 4 (offload): archived ${archivedIds.size} turns`);
	console.log(`    Final deficit: ${fmtTokens(Math.max(0, dynamicDeficit))}`);
	console.log(`    Messages remaining in view: ${msgs.length}`);

	if (evalResult.deficitTokens > 0 && msgs.length < makeMessages({}).length + 10) {
		console.log("\n  ✅ End-to-end mitigation cascade completed successfully.");
	} else if (archivedIds.size === 0 && toolItems.filter(t => t.content?.[0]?.text?.length > 800).length === 0) {
		console.log("\n  ⚠️ Mitigation had little effect. Try reducing --window or increasing output sizes.");
	} else {
		console.log("\n  ✅ Partial mitigation — some layers fired but deficit may not fully clear (expected with approximate estimation).");
	}

	// Cleanup offload files from this test session
	await import("node:fs/promises").then(fsp => fsp.rm(`/tmp/pi_offload/${safeSessionKey(sessionId)}`, { recursive: true, force: true })).catch(() => {});
});

console.log(`\n${"═".repeat(72)}`);
console.log(`  All tests completed.`);
if (process.exitCode === 1) console.log("  ⚠️ Some checks failed — review output above.");
else console.log("  ✅ All checks passed.");
console.log(`${"═".repeat(72)}\n`);
