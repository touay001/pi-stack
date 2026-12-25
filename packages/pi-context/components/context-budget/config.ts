import { log } from "@pi-context/core/lib/log.js";
/**
 * Pi extension helper: Configuration system for context budget manager.
 *
 * Provides a typed schema, sensible defaults, JSON file loading/saving, and
 * validation — all framework-light so the rest of the layers stay pure.
 *
 * Resolution (layered, lowest → highest precedence):
 *   1. DEFAULT_CONFIG                                    ← built-in base defaults
 *   2. config.example.json (co-located)                  ← documented recommended values
 *   3. ~/.config/pi_context/config.json                  ← user overrides (XDG; resolved
 *      by lib/config-paths.ts, which still honours the pre-split ~/.config/pi_stack/
 *      path for one release and migrates it once)
 *
 * Usage:
 *   const cfg = loadConfig();           // reads file + merges defaults
 *   const effective = applyModelOverrides(cfg, modelId); // per-model tweaks
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import { INFRA_DEFAULTS, infraEndpoint } from "@pi-context/core/lib/optional-infra.js";
import { configFilePath, migrateLegacyAConfig } from "@pi-context/core/lib/config-paths.js";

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
	/** How many stale blocks (units, when offloadMinBlockTokens ≤ 1) to archive per CRITICAL wave */
	offloadBatchSize: number;
	/** Minimum chars saved before compression is considered worth logging */
	minCompressionCharThreshold: number;
	/** Merge-block alignment: adjacent stale units coalesce into contiguous chronological blocks of at least this many estimated tokens before archival. 0/1 = disabled (every unit archives alone, the historical behavior). Sub-threshold runs park until they grow. */
	offloadMinBlockTokens: number;
	/** First-units auto-pin: the first N conversation units (the task anchor) are never offloaded and never stubbed. 0 = disabled. */
	pinFirstUnits: number;
	/** Minimum LLM CALLS between non-deepening Layer-4 mitigation waves (prefix-cache batching). Every wave deletes mid-list messages and re-renders the Living Manifest, breaking the provider's prefix cache; under sustained deficit the deficit re-opens on every call, so without this a one-block wave would fire per request. Must be ≥ 1 (1 = effectively disabled). Overshoot is bounded: ≥25% deficit deepening and hard overflow both bypass the gate. */
	waveMinIntervalCalls: number;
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

/** Pre-compact flush + programmatic compaction (the floor-bound escape). When a session enters
 *  FLOOR-BOUND state — un-trimmable context above the mitigation target line, where no Layer-4
 *  wave can clear the deficit — one relaxed offload wave archives the remaining eligible turns
 *  verbatim into the ledger FIRST (fidelity: budget.recall serves them), then pi's programmatic
 *  compaction keeps its session projection lean. Rate-limited by auto-compact-gate.ts; fires only
 *  on floor-bound entry, a state pi's own (disabled) thresholds never see — it cannot re-create the
 *  threshold-race that motivated disabling pi auto-compaction in the first place. */
export interface AutoCompactConfig {
	/** Master switch — off by default until verified end-to-end */
	enabled: boolean;
	/** Minimum wall-clock gap between firings per session. Must exceed worst-case compact duration (~minutes) so it doubles as the in-flight guard (pi exposes no isCompacting on ExtensionContext). */
	cooldownMs: number;
	/** Hard cap on programmatic compactions per process lifetime for one session — beyond this, hand off to manual /compact (session storage has been rewritten enough times that further automation is riskier than a user decision). A pi restart grants fresh budget. */
	maxPerSession: number;
	/** Utilization gate for the B″ fire decision: compaction fires only when current utilization reaches this fraction of effective capacity AND floor-bound entry holds.
 *  Resolved to thresholds.critical at load time when unset — auto-compact follows the budget-manager's own pressure line instead of firing at the mitigation target (45%), which on a
 *  128K window sits at ~50–60K tokens: far too early, and it burns the scarce per-session fire budget before real capacity pressure ever arrives. */
	triggerUtilization?: number;
}

export interface GatesConfig {
	/** Master switch — off by default until verified end-to-end (house style). */
	enabled: boolean;
	/** Enabled gate rules: "deps" blocks progress start/complete with unmet dependencies (mirror-only, Phase A); "evidence" requires a successful tool_result since a step's start (session-branch); "artifact" restricts edit/write to declared artifacts while a step is in progress (Phase B, opt-in separately). */
	rules: Array<"deps" | "evidence" | "artifact">;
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

/** Layer 4d — "dedup": semantic near-duplicate detection over the offload ledger via a local
 *  llama.cpp /v1/embeddings endpoint (systemd/llama-embed.service, CPU-side bge-small).
 *  Marks near-dup entries in a sidecar vec store (<key>.vec.json) — ledger rows are never
 *  mutated; the marks shape manifest rendering, recall annotations and janitor candidates. */
export interface DedupConfig {
	/** Master switch — degrades with backoff while the endpoint is down */
	enabled: boolean;
	/** OpenAI-compatible embeddings endpoint */
	url: string;
	/** Model alias sent with the request (llama-server serves one model; field is informational) */
	model: string;
	/** Cosine similarity at/below… above which an entry is a near-duplicate of its canonical (0–1) */
	similarityCap: number;
	/** Minimum unembedded ledger entries before a pass fires */
	batchSize: number;
	/** Per-entry embed-input clip in chars (bge context is 512 tokens) */
	maxEntryChars: number;
	/** Wall-clock guard around the embeddings request */
	timeoutMs: number;
	/** Cooldown after a failed pass before retrying */
	failBackoffMs: number;
}

export interface EstimationConfig {
	/** Safety margin applied to usable budget (0–1). E.g. 0.05 = 95% of window is usable */
	safetyMarginPct: number;
	/** Tier-2/3 refinement buffer for medium/large sources (err on over-protection) */
	tier2BufferMultiplier: number;
}

/** Thinking-token interceptor — rewrites a finished assistant message's oversized
 *  `thinking` blocks to a semantic summary BEFORE pi persists the message
 *  (message_end replacement contract), archiving the full original to the offload
 *  ledger first (budget.recall retrieves it). Fixes at the source the phantom
 *  context inflation caused by replayed thinking the local provider never sees
 *  (~90k phantom tokens observed in a 2026-11-05 pelican session: 139.5k local
 *  estimate vs 50.7k server-anchored truth). */
export interface ThinkingInterceptorConfig {
	/** Master switch — never rewrites for providers that validate thinking signatures */
	enabled: boolean;
	/** "extractive" (shipped default): summarisation rides the stack's reranker sidecar —
	 *  one small model serves RAG and context summarisation, starting/stopping with
	 *  llama-swap (PartOf). "auto"/"abstractive": use a separate chat-completions
	 *  summarizer (deploy your own unit; rerank stays as "auto"'s fallback). */
	engine: "auto" | "abstractive" | "extractive";
	/** OpenAI-compatible chat completions endpoint (systemd/llama-summarizer.service, GPU0) */
	summarizerUrl: string;
	/** Model alias sent with the request (llama-server serves one model; informational) */
	summarizerModel: string;
	/** llama.cpp rerank endpoint (systemd llama-rerank sidecar) for the extractive engine */
	rerankUrl: string;
	/** Only thinking blocks longer than this (chars) are intercepted */
	minThinkingChars: number;
	/** Target size of the summary text (chars) */
	summaryBudgetChars: number;
	/** Blocks larger than this (chars) skip the abstractive engine — the summarizer's context cannot hold them (observed live: 66.9k-char blocks 400'd against -c 8192 and the failure poisoned the engine backoff) */
	maxAbstractiveChars: number;
	/** Extractive engine: max chars per candidate segment */
	segmentMaxChars: number;
	/** Extractive engine: max documents per rerank request — larger middles are evenly sampled down (166-doc batches blew the rerank timeout) */
	rerankMaxDocs: number;
	/** Verbatim opening kept in every engine (the problem setup — highest-value span) */
	keepHeadChars: number;
	/** Verbatim closing kept in every engine (the decision — highest-value span) */
	keepTailChars: number;
	/** Wall-clock guard around the abstractive completion call */
	abstractiveTimeoutMs: number;
	/** Wall-clock guard around the rerank call */
	rerankTimeoutMs: number;
	/** Cooldown after an engine failure before it is tried again */
	failBackoffMs: number;
	/** Archive the full original thinking to the ledger (budget.recall retrieval) */
	preserveInLedger: boolean;
}

/** Relevance-aware Layer-4 victim selection — embeds conversation units through
 *  the local /v1/embeddings endpoint (shared with dedup by default), scores
 *  stale units against a focus vector (centroid of the last focusUnits unit
 *  vectors), then reorders archivable merge-blocks so UNRELATED turns leave
 *  first and clearly-related old units survive waves. Degradation is total:
 *  no vectors / endpoint down → exactly today's chronological behavior. */
export interface RelevanceConfig {
	/** Master switch */
	enabled: boolean;
	/** OpenAI-compatible embeddings endpoint (defaults to the dedup endpoint) */
	url: string;
	/** Model alias sent with the request — must match the dedup model for store reuse semantics */
	model: string;
	/** How many trailing units form the task-focus centroid (>=2 vectors required) */
	focusUnits: number;
	/** Stale units with cosine >= this vs the focus are protected from archival (0–1) */
	protectThreshold: number;
	/** Weight of (1 - cosine) in victim priority; ageWeight takes the rest */
	relevanceWeight: number;
	/** Weight of normalised age in victim priority */
	ageWeight: number;
	/** Unrelated units inside the recent window become archivable under pressure; the last unit (current turn) NEVER does */
	pierceRecentWindow: boolean;
	/** Per-unit embed-input clip in chars (bge context is 512 tokens) */
	maxUnitChars: number;
	/** Minimum unembedded units before a background embed pass fires */
	batchSize: number;
	/** Wall-clock guard around the embeddings request */
	timeoutMs: number;
	/** Cooldown after a failed pass before retrying */
	failBackoffMs: number;
}

/** Named tuning presets for the relevance policy file (~/.config/pi_context/relevance-policy.md). */
export const RELEVANCE_PRESETS: Record<"conservative" | "balanced" | "aggressive", Pick<RelevanceConfig, "relevanceWeight" | "ageWeight" | "protectThreshold" | "pierceRecentWindow">> = {
	conservative: { relevanceWeight: 0, ageWeight: 1, protectThreshold: 1.01, pierceRecentWindow: false },
	balanced: { relevanceWeight: 0.65, ageWeight: 0.35, protectThreshold: 0.78, pierceRecentWindow: false },
	aggressive: { relevanceWeight: 0.75, ageWeight: 0.25, protectThreshold: 0.70, pierceRecentWindow: true },
};

export type RelevancePolicyName = keyof typeof RELEVANCE_PRESETS;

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
	/** Layer 4d — dedup (semantic near-duplicate marks over the ledger) */
	dedup: DedupConfig;
	/** Kernel-state snapshots for session resume (Phase 3) */
	kernelSnapshots: KernelSnapshotsConfig;
	/** Pre-compact flush + programmatic compaction on floor-bound entry */
	autoCompact: AutoCompactConfig;
	/** State gates — evidence-based tool_call blocks over the progress disk mirror */
	gates: GatesConfig;
	/** Thinking-token interceptor (generation-side summarisation at message_end) */
	thinkingInterceptor: ThinkingInterceptorConfig;
	/** Relevance-aware Layer-4 victim selection (semantic offload) */
	relevance: RelevanceConfig;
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
		offloadMinBlockTokens: 256, // merge-block alignment — no dust archival, strict chronological runs
		pinFirstUnits: 1, // the original task definition survives every pressure wave
		// Min LLM CALLS between non-deepening Layer-4 waves (prefix-cache batching).
		// Every wave deletes mid-list messages AND re-renders the Living Manifest,
		// breaking the provider's prefix cache; under sustained deficit the deficit
		// re-opens every call, so without this a one-block wave fires per request.
		// 4 = prefix breaks at most every 4th request. Overshoot between waves is
		// bounded: ≥25% deficit deepening and hard overflow both bypass the gate.
		waveMinIntervalCalls: 4,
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

	dedup: {
		enabled: true, // wired day-one; no-ops with backoff while the endpoint is down
		// Endpoint fact, not a policy knob → owned by lib/optional-infra.ts
		// (env PI_INFRA_EMBED_URL → stack.env → this default). loadConfig() resolves
		// the ladder, so a standalone install with no embed sidecar works: the
		// resolver can return "" (= capability off) and dedup no-ops.
		url: INFRA_DEFAULTS.embedUrl,
		model: "bge-small-en-v1.5",
		similarityCap: 0.90,
		// 32 (was 4): every pass structuredClone's + re-saves the growing vec
		// store and cosines against ALL canonicals — at batchSize 4 an active
		// session fired a full-store rewrite every few archived entries, and each
		// batch of embeddings contends with chat inference for CPU on this box.
		// Larger batches = fewer passes; llama-server's --batch-size 1024 already
		// absorbs the physical load. Backlog drains in ~N/32 passes instead of N/4.
		batchSize: 32,
		// 1000 chars ≈ ≤500 tokens even for dense content. llama.cpp clamps
		// bge-small to its 512-token train context regardless of --ctx-size, and
		// llama-server rejects (HTTP 4xx) any embeddings request holding a single
		// input longer than that. At 2000 chars (~635-token clips) EVERY real
		// batch failed — Layer 4d never completed a single embedding run.
		// (llama-embed.service also runs --batch-size 1024 so the physical batch
		// no longer rejects the same inputs with a 500.)
		maxEntryChars: 1000,
		timeoutMs: 30_000,
		failBackoffMs: 15 * 60_000,
	},

	kernelSnapshots: {
		enabled: true,      // activity-based + rate-limited; snapshots never block the request path
		minGapMinutes: 10,
	},

	autoCompact: {
		enabled: false,     // opt-in — verify end-to-end before defaulting on (house style)
		cooldownMs: 10 * 60_000, // must exceed worst-case compact duration → doubles as in-flight guard
		maxPerSession: 3,        // hard cap on storage rewrites per process lifetime; then manual /compact
	},

	gates: {
		enabled: false, // opt-in — verify end-to-end before defaulting on (house style)
		rules: ["deps"],
	},

	thinkingInterceptor: {
		enabled: true, // fail-safe by construction: any engine failure keeps the original
		// Shipped posture: ONE small model (the reranker) serves RAG ranking AND
		// summarisation — the dedicated 3B summarizer unit was decommissioned
		// (boot-time CUDA context blocked suspend; lifecycle outside the stack).
		engine: "extractive",
		// Owned by lib/optional-infra.ts (env PI_INFRA_SUMMARY_URL / _RERANK_URL →
		// stack.env → defaults). The :8084 summarizer unit is deliberately
		// decommissioned — this default exists only so re-enabling the abstractive
		// tier is a config/env change, not a code change; the shipped engine is
		// "extractive", so this URL is never contacted unless someone opts back in.
		summarizerUrl: INFRA_DEFAULTS.summaryUrl,
		summarizerModel: "qwen2.5-coder-3b",
		rerankUrl: INFRA_DEFAULTS.rerankUrl,
		// 1500 chars ≈ 375 tokens — below that a summary saves less than the
		// pointer row + engine round-trip cost. Live session: 3–5k chars/turn.
		minThinkingChars: 1500,
		summaryBudgetChars: 800, // ≈ 200 tokens kept in-session per thinking block
		// ~3k tokens + instruction + output fits the summarizer's 16k context
		// with headroom; blocks beyond this go extractive-first (observed live:
		// a 66.9k-char block 400'd against the sidecar and the failure poisoned
		// the engine backoff for every later block).
		maxAbstractiveChars: 12_000,
		segmentMaxChars: 400,
		// 48 docs × ~400 chars ≈ one rerank pass the 0.6B sidecar answers well
		// inside the timeout; larger middles are evenly sampled down to this.
		rerankMaxDocs: 48,
		keepHeadChars: 200,
		keepTailChars: 200,
		// 10s: a 3B model on a dedicated GPU needs ~2–5s for a ~1k-token prompt
		// + ~200-token output; the bound keeps a wedged sidecar from stalling turns.
		abstractiveTimeoutMs: 10_000,
		// 8s: a full 48-doc batch on the 0.6B reranker is ~1–2s; 3s was blown by
		// the unsampled 166-doc batches that motivated rerankMaxDocs.
		rerankTimeoutMs: 8_000,
		failBackoffMs: 5 * 60_000,
		preserveInLedger: true, // full original stays recallable via budget.recall
	},

	relevance: {
		enabled: true, // total degradation to chronological waves when no vectors exist
		url: INFRA_DEFAULTS.embedUrl, // same sidecar as dedup; resolved by loadConfig()
		model: "bge-small-en-v1.5",
		focusUnits: 3,
		protectThreshold: 0.78,
		relevanceWeight: 0.65,
		ageWeight: 0.35,
		pierceRecentWindow: false, // aggressive posture only (see relevance-policy.md)
		maxUnitChars: 1000, // same clip as dedup — bge's 512-token clamp
		batchSize: 8, // in-view units accumulate slowly; 8 keeps latency-to-coverage low
		timeoutMs: 30_000,
		failBackoffMs: 15 * 60_000,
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

/**
 * Config file path — resolved by lib/config-paths.ts, the ONE owner of A's config
 * namespace. Was resolved here (and in three other files) against /pi_stack; the
 * SPLIT-PLAN §S3 move to /pi_context is a namespace change, so it belongs in the
 * resolver, not in every reader. Null only when no XDG base dir resolves.
 * The returned path may not exist yet — it is the canonical location to read from
 * or create (the resolver prefers an existing file in the new dir, then the legacy
 * dir, then the new dir as the canonical target).
 */
export function getConfigFilePath(): string | null {
	return configFilePath("config.json");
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
		log.warn(`[context-budget] ⚠️ Example config not loaded: ${(err as Error).message}`);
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
		log.warn(`[context-budget] Legacy config migration skipped: ${String(err)}`);
		return; // unreadable legacy file → nothing to migrate
	}
	if (!st.isFile()) return;

	const target = getConfigFilePath();
	if (!target) return;

	if (fs.existsSync(target)) {
		log.warn(
			`[context-budget] ⚠️ Existing config at ${target}; leaving legacy ${legacy} in place ` +
			`(not clobbering newer data already in place).`,
		);
		 return; // don't clobber newer file already in place
	}

	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(legacy, target);
		log.warn(`[context-budget] Migrated legacy config from ${legacy} to ${target}`);
	} catch (err) {
		log.warn(`[context-budget] ⚠️ Failed to migrate legacy config to ${target}: ${(err as Error).message}`);
		 return;
	}

	// Best-effort removal of the source now that it's safely copied. Try/catch so a failed
	// unlink never breaks an otherwise-successful migration (matches offload-dir copy semantics).
	try {
		fs.rmSync(legacy, { force: true });
	} catch (err) {
		log.warn(`[context-budget] ⚠️ Left legacy config at ${legacy}: ${(err as Error).message}`);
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
	// Directory-level rename, pi_stack/ → pi_context/, one-release window, per file.
	// Once-guarded in the resolver, so several extensions loading config in one pi
	// process migrate exactly once. Never clobbers a file already at the target and
	// never throws — a layout that cannot be migrated must not stop config loading.
	migrateLegacyAConfig(undefined, undefined, fs as never, (m) => log.warn(`[context-budget] ⚠️ ${m}`));

	const filePath = getConfigFilePath();
	if (!filePath) return structuredClone(DEFAULT_CONFIG);

	let user: Partial<ContextBudgetConfig> = {};
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		user = JSON.parse(raw) as Partial<ContextBudgetConfig>;
	} catch (err) {
		log.warn(
			`[context-budget] ⚠️ Failed to load config from ${filePath}: ${(err as Error).message}. Using defaults.`,
		);
		user = {};
	}

	// Layered merge, lowest → highest precedence:
	//   DEFAULT_CONFIG (base) < EXAMPLE_CONFIG (documented recommended values)
	//   < USER config (actual overrides).
	// Endpoint URLs are NOT part of that ladder — they are resolved separately
	// from the user's EXPLICIT values only (see resolveInfraEndpoints), so env /
	// stack.env / defaults stay reachable.
	return resolveInfraEndpoints(mergeDefaults(DEFAULT_CONFIG, { ...EXAMPLE_CONFIG, ...user }), user);
}

// NOTE (2026-08-27 cleanup): the former saveConfig() export was removed — zero callers anywhere in the repo.
// Re-add a config writer only if/when a /budget --save CLI surface actually ships.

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
		log.warn("[context-budget] ⚠️ warning threshold must be < critical — resetting to defaults.");
		return structuredClone(DEFAULT_CONFIG);
	}
	if (merged.thresholds.recoveryLine >= merged.thresholds.warning) {
		log.warn(
			"[context-budget] ⚠️ recovery line must be below warning for hysteresis — clamping recovery to 0.65.",
		);
		merged.thresholds.recoveryLine = Math.min(0.65, merged.thresholds.warning - 0.1);
	}
	if (
		!Number.isFinite(merged.thresholds.mitigationTarget) ||
		merged.thresholds.mitigationTarget <= 0 ||
		merged.thresholds.mitigationTarget >= merged.thresholds.warning
	) {
		log.warn(
			"[context-budget] ⚠️ mitigation target must be a finite number below warning — clamping to default.",
		);
		merged.thresholds.mitigationTarget = Math.min(
			DEFAULT_CONFIG.thresholds.mitigationTarget,
			merged.thresholds.warning - 0.1,
		);
	}
	if (!Number.isFinite(merged.compression.offloadMinBlockTokens) || merged.compression.offloadMinBlockTokens < 0) {
		log.warn("[context-budget] ⚠️ offloadMinBlockTokens must be ≥ 0 — resetting to default.");
		merged.compression.offloadMinBlockTokens = DEFAULT_CONFIG.compression.offloadMinBlockTokens;
	}
	if (!Number.isFinite(merged.compression.pinFirstUnits) || merged.compression.pinFirstUnits < 0) {
		log.warn("[context-budget] ⚠️ pinFirstUnits must be ≥ 0 — resetting to default.");
		merged.compression.pinFirstUnits = DEFAULT_CONFIG.compression.pinFirstUnits;
	}
	if (!Number.isFinite(merged.compression.waveMinIntervalCalls) || merged.compression.waveMinIntervalCalls < 1) {
		log.warn("[context-budget] ⚠️ waveMinIntervalCalls must be ≥ 1 — resetting to default.");
		merged.compression.waveMinIntervalCalls = DEFAULT_CONFIG.compression.waveMinIntervalCalls;
	}
	if (
		!Number.isFinite(merged.dedup.similarityCap) ||
		merged.dedup.similarityCap <= 0 ||
		merged.dedup.similarityCap > 1
	) {
		log.warn("[context-budget] ⚠️ dedup.similarityCap must be in (0, 1] — resetting to default.");
		merged.dedup.similarityCap = DEFAULT_CONFIG.dedup.similarityCap;
	}
	if (!Number.isFinite(merged.dedup.batchSize) || merged.dedup.batchSize < 1) {
		log.warn("[context-budget] ⚠️ dedup.batchSize must be ≥ 1 — resetting to default.");
		merged.dedup.batchSize = DEFAULT_CONFIG.dedup.batchSize;
	}
	// "" is a VALID value here: it means "unresolved — ask the registry" and is
	// what a malformed URL resets TO, so an operator env override still wins over
	// a hard-coded default. resolveInfraEndpoints() fills it in afterwards.
	if (typeof merged.dedup.url !== "string" || (merged.dedup.url !== "" && !/^https?:\/\//.test(merged.dedup.url))) {
		log.warn("[context-budget] ⚠️ dedup.url must be an http(s) URL — deferring to lib/optional-infra.");
		merged.dedup.url = "";
	}
	if (typeof merged.autoCompact.enabled !== "boolean") {
		log.warn("[context-budget] ⚠️ autoCompact.enabled must be a boolean — resetting to default.");
		merged.autoCompact.enabled = DEFAULT_CONFIG.autoCompact.enabled;
	}
	if (!Number.isFinite(merged.autoCompact.cooldownMs) || merged.autoCompact.cooldownMs < 10_000) {
		log.warn("[context-budget] ⚠️ autoCompact.cooldownMs must be ≥ 10s (below that it can't serve as the in-flight guard) — resetting to default.");
		merged.autoCompact.cooldownMs = DEFAULT_CONFIG.autoCompact.cooldownMs;
	}
	if (!Number.isFinite(merged.autoCompact.maxPerSession) || merged.autoCompact.maxPerSession < 1) {
		log.warn("[context-budget] ⚠️ autoCompact.maxPerSession must be ≥ 1 — resetting to default.");
		merged.autoCompact.maxPerSession = DEFAULT_CONFIG.autoCompact.maxPerSession;
	}
	// triggerUtilization defaults to the budget-manager's critical line so B″ fires on REAL capacity
	// pressure, not at the mitigation target (see AutoCompactConfig docs). Deliberately NOT a static
	// default/example key — it must track thresholds.critical when the user retunes their lines.
	const triggerUtilization = merged.autoCompact.triggerUtilization;
	if (triggerUtilization === undefined || !Number.isFinite(triggerUtilization) || triggerUtilization <= 0 || triggerUtilization > 1) {
		if (triggerUtilization !== undefined) log.warn("[context-budget] ⚠️ autoCompact.triggerUtilization must be in (0, 1] — falling back to thresholds.critical.");
		merged.autoCompact.triggerUtilization = merged.thresholds.critical;
	}
	clampThinkingInterceptor(merged);
	clampRelevance(merged);

	return merged;
}

function clampThinkingInterceptor(merged: ContextBudgetConfig): void {
	const d = DEFAULT_CONFIG.thinkingInterceptor;
	const t = merged.thinkingInterceptor;
	if (typeof t.enabled !== "boolean") {
		log.warn("[context-budget] ⚠️ thinkingInterceptor.enabled must be a boolean — resetting to default.");
		t.enabled = d.enabled;
	}
	if (t.engine !== "auto" && t.engine !== "abstractive" && t.engine !== "extractive") {
		log.warn("[context-budget] ⚠️ thinkingInterceptor.engine must be auto|abstractive|extractive — resetting to default.");
		t.engine = d.engine;
	}
	for (const key of ["summarizerUrl", "rerankUrl"] as const) {
		if (typeof t[key] !== "string" || (t[key] !== "" && !/^https?:\/\//.test(t[key]))) {
			log.warn(`[context-budget] ⚠️ thinkingInterceptor.${key} must be an http(s) URL — deferring to lib/optional-infra.`);
			t[key] = ""; // unresolved → resolveInfraEndpoints() decides (empty also = capability off)
		}
	}
	for (const key of ["minThinkingChars", "summaryBudgetChars", "maxAbstractiveChars", "segmentMaxChars", "rerankMaxDocs", "keepHeadChars", "keepTailChars", "abstractiveTimeoutMs", "rerankTimeoutMs", "failBackoffMs"] as const) {
		if (!Number.isFinite(t[key]) || t[key] < 0) {
			log.warn(`[context-budget] ⚠️ thinkingInterceptor.${key} must be a finite number ≥ 0 — resetting to default.`);
			t[key] = d[key];
		}
	}
	if (typeof t.preserveInLedger !== "boolean") {
		log.warn("[context-budget] ⚠️ thinkingInterceptor.preserveInLedger must be a boolean — resetting to default.");
		t.preserveInLedger = d.preserveInLedger;
	}
}

function clampRelevance(merged: ContextBudgetConfig): void {
	const d = DEFAULT_CONFIG.relevance;
	const r = merged.relevance;
	if (typeof r.enabled !== "boolean") {
		log.warn("[context-budget] ⚠️ relevance.enabled must be a boolean — resetting to default.");
		r.enabled = d.enabled;
	}
	if (typeof r.url !== "string" || (r.url !== "" && !/^https?:\/\//.test(r.url))) {
		log.warn("[context-budget] ⚠️ relevance.url must be an http(s) URL — deferring to lib/optional-infra.");
		r.url = ""; // unresolved → resolveInfraEndpoints() decides
	}
	for (const key of ["focusUnits", "batchSize"] as const) {
		if (!Number.isFinite(r[key]) || r[key] < 1) {
			log.warn(`[context-budget] ⚠️ relevance.${key} must be ≥ 1 — resetting to default.`);
			r[key] = d[key];
		}
	}
	for (const key of ["protectThreshold", "relevanceWeight", "ageWeight"] as const) {
		if (!Number.isFinite(r[key]) || r[key] < 0 || r[key] > 1.01) {
			log.warn(`[context-budget] ⚠️ relevance.${key} must be in [0, 1.01] — resetting to default.`);
			r[key] = d[key];
		}
	}
	// Weights only make sense as a pair — normalise instead of rejecting so a
	// policy file tweaking one still yields a sane blend.
	const wsum = r.relevanceWeight + r.ageWeight;
	if (!Number.isFinite(wsum) || wsum <= 0) {
		r.relevanceWeight = d.relevanceWeight;
		r.ageWeight = d.ageWeight;
	} else if (Math.abs(wsum - 1) > 1e-9) {
		r.relevanceWeight = r.relevanceWeight / wsum;
		r.ageWeight = r.ageWeight / wsum;
	}
	if (typeof r.pierceRecentWindow !== "boolean") {
		log.warn("[context-budget] ⚠️ relevance.pierceRecentWindow must be a boolean — resetting to default.");
		r.pierceRecentWindow = d.pierceRecentWindow;
	}
	for (const key of ["maxUnitChars", "timeoutMs", "failBackoffMs"] as const) {
		if (!Number.isFinite(r[key]) || r[key] < 0) {
			log.warn(`[context-budget] ⚠️ relevance.${key} must be a finite number ≥ 0 — resetting to default.`);
			r[key] = d[key];
		}
	}
}

// ---------------------------------------------------------------------------
// Endpoint resolution (lib/optional-infra.ts owns the facts)
// ---------------------------------------------------------------------------

/**
 * Fill in the four endpoint URLs from the optional-infra registry.
 *
 * `user` is the RAW parsed config file, and only a non-empty URL found there
 * counts as user intent. That distinction matters: DEFAULT_CONFIG and
 * config.example.json also carry URL strings, and if those were treated as
 * "the user's value" they would outrank `PI_INFRA_*` env vars and llama-infra's
 * stack.env — which is exactly the coupling this seam removes. An empty string
 * anywhere means "unresolved / capability off", never a URL to dial.
 *
 * Applied AFTER validation so the validators can reject a malformed string
 * without ever needing to know what the right endpoint is.
 */
export function resolveInfraEndpoints(
	cfg: ContextBudgetConfig,
	user: Partial<ContextBudgetConfig> = {},
	env: NodeJS.ProcessEnv = process.env,
): ContextBudgetConfig {
	cfg.dedup.url = infraEndpoint("embedUrl", user.dedup?.url, env);
	cfg.relevance.url = infraEndpoint("embedUrl", user.relevance?.url, env);
	cfg.thinkingInterceptor.rerankUrl = infraEndpoint("rerankUrl", user.thinkingInterceptor?.rerankUrl, env);
	cfg.thinkingInterceptor.summarizerUrl = infraEndpoint("summaryUrl", user.thinkingInterceptor?.summarizerUrl, env);
	return cfg;
}

/** True when an endpoint field resolved to "" — the capability is OFF by design. */
export function endpointDisabled(url: string | undefined): boolean {
	return !url || url.trim() === "";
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

// NOTE (2026-08-27 cleanup): the former validateConfig() export was removed — zero callers anywhere in the repo.
// Runtime config safety is fully covered by mergeDefaults()'s load-time clamping (warning<critical, recovery<warning,
// mitigationTarget finite & < warning). Re-add a validator only if/when a /budget --validate CLI surface ships.

// ---------------------------------------------------------------------------
// Relevance policy metadata file (~/.config/pi_context/relevance-policy.md)
// ---------------------------------------------------------------------------

/** Path of the policy metadata file; null when no XDG base dir resolves.
 *  Same resolver as config.json — one directory name, one owner (SPLIT-PLAN §S3). */
export function relevancePolicyPath(): string | null {
	return configFilePath("relevance-policy.md");
}

/**
 * Extract the first ```pi-relevance fenced JSON block from policy markdown.
 * Returns null when absent/malformed (the caller warns once and ignores).
 */
export function parseRelevancePolicyMd(text: string): { policy?: string; overrides?: Record<string, unknown> } | null {
	const fence = /```pi-relevance\s*\n([\s\S]*?)```/.exec(text);
	if (!fence) return null;
	try {
		const parsed = JSON.parse(fence[1]) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const { policy, ...overrides } = parsed;
		if (policy !== undefined && typeof policy !== "string") return null;
		return { policy: policy as string | undefined, overrides };
	} catch {
		return null;
	}
}

interface PolicyFileSnapshot { mtimeMs: number; size: number }
let policyWarned = false;
let policyCache: { key: string; snap: PolicyFileSnapshot | null; cfg: RelevanceConfig; source: string } | null = null;

/**
 * Effective relevance config: cfg.relevance overlaid by the policy metadata
 * file (preset first, then explicit knob overrides — explicit wins), then
 * re-clamped. Precedence: DEFAULT < config.example.json < config.json <
 * relevance-policy.md, applied to the relevance section only. mtime-cached so
 * per-call resolution stays cheap; malformed files warn once and are ignored.
 */
export function resolveRelevanceConfig(cfg: ContextBudgetConfig): { config: RelevanceConfig; source: string } {
	const file = relevancePolicyPath();
	if (!file) return { config: cfg.relevance, source: "config" };

	let snap: PolicyFileSnapshot | null = null;
	let text: string | null = null;
	try {
		const st = fs.statSync(file);
		snap = { mtimeMs: st.mtimeMs, size: st.size };
		if (policyCache && policyCache.key === file && policyCache.snap && policyCache.snap.mtimeMs === snap.mtimeMs && policyCache.snap.size === snap.size) {
			return { config: policyCache.cfg, source: policyCache.source };
		}
		text = fs.readFileSync(file, "utf8");
	} catch {
		// ENOENT is the normal "no policy file" case — config stands, no warning.
		if (policyCache && policyCache.key === file && policyCache.snap === null) {
			return { config: policyCache.cfg, source: policyCache.source };
		}
	}

	const base = structuredClone(cfg.relevance);
	let source = "config";
	if (text !== null) {
		const parsedPolicy = parseRelevancePolicyMd(text);
		if (parsedPolicy) {
			const presetName = parsedPolicy.policy as RelevancePolicyName | undefined;
			if (presetName !== undefined) {
				const preset = RELEVANCE_PRESETS[presetName];
				if (preset) {
					Object.assign(base, preset);
					source = `policy:${presetName}`;
				} else if (!policyWarned) {
					policyWarned = true;
					log.warn(`[context-budget] ⚠️ relevance-policy.md: unknown policy "${presetName}" (expected conservative|balanced|aggressive) — ignoring file.`);
				}
			}
			for (const [key, value] of Object.entries(parsedPolicy.overrides ?? {})) {
				if (key === "policy") continue;
				if (!(key in base) || value === null || value === undefined) continue;
				if (typeof (base as any)[key] === typeof value) {
					(base as any)[key] = value;
					source = source === "config" ? "policy" : `${source}+${key}`;
				} else if (!policyWarned) {
					policyWarned = true;
					log.warn(`[context-budget] ⚠️ relevance-policy.md: override "${key}" has wrong type — ignored.`);
				}
			}
		} else if (!policyWarned) {
			policyWarned = true;
			log.warn(`[context-budget] ⚠️ relevance-policy.md present but has no valid \`\`\`pi-relevance JSON block — ignoring file.`);
		}
	}

	// Always clamp the EFFECTIVE config (idempotent, cheap) — the resolve call
	// is the last place user input can enter, same contract as loadConfig.
	const holder = { relevance: base } as ContextBudgetConfig;
	clampRelevance(holder);
	const result = { config: holder.relevance, source };
	policyCache = { key: file, snap, cfg: holder.relevance, source };
	return result;
}

// ---------------------------------------------------------------------------
// Public API surface
// ---------------------------------------------------------------------------

export type { ContextBudgetConfig as Config }; // convenience alias for imports
