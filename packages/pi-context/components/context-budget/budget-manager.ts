import { log } from "@pi-context/core/lib/log.js";
import { estimateTotalInput, type EstimationResult } from "./token-estimator.js";
import * as observability from "./observability.js";
import { applyModelOverrides, loadConfig } from "./config.js";

const DEFAULT_CONTEXT_WINDOW = 131_072;
const SAFETY_MARGIN_PCT = 0.05;

// Single config-driven path: thresholds come from config.ts (user file +
// defaults) and are resolved per-model in the constructor via
// applyModelOverrides(). No module-level threshold constants — they can't see
// model overrides anyway.
const _cfgBase = loadConfig();

export enum BudgetState {
	NORMAL = "normal",
	WARNING = "warning",
	CRITICAL = "critical",
}

export type MitigationTier = "none" | "layer1" | "layers1to3";

export interface ManagerConfig {
	sessionId: string;
	modelId?: string;
	contextWindow?: number;
	safetyMarginPct?: number;
	outputReserveTokens?: number;
}

export interface PreRequestEvaluation {
	state: BudgetState;
	utilization: number;
	mitigation: MitigationTier;
	recommendCompaction: boolean;
	headroomTokens: number;
	estimation: EstimationResult;
	anchored: boolean;
	deficitTokens: number; // Added to expose exact clearance needed to calling index.ts
	hardOverflow: boolean; // utilization ≥ criticalUp — the prompt threatens ACTUAL capacity, not just the target line (last-resort de-protection gate in index.ts)
}

export interface UsageSnapshot {
	tokens: number | null;
	contextWindow?: number;
}

export class ContextBudgetManager {
	readonly sessionId: string;
	readonly modelId: string;
	private readonly safetyMarginPct: number;
	private readonly outputReserveTokens: number;

	// Thresholds resolved once per model (config.ts is the single source of truth)
	private readonly warningUp: number; // e.g., 0.75 (75%)
	private readonly criticalUp: number; // e.g., 0.90 (90%)
	private readonly recoveryLowLine: number; // hysteresis gate for exiting WARNING/CRITICAL
	// FIX 4: Aggressive downward line — deficit clearing must reach deep into safe territory
	private readonly mitigationTarget: number;

	/** Token count below which per-request mitigation considers the budget cleared */
	get mitigationTargetLine(): number {
		return Math.floor(this.effectiveCapacity * this.mitigationTarget);
	}

	private _cumulativeOffloadedTokens = 0;
	private state: BudgetState = BudgetState.NORMAL;
	private previousState: BudgetState = BudgetState.NORMAL;
	private anchoredUsageTokens = 0;
	private contextWindow: number;
	private totalInputTokens = 0;

	// In-memory structured manifest registry tracking offloaded data
	private livingManifest: Map<string, { gist: string; size: number }> = new Map();

	constructor(config: ManagerConfig) {
		this.sessionId = config.sessionId;
		this.modelId = config.modelId ?? "";
		const thresholds = applyModelOverrides(_cfgBase, this.modelId).thresholds;
		this.warningUp = thresholds.warning;
		this.criticalUp = thresholds.critical;
		this.recoveryLowLine = thresholds.recoveryLine;
		this.mitigationTarget = thresholds.mitigationTarget;
		this.safetyMarginPct = config.safetyMarginPct ?? _cfgBase.estimation?.safetyMarginPct ?? SAFETY_MARGIN_PCT;
		this.outputReserveTokens = Math.max(0, config.outputReserveTokens ?? 0);
		this.contextWindow = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	}

	get effectiveCapacity(): number {
		const base = Math.max(0, this.contextWindow - this.outputReserveTokens);
		return Math.floor(base * (1 - this.safetyMarginPct));
	}

	getState(): BudgetState {
		return this.state;
	}

	getCumulativeOffloadedTokens(): number {
		return this._cumulativeOffloadedTokens;
	}

	setCumulativeOffloadedTokens(tokens: number): void {
		if (tokens >= 0) this._cumulativeOffloadedTokens = tokens;
	}

	/** Register an item to the Living Manifest memory register */
	registerManifestItem(variableName: string, gist: string, tokenSize: number): void {
		this.livingManifest.set(variableName, { gist, size: tokenSize });
		this._cumulativeOffloadedTokens += tokenSize;
	}

	/** Builds clean High-Signal Markdown to inject right under your system prompt */
	getLivingManifestMarkdown(): string {
		if (this.livingManifest.size === 0) return "";

		let md = "\n\n### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n";
		md += "| Variable Pointer | Content Gist / Data Type Schema |\n";
		md += "| :--- | :--- |\n";

		for (const [varName, data] of this.livingManifest.entries()) {
			md += `| \`${varName}\` | ${data.gist} |\n`;
		}
		md += "\n*Execute Python code blocks against the pointers above to inspect contents.*\n\n";
		return md;
	}

	syncFromUsage(usageTokens: number | null, reportedWindow?: number): void {
		if (reportedWindow && reportedWindow > 0) this.contextWindow = reportedWindow;
		if (usageTokens !== null && usageTokens >= 0) {
			// Provider-anchored usage ALREADY reflects whatever the context
			// handler returned last call (pi anchors to the last assistant's
			// reported usage + estimated trailing messages). No ledger
			// subtraction: subtracting offloaded tokens here would under-count
			// utilization forever once the provider confirms the trim, and the
			// one-call lag before confirmation is harmless (offload waves are
			// idempotent — already-archived turns are skipped).
			this.anchoredUsageTokens = usageTokens;
		}
		this.transition(this.currentUtilization());
	}

	syncPostMitigation(tokens: number): void {
		this.anchoredUsageTokens = tokens;
		this.transition(this.currentUtilization());
	}

	currentUtilization(): number {
		const cap = this.effectiveCapacity;
		return cap > 0 ? this.anchoredUsageTokens / cap : 0;
	}

	async evaluatePreRequest(
		snapshot: UsageSnapshot | undefined,
		sources: Array<{ name: string; content?: string | null; lengthHint?: number }>,
	): Promise<PreRequestEvaluation> {
		let utilization: number;
		let estimation: EstimationResult;
		let anchored = false;
		let currentUsage: number;

		if (snapshot && snapshot.tokens !== null && snapshot.tokens >= 0) {
			if (snapshot.contextWindow && snapshot.contextWindow > 0) {
				this.contextWindow = snapshot.contextWindow;
			}
			// Provider-anchored usage already reflects the trimmed prompt view
			// (see syncFromUsage) — no ledger subtraction.
			this.anchoredUsageTokens = snapshot.tokens;
			currentUsage = snapshot.tokens;
			utilization = this.effectiveCapacity > 0 ? snapshot.tokens / this.effectiveCapacity : 0;
			anchored = true;
			estimation = {
				totalEstimatedTokens: snapshot.tokens,
				breakdown: new Map([["provider-reported usage", snapshot.tokens]]),
				tierUsed: "tier3",
				needsExactValidation: false,
			};
		} else {
			// Estimator path: sources are expected to be the POST-FILTER prompt
			// view (index.ts filters archived turns before mapping sources), so
			// subtracting the ledger here would double-count removed tokens.
			estimation = await estimateTotalInput(
		sources,
		this.modelId,
		this.contextWindow,
		this.safetyMarginPct,
		_cfgBase.estimation?.tier2BufferMultiplier ?? 1.1,
	);
			currentUsage = estimation.totalEstimatedTokens;
			utilization = this.effectiveCapacity > 0 ? estimation.totalEstimatedTokens / this.effectiveCapacity : 0;
			this.totalInputTokens += estimation.totalEstimatedTokens;
		}

		return {
			state: this.state,
			utilization,
			mitigation:
				this.state === BudgetState.CRITICAL
				? "layers1to3"
				: this.state === BudgetState.WARNING
				? "layer1"
				: "none",
			recommendCompaction:
				this.state === BudgetState.CRITICAL || utilization >= this.criticalUp,
			headroomTokens: Math.max(
				0,
				this.effectiveCapacity - currentUsage,
			),
			estimation,
			anchored,
			deficitTokens: Math.max(
				0,
				currentUsage - this.mitigationTargetLine,
			),
			hardOverflow: utilization >= this.criticalUp,
		};
	}

	private transition(utilization: number): void {
		const next = this.nextState(utilization);
		if (next === this.state) return;
		this.previousState = this.state;
		this.state = next;

		log.info(`[context-budget] state ${this.previousState.toUpperCase()} → ${next.toUpperCase()} (util ${(utilization * 100).toFixed(1)}%)`);
		observability.recordStateTransition({
			sessionId: this.sessionId,
			fromState: this.previousState,
			toState: next,
			triggerThreshold: utilization,
		});
	}

	private nextState(utilization: number): BudgetState {
		const prev = this.state;

		// Upward transitions are immediate on breach.
		if (utilization >= this.criticalUp) return BudgetState.CRITICAL;
		if (utilization >= this.warningUp && prev === BudgetState.NORMAL) return BudgetState.WARNING;

		// Downward transitions require crossing recoveryLowLine — hard hysteresis gate.
		if (prev === BudgetState.CRITICAL || prev === BudgetState.WARNING) {
			if (utilization < this.recoveryLowLine) return BudgetState.NORMAL;
			return utilization < this.criticalUp ? BudgetState.WARNING : BudgetState.CRITICAL;
		}

		return BudgetState.NORMAL;
	}
}

export function initializeBudgetManager(config: ManagerConfig): ContextBudgetManager {
	return new ContextBudgetManager(config);
}
