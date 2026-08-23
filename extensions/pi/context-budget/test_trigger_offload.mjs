/**
 * Standalone simulation of ContextBudgetManager state transitions and layer firing.
 * Run: node test_trigger_offload.mjs
 */

console.log("=== Context Budget Offload Trigger Test ===\n");
console.log("This simulates how token usage maps to state transitions and layer firing.\n");

const effectiveCap = Math.floor(131_072 * 0.95); // safety margin applied by manager
const WARNING_UP = 0.75;
const CRITICAL_UP = 0.90;
const RECOVERY_LOW_LINE = 0.65;
const RECOVERY_UTILIZATION_INDEX = 0.45; // from index.ts CONFIG

console.log(`Context window:      131,072 tokens (128K)`);
console.log(`Effective capacity:  ${effectiveCap.toLocaleString()} tokens (${(95)}% of window after safety margin)\n`);

const tests = [
	{ name: "NORMAL — well under budget",    usedTokens: 40_000 },        // ~32% util
	{ name: "WARNING threshold (75%)",       usedTokens: 93_000 },         // ~75% util  
	{ name: "CRITICAL threshold (90%)",      usedTokens: 112_000 },        // ~90% util
	{ name: "Over capacity — offload zone",  usedTokens: 130_000 },        // >104% effective cap → triggers L4 kernel offload
];

for (const t of tests) {
	const utilization = t.usedTokens / effectiveCap;
	
	// State transition logic (from budget-manager.ts nextState())
	let state = "normal";
	if (utilization >= CRITICAL_UP) state = "critical";
	else if (utilization >= WARNING_UP && true /* prev === NORMAL */) state = "warning";

	const mitigation = state === "critical" ? "layers1to3" : 
	                   state === "warning" ? "layer1" : "none";

	const recoveryTarget = Math.floor(RECOVERY_UTILIZATION_INDEX * effectiveCap);
	const deficit = Math.max(0, t.usedTokens - recoveryTarget);

	console.log(`\n${"-".repeat(68)}`);
	console.log(`${t.name} (${t.usedTokens.toLocaleString()} tokens used)`);
	console.log(`  Utilization:   ${(utilization * 100).toFixed(1)}% of effective capacity`);
	console.log(`  State:         ${state.toUpperCase()}`);
	console.log(`  Mitigation:    ${mitigation}`);

	if (state === "critical") {
		const offloadTurns = Math.floor(t.usedTokens / 6_000); // ~6K per turn batch in L4
		const savedTokens = offloadTurns * 6_000;
		console.log(`  -> L1 Compression: TIER_2_MODERATE(50%) on all source categories`);
		console.log(`  -> L3 Memory Prune: Remove low-priority sources below threshold (0.35)`);
		console.log(`  -> L4 Kernel Offload: archive ${offloadTurns} turns, save ~${savedTokens.toLocaleString()} tokens`);
		console.log(`  -> Log entry: "[context-budget] GARBAGE_CAN_CRITICAL -- kernel offload archived..."`);
	} else if (state === "warning") {
		const ratio = utilization;
		let tier = ratio >= 0.88 ? "TIER_2_MODERATE(50%)" : "TIER_1_LIGHT(25%)";
		console.log(`  -> L1 Compression: ${tier} on all source categories`);
		console.log(`     - System prompts: directive extraction, drop examples at TIER_1+`);
		console.log(`     - Tool outputs: array caps (20->5 items), nested depth truncation`);
		console.log(`     - Code blocks in assistant responses: always preserved verbatim`);
	}

	if (deficit > 0) {
		console.log(`\n  [index.ts DEFICIT PATH -- fires REGARDLESS of state]`);
		console.log(`    Recovery target: ${recoveryTarget.toLocaleString()} tokens`);
		console.log(`    Deficit:         +${deficit.toLocaleString()} tokens over recovery line`);
		if (state !== "critical") {
			console.log(`    -> Layers 1->2->4 fire on prompt-view clone to clear deficit`);
			const layerSequence = [];
			if (t.usedTokens > effectiveCap * 0.75) layerSequence.push("L1 tool truncation");
			if (deficit > 8_000) layerSequence.push("L2 memory prune", "L4 kernel offload waves");
			console.log(`    -> Sequence: ${layerSequence.join(" -> ")}`);
		} else {
			console.log(`    -> Already in CRITICAL -- full cascade running above`);
		}
	} else {
		console.log(`  [index.ts path]: No deficit (${deficit.toLocaleString()} tokens) -- no layers fire`);
	}
}

console.log("\n" + "=".repeat(68));
console.log("SUMMARY: How to trigger offloading in your Pi agent");
console.log("-".repeat(68));
console.log(`1. Send a single request that produces >${Math.floor(effectiveCap * 0.75).toLocaleString()} tokens`);
console.log(`   -> WARNING state, Layer 1 compression fires automatically`);
console.log();
console.log(`2. Accumulate conversation history to ${Math.floor(effectiveCap * 0.90).toLocaleString()}+ tokens`);
console.log(`   -> CRITICAL state, Layers 1-3 + kernel offload fire`);
console.log();
console.log(`3. For fastest test: inject a massive tool output (e.g., git diff of entire repo)`);
console.log(`   This pushes usage past recovery line immediately, triggering deficit path.`);

// Now show the exact numbers for each layer threshold
console.log("\n" + "=".repeat(68));
console.log("THRESHOLD REFERENCE");
console.log("-".repeat(68));
const thresholds = [
	{ label: "Recovery line (index.ts deficit trigger)", pct: RECOVERY_UTILIZATION_INDEX, tokens: Math.floor(RECOVERY_UTILIZATION_INDEX * effectiveCap) },
	{ label: "WARNING state boundary",                  pct: WARNING_UP,               tokens: Math.floor(WARNING_UP * effectiveCap) },
	{ label: "CRITICAL state boundary",                 pct: CRITICAL_UP,              tokens: Math.floor(CRITICAL_UP * effectiveCap) },
];

for (const th of thresholds) {
	console.log(`  ${th.label.padEnd(45)} (${(th.pct*100).toFixed(0)}%) = ~${th.tokens.toLocaleString()} tokens`);
}
console.log();
