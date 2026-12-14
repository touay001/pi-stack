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
 *   - M1 (multibyte correction) delivered 2026-08-26: countTokens applies
 *     per-class rates on top of the family ratio for CJK ideographs / kana /
 *     Hangul / fullwidth forms (~1 token/char) and emoji/pictographs
 *     (~2 tokens/char) — the classes where plain chars×ratio under-counts by
 *     2-3× via byte-fallback encoding. Exact bundled-tokenizer BPE counting
 *     remains out of scope (node-builtins-only); the residual ±15% band now
 *     applies to non-special-class text only.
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
// Codepoint-class corrections (M1 — multibyte/CJK-aware counting)
// ---------------------------------------------------------------------------

/**
 * The family ratios above are calibrated for ASCII-dominant text. They
 * systematically under-count CJK / emoji traffic, where BPE byte-fallback
 * encoding costs about 1-2 tokens per character instead of ~0.35. These
 * per-class rates replace the ratio share for the affected codepoints —
 * deliberately conservative, since budget decisions prefer over-estimation.
 */
const CJK_TOKENS_PER_CHAR = 1.0; // common ideographs / kana / Hangul ≈ 1 token each
const FULLWIDTH_TOKENS_PER_CHAR = 1.0; // fullwidth forms ≈ 1 token each
const SYMBOL_TOKENS_PER_CHAR = 2.0; // emoji / pictographs: byte fallback ≈ 2-4 tokens

/**
 * Calibrated tokens/char for special codepoint classes; null when the family
 * ratio applies. Covers the blocks that dominate real multibyte workloads —
 * unlisted exotic blocks keep the (slightly low) family ratio.
 */
function codepointClassTokens(cp: number): number | null {
	// Emoji & pictographic symbols: astral blocks, BMP Misc Symbols/Dingbats, variation selectors
	if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0xfe00 && cp <= 0xfe0f)) {
		return SYMBOL_TOKENS_PER_CHAR;
	}
	// CJK ideographs: Unified + Ext A + Compatibility + Ext B..G
	if (
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0x20000 && cp <= 0x3134f)
	) {
		return CJK_TOKENS_PER_CHAR;
	}
	// Fullwidth Latin/punctuation forms (incl. ，．！？)
	if (cp >= 0xff01 && cp <= 0xff60) return FULLWIDTH_TOKENS_PER_CHAR;
	// Hiragana + Katakana, Hangul syllables
	if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) return CJK_TOKENS_PER_CHAR;
	return null;
}

// ---------------------------------------------------------------------------
// Public API surface
// ---------------------------------------------------------------------------

/**
 * Estimate the token count of `text` for the given model using the family
 * ratio plus codepoint-class corrections for CJK/multibyte content (M1, see
 * module doc). Always succeeds — unknown models use the generic ratio.
 *
 * This is the highest-fidelity counting available without a bundled tokenizer.
 * Budget-critical decisions additionally rely on the ledger's safety margin;
 * the ledger itself is anchored to provider-reported usage, not to this
 * function.
 */
export function countTokens(text: string, modelId: string): number {
	if (!text) return 0;
	const ratio = ratioForModel(modelId);
	// Baseline matches the legacy chars×ratio formula exactly — bit-identical
	// for text without special-class codepoints (no float-accumulation drift).
	let tokens = text.length * ratio;
	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		if (cp < 0x2600) continue; // below the lowest special class — family ratio stands
		const classTokens = codepointClassTokens(cp);
		if (classTokens === null) continue;
		// Replace this codepoint's ratio share; astral chars occupy 2 UTF-16 units in .length
		tokens += classTokens - (cp > 0xffff ? 2 : 1) * ratio;
	}
	return Math.ceil(tokens);
}

/** Char-count based estimate when the raw text is not retained. */
export function countFromCharLength(chars: number, modelId: string): number {
	if (chars <= 0) return 0;
	return Math.ceil(chars * ratioForModel(modelId));
}
