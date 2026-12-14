/**
 * Pi extension helper: Layer 1 — Multi-Level Summarization Engine.
 *
 * STATUS (tombstoned): DEPRECATED-UTILITY — implemented but intentionally DORMANT.
 * `compressSources` / `compressOne` / `pickCompressionTier` are real, working exports,
 * yet index.ts's cascade never calls them at runtime — only the `SourceCategory`
 * enum is imported. Summarization was judged to contradict this extension's
 * full-fidelity/offload philosophy (ANALYSIS.md rec #2), so it will NOT be wired
 * into a future L1 pass without an explicit decision; deletion of this module
 * remains open for v0.2 if still unused by then.
 *
 * IMPORT RULE: only `SourceCategory` may be imported from here.
 *
 * Implements progressive compression tiers designed to preserve maximum
 * semantic fidelity while reducing token footprint as context pressure
 * increases (ARCHITECTURE.md §4.3 Layer 1). Unlike naive truncation which
 * discards early content entirely, each tier keeps the highest-signal
 * structure of every source category:
 *
 *   System Prompts      → Retain directive clauses, drop examples
 *   User Messages       → Preserve question/intent verbatim, reduce body
 *   Tool Outputs        → Keep JSON structure, cap arrays, stub deep objects
 *   Assistant Responses → Keep code blocks verbatim, reduce explanation
 *
 * Everything here is deterministic string surgery — no LLM re-summarization
 * calls. That matches progress-buffer's no-LLM compaction policy: this layer
 * must never add latency or recursive model load when the budget is already
 * tight. Reversibility (§4.3): the ORIGINAL messages stay in the session
 * JSONL; compression only shapes the ephemeral per-request `context` view,
 * so recovery above the WARNING hysteresis line restores full fidelity
 * automatically on the next render.
 */

// ---------------------------------------------------------------------------
// Source category classification used throughout compression pipeline
// ---------------------------------------------------------------------------

export enum SourceCategory {
	SYSTEM_PROMPT = "system_prompt",
	USER_MESSAGE = "user_message",
	TOOL_OUTPUT = "tool_output",
	ASSISTANT_RESPONSE = "assistant_response",
	GENERAL_TEXT = "general_text",
}

export interface ContentSource {
	id?: string;
	category: SourceCategory;
	originalText: string;
	/** Populated by compressSources(); equals originalText at TIER_0. */
	compressedText?: string;
}

// ---------------------------------------------------------------------------
// Tier definitions specifying target reduction ratios & preservation rules
// ---------------------------------------------------------------------------

export enum CompressionTier {
	TIER_0_FULL = 0, // no compression (NORMAL state)
	TIER_1_LIGHT = 1, // trim examples/decoration
	TIER_2_MODERATE = 2, // sentence-sampling of prose
	TIER_3_AGGRESSIVE = 3, // directives/essentials only
	TIER_4_MINIMAL = 4, // last-resort stubs
}

interface CompressionPolicy {
	tier: CompressionTier;
	/** Fraction of prose sentences retained by the generic reducer. */
	maxRetentionPct: number;
}

const DEFAULT_POLICIES: Record<CompressionTier, CompressionPolicy> = {
	[CompressionTier.TIER_0_FULL]: { tier: CompressionTier.TIER_0_FULL, maxRetentionPct: 1.0 },
	[CompressionTier.TIER_1_LIGHT]: { tier: CompressionTier.TIER_1_LIGHT, maxRetentionPct: 0.75 },
	[CompressionTier.TIER_2_MODERATE]: { tier: CompressionTier.TIER_2_MODERATE, maxRetentionPct: 0.5 },
	[CompressionTier.TIER_3_AGGRESSIVE]: { tier: CompressionTier.TIER_3_AGGRESSIVE, maxRetentionPct: 0.25 },
	[CompressionTier.TIER_4_MINIMAL]: { tier: CompressionTier.TIER_4_MINIMAL, maxRetentionPct: 0.1 },
};

/**
 * Map projected utilization (0–1+) to a compression tier (§4.3: verbose →
 * concise → bullet as pressure grows). Used by index.ts when the budget
 * manager reports a WARNING/CRITICAL mitigation tier.
 */
export function pickCompressionTier(utilization: number): CompressionTier {
	if (utilization < 0.75) return CompressionTier.TIER_0_FULL;
	if (utilization < 0.88) return CompressionTier.TIER_1_LIGHT;
	if (utilization < 0.95) return CompressionTier.TIER_2_MODERATE;
	if (utilization < 1.0) return CompressionTier.TIER_3_AGGRESSIVE;
	return CompressionTier.TIER_4_MINIMAL;
}

// ---------------------------------------------------------------------------
// Per-category transformation functions applying appropriate reductions
// ---------------------------------------------------------------------------

function compressSystemPrompt(text: string, policy: CompressionPolicy): string {
	if (policy.tier === CompressionTier.TIER_0_FULL) return text;

	const directiveRegex = /^(?:You are|Always|Never|When you|Do not|Make sure|Prefer).*$/gm;
	const retainedDirectives = text.match(directiveRegex)?.join("\n") ?? "";

	switch (policy.tier) {
		case CompressionTier.TIER_1_LIGHT:
			// Drop example/illustration blocks, keep everything else.
			return text
				.replace(/^[ \t]*(?:example|for instance|such as)[:\s][\s\S]*?(?=\n\n|\n[A-Z]|$)/gim, "")
				.trim();
		case CompressionTier.TIER_2_MODERATE:
			return retainedDirectives
				? extractBulletPoints(retainedDirectives)
				: applyGeneralReduction(text, policy);
		default: {
			// TIER_3 / TIER_4 — essentials only.
			const essentials = findEssentialClauses(retainedDirectives || text);
			return essentials.join(" | ");
		}
	}
}

function compressUserMessage(text: string, policy: CompressionPolicy): string {
	if (policy.tier <= CompressionTier.TIER_1_LIGHT || !text.length) return text;

	const intent = detectIntentStatement(text);
	const body = stripIntentFromText(text, intent);
	if (policy.tier >= CompressionTier.TIER_3_AGGRESSIVE) return intent;
	const compressedBody = applyGeneralReduction(body, policy);
	return compressedBody ? `${intent}\n${compressedBody}` : intent;
}

function compressToolOutput(text: string, policy: CompressionPolicy): string {
	if (policy.tier === CompressionTier.TIER_0_FULL) return text;

	try {
		const parsed = JSON.parse(text);
		if (Array.isArray(parsed)) {
			// Keep JSON structure intact, cap long arrays (head + tail).
			const cap = policy.tier >= CompressionTier.TIER_2_MODERATE ? 5 : 20;
			if (parsed.length > cap * 2) {
				const omitted = parsed.length - cap * 2;
				const truncated = [...parsed.slice(0, cap), `…[${omitted} items omitted]…`, ...parsed.slice(-cap)];
				return JSON.stringify(truncated, null, 2);
			}
			return text;
		}
		if (parsed && typeof parsed === "object") {
			if (policy.tier >= CompressionTier.TIER_2_MODERATE) {
				const depth = policy.tier >= CompressionTier.TIER_3_AGGRESSIVE ? 1 : 2;
				return JSON.stringify(truncateNestedObject(parsed, depth), null, 2);
			}
			return text;
		}
	} catch {
		// Not JSON — fall through to generic prose reduction.
	}
	return applyGeneralReduction(text, policy);
}

function compressAssistantResponse(text: string, policy: CompressionPolicy): string {
	if (policy.tier === CompressionTier.TIER_0_FULL || !text.includes("\n")) return text;

	const [explanation, executables] = splitExplanationFromCodeBlocks(text);
	if (!explanation) return text;

	if (policy.tier >= CompressionTier.TIER_3_AGGRESSIVE) {
		// Keep code verbatim; collapse the narrative to its first sentence.
		const lead = explanation.split(/[.!?]/)[0]?.trim() ?? "";
		return executables ? `${lead}.\n---\n${executables}` : `${lead}.`;
	}
	const reducedExplanation = applyGeneralReduction(explanation, policy);
	return executables ? `${reducedExplanation}\n---\n${executables}` : reducedExplanation;
}

/** Generic fallback reducer applied to prose without a specialized handler. */
function applyGeneralReduction(text: string, policy: CompressionPolicy): string {
	if (policy.tier === CompressionTier.TIER_0_FULL) return text;

	const sentences = tokenizeIntoSentences(text);
	if (sentences.length === 0) return text;
	const keepCount = Math.max(1, Math.ceil(sentences.length * policy.maxRetentionPct));
	if (keepCount >= sentences.length) return text;

	const indices = selectImportantSentenceIndices(sentences, keepCount);
	return indices
		.sort((a, b) => a - b) // restore document order after selection
		.map((i) => sentences[i])
		.join(". ");
}

// ---------------------------------------------------------------------------
// Helper utilities implementing sentence-level operations used by reducers
// ---------------------------------------------------------------------------

function tokenizeIntoSentences(text: string): string[] {
	return text
		.split(/[.!?]+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 5); // skip fragments too short to carry meaning
}

/** First/last sentence bias + evenly-spaced middle sampling. */
function selectImportantSentenceIndices(sentences: string[], count: number): number[] {
	if (count >= sentences.length) return Array.from({ length: sentences.length }, (_, i) => i);

	const firstN = Math.max(1, Math.floor(count / 3));
	const lastM = Math.max(1, Math.floor(count / 3));
	const middleK = Math.max(0, count - firstN - lastM);

	const indices: number[] = [];
	for (let i = 0; i < firstN && i < sentences.length; i++) indices.push(i);

	const middleStart = firstN;
	const middleEnd = sentences.length - lastM;
	if (middleK > 0 && middleEnd > middleStart) {
		const stepSize = Math.max(1, Math.floor((middleEnd - middleStart) / middleK));
		for (let i = middleStart; i < middleEnd && indices.length < count; i += stepSize) {
			if (!indices.includes(i)) indices.push(i);
		}
	}

	for (let i = Math.max(middleStart, middleEnd); i < sentences.length && indices.length < count; i++) {
		if (!indices.includes(i)) indices.push(i);
	}
	return indices.slice(0, count);
}

function extractBulletPoints(text: string): string {
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	return lines.map((line, idx) => `${idx + 1}. ${line.trim()}`).join("\n");
}

function findEssentialClauses(text: string): string[] {
	const verbRegex = /(?:must|should|always|never|when you|if you|do not|prefer)[^.]*?\./gi;
	const matches = text.match(verbRegex) ?? [];
	if (matches.length) return matches;
	const firstLine = text.split("\n")[0]?.trim() ?? "";
	return firstLine ? [firstLine.slice(0, 200)] : [];
}

/** Preserve the leading question/intent verbatim (§ header: "question intent exactly"). */
function detectIntentStatement(text: string): string {
	const questionPatterns = [/^What is/, /^How do I/, /^Why does/, /^Can you/, /^Explain/, /^Please/];
	for (const pattern of questionPatterns) {
		const match = text.match(pattern);
		if (match) {
			const endOfQuestion = text.indexOf("?", match.index ?? 0);
			if (endOfQuestion !== -1) return text.substring(0, endOfQuestion + 1);
		}
	}
	return text.split(/[.!?]/)[0]?.trim() || text.slice(0, 120);
}

/** Remove ONLY the detected intent prefix, keeping the supporting body. */
function stripIntentFromText(text: string, intent: string): string {
	if (intent && text.startsWith(intent)) {
		return text.slice(intent.length).trim();
	}
	return text;
}

function splitExplanationFromCodeBlocks(text: string): [string, string] {
	const codeBlockRegex = /```[\s\S]*?```/g;
	let lastIndex = 0;
	const explanationParts: string[] = [];
	const executables: string[] = [];

	let match: RegExpExecArray | null;
	while ((match = codeBlockRegex.exec(text)) !== null) {
		if (match.index > lastIndex) {
			explanationParts.push(text.substring(lastIndex, match.index).trim());
		}
		executables.push(match[0]);
		lastIndex = match.index + match[0].length;
	}
	if (lastIndex < text.length) {
		explanationParts.push(text.substring(lastIndex).trim());
	}

	return [explanationParts.filter((p) => p.length > 0).join(". "), executables.join("\n")];
}

/** Keep object keys down to `depth`; deeper values become type stubs. */
function truncateNestedObject(obj: unknown, depth: number): unknown {
	if (depth <= 0) {
		if (Array.isArray(obj)) return `…[${obj.length} items]`;
		if (obj && typeof obj === "object") return `…{${Object.keys(obj).length} keys}`;
		return obj;
	}
	if (Array.isArray(obj)) {
		return obj.slice(0, 3).map((v) => truncateNestedObject(v, depth - 1));
	}
	if (obj && typeof obj === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(obj)) {
			out[k] = truncateNestedObject(v, depth - 1);
		}
		return out;
	}
	return obj;
}

// ---------------------------------------------------------------------------
// Public API surface exposing compression orchestration entry points
// ---------------------------------------------------------------------------

export interface CompressionResult {
	sources: ContentSource[]; // each with compressedText populated
	totalOriginalChars: number;
	totalCompressedChars: number;
	charsSaved: number;
	tierApplied: CompressionTier;
}

/** Apply one tier across multiple content sources simultaneously. */
export function compressSources(sources: ContentSource[], tier: CompressionTier): CompressionResult {
	const policy = DEFAULT_POLICIES[tier];
	const out: ContentSource[] = sources.map((source) => ({
		...source,
		compressedText: compressOne(source.originalText, source.category, tier, policy),
	}));

	const totalOriginalChars = sources.reduce((acc, s) => acc + s.originalText.length, 0);
	const totalCompressedChars = out.reduce((acc, s) => acc + (s.compressedText?.length ?? 0), 0);

	return {
		sources: out,
		totalOriginalChars,
		totalCompressedChars,
		charsSaved: Math.max(0, totalOriginalChars - totalCompressedChars),
		tierApplied: tier,
	};
}

/** Compress a single source — exposed for per-message use in the context hook. */
export function compressOne(
	text: string,
	category: SourceCategory,
	tier: CompressionTier,
	policyOverride?: CompressionPolicy,
): string {
	if (tier === CompressionTier.TIER_0_FULL || !text) return text;
	const policy = policyOverride ?? DEFAULT_POLICIES[tier];

	switch (category) {
		case SourceCategory.SYSTEM_PROMPT:
			return compressSystemPrompt(text, policy);
		case SourceCategory.USER_MESSAGE:
			return compressUserMessage(text, policy);
		case SourceCategory.TOOL_OUTPUT:
			return compressToolOutput(text, policy);
		case SourceCategory.ASSISTANT_RESPONSE:
			return compressAssistantResponse(text, policy);
		case SourceCategory.GENERAL_TEXT:
			// Unclassified prose — no specialized handler; use the generic reducer.
			return applyGeneralReduction(text, policy);
	}
}
