import { estimateTotalInput, type EstimationResult } from "./token-estimator";
import * as observability from "./observability";
import { loadConfig } from "./config";

const DEFAULT_CONTEXT_WINDOW = 131_072;
const SAFETY_MARGIN_PCT = 0.05;

const _cfgBase = loadConfig();
const cfgDefaults = _cfgBase.thresholds;

const WARNING_UP = cfgDefaults.warning;       // e.g., 0.75 (75%)
const CRITICAL_UP = cfgDefaults.critical;     // e.g., 0.90 (90%)
// FIX 4: Aggressive downward gate — must clear deep into safe territory
const RECOVERY_LOW_LINE = cfgDefaults.recoveryLine; // e.g., 0.65 (65%)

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

	private _cumulativeOffloadedTokens = 0;
	private state: BudgetState = BudgetState.NORMAL;
	private previousState: BudgetState = BudgetState.NORMAL;
	private anchoredUsageTokens = 0;
	private contextWindow: number;
	private totalInputTokens = 0;
	private totalOutputTokens = 0;

	// In-memory structured manifest registry tracking offloaded data
	private livingManifest: Map<string, { gist: string; size: number }> = new Map();

	constructor(config: ManagerConfig) {
		this.sessionId = config.sessionId;
		this.modelId = config.modelId ?? "";
		this.safetyMarginPct = config.safetyMarginPct ?? SAFETY_MARGIN_PCT;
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
			estimation = await estimateTotalInput(sources, this.modelId, this.contextWindow, this.safetyMarginPct);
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
				this.state === BudgetState.CRITICAL || utilization >= CRITICAL_UP,
			headroomTokens: Math.max(
				0,
				this.effectiveCapacity - currentUsage,
			),
			estimation,
			anchored,
			deficitTokens: Math.max(
				0,
				currentUsage - Math.floor(this.effectiveCapacity * RECOVERY_LOW_LINE),
			),
		};
	}

	private transition(utilization: number): void {
		const next = this.nextState(utilization);
		if (next === this.state) return;
		this.previousState = this.state;
		this.state = next;

		console.info(`[context-budget] state ${this.previousState.toUpperCase()} → ${next.toUpperCase()} (util ${(utilization * 100).toFixed(1)}%)`);
	}

	private nextState(utilization: number): BudgetState {
		const prev = this.state;

		// Upward transitions are immediate on breach.
		if (utilization >= CRITICAL_UP) return BudgetState.CRITICAL;
		if (utilization >= WARNING_UP && prev === BudgetState.NORMAL) return BudgetState.WARNING;

		// Downward transitions require crossing RECOVERY_LOW_LINE — hard hysteresis gate.
		if (prev === BudgetState.CRITICAL || prev === BudgetState.WARNING) {
			if (utilization < RECOVERY_LOW_LINE) return BudgetState.NORMAL;
			return utilization < CRITICAL_UP ? BudgetState.WARNING : BudgetState.CRITICAL;
		}

		return BudgetState.NORMAL;
	}
}

export function initializeBudgetManager(config: ManagerConfig): ContextBudgetManager {
	return new ContextBudgetManager(config);
}

export function getActiveManager(): ContextBudgetManager | null {
	return null;
}

export function resetAllTracking(): void {
	// Reset wrapper hooks here
}
