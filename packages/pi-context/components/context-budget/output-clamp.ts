import { log } from "@pi-context/core/lib/log.js";
/**
 * Output-allowance re-clamp (before_provider_request) — pure decision logic.
 *
 * pi clamps max_tokens as: contextWindow − estimateContextTokens(context)
 * − 4096. That estimate anchors on the LAST assistant's reported usage, which
 * counts its OUTPUT-side thinking — tokens that, for local llama providers,
 * never re-enter the prompt. Two observed failure shapes:
 *
 *   1. Post-offload collapse: the anchor still reflects the pre-offload
 *      context → max_tokens = 1 → one-token "length" truncations.
 *   2. Thinking-inflated depression (live 2026-11-06): two consecutive
 *      13.5k/21.3k-output turns inflated the anchor to ~79.5k against a real
 *      ~34k prompt → max_tokens = 18,793 → a large `edit` diff cut mid-arguments
 *      ("Tool call was not executed: the response hit the output token limit").
 *
 * The re-clamp recomputes the allowance from the REAL request payload
 * (chars/4 over messages+tools+system, with the inflation correction) and
 * overrides pi's value whenever the real headroom allows MORE — a pure
 * upward clamp; it never lowers a healthy value.
 */

/** Re-clamp policy knobs — mirrors CONFIG in index.ts (single source: index). */
export interface OutputClampConfig {
	outputTokenFloor: number;
	outputTokenCap: number;
	outputSafetyTokens: number;
	promptEstimateCorrection: number;
}

export interface OutputClampDecision {
	/** The raised value to send, or null when pi's clamp stands. */
	fixed: number | null;
	/** Diagnostics for the one-shot log line. */
	promptEstimate: number;
	available: number;
}

/** Estimate the prompt actually being sent, in tokens. Exported for tests. */
export function estimatePayloadTokens(payload: { messages?: unknown; tools?: unknown; system?: unknown }, correction: number): number {
	let chars = JSON.stringify(payload.messages ?? []).length;
	if (Array.isArray(payload.tools)) chars += JSON.stringify(payload.tools).length;
	if (typeof payload.system === "string") chars += payload.system.length;
	return Math.ceil((chars / 4) * correction);
}

/**
 * Decide the output-token override for one request.
 * `current` is pi's clamp for the request; pure function of the numbers.
 */
export function computeOutputClamp(
	current: number,
	payload: { messages?: unknown; tools?: unknown; system?: unknown },
	window: number,
	cfg: OutputClampConfig,
): OutputClampDecision {
	const promptEstimate = estimatePayloadTokens(payload, cfg.promptEstimateCorrection);
	if (window <= 0) return { fixed: null, promptEstimate, available: 0 };
	const available = window - promptEstimate - cfg.outputSafetyTokens;
	if (available <= 0) return { fixed: null, promptEstimate, available }; // genuinely full — pi's clamp stands
	const fixed = Math.floor(Math.min(cfg.outputTokenCap, available));
	if (fixed <= current) return { fixed: null, promptEstimate, available }; // pi already allows at least this much
	return { fixed, promptEstimate, available };
}
