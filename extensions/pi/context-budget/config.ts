/**
 * Pi extension helper: Configuration system for context budget manager.
 *
 * Provides a typed schema, sensible defaults, JSON file loading/saving, and
 * validation — all framework-light so the rest of the layers stay pure.
 *
 * Config location (in order of precedence):
 *   1. ~/.pi/agent/extensions/context-budget/config.json  ← user overrides
 *   2. Built-in defaults                                  ← fallback if missing/broken
 *
 * Usage:
 *   const cfg = loadConfig();           // reads file + merges defaults
 *   const effective = applyModelOverrides(cfg, modelId); // per-model tweaks
 */

import * as fs from "fs";
import * as path from "path";

// ---------------------------------------------------------------------------
// Schema & Defaults
// ---------------------------------------------------------------------------

export interface BudgetThresholds {
	/** Utilization % that triggers WARNING state (0–1) */
	warning: number;
	/** Utilization % that triggers CRITICAL state (0–1) */
	critical: number;
	/** Recovery line — utilization must drop below this to exit CRITICAL (0–1) */
	recoveryLine: number;
	/** Mitigation target — per-request deficit clearing aims to bring usage down to this fraction of effective capacity before the request is sent. Must be < warning so mitigation always has headroom to act early (0–1). */
	mitigationTarget: number;
}

export interface CompressionConfig {
	/** Number of recent messages never compressed or offloaded */
	keepRecentMessages: number;
	/** How many stale turns to archive per CRITICAL wave */
	offloadBatchSize: number;
	/** Minimum chars saved before compression is considered worth logging */
	minCompressionCharThreshold: number;
}

export interface MemoryPruningConfig {
	/** Priority score below which items become candidates (0–1) */
	priorityThreshold: number;
	/** Recency half-life in minutes — untouched memories lose half their recency per period */
	recencyHalfLifeMinutes: number;
	/** Max entries tracked for access frequency scoring */
	maxTrackedAccesses: number;
}

export interface ToolTruncationConfig {
	/** Minimum estimated tokens before a tool result is considered truncatable */
	minVictimTokens: number;
	/** Head chars kept in stubs */
	stubHeadChars: number;
	/** Tail chars kept in stubs */
	stubTailChars: number;
}

/** Optional dedicated model for janitor digests (falls back to the session's current model). */
export interface JanitorModelRef {
	provider: string;
	id: string;
}

/** Layer 4b — "janitor": LLM digest of offloaded ledger entries. Runs fire-and-forget in the background so it never blocks an LLM request; digests are appended to the same JSONL ledger and surface as compact pointer rows in the Living Manifest (full text retrievable via budget.recall). */
export interface JanitorConfig {
	/** Master switch — off by default until verified end-to-end */
	enabled: boolean;
	/** Minimum uncovered archived entries required before one digest run fires */
batchSize: number;
	/** Per-entry head-truncation (chars) when assembling the prompt body */
maxEntryChars: number;
	/** Hard cap on total assembled entry text (chars) — later entries are dropped with a note */
maxPromptChars: number;
	/** Output budget for the digest completion call */
maxTokens: number;
	/** Wall-clock guard around complete() — fire-and-forget, but bounded */
timeoutMs: number;
	/** Cooldown after a failed run before retrying (avoids hammering a broken provider) */
failBackoffMs: number;
	model?: JanitorModelRef;
}

export interface ObservabilityConfig {
	/** Max log entries retained in ring buffer */
	maxLogEntries: number;
	/** Whether to emit state-transition logs (set false for quiet mode) */
	logStateTransitions: boolean;
	/** Whether to emit layer-activation warnings */
	logLayerActivations: boolean;
}

export interface EstimationConfig {
	/** Safety margin applied to usable budget (0–1). E.g. 0.05 = 95% of window is usable */
	safetyMarginPct: number;
	/** Tier-2/3 refinement buffer for medium/large sources (err on over-protection) */
	tier2BufferMultiplier: number;
}

export interface ModelOverride {
	/** Exact model ID or prefix match (e.g. "claude-3-opus" or just "gpt") */
	matchModelId?: string;
	/** Override thresholds for this model */
	thresholds?: Partial<BudgetThresholds>;
	/** Per-model compression aggressiveness override */
	compressionTierOverride?: number; // maps to CompressionTier enum if exposed later
}

export interface ContextBudgetConfig {
	/** Thresholds governing state machine transitions */
	thresholds: BudgetThresholds;
	/** Message retention & offload behavior */
	compression: CompressionConfig;
	/** Memory pruning parameters */
	memoryPruning: MemoryPruningConfig;
	/** Tool output truncation settings */
	toolTruncation: ToolTruncationConfig;
	/** Layer 4b — janitor (LLM digest of offloaded ledger entries) */
	janitor: JanitorConfig;
	/** Logging & observability controls */
	observability: ObservabilityConfig;
	/** Token estimation tuning */
	estimation: EstimationConfig;
	/** Per-model overrides (matched in order, last match wins) */
	modelOverrides?: ModelOverride[];
}

// ---------------------------------------------------------------------------
// Default configuration — tuned for typical 128K–200K window models
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: ContextBudgetConfig = {
	thresholds: {
		warning: 0.75, // WARNING at ~75% utilization
		critical: 0.90, // CRITICAL at ~90% — leaves room for layers to act before hard cap
		recoveryLine: 0.65, // Must drop below 65% to exit CRITICAL (hysteresis prevents flapping)
		mitigationTarget: 0.45, // Per-request deficit clearing target — aggressive so waves clear deep into safe territory before the next call
	},

	compression: {
		keepRecentMessages: 8,
		offloadBatchSize: 6,
		minCompressionCharThreshold: 200, // only log if we saved meaningful text
	},

	memoryPruning: {
		priorityThreshold: 0.35,
		recencyHalfLifeMinutes: 30,
		maxTrackedAccesses: 500,
	},

	toolTruncation: {
		minVictimTokens: 300,
		stubHeadChars: 800,
		stubTailChars: 400,
	},

	janitor: {
		enabled: false, // opt-in — verify end-to-end before defaulting on
		batchSize: 12,      // digest every ~12 newly archived entries (one compact row per batch)
		maxEntryChars: 4000,
		maxPromptChars: 60000,
		maxTokens: 2500,
		timeoutMs: 90_000,
		failBackoffMs: 15 * 60_000, // 15 min cooldown after a failed run
	},

	observability: {
		maxLogEntries: 200, // ~2 hours of typical session activity
		logStateTransitions: true,
		logLayerActivations: true,
	},

	estimation: {
		safetyMarginPct: 0.05,
		tier2BufferMultiplier: 1.1,
	},

	modelOverrides: [
		// Smaller windows need tighter thresholds
		{ matchModelId: "gpt-4o-mini", thresholds: { warning: 0.70, critical: 0.85 } },
		{ matchModelId: "claude-haiku", thresholds: { warning: 0.65, critical: 0.80 } },
	],
};

// ---------------------------------------------------------------------------
// Config file path resolution
// ---------------------------------------------------------------------------

/** Where user overrides live */
export function getConfigFilePath(): string | null {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return null;
	return path.join(home, ".pi", "agent", "extensions", "context-budget", "config.json");
}

// ---------------------------------------------------------------------------
// Loading & merging
// ---------------------------------------------------------------------------

/**
 * Load user config from disk (if it exists), validate it, and merge with defaults.
 * Returns a deep-merged Config object — missing keys fall back to DEFAULT_CONFIG.
 */
export function loadConfig(): ContextBudgetConfig {
	const filePath = getConfigFilePath();
	if (!filePath) return structuredClone(DEFAULT_CONFIG);

	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const user: Partial<ContextBudgetConfig> = JSON.parse(raw);
		return mergeDefaults(DEFAULT_CONFIG, user);
	} catch (err) {
		console.warn(
			`[context-budget] ⚠️ Failed to load config from ${filePath}: ${(err as Error).message}. Using defaults.`,
		);
		return structuredClone(DEFAULT_CONFIG);
	}
}

/** Save current effective config back to disk (for /budget --save or CLI tools) */
export function saveConfig(cfg: ContextBudgetConfig): void {
	const filePath = getConfigFilePath();
	if (!filePath) return;

	try {
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), "utf8");
	} catch (err) {
		console.error(`[context-budget] ❌ Failed to save config to ${filePath}: ${(err as Error).message}`);
		throw err;
	}
}

// ---------------------------------------------------------------------------
// Deep merge helper — only overwrites at keys present in `overrides`
// ---------------------------------------------------------------------------

function deepMerge<T extends Record<string, unknown>>(defaults: T, overrides: Partial<T>): T {
	const result = structuredClone(defaults);
	for (const [key, overrideValue] of Object.entries(overrides)) {
		if (overrideValue === null || typeof overrideValue !== "object") {
			(result as any)[key] = overrideValue;
		} else if (Array.isArray(overrideValue) && Array.isArray((result as any)[key])) {
			// For arrays, concat overrides onto defaults (modelOverrides use this)
			(result as any)[key] = [...(result as any)[key], ...overrideValue];
		} else if ((result as any)[key] !== null && typeof (result as any)[key] === "object") {
			// Recurse into nested objects
			(result as any)[key] = deepMerge((result as any)[key], overrideValue);
		}
	}
	return result;
}

/** Shallow merge for top-level defaults — used by loadConfig */
function mergeDefaults(defaults: ContextBudgetConfig, overrides: Partial<ContextBudgetConfig>): ContextBudgetConfig {
	const merged = deepMerge(defaults as any, overrides as any) as unknown as ContextBudgetConfig;

	// Validate critical invariants after merging
	if (merged.thresholds.warning >= merged.thresholds.critical) {
		console.warn("[context-budget] ⚠️ warning threshold must be < critical — resetting to defaults.");
		return structuredClone(DEFAULT_CONFIG);
	}
	if (merged.thresholds.recoveryLine >= merged.thresholds.warning) {
		console.warn(
			"[context-budget] ⚠️ recovery line must be below warning for hysteresis — clamping recovery to 0.65.",
		);
		merged.thresholds.recoveryLine = Math.min(0.65, merged.thresholds.warning - 0.1);
	}
	if (
		!Number.isFinite(merged.thresholds.mitigationTarget) ||
		merged.thresholds.mitigationTarget <= 0 ||
		merged.thresholds.mitigationTarget >= merged.thresholds.warning
	) {
		console.warn(
			"[context-budget] ⚠️ mitigation target must be a finite number below warning — clamping to default.",
		);
		merged.thresholds.mitigationTarget = Math.min(
			DEFAULT_CONFIG.thresholds.mitigationTarget,
			merged.thresholds.warning - 0.1,
		);
	}

	return merged;
}

// ---------------------------------------------------------------------------
// Model override resolution
// ---------------------------------------------------------------------------

/**
 * Apply per-model overrides to the base config. Last matching override wins.
 */
export function applyModelOverrides(cfg: ContextBudgetConfig, modelId: string): ContextBudgetConfig {
	if (!cfg.modelOverrides || cfg.modelOverrides.length === 0) return cfg;

	const lower = modelId.toLowerCase();
	let effective = structuredClone(cfg);

	for (const override of cfg.modelOverrides) {
		if (!override.matchModelId?.toLowerCase()) continue;
		if (lower.startsWith(override.matchModelId.toLowerCase())) {
			effective.thresholds = { ...effective.thresholds, ...(override.thresholds ?? {}) };
		}
	}

	return effective;
}

// ---------------------------------------------------------------------------
// Validation helpers — for /budget --validate or CLI tools
// ---------------------------------------------------------------------------

export interface ValidationResult {
	valid: boolean;
	errors: string[];
	warnings: string[];
}

export function validateConfig(cfg: ContextBudgetConfig): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (cfg.thresholds.warning <= 0 || cfg.thresholds.warning >= 1) {
		errors.push("warning threshold must be between 0 and 1");
	}
	if (cfg.thresholds.critical <= 0 || cfg.thresholds.critical > 1) {
		errors.push("critical threshold must be between 0 and 1");
	}
	if (!Number.isFinite(cfg.thresholds.mitigationTarget) || cfg.thresholds.mitigationTarget <= 0 || cfg.thresholds.mitigationTarget >= 1) {
		errors.push("mitigation target must be a finite number between 0 and 1");
	}
	if (cfg.thresholds.mitigationTarget >= cfg.thresholds.warning) {
		warnings.push(
			`mitigation target (${(cfg.thresholds.mitigationTarget * 100).toFixed(0)}%) is ≥ warning ${(cfg.thresholds.warning * 100).toFixed(0)}% — mitigation would never trigger early`,
		);
	}
	if (cfg.thresholds.warning >= cfg.thresholds.critical) {
		warnings.push(
			`warning (${(cfg.thresholds.warning * 100).toFixed(0)}%) is ≥ critical ${(cfg.thresholds.critical * 100).toFixed(0)}% — likely unintended`,
		);
	}
	if (cfg.compression.keepRecentMessages < 2) {
		warnings.push("keepRecentMessages should be at least 2 to protect active context");
	}
	if (cfg.observability.maxLogEntries < 10 || cfg.observability.maxLogEntries > 5000) {
		warnings.push(`maxLogEntries (${cfg.observability.maxLogEntries}) is outside recommended range [10, 5000]`);
	}

	return { valid: errors.length === 0, errors, warnings };
}

// ---------------------------------------------------------------------------
// Public API surface
// ---------------------------------------------------------------------------

export type { ContextBudgetConfig as Config }; // convenience alias for imports
