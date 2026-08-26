/**
 * Pi extension helper: Configuration system for context budget manager.
 *
 * Provides a typed schema, sensible defaults, JSON file loading/saving, and
 * validation — all framework-light so the rest of the layers stay pure.
 *
 * Resolution (layered, lowest → highest precedence):
 *   1. DEFAULT_CONFIG                                    ← built-in base defaults
 *   2. config.example.json (co-located)                  ← documented recommended values
 *   3. ~/.config/pi_stack/config.json                    ← user overrides (XDG; legacy path migrated once)
 *
 * Usage:
 *   const cfg = loadConfig();           // reads file + merges defaults
 *   const effective = applyModelOverrides(cfg, modelId); // per-model tweaks
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";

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

/** Kernel-state snapshots (session resume Phase 3) — periodic, activity-based background
 *  snapshots of the IPython namespace so a resumed session can re-hydrate variables,
 *  DataFrames and callables. Restore happens automatically on the next sidecar boot. */
export interface KernelSnapshotsConfig {
	/** Master switch for background kernel-state snapshots */
	enabled: boolean;
	/** Minimum gap between activity-based snapshots (they only trigger after archival work anyway) */
	minGapMinutes: number;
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
	/** Kernel-state snapshots for session resume (Phase 3) */
	kernelSnapshots: KernelSnapshotsConfig;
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

	kernelSnapshots: {
		enabled: true,      // activity-based + rate-limited; snapshots never block the request path
		minGapMinutes: 10,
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

/** XDG-style base config dir: $XDG_CONFIG_HOME or ~/.config, then /pi_stack */
function xdgConfigBase(): string | null {
	const cfgHome = process.env.XDG_CONFIG_HOME;
	if (cfgHome && cfgHome.trim() !== "") return path.resolve(cfgHome);
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return null;
	return path.join(home, ".config");
}

/** XDG-style config file path (~/.config/pi_stack/config.json). Null when no base dir. */
export function getConfigFilePath(): string | null {
	const base = xdgConfigBase();
	if (!base) return null;
	return path.join(base, "pi_stack", "config.json");
}

/** Legacy home-relative config path (~/.pi/agent/extensions/context-budget/config.json). */
function legacyConfigFilePath(home: string): string {
	return path.join(home, ".pi", "agent", "extensions", "context-budget", "config.json");
}

// ---------------------------------------------------------------------------
// Example layer + legacy migration
// ---------------------------------------------------------------------------

/** Co-located config.example.json (documented recommended values) as a partial overlay. */
const EXAMPLE_CONFIG = loadExampleConfig();

function loadExampleConfig(): Partial<ContextBudgetConfig> {
	try {
		const url = new URL("./config.example.json", import.meta.url);
		return JSON.parse(fs.readFileSync(fileURLToPath(url), "utf8")) as Partial<ContextBudgetConfig>;
	} catch (err) {
		console.warn(`[context-budget] ⚠️ Example config not loaded: ${(err as Error).message}`);
		return {};
	}
}

/**
 * One-time migration of a legacy home-relative config into the XDG location. Mirrors the
 * offload-dir pattern: skip when nothing exists, never clobber newer data already in place,
 * warn on read/write failure; once-guarded for idempotency.
 */
let _legacyMigrated = false;
function migrateLegacyConfigFile(): void {
	if (_legacyMigrated) return;
	_legacyMigrated = true;

	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return; // no HOME → nothing to migrate (new path is unreachable anyway)

	const legacy = legacyConfigFilePath(home);
	let st: fs.Stats;
	try {
		st = fs.statSync(legacy);
	} catch (err) {
		// ENOENT = normal "no legacy config" case on any fresh install — silent.
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		console.warn(`[context-budget] Legacy config migration skipped: ${String(err)}`);
		return; // unreadable legacy file → nothing to migrate
	}
	if (!st.isFile()) return;

	const target = getConfigFilePath();
	if (!target) return;

	if (fs.existsSync(target)) {
		console.warn(
			`[context-budget] ⚠️ Existing config at ${target}; leaving legacy ${legacy} in place ` +
			`(not clobbering newer data already in place).`,
		);
		 return; // don't clobber newer file already in place
	}

	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(legacy, target);
		console.warn(`[context-budget] Migrated legacy config from ${legacy} to ${target}`);
	} catch (err) {
		console.warn(`[context-budget] ⚠️ Failed to migrate legacy config to ${target}: ${(err as Error).message}`);
		 return;
	}

	// Best-effort removal of the source now that it's safely copied. Try/catch so a failed
	// unlink never breaks an otherwise-successful migration (matches offload-dir copy semantics).
	try {
		fs.rmSync(legacy, { force: true });
	} catch (err) {
		console.warn(`[context-budget] ⚠️ Left legacy config at ${legacy}: ${(err as Error).message}`);
	}
}

// ---------------------------------------------------------------------------
// Loading & merging
// ---------------------------------------------------------------------------

/**
 * Load user config from disk (if it exists), validate it, and merge with defaults.
 * Returns a deep-merged Config object — missing keys fall back to DEFAULT_CONFIG.
 */
export function loadConfig(): ContextBudgetConfig {
	// Ensure any legacy home-relative config has been moved into the XDG location before
	// reading (one-time, idempotent). Harmless when nothing exists.
	migrateLegacyConfigFile();

	const filePath = getConfigFilePath();
	if (!filePath) return structuredClone(DEFAULT_CONFIG);

	let user: Partial<ContextBudgetConfig> = {};
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		user = JSON.parse(raw) as Partial<ContextBudgetConfig>;
	} catch (err) {
		console.warn(
			`[context-budget] ⚠️ Failed to load config from ${filePath}: ${(err as Error).message}. Using defaults.`,
		);
		user = {};
	}

	// Layered merge, lowest → highest precedence:
	//   DEFAULT_CONFIG (base) < EXAMPLE_CONFIG (documented recommended values)
	//   < USER config (actual overrides).
	return mergeDefaults(DEFAULT_CONFIG, { ...EXAMPLE_CONFIG, ...user });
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
