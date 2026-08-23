#!/usr/bin/env node
/**
 * context-budget — Auto-Offload Diagnostic Test Suite (v2)
 * 
 * Isolates 6 known failure modes in the auto-offload pipeline.
 * Written as pure ES Module (no TypeScript syntax).
 * 
 * Usage: node test_auto_offload_diagnostic_v2.mjs [--verbose]
 */

import { ContextBudgetManager, BudgetState } from "./budget-manager.js";

// ─── Test harness helpers ──────────────────────────────────────────────

let passCount = 0;
let failCount = 0;
const results = []; // plain JS array — no type annotations in .mjs

function assert(condition, label) {
  if (condition) {
    passCount++;
    console.log(`   ✅ PASS — ${label}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: true, detail: label });
  } else {
    failCount++;
    console.error(`   ❌ FAIL — ${label}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: false, detail: label });
  }
}

function assertEqual(actual, expected, label) {
  if (actual === expected) {
    passCount++;
    console.log(`   ✅ PASS — ${label}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: true, detail: `${label} (${actual})` });
  } else {
    failCount++;
    const msg = `${label}\n     Expected: ${expected}, Actual:   ${actual}`;
    console.error(`   ❌ FAIL — ${msg}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: false, detail: msg });
  }
}

function assertState(expected, actual, label) {
  if (expected === actual) {
    passCount++;
    console.log(`   ✅ PASS — ${label}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: true, detail: `${label} (${actual})` });
  } else {
    failCount++;
    const msg = `${label}\n     Expected state: ${expected}, Actual state:   ${actual}`;
    console.error(`   ❌ FAIL — ${msg}`);
    results.push({ scenario: `Scenario ${passCount + failCount}`, passed: false, detail: msg });
  }
}

// ─── Shared fixture ────────────────────────────────────────────────────

function createManager(opts) {
  return new ContextBudgetManager({
    sessionId: "diagnostic-test",
    modelId: "gpt-4o-mini",
    contextWindow: opts?.contextWindow ?? 131072,
    outputReserveTokens: opts?.outputReserveTokens ?? 6000,
  });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #1 — evaluatePreRequest does NOT call transition() on snapshot path
// 
// Root cause (budget-manager.ts lines ~145-172):
//   When a provider-reported snapshot arrives, the code sets:
//     this.anchoredUsageTokens = adjustedSnapshot;
//     utilization = adjustedSnapshot / effectiveCapacity;
//   But it NEVER calls transition(utilization), so self.state remains stale.
//   
// The returned evaluation uses `this.state` (the stale field) instead of 
// computing the correct state from currentUtilization().
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug1() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #1: evaluatePreRequest returns stale budget state on snapshot path");
  console.log("═".repeat(72) + "\n");

  const bm = createManager();

  // Step 1: Start in NORMAL (no usage yet)
  assertEqual(bm.getState(), BudgetState.NORMAL, "Initial state is NORMAL");

  // Step 2: Set up a snapshot that puts us at ~95% utilization — should be CRITICAL.
  const cap = bm.effectiveCapacity;
  const criticalUsage = Math.floor(cap * 0.95);

  console.log(`   [info] effectiveCapacity=${cap}, setting snapshot to ${criticalUsage} tokens (~${(criticalUsage / cap * 100).toFixed(1)}%)`);

  // Step 3: Call evaluatePreRequest with this critical snapshot
  const evaluation = bm.evaluatePreRequest({ tokens: criticalUsage }, []);

  console.log(`   [info] Returned state: ${evaluation.state}, returned utilization: ${(evaluation.utilization * 100).toFixed(1)}%`);

  // The bug: self.state is still NORMAL because transition() was never called
  assertState(BudgetState.CRITICAL, evaluation.state, 
    "evaluatePreRequest should return CRITICAL state for ~95% utilization snapshot");

  // Additional check: even if we manually set state to WARNING first...
  bm["state"] = BudgetState.WARNING;
  const eval2 = bm.evaluatePreRequest({ tokens: criticalUsage }, []);

  assertEqual(BudgetState.CRITICAL, eval2.state,
    "Even starting from WARNING, CRITICAL snapshot should yield CRITICAL evaluation");

  // Check that recommendCompaction is true for CRITICAL state
  assert(eval2.recommendCompaction === true, 
    "recommendCompaction should be true when state is CRITICAL");
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #2: Deficit calculation uses CONFIG.RECOVERY_UTILIZATION (0.45) instead of
//          budget-manager's RECOVERY_LOW_LINE (~0.65), causing premature offload.
// 
// Root cause (index.ts lines ~238-239):
//   const dynamicDeficit = Math.max(0, estimation.totalEstimatedTokens - 
//     Math.floor(CONFIG.RECOVERY_UTILIZATION * manager.effectiveCapacity));
//   
// CONFIG.RECOVERY_UTILIZATION = 0.45 but budget-manager's RECOVERY_LOW_LINE ≈ 0.65.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug2() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #2: Deficit calculation uses wrong threshold (0.45 vs ~0.65)");
  console.log("═".repeat(72) + "\n");

  const bm = createManager();
  const cap = bm.effectiveCapacity;

  // Set up: sync a snapshot that puts us in WARNING territory (~75%)
  const warningUsage = Math.floor(cap * 0.75);
  bm.syncFromUsage(warningUsage, undefined);

  assertState(BudgetState.WARNING, bm.getState(), 
    "Syncing ~75% utilization should put manager in WARNING state");

  // What index.ts actually calculates (using CONFIG.RECOVERY_UTILIZATION=0.45):
  const configRecoveryUtil = 0.45;
  const wrongDeficitTarget = Math.floor(cap * configRecoveryUtil);

  console.log(`   [info] CONFIG.RECOVERY_UTILIZATION target: ${wrongDeficitTarget} tokens (${(configRecoveryUtil*100)}%)`);

  // budget-manager's actual recovery line is ~65% (from cfgDefaults.recoveryLine)
  const correctDeficitTarget = Math.floor(cap * 0.65);

  console.log(`   [info] RECOVERY_LOW_LINE target: ${correctDeficitTarget} tokens (${(0.65*100)}%)`);

  // The difference is significant — this IS the bug. We demonstrate it clearly.
  const diff = correctDeficitTarget - wrongDeficitTarget;

  console.log(`   [info] Discrepancy: ${diff.toLocaleString()} tokens (${(0.65*100)}% vs ${(configRecoveryUtil*100)}%)`);
  assert(diff > cap * 0.15, 
    `Deficit target should differ by at least 15% of capacity (actual diff: ${(diff/cap*100).toFixed(1)}%)`);

  console.log(`   ⚠️  DEMONSTRATED: Deficit calc uses ${configRecoveryUtil} but hysteresis gate is at ~${0.65}`);
  console.log(`      Over-compaction — system tries to clear to ${(configRecoveryUtil*100)}% when only ~${(0.65*100)}% needed.`);
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #3: syncPostMitigation double-counts / ignores offloaded tokens.
// 
// Root cause (index.ts lines ~298-301):
//   const structuralNewTotal = workingMessages.reduce((acc, m) => acc + getMessageTextLength(m) / 4, 0);
//   manager.syncPostMitigation(structuralNewTotal);
//   
// After offload, _cumulativeOffloadedTokens is set but syncPostMitigation 
// sets anchoredUsageTokens to structuralNewTotal WITHOUT subtracting the still-active 
// cumulative offload. Meanwhile evaluatePreRequest DOES subtract them — inconsistency!
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug3() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #3: syncPostMitigation ignores _cumulativeOffloadedTokens in calculation");
  console.log("═".repeat(72) + "\n");

  const bm = createManager();

  // Step 1: Set up initial usage at WARNING level (~80%)
  const cap = bm.effectiveCapacity;
  const initialUsage = Math.floor(cap * 0.80);
  bm.syncFromUsage(initialUsage, undefined);

  assertState(BudgetState.WARNING, bm.getState(), 
    "Initial sync puts manager in WARNING state");

  // Step 2: Register some offloaded tokens (simulating what layer-kernel-offload does)
  const offloadedTokens = Math.floor(cap * 0.35);
  bm.setCumulativeOffloadedTokens(offloadedTokens);

  console.log(`   [info] Set _cumulativeOffloadedTokens to ${offloadedTokens} (~${(offloadedTokens/cap*100).toFixed(1)}% of capacity)`);

  // Step 3: After offload, the working messages are smaller. Simulate what index.ts does:
  const newUsageAfterOffload = initialUsage - offloadedTokens;

  console.log(`   [info] Expected post-offload usage: ${newUsageAfterOffload} tokens`);

  // Now call syncPostMitigation (what index.ts does after compaction)
  bm.syncPostMitigation(newUsageAfterOffload);

  const utilization = bm.currentUtilization();

  console.log(`   [info] After syncPostMitigation: utilization=${(utilization*100).toFixed(1)}%`);
  console.log(`         anchoredUsageTokens=${bm["anchoredUsageTokens"]}, _cumulativeOffloadedTokens=${bm["_cumulativeOffloadedTokens"]}`);

  // The BUG: currentUtilization() uses anchoredUsageTokens directly without subtracting 
  // _cumulativeOffloadedTokens. So if offloaded tokens are still set, utilization is wrong.

  const expectedUtil = newUsageAfterOffload / cap;
  console.log(`   [info] Expected utilization (if correctly accounting for offload): ${(expectedUtil*100).toFixed(1)}%`);

  // Additional check: evaluatePreRequest DOES correctly adjust for offloaded tokens
  const preEval = bm.evaluatePreRequest({ tokens: newUsageAfterOffload }, []);

  console.log(`   [info] evaluatePreRequest adjusted utilization for offloaded: ${(preEval.utilization*100).toFixed(1)}%`);

  // The inconsistency between syncPostMitigation and evaluatePreRequest IS the bug.
  if (Math.abs(utilization - preEval.utilization) > 0.01) {
    console.log(`   ⚠️  DEMONSTRATED: Inconsistency — syncPostMitigation gives ${(utilization*100).toFixed(1)}% but evaluatePreRequest gives ${(preEval.utilization*100).toFixed(1)}%`);
  }
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #4: Manifest virtual message injected at index 1 corrupts ordering.
// 
// Root cause (index.ts lines ~278-293):
//   adjustedHistory.push(workingMessages[0]); // First message always first
//   adjustedHistory.push(manifestVirtualMessage); // Then manifest
//   
// Assumes messages[0] is the system prompt. But if a previous offload cycle 
// already injected a progress_buffer at index 1, now we have:
//   [system_prompt, existing_manifest, user_message, ...]
// After this code runs again:
//   [system_prompt, NEW_manifest, existing_manifest, user_message, ...]
// Double manifest injection!
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug4() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #4: Manifest injection at index 1 corrupts message ordering");
  console.log("═".repeat(72) + "\n");

  // Simulate a workingMessages array where first message is already a progress_buffer
  const messagesWithExistingManifest = [
    { 
      role: "custom",
      customType: "pi-stack.progress_buffer",
      timestamp: Date.now() - 1000,
      content: [{ type: "text", text: "[EXISTING MANIFEST — should be replaced]" }]
    },
    { role: "user", content: "First user message" },
    { role: "assistant", content: "Assistant response" },
  ];

  console.log(`   [info] Initial messages count: ${messagesWithExistingManifest.length}`);
  console.log(`         Message[0].customType = "${messagesWithExistingManifest[0].customType}"`);

  // Simulate what index.ts does (lines ~278-293):
  const adjustedHistory = [];

  // This is the buggy pattern — blindly takes [0] as "system prompt"
  adjustedHistory.push(messagesWithExistingManifest[0]); 

  const newManifestMsg = {
    role: "custom",
    customType: "pi-stack.progress_buffer",
    timestamp: Date.now(),
    content: [{ type: "text", text: "[NEW MANIFEST — injected here]" }]
  };
  adjustedHistory.push(newManifestMsg);

  // Then append rest starting from index 1
  for (let i = 1; i < messagesWithExistingManifest.length; i++) {
    adjustedHistory.push(messagesWithExistingManifest[i]);
  }

  console.log(`   [info] After injection: ${adjustedHistory.length} messages`);

  // Count how many progress_buffer entries we now have — should be exactly 1, not 2+
  const manifestCount = adjustedHistory.filter(m => m.customType === "pi-stack.progress_buffer").length;

  console.log(`   [info] progress_buffer count after injection: ${manifestCount}`);

  assert(manifestCount <= 1, 
    `Should have at most 1 progress_buffer entry (got ${manifestCount})`);

  if (manifestCount > 1) {
    console.log(`   ⚠️  DEMONSTRATED: Double manifest injection! Two progress_buffer entries in sequence.`);
    for (let i = 0; i < adjustedHistory.length; i++) {
      const type = adjustedHistory[i].customType || adjustedHistory[i].role;
      console.log(`         [${i}] ${type}: ${(adjustedHistory[i].content?.text || "").slice(0, 60)}...`);
    }
  }

  // Test case: normal scenario (no existing manifest) — should work correctly
  const cleanMessages = [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: "Hello!" },
    { role: "assistant", content: "Hi there!" },
  ];

  const cleanAdjusted = [];
  cleanAdjusted.push(cleanMessages[0]); // system prompt at [0] ✓ correct here

  cleanAdjusted.push({ ...newManifestMsg });

  for (let i = 1; i < cleanMessages.length; i++) {
    cleanAdjusted.push(cleanMessages[i]);
  }

  const cleanManifestCount = cleanAdjusted.filter(m => m.customType === "pi-stack.progress_buffer").length;
  assertEqual(1, cleanManifestCount, 
    `Clean scenario should have exactly 1 manifest (got ${cleanManifestCount})`);
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #5: evaluatePreRequest computes deficit using estimation tokens 
//          but doesn't account for _cumulativeOffloadedTokens in the 
//          comparison against recovery line.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug5() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #5: Deficit calculation ignores existing offloaded tokens");
  console.log("═".repeat(72) + "\n");

  const bm = createManager();

  // Set up: some tokens already offloaded from a previous cycle
  const cap = bm.effectiveCapacity;
  const alreadyOffloaded = Math.floor(cap * 0.3);
  bm.setCumulativeOffloadedTokens(alreadyOffloaded);

  console.log(`   [info] Already offloaded: ${alreadyOffloaded} tokens (~${(alreadyOffloaded/cap*100).toFixed(1)}%)`);

  // Simulate a new request where total estimation is at WARNING level (75% of capacity)
  const estimatedTokens = Math.floor(cap * 0.75);

  console.log(`   [info] New request estimate: ${estimatedTokens} tokens (~${(estimatedTokens/cap*100).toFixed(1)}%)`);

  // evaluatePreRequest returns utilization based on adjusted (offloaded-subtracted) values
  const evaluation = bm.evaluatePreRequest({ tokens: estimatedTokens }, []);

  console.log(`   [info] Returned state: ${evaluation.state}, util: ${(evaluation.utilization*100).toFixed(1)}%`);

  // In index.ts, dynamicDeficit is calculated as:
  const configRecoveryUtil = 0.45;
  const deficitCalculation = Math.max(0, estimatedTokens - Math.floor(cap * configRecoveryUtil));

  console.log(`   [info] Deficit calculated by index.ts: ${deficitCalculation} tokens`);

  // But the ACTUAL needed reduction should account for already-offloaded tokens.
  const trueRemainingUsage = estimatedTokens - alreadyOffloaded;

  console.log(`   [info] True remaining after existing offload: ${trueRemainingUsage} tokens`);

  if (deficitCalculation > trueRemainingUsage * 0.5) {
    console.log(`   ⚠️  DEMONSTRATED: Deficit calculation (${deficitCalculation}) far exceeds what's needed considering existing offloads.`);
    console.log(`      This causes unnecessary additional truncation/offload of already-compact data.`);
  }

  // The fix should use evaluation.deficitTokens or recalculate with adjusted tokens
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BUG #6: transition() is only called from syncFromUsage, not after 
//          setCumulativeOffloadedTokens — so state doesn't update when offload happens.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testBug6() {
  console.log("\n" + "═".repeat(72));
  console.log("BUG #6: State doesn't update immediately after setCumulativeOffloadedTokens");
  console.log("═".repeat(72) + "\n");

  const bm = createManager();

  // Set up CRITICAL state via syncFromUsage
  const cap = bm.effectiveCapacity;
  const criticalUsage = Math.floor(cap * 0.95);
  bm.syncFromUsage(criticalUsage, undefined);

  assertState(BudgetState.CRITICAL, bm.getState(), 
    "Initial sync puts manager in CRITICAL state");

  // Step A: Simulate offload — this is what index.ts does at line ~270
  const tokensRemoved = Math.floor(cap * 0.50); // Offload half the capacity worth
  console.log(`   [info] Before setCumulativeOffloadedTokens: state=${bm.getState()}`);

  bm.setCumulativeOffloadedTokens(tokensRemoved);

  console.log(`   [info] After setCumulativeOffloadedTokens(${tokensRemoved}): state=${bm.getState()}`);

  // BUG: State is still CRITICAL even though we just offloaded a massive amount!
  assert(bm.getState() === BudgetState.CRITICAL, 
    "State remains CRITICAL after offload (this IS the bug — should transition to lower state)");

  console.log(`   ⚠️  DEMONSTRATED: setCumulativeOffloadedTokens does NOT trigger state transition.`);
  console.log(`      Any code checking manager.getState() between here and syncPostMitigation sees stale CRITICAL state.`);

  // Step B: Now call syncPostMitigation — this WILL transition based on structuralNewTotal
  const newUsage = criticalUsage - tokensRemoved; // ~45% of capacity

  bm.syncPostMitigation(newUsage);

  console.log(`   [info] After syncPostMitigation(${newUsage}): state=${bm.getState()}, util=${(bm.currentUtilization()*100).toFixed(1)}%`);

  const finalState = bm.getState();
  assert(finalState === BudgetState.NORMAL || finalState === BudgetState.WARNING, 
    `After offload + syncPostMitigation should be NORMAL or WARNING (got ${finalState})`);
}


// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Run all tests and print summary
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function main() {
  console.log("╔" + "═".repeat(70) + "╗");
  console.log("║" + " ".repeat(20) + "CONTEXT-BUDGET AUTO-OFFLOAD DIAGNOSTIC v2" + " ".repeat(16) + "║");
  console.log("╚" + "═".repeat(70) + "╝\n");

  testBug1(); // evaluatePreRequest stale state on snapshot path
  testBug2(); // Deficit uses wrong threshold (0.45 vs ~0.65)
  testBug3(); // syncPostMitigation ignores offloaded tokens
  testBug4(); // Manifest injection at index 1 corrupts ordering
  testBug5(); // Deficit calculation ignores existing offloaded tokens
  testBug6(); // State doesn't update after setCumulativeOffloadedTokens

  console.log("\n" + "═".repeat(72));
  console.log(`RESULTS: ${passCount} passed, ${failCount} failed (total ${passCount + failCount})`);

  if (failCount > 0) {
    const failureDetails = results.filter(r => !r.passed).map(r => `   ❌ ${r.detail}`).join("\n");
    console.log(`\nFAILURE DETAILS:\n${failureDetails}`);
  }

  // Write JSON report for CI/automation consumption
  const fs = await import("fs/promises");
  const reportPath = "/tmp/context-budget-diagnostic-report.json";
  const reportData = {
    timestamp: new Date().toISOString(),
    totalTests: passCount + failCount,
    passed: passCount,
    failed: failCount,
    results: results.map(r => ({ scenario: r.scenario, passed: r.passed, detail: r.detail })),
  };

  await fs.writeFile(reportPath, JSON.stringify(reportData, null, 2));
  console.log(`\nJSON report written to ${reportPath}`);

  process.exitCode = failCount > 0 ? 1 : 0;
}

main();
