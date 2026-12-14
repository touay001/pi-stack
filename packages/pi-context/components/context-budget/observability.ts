import { log } from "@pi-context/core/lib/log.js";
/**
 * Pi extension helper: structured observability hooks for context budget tracking.
 *
 * Collects the telemetry needed by both runtime monitoring and the /budget
 * command (ARCHITECTURE.md §5 deliverable: tokens used, layer activations,
 * state transitions):
 *
 *   1. Token accounting — per-request estimates + actual output counts
 *   2. Fallback activations — which mitigation layer fired and how often
 *   3. State transitions — NORMAL↔WARNING↔CRITICAL movement over time
 *
 * Design philosophy mirrors context-gauge.ts: framework-light, no events or
 * tools registered from here — pure ring buffer + emitters, consumed by
 * index.ts. The buffer stays silent during healthy operation (NORMAL state,
 * no fallback activity): only state changes and layer activations reach the
 * console, matching §2.1's transparency goal without drowning logs.
 */

import type { BudgetState } from "./budget-manager.js";

// ---------------------------------------------------------------------------
// Event schema definitions (typed unions for structured logging)
// ---------------------------------------------------------------------------

export enum BudgetEventKind {
	REQUEST_PRE_CHECK = "request_pre_check",
	TOKEN_USAGE_REPORT = "token_usage_report",
	FALLBACK_ACTIVATED = "fallback_activated",
	STATE_TRANSITIONED = "state_transitioned",
}

interface BaseBudgetEvent {
	timestamp: Date;
	sessionId: string;
	kind: BudgetEventKind;
}

export interface RequestPreCheckEvent extends BaseBudgetEvent {
	kind: BudgetEventKind.REQUEST_PRE_CHECK;
	estimatedInputTokens: number;
	availableCapacity: number;
	utilizationPercent: number;
	tierUsed: "tier1" | "tier2" | "tier3";
}

export interface TokenUsageReportEvent extends BaseBudgetEvent {
	kind: BudgetEventKind.TOKEN_USAGE_REPORT;
	actualOutputTokens: number;
	previousUtilization: number;
	newUtilization: number;
}

export interface FallbackActivatedEvent extends BaseBudgetEvent {
	kind: BudgetEventKind.FALLBACK_ACTIVATED;
	layerNumber: 1 | 2 | 3 | 4 | 5;
	layerName: string;
	reason: string;
	tokensSaved?: number;
}

export interface StateTransitionedEvent extends BaseBudgetEvent {
	kind: BudgetEventKind.STATE_TRANSITIONED;
	fromState: BudgetState;
	toState: BudgetState;
	triggerThreshold: number;
}

export type BudgetLogEntry =
	| RequestPreCheckEvent
	| TokenUsageReportEvent
	| FallbackActivatedEvent
	| StateTransitionedEvent;

// ---------------------------------------------------------------------------
// In-memory ring buffer holding last N entries (prevents unbounded growth)
// ---------------------------------------------------------------------------

const MAX_LOG_ENTRIES_DEFAULT = 200;
let logCap = MAX_LOG_ENTRIES_DEFAULT; // override via setMaxLogEntries (config observability.maxLogEntries)
/** Override the ring-buffer cap. */
export function setMaxLogEntries(max: number): void {
	if (Number.isFinite(max) && max > 0) logCap = Math.floor(max);
}
let stateTransitionLoggingEnabled = true; // default ON until config is loaded

/** Gate for recordStateTransition — wired from observability.logStateTransitions. */
export function setStateTransitionLogging(enabled: boolean): void {
	stateTransitionLoggingEnabled = enabled;
}
let layerActivationLoggingEnabled = true; // default ON until config is loaded

/** Gate for recordFallbackActivation — wired from observability.logLayerActivations. */
export function setLayerActivationLogging(enabled: boolean): void {
	layerActivationLoggingEnabled = enabled;
}
let eventBuffer: BudgetLogEntry[] = [];

// ---------------------------------------------------------------------------
// Public emission API
// ---------------------------------------------------------------------------

export function recordRequestPrecheck(event: Omit<RequestPreCheckEvent, "timestamp" | "kind">): void {
	pushEntry({ ...event, kind: BudgetEventKind.REQUEST_PRE_CHECK, timestamp: new Date() });
}

export function recordTokenUsage(event: Omit<TokenUsageReportEvent, "timestamp" | "kind">): void {
	pushEntry({ ...event, kind: BudgetEventKind.TOKEN_USAGE_REPORT, timestamp: new Date() });
}

export function recordFallbackActivation(event: Omit<FallbackActivatedEvent, "timestamp" | "kind">): void {
	const entry: FallbackActivatedEvent = {
		...event,
		kind: BudgetEventKind.FALLBACK_ACTIVATED,
		timestamp: new Date(),
	};
	if (!layerActivationLoggingEnabled) return;
	pushEntry(entry);
	// Layer activations ARE the transparency story (§2.1 goal 5) — surface when logging is on.
	const saved = entry.tokensSaved !== undefined ? ` (~${entry.tokensSaved} tokens saved)` : "";
	log.warn(`[context-budget] ⚠️ layer ${entry.layerNumber} (${entry.layerName}) activated: ${entry.reason}${saved}`);
}

export function recordStateTransition(event: Omit<StateTransitionedEvent, "timestamp" | "kind">): void {
	if (!stateTransitionLoggingEnabled) return;
	const entry: StateTransitionedEvent = {
		...event,
		kind: BudgetEventKind.STATE_TRANSITIONED,
		timestamp: new Date(),
	};
	pushEntry(entry);
	log.info(
		`[context-budget] 📊 state ${entry.fromState.toUpperCase()} → ${entry.toState.toUpperCase()} (threshold ${(entry.triggerThreshold * 100).toFixed(0)}%)`,
	);
}

// ---------------------------------------------------------------------------
// Query helpers for external consumers (/budget command, future dashboard)
// ---------------------------------------------------------------------------

export function getLastNEntries(n = 10): BudgetLogEntry[] {
	return eventBuffer.slice(-n);
}

export function countByKind(kind: BudgetEventKind): number {
	return eventBuffer.filter((e) => e.kind === kind).length;
}

export function getLayerActivationCounts(): Map<number, number> {
	const counts = new Map<number, number>();
	for (const e of eventBuffer) {
		if (e.kind !== BudgetEventKind.FALLBACK_ACTIVATED) continue;
		counts.set(e.layerNumber, (counts.get(e.layerNumber) ?? 0) + 1);
	}
	return counts;
}

export function getLastTransition(): StateTransitionedEvent | undefined {
	for (let i = eventBuffer.length - 1; i >= 0; i--) {
		const e = eventBuffer[i];
		if (e.kind === BudgetEventKind.STATE_TRANSITIONED) return e;
	}
	return undefined;
}

/** Reset all recorded events — session switch / test teardown. */
export function clearHistory(): void {
	eventBuffer = [];
}

function pushEntry(entry: BudgetLogEntry): void {
	eventBuffer.push(entry);
	if (eventBuffer.length > logCap) {
		eventBuffer.shift(); // drop oldest to maintain bounded size
	}
}
