#!/usr/bin/env python3
"""
Simulate ContextBudgetManager state machine with the fixed thresholds.
Shows when WARNING → L1 compression and CRITICAL → L4 offload + L1-L3 kick in.

Usage:
    python test_force_compression.py
"""

import math

DEFAULT_WINDOW = 131_072
SAFETY_MARGIN_PCT = 0.05
OUTPUT_RESERVE = 0

def effective_capacity(window):
    base = max(0, window - OUTPUT_RESERVE)
    return math.floor(base * (1 - SAFETY_MARGIN_PCT))

CAP = effective_capacity(DEFAULT_WINDOW)

# Fixed thresholds from budget-manager.ts
WARNING_UP = 0.75
CRITICAL_UP = 0.90
CRITICAL_DOWN = 0.80
NORMAL_DOWN = 0.65

class StateMachine:
    def __init__(self):
        self.state = "normal"
        self.prev = "normal"

    def transition(self, util):
        prev = self.state
        if self.state == "normal":
            if util >= WARNING_UP:
                self.state = "warning"
        elif self.state == "warning":
            if util >= CRITICAL_UP:
                self.state = "critical"
            elif util < NORMAL_DOWN:
                self.state = "normal"
        elif self.state == "critical":
            if util < CRITICAL_DOWN:
                self.state = "warning"
        if self.state != prev:
            print(f"  ↳ Transition {prev.upper()} -> {self.state.upper()} @ {util*100:.1f}%")
        return self.state

sm = StateMachine()

print(f"Window={DEFAULT_WINDOW}, Effective capacity={CAP}")
print("Simulating linear token growth...")
print("-"*60)

tokens = 0
step = int(CAP * 0.02)  # 2% per step
for i in range(60):
    tokens += step
    util = tokens / CAP
    state = sm.transition(util)
    
    mitigation = "none"
    if state == "critical":
        mitigation = "layers1to3"
        action = "L4 Kernel Offload + L1 Compression + Memory Prune + Tool Truncate"
    elif state == "warning":
        mitigation = "layer1"
        action = "L1 Compression only"
    else:
        action = "No intervention"

    print(f"Step {i+1:02d} | tokens={tokens:7d} | util={util*100:5.1f}% | state={state.upper():8s} | mitigation={mitigation:10s} | {action}")

    if state == "critical":
        print("\n=== COMPRESSION & OFFLOADING FORCED ===")
        print("Expected logs:")
        print("[context-budget] 🧯 CRITICAL — kernel offload archived X turns, ~Y tokens removed from prompt view")
        print("[context-budget] ✅ pressure relieved — full-fidelity rendering restored")
        break

print("-"*60)
print("Test complete. With fixed thresholds, CRITICAL is reached at ~90% utilisation.")
