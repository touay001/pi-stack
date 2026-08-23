/**
 * Pi extension helper: multi-provider token counting abstraction.
 *
 * Routes text through a model-family-aware char→token ratio so the rest of
 * the budget subsystem can count without caring whether it's GPT-4o, Claude,
 * or a local llama/qwen model. BPE merges differ per family, so one universal
 * ratio would be systematically wrong at the boundaries.
 *
 * Accuracy model (decided 2026-08-20, see ARCHITECTURE.md §4.4):
 *
 *   - Pre-request counting is ALWAYS ratio-based. The house rule for
 *     ~/.pi/agent/extensions/ is node-builtins-only at runtime, so tiktoken /
 *     tokenizers.js cannot be loaded here. Ratios are calibrated per family
 *     and carry ±15% worst case — the 5% safety margin in the budget ledger
 *     exists to absorb exactly this error.
 *   - EXACT counts arrive with provider responses (usage accounting). The
 *     budget manager anchors its ledger to those reported figures via
 *     ctx.getContextUsage() / message_end, so ratio error never compounds
 *     across turns — it only affects the current pre-request projection.
 *
 * Provider detection uses model-name prefix heuristics because the runtime
 * may not expose explicit provider metadata alongside model IDs. Unknown
 * names fall back to the generic ratio rather than failing.
 */

// ---------------------------------------------------------------------------
// Provider enum & router lookup table
// ---------------------------------------------------------------------------

export enum TokenProvider {
	OPENAI = "openai", // gpt-* family
	ANTHROPIC = "anthropic", // claude-* family
	OLLAMA = "ollama", // llama*, qwen*, mistral* local models
	LOCAL_CUSTOM = "local_custom", // vendor-specific quantized variants
}

interface ProviderRouterEntry {
	/** Prefix match used to identify provider from model ID string */
	prefixes: string[];
	defaultProvider: TokenProvider;
}

const PROVIDER_ROUTERS: ProviderRouterEntry[] = [
	{
		prefixes: ["gpt-", "chatgpt-", "o1-", "o3-", "o4-"],
		defaultProvider: TokenProvider.OPENAI,
	},
	{
		prefixes: ["claude-", "haiku-", "sonnet-", "opus-"],
		defaultProvider: TokenProvider.ANTHROPIC,
	},
	{
		prefixes: ["llama", "qwen", "mistral", "codellama", "deepseek", "phi-", "gemma"],
		defaultProvider: TokenProvider.OLLAMA,
	},
];

/**
 * Detect which tokenizer family fits best based on supplied model identifier.
 *
 * Returns null when no known pattern matches — callers use the generic
 * fallback ratio in that case (never abort).
 */
export function detectProvider(modelId: string): TokenProvider | null {
	const lower = modelId.toLowerCase();
	for (const entry of PROVIDER_ROUTERS) {
		for (const prefix of entry.prefixes) {
			if (lower.startsWith(prefix)) return entry.defaultProvider;
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Calibrated char→token ratios (tokens ≈ chars × ratio)
// ---------------------------------------------------------------------------

const RATIO_OPENAI = 0.275; // gpt-* family
const RATIO_ANTHROPIC = 0.325; // different byte-fallback handling
const RATIO_LOCAL = 0.4; // subword vocab varies; conservative high side
const RATIO_GENERIC_FALLBACK = 0.35; // safe middle ground when unknown

export function ratioForProvider(provider: TokenProvider | null): number {
	switch (provider) {
		case TokenProvider.OPENAI:
			return RATIO_OPENAI;
		case TokenProvider.ANTHROPIC:
			return RATIO_ANTHROPIC;
		case TokenProvider.OLLAMA:
		case TokenProvider.LOCAL_CUSTOM:
			return RATIO_LOCAL;
		default:
			return RATIO_GENERIC_FALLBACK;
	}
}

export function ratioForModel(modelId: string): number {
	return ratioForProvider(detectProvider(modelId));
}

// ---------------------------------------------------------------------------
// Public API surface
// ---------------------------------------------------------------------------

/**
 * Estimate the token count of `text` for the given model using the family
 * ratio. Always succeeds — unknown models use the generic ratio.
 *
 * This is the highest-fidelity counting available without a bundled tokenizer
 * (see module doc). Budget-critical decisions additionally rely on the
 * ledger's safety margin; the ledger itself is anchored to provider-reported
 * usage, not to this function.
 */
export function countTokens(text: string, modelId: string): number {
	if (!text) return 0;
	return Math.ceil(text.length * ratioForModel(modelId));
}

/** Char-count based estimate when the raw text is not retained. */
export function countFromCharLength(chars: number, modelId: string): number {
	if (chars <= 0) return 0;
	return Math.ceil(chars * ratioForModel(modelId));
}
