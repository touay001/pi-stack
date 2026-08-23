/**
 * Deterministic test harness for the context-budget core (Phase 1).
 *
 * Drives the pure modules (no pi runtime, no LLM) through the scenarios that
 * matter: state machine thresholds + hysteresis, mitigation tier mapping,
 * estimation tiers, and each fallback layer's behavior.
 *
 * Run via: bash tools/context-budget-tests/run.sh
 */
import { detectProvider, TokenProvider, countTokens, ratioForModel } from "../../extensions/pi/context-budget/token-counter";
import { estimateTotalInput } from "../../extensions/pi/context-budget/token-estimator";
import {
	BudgetState,
	ContextBudgetManager,
} from "../../extensions/pi/context-budget/budget-manager";
import {
	CompressionTier,
	SourceCategory,
	compressOne,
	compressSources,
	pickCompressionTier,
} from "../../extensions/pi/context-budget/layer-compression";
import {
	pruneMemories,
	recordMemoryAccess,
	scoreMemory,
	withLedgerData,
	clearAccessLedger,
	type MemoryItem,
} from "../../extensions/pi/context-budget/layer-memory-prune";
import {
	truncateToolResults,
	type ToolResultItem,
} from "../../extensions/pi/context-budget/layer-tool-truncate";
import {
	BudgetEventKind,
	countByKind,
	getLayerActivationCounts,
	getLastTransition,
	recordFallbackActivation,
	clearHistory,
} from "../../extensions/pi/context-budget/observability";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail?: string): void {
	if (cond) {
		passed++;
	} else {
		failed++;
		failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
		console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

function section(title: string): void {
	console.log(`\n── ${title} ──`);
}

async function main(): Promise<void> {
// ═══════════════════════════════════════════════════════════════════════════
section("token-counter: provider routing & ratios");
// ═══════════════════════════════════════════════════════════════════════════

check("gpt-4o → openai", detectProvider("gpt-4o") === TokenProvider.OPENAI);
check("claude-sonnet-4 → anthropic", detectProvider("claude-sonnet-4-20250514") === TokenProvider.ANTHROPIC);
check("llama3.1:8b → ollama", detectProvider("llama3.1:8b") === TokenProvider.OLLAMA);
check("qwen3.5-35b-int4 → ollama", detectProvider("qwen3.5-35b-int4") === TokenProvider.OLLAMA);
check("unknown-model → null", detectProvider("totally-unknown-model") === null);
check("countTokens(1000 chars, gpt) ≈ 275", countTokens("x".repeat(1000), "gpt-4o") === 275);
check("local ratio > openai ratio", ratioForModel("llama3.1:8b") > ratioForModel("gpt-4o"));
check("empty text → 0", countTokens("", "gpt-4o") === 0);

// ═══════════════════════════════════════════════════════════════════════════
section("token-estimator: tiered progression, finite sums");
// ═══════════════════════════════════════════════════════════════════════════

{
	// Tiny sources: stays tier1, finite, conservative
	const r = await estimateTotalInput(
		[{ name: "small", content: "hello world" }],
		"gpt-4o",
		131072,
	);
	check("tiny → tier1", r.tierUsed === "tier1", `got ${r.tierUsed}`);
	check("tiny total finite", Number.isFinite(r.totalEstimatedTokens));
	check("tiny no validation needed", r.needsExactValidation === false);

	// One LARGE source (>5K tokens ≈ >18K chars for generic ratio) promotes
	const big = "z".repeat(60000);
	const r2 = await estimateTotalInput(
		[{ name: "big", content: big }],
		"gpt-4o",
		131072,
	);
	check("large source promotes past tier1", r2.tierUsed !== "tier1", `got ${r2.tierUsed}`);
	check("large total finite (no Infinity bug)", Number.isFinite(r2.totalEstimatedTokens));
	check("large total ≈ chars×ratio (±20%)", Math.abs(r2.totalEstimatedTokens - 60000 * 0.275) / (60000 * 0.275) < 0.2,
		`got ${r2.totalEstimatedTokens}, expected ~${Math.round(60000 * 0.275)}`);
	check("breakdown has source", r2.breakdown.get("big") !== undefined);

	// Near-boundary triggers tier3 validation pass
	const capacity = 10000;
	const nearFull = "q".repeat(Math.ceil((capacity * 0.8) / 0.275));
	const r3 = await estimateTotalInput(
		[{ name: "bulk", content: nearFull }],
		"gpt-4o",
		capacity,
	);
	check("near-boundary sets needsExactValidation", r3.needsExactValidation === true);
	check("near-boundary used tier3", r3.tierUsed === "tier3", `got ${r3.tierUsed}`);
}

// ═══════════════════════════════════════════════════════════════════════════
section("budget-manager: state machine + hysteresis (§4.5)");
// ═══════════════════════════════════════════════════════════════════════════

{
	// 16K window like qwen2.5-coder: usable = floor(16384 × 0.95) = 15564
	// NOTE: transitions run inside evaluatePreRequest (the pre-request
	// path), so drive the machine exactly the way index.ts does.
	const m = new ContextBudgetManager({ sessionId: "test", modelId: "qwen2.5-coder", contextWindow: 16384 });
	check("effectiveCapacity = 15564", m.effectiveCapacity === 15564, `got ${m.effectiveCapacity}`);

	const drive = async (tokens: number) => (await m.evaluatePreRequest({ tokens, contextWindow: 16384 }, [])).state;

	check("initial state NORMAL", m.getState() === BudgetState.NORMAL);
	check("51% → NORMAL", (await drive(8000)) === BudgetState.NORMAL);
	check("currentUtilization ≈ 0.51", Math.abs(m.currentUtilization() - 8000 / 15564) < 0.001);

	check("80.3% → WARNING", (await drive(12500)) === BudgetState.WARNING);
	check("75.2% stays WARNING (hysteresis)", (await drive(11700)) === BudgetState.WARNING);
	check("74.5% → NORMAL (recovered)", (await drive(11600)) === BudgetState.NORMAL);
	check("95.1% → CRITICAL (direct jump)", (await drive(14800)) === BudgetState.CRITICAL);
	check("90.6% stays CRITICAL (hysteresis)", (await drive(14100)) === BudgetState.CRITICAL);
	check("89.3% → WARNING (step down)", (await drive(13900)) === BudgetState.WARNING);
	check("back up → CRITICAL", (await drive(14800)) === BudgetState.CRITICAL);
}

// ── output reservation: the live-observed overflow gap ─────────────────────
{
	// 16K window with 4K maxTokens → usable INPUT budget is
	// floor((16384 − 4096) × 0.95) = 11673, not 15564. Without the reserve a
	// 13.3K input looked like 85.5% and was waved through — but the provider
	// needs 13.3K + 4K output ≤ 16K, which overflows.
	const m = new ContextBudgetManager({ sessionId: "reserve", contextWindow: 16384, outputReserveTokens: 4096 });
	check("reserve: capacity = floor(12288×0.95) = 11673", m.effectiveCapacity === 11673, `got ${m.effectiveCapacity}`);
	const ev = await m.evaluatePreRequest({ tokens: 13313, contextWindow: 16384 }, []);
	check("reserve: 13.3K input → CRITICAL (was 85.5% pre-fix)", ev.state === BudgetState.CRITICAL, `got ${ev.state}`);
	check("reserve: compaction recommended", ev.recommendCompaction === true);
	check("reserve: zero headroom reported", ev.headroomTokens === 0, `got ${ev.headroomTokens}`);
}

// ── mitigation tiers + compaction recommendation via evaluatePreRequest ──
{
	const m = new ContextBudgetManager({ sessionId: "test2", modelId: "qwen2.5-coder", contextWindow: 16384 });

	const ev1 = await m.evaluatePreRequest({ tokens: 8000, contextWindow: 16384 }, []);
	check("snapshot path is anchored", ev1.anchored === true);
	check("NORMAL → mitigation none", ev1.mitigation === "none", `got ${ev1.mitigation}`);
	check("no compaction rec at 51%", ev1.recommendCompaction === false);

	const ev2 = await m.evaluatePreRequest({ tokens: 13000, contextWindow: 16384 }, []);
	check("WARNING → mitigation layer1", ev2.mitigation === "layer1", `got ${ev2.mitigation}`);
	check("no compaction rec in WARNING", ev2.recommendCompaction === false);

	const ev3 = await m.evaluatePreRequest({ tokens: 14900, contextWindow: 16384 }, []);
	check("CRITICAL → mitigation layers1to3", ev3.mitigation === "layers1to3", `got ${ev3.mitigation}`);
	check("compaction recommended at ≥95%", ev3.recommendCompaction === true);
	check("headroom computed", ev3.headroomTokens === Math.max(0, 15564 - 14900), `got ${ev3.headroomTokens}`);

	// Fallback path: no snapshot → estimator over sources
	const m2 = new ContextBudgetManager({ sessionId: "test3", modelId: "gpt-4o", contextWindow: 10000 });
	const ev4 = await m2.evaluatePreRequest(undefined, [
		{ name: "history", content: "y".repeat(25000) }, // ~6875 tokens @0.275 → 72% of 9500 usable
	]);
	check("fallback path not anchored", ev4.anchored === false);
	check("fallback utilization from estimate", ev4.utilization > 0.5, `got ${ev4.utilization.toFixed(2)}`);
}

// ═══════════════════════════════════════════════════════════════════════════
section("layer-compression: tier ladder & per-category fidelity");
// ═══════════════════════════════════════════════════════════════════════════

check("pickTier 0.70 → T0", pickCompressionTier(0.7) === CompressionTier.TIER_0_FULL);
check("pickTier 0.85 → T1", pickCompressionTier(0.85) === CompressionTier.TIER_1_LIGHT);
check("pickTier 0.92 → T2", pickCompressionTier(0.92) === CompressionTier.TIER_2_MODERATE);
check("pickTier 0.97 → T3", pickCompressionTier(0.97) === CompressionTier.TIER_3_AGGRESSIVE);
check("pickTier 1.05 → T4", pickCompressionTier(1.05) === CompressionTier.TIER_4_MINIMAL);

{
	// User message: question intent survives verbatim at every tier
	const userMsg =
		"How do I configure MCP servers in Qwen Code? I need to understand the exact steps because I have tried twice and failed both times when editing the settings file manually.";
	for (const tier of [CompressionTier.TIER_2_MODERATE, CompressionTier.TIER_3_AGGRESSIVE, CompressionTier.TIER_4_MINIMAL]) {
		const out = compressOne(userMsg, SourceCategory.USER_MESSAGE, tier);
		check(`user intent kept at tier ${tier}`, out.startsWith("How do I configure MCP servers in Qwen Code?"), `got: ${out.slice(0, 60)}`);
		check(`user compressed at tier ${tier}`, out.length <= userMsg.length);
	}

	// Assistant response: code blocks survive verbatim
	const assistantMsg =
		"Here is how you do it. First open the file. Then edit it carefully. Make sure to save afterwards. Verify the result by running tests.\n```bash\nnpm run test\n```\nThat should confirm everything works properly.";
	const compAssistant = compressOne(assistantMsg, SourceCategory.ASSISTANT_RESPONSE, CompressionTier.TIER_2_MODERATE);
	check("assistant code block preserved verbatim", compAssistant.includes("```bash\nnpm run test\n```"), `got: ${compAssistant}`);
	check("assistant got shorter", compAssistant.length < assistantMsg.length, `${compAssistant.length} vs ${assistantMsg.length}`);

	// System prompt: directives survive aggressive tiers
	const sysPrompt =
		"You are a careful assistant.\nAlways verify file contents before editing.\nNever push without confirmation.\n\nFor example, consider a case where the user asks to delete a file. You would first check what the file contains, then ask, then proceed.";
	const compSys = compressOne(sysPrompt, SourceCategory.SYSTEM_PROMPT, CompressionTier.TIER_2_MODERATE);
	check("system directives kept at T2", compSys.includes("Always verify") || compSys.includes("Never push"), `got: ${compSys}`);

	// Tool output JSON array: capped with omission marker
	const bigArray = JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: i, name: `item-${i}` })));
	const compArray = compressOne(bigArray, SourceCategory.TOOL_OUTPUT, CompressionTier.TIER_2_MODERATE);
	check("JSON array truncated with marker", compArray.includes("items omitted"), `got: ${compArray.slice(0, 80)}`);
	check("JSON array still parses", (() => { try { JSON.parse(compArray); return true; } catch { return false; } })());

	// Multi-source orchestration
	const result = compressSources(
		[
			{ category: SourceCategory.USER_MESSAGE, originalText: userMsg },
			{ category: SourceCategory.ASSISTANT_RESPONSE, originalText: assistantMsg },
		],
		CompressionTier.TIER_2_MODERATE,
	);
	check("compressSources saves chars", result.charsSaved > 0, `saved ${result.charsSaved}`);
	check("compressSources counts match", result.totalOriginalChars === userMsg.length + assistantMsg.length);
}

// ═══════════════════════════════════════════════════════════════════════════
section("layer-memory-prune: priority scoring & protection");
// ═══════════════════════════════════════════════════════════════════════════

{
	clearAccessLedger();
	const now = Date.now();
	const items: MemoryItem[] = [
		{ id: "fresh", content: "x".repeat(2000), injectedAt: now - 60_000, accessCount: 5, lastAccessedAt: now - 30_000 },
		{ id: "stale", content: "y".repeat(2000), injectedAt: now - 3 * 3600_000, accessCount: 1, lastAccessedAt: now - 3 * 3600_000 },
		{ id: "protected-item", content: "z".repeat(2000), injectedAt: now - 24 * 3600_000, accessCount: 1, protected: true },
	];

	check("fresh scores above stale", scoreMemory(items[0], now) > scoreMemory(items[1], now),
		`${scoreMemory(items[0], now).toFixed(3)} vs ${scoreMemory(items[1], now).toFixed(3)}`);
	check("protected scores ≥ 1", scoreMemory(items[2], now) >= 1);

	// Aggressive threshold: stale goes, fresh + protected stay
	const r = pruneMemories(items, { priorityThreshold: 0.5, now });
	check("stale pruned", r.pruned.some((p) => p.id === "stale"), `pruned: ${r.pruned.map((p) => p.id).join(",") || "none"}`);
	check("fresh kept", r.kept.some((k) => k.id === "fresh"));
	check("protected NEVER pruned", r.kept.some((k) => k.id === "protected-item"));
	check("tokensFreed > 0", r.tokensFreed > 0);

	// tokensToFree=0 → nothing pruned
	const r0 = pruneMemories(items, { priorityThreshold: 0.99, tokensToFree: 0, now });
	check("tokensToFree=0 prunes nothing", r0.pruned.length === 0);

	// Access ledger boosts a previously-stale item
	recordMemoryAccess("stale", now);
	const boosted = withLedgerData(items);
	const staleBoosted = boosted.find((i) => i.id === "stale")!;
	check("ledger lifted lastAccessedAt", staleBoosted.lastAccessedAt === now);
	check("boosted score higher than before", scoreMemory(staleBoosted, now) > scoreMemory(items[1], now));
}

// ═══════════════════════════════════════════════════════════════════════════
section("layer-tool-truncate: largest-first, protection, pointer stubs");
// ═══════════════════════════════════════════════════════════════════════════

{
	const items: ToolResultItem[] = [
		{ id: "t1", toolName: "read", content: "A".repeat(20000), sourceRef: "/src/big.ts" },
		{ id: "t2", toolName: "grep", content: "B".repeat(4000) },
		{ id: "t3", toolName: "read", content: "C".repeat(30000), protected: true }, // current turn's result
	];

	const r = truncateToolResults(items, { tokensToFree: 3000, modelId: "gpt-4o", minVictimTokens: 300 });
	check("biggest unprotected victim truncated", r.truncatedIds.includes("t1"), `truncated: ${r.truncatedIds.join(",")}`);
	check("protected NOT truncated", !r.truncatedIds.includes("t3"));
	check("tokensFreed meets target", r.tokensFreed >= 3000, `freed ${r.tokensFreed}`);

	const t1 = r.results.find((x) => x.id === "t1")!;
	check("stub has head", t1.finalContent.startsWith("AAAA"));
	check("stub has tail", t1.finalContent.endsWith("AAAA"));
	check("stub carries re-fetch pointer", t1.finalContent.includes("/src/big.ts"));
	check("stub notes omission", t1.finalContent.includes("omitted by context budget"));
	check("stub much smaller than original", t1.finalContent.length < items[0].content.length / 3);

	// Nothing worth truncating → no-op
	const r2 = truncateToolResults([{ id: "tiny", toolName: "ls", content: "ok" }], { tokensToFree: 1000, modelId: "gpt-4o" });
	check("tiny results untouched", r2.truncatedIds.length === 0);
}

// ═══════════════════════════════════════════════════════════════════════════
section("observability: ring buffer & summaries");
// ═══════════════════════════════════════════════════════════════════════════

{
	clearHistory();
	recordFallbackActivation({ sessionId: "s", layerNumber: 1, layerName: "compression-mode", reason: "test", tokensSaved: 500 });
	recordFallbackActivation({ sessionId: "s", layerNumber: 3, layerName: "tool-output-truncation", reason: "test", tokensSaved: 3000 });
	recordFallbackActivation({ sessionId: "s", layerNumber: 1, layerName: "compression-mode", reason: "test2" });

	const counts = getLayerActivationCounts();
	check("L1 counted ×2", counts.get(1) === 2, `got ${counts.get(1)}`);
	check("L3 counted ×1", counts.get(3) === 1);
	check("countByKind matches", countByKind(BudgetEventKind.FALLBACK_ACTIVATED) === 3);

	// Fill past the ring-buffer cap; mute the activation warnings while doing it.
	const warn = console.warn;
	console.warn = () => undefined;
	try {
		for (let i = 0; i < 250; i++) {
			recordFallbackActivation({ sessionId: "s", layerNumber: 2, layerName: "memory-pruning", reason: `fill-${i}` });
		}
	} finally {
		console.warn = warn;
	}
	check("ring buffer capped ≤ 200", countByKind(BudgetEventKind.FALLBACK_ACTIVATED) <= 200);
	check("getLastTransition undefined-safe", getLastTransition() === undefined);
}

// ═══════════════════════════════════════════════════════════════════════════

console.log(`\n${"═".repeat(60)}`);
console.log(`RESULT: ${passed} passed, ${failed} failed`);
if (failed > 0) {
	console.error("\nFailures:");
	for (const f of failures) console.error(`  ✗ ${f}`);
	process.exitCode = 1;
	return;
}
console.log("ALL CHECKS PASSED ✓");
}

main().catch((err) => {
	console.error("Harness crashed:", err);
	process.exitCode = 2;
});
