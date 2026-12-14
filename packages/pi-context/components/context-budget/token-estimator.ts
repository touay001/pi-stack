/**
 * Pi extension helper: three-tier token estimator balancing accuracy vs cost.
 *
 * Implements the tiered estimation strategy described in ARCHITECTURE.md §4.4.
 * The manager starts cheap and only refines when decisions demand precision —
 * avoiding per-source work on every request when most inputs are tiny.
 *
 * Tier progression logic:
 *   Tier 1 categorization runs FIRST across all sources → bucket + buffered
 *     per-source estimate (finite; conservative upper side).
 *   If the running sum is non-trivial or any source lands in the LARGE
 *     bucket, sources promote to Tier 2 (model-family char ratio refinement).
 *   Tier 3 re-counts every content-bearing source with the family ratio and
 *     replaces bucketed estimates — used only when the total approaches the
 *     budget boundary, so the final decision rests on the tightest numbers
 *     available without a bundled tokenizer (see token-counter.ts for why).
 *
 * Exact provider-reported usage never flows through here: the budget manager
 * anchors its ledger to ctx.getContextUsage() on the response path. This
 * module only projects the CURRENT request before it is sent.
 */
import { countTokens, detectProvider, ratioForProvider } from "./token-counter.js";

// ---------------------------------------------------------------------------
// Bucket thresholds & per-source records
// ---------------------------------------------------------------------------

enum SourceSizeBucket {
	SMALL = "small", // < 1K estimated tokens
	MEDIUM = "medium", // 1–5K estimated tokens
	LARGE = "large", // > 5K estimated tokens
}

/** Tier-1 buffer applied to per-source estimates (err toward over-protection). */
const TIER1_BUFFER = 1.2;
/** Tier-2/3 refinement buffer for medium/large sources. */
const TIER2_BUFFER = 1.1;

interface EstimatedSource {
	name: string; // human-readable label ("system prompt", "turn 12 tool result", …)
	content: string | null; // raw text, or null when only a length hint exists
	lengthHint?: number; // char count when content is not retained
	bucket?: SourceSizeBucket; // assigned by the Tier 1 pass
	estimatedCount?: number; // populated progressively through tiers
	exactCount?: number; // set when a source was fully re-counted (Tier 3)
}

// ---------------------------------------------------------------------------
// Tier implementations
// ---------------------------------------------------------------------------

/**
 * Tier 1 — Categorical bucketing. Instant execution, coarse grouping.
 * Assigns a buffered per-source estimate from char length alone (generic
 * ratio) and classifies each source into a size bucket. All estimates are
 * finite — bucket membership never feeds Infinity into sums.
 */
function tier1Categorize(sources: EstimatedSource[], genericRatio: number): void {
	for (const source of sources) {
		const chars = source.content !== null ? source.content.length : (source.lengthHint ?? 0);
		const estTokens = Math.ceil(chars * genericRatio * TIER1_BUFFER);
		source.bucket = classifyByEstimate(estTokens);
		source.estimatedCount = estTokens;
	}
}

/**
 * Tier 2 — Character heuristic refinement. Fast (~0.1ms), ±15% error margin.
 * Re-estimates sources with the provider-specific ratio instead of the
 * generic one. Good enough for early-warning decisions.
 */
function tier2Heuristic(sources: EstimatedSource[], modelId: string, bufferMultiplier = TIER2_BUFFER): void {
	const ratio = ratioForProvider(detectProvider(modelId));
	for (const source of sources) {
		if (source.exactCount !== undefined) continue;
		const chars = source.content !== null ? source.content.length : (source.lengthHint ?? 0);
		const refined = Math.ceil(chars * ratio);
		source.estimatedCount =
			source.bucket === SourceSizeBucket.SMALL ? refined : Math.ceil(refined * bufferMultiplier);
	}
}

/**
 * Tier 3 — Full per-source re-count. Most thorough available without a
 * bundled tokenizer; replaces bucketed estimates with tight class-aware
 * ratio counts (M1 — CJK/multibyte corrections, see token-counter.ts) for
 * every content-bearing source so boundary decisions rest on the best
 * numbers we can produce.
 */
function tier3ExactCount(sources: EstimatedSource[], modelId: string): void {
	for (const source of sources) {
		if (source.exactCount !== undefined) continue;
		if (source.content !== null) {
			source.exactCount = countTokens(source.content, modelId);
			source.estimatedCount = undefined;
		} else if (typeof source.lengthHint === "number") {
			source.exactCount = Math.ceil(source.lengthHint * ratioForProvider(detectProvider(modelId)));
		}
	}
}

// ---------------------------------------------------------------------------
// Helper utilities
// ---------------------------------------------------------------------------

function classifyByEstimate(tokens: number): SourceSizeBucket {
	if (tokens < 1000) return SourceSizeBucket.SMALL;
	if (tokens <= 5000) return SourceSizeBucket.MEDIUM;
	return SourceSizeBucket.LARGE;
}

function hasLargeBuckets(sources: EstimatedSource[]): boolean {
	return sources.some((s) => s.bucket === SourceSizeBucket.LARGE);
}

function sumSources(sources: EstimatedSource[]): number {
	return sources.reduce((acc, s) => acc + (s.exactCount ?? s.estimatedCount ?? 0), 0);
}

// ---------------------------------------------------------------------------
// Public orchestration entry point
// ---------------------------------------------------------------------------

export interface EstimationResult {
	totalEstimatedTokens: number;
	breakdown: Map<string, number>; // source name → token count used
	tierUsed: "tier1" | "tier2" | "tier3";
	needsExactValidation: boolean; // true if approaching budget boundary
}

/**
 * Main estimator API. Caller supplies named content sources plus the target
 * model identifier. Returns an aggregated estimate with metadata describing
 * confidence level and whether the total sits near the budget boundary.
 *
 * `contextWindowCapacity` is the RAW window size; the safety margin is
 * applied here to derive the usable budget (matching ARCHITECTURE.md §6).
 */
export async function estimateTotalInput(
	sources: Array<{ name: string; content?: string | null; lengthHint?: number }>,
	modelId: string,
	contextWindowCapacity: number,
	safetyMarginPct = 0.05,
	tier2BufferMultiplier = TIER2_BUFFER,
): Promise<EstimationResult> {
	const working: EstimatedSource[] = sources.map((s) => ({
		name: s.name,
		content: s.content ?? null,
		lengthHint: s.lengthHint,
	}));

	// Phase A: quick categorical scan via Tier 1 (generic ratio + buffer).
	tier1Categorize(working, ratioForProvider(null));
	let runningSum = sumSources(working);

	// Phase B: promote through Tier 2 when the total is non-trivial.
	let tierUsed: EstimationResult["tierUsed"] = "tier1";
	if (runningSum > 2000 || hasLargeBuckets(working)) {
		tier2Heuristic(working, modelId, tier2BufferMultiplier);
		runningSum = sumSources(working);
		tierUsed = "tier2";
	}

	// Phase C: final validation pass only when close to usable capacity.
	const effectiveBudget = contextWindowCapacity * (1 - safetyMarginPct);
	const needsExactValidation = effectiveBudget > 0 && runningSum / effectiveBudget > 0.75;
	if (needsExactValidation) {
		tier3ExactCount(working, modelId);
		runningSum = sumSources(working);
		tierUsed = "tier3";
	}

	const breakdown = new Map<string, number>();
	for (const src of working) {
		breakdown.set(src.name, src.exactCount ?? src.estimatedCount ?? 0);
	}

	return { totalEstimatedTokens: runningSum, breakdown, tierUsed, needsExactValidation };
}

// ---------------------------------------------------------------------------
// Tier 0 — exact server-side counting seam (optional, server-agnostic)
// ---------------------------------------------------------------------------

/**
 * When the serving backend exposes a tokenize endpoint (llama.cpp mainline:
 * POST /tokenize {"content": "..."} → {"tokens": [...]}; vLLM: /tokenize),
 * count the working view with the server's own tokenizer instead of the
 * chars/4 heuristic. Strata's wrapper implements neither path — that is why
 * this is an opt-in URL (PI_INFRA_TOKENIZE_URL, default "" = off), never an
 * assumed endpoint.
 *
 * Fail-safe by contract: ANY failure (off, unreachable, non-200, shape drift,
 * timeout) returns null and the caller keeps its heuristic — counting must
 * never block or break the LLM call. A failed endpoint is remembered per-URL
 * for the session so a dead backend costs one timeout, not one per request.
 * Successful counts are cached by content hash: the working array is a
 * structuredClone per LLM call and usually identical between calls.
 */
const tokenizeCountCache = new Map<string, number>();
const tokenizeDeadUrls = new Set<string>();
const TOKENIZE_TIMEOUT_MS = 3_000;
const TOKENIZE_CACHE_MAX = 32;

function djb2(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return `${h}:${s.length}`;
}

export async function exactTokensViaTokenize(url: string, text: string): Promise<number | null> {
	if (!url || !text || tokenizeDeadUrls.has(url)) return null;
	const key = djb2(text);
	const cached = tokenizeCountCache.get(key);
	if (cached !== undefined) return cached;
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), TOKENIZE_TIMEOUT_MS);
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ content: text }),
				signal: controller.signal,
			});
			if (!res.ok) {
				tokenizeDeadUrls.add(url);
				return null;
			}
			const data = (await res.json()) as { tokens?: unknown; count?: unknown };
			const n = Array.isArray(data.tokens)
				? data.tokens.length
				: typeof data.count === "number"
					? data.count
					: null;
			if (n === null || !Number.isFinite(n) || n < 0) {
				tokenizeDeadUrls.add(url);
				return null;
			}
			if (tokenizeCountCache.size >= TOKENIZE_CACHE_MAX) {
				tokenizeCountCache.delete(tokenizeCountCache.keys().next().value as string);
			}
			tokenizeCountCache.set(key, n);
			return n;
		} finally {
			clearTimeout(timer);
		}
	} catch {
		tokenizeDeadUrls.add(url);
		return null;
	}
}
