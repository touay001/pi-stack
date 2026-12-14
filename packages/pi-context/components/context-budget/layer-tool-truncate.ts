/**
 * Pi extension helper: Layer 3 — tool output size tracking + truncation.
 *
 * ARCHITECTURE.md §4.3 Layer 3: tool-heavy workflows produce bursty token
 * spikes (code reads, diffs, JSON dumps). When the budget is tight, replace
 * the largest historical tool results in the outgoing context with compact
 * pointer stubs — "send only file paths or line ranges instead of full
 * content". The agent can always re-read the source; the stub tells it where.
 *
 * Stateless per-call (§4.3 reversibility column: N/A): each render decides
 * fresh, based on current pressure. Nothing is mutated in the session — the
 * stubs only exist in the ephemeral per-request `context` view, so recovery
 * is automatic.
 *
 * Stub shape mirrors the kernel extension's head/tail discipline (keep the
 * opening and the tail where conclusions live; name the omission), so models
 * already accustomed to that pattern read them consistently.
 */
import { countTokens } from "./token-counter.js";

// ---------------------------------------------------------------------------
// Item model
// ---------------------------------------------------------------------------

export interface ToolResultItem {
	/** Stable identifier for the tool result message */
	id: string;
	/** Tool that produced it (read, grep, bash, python, …) */
	toolName: string;
	/** Full result text currently in context */
	content: string;
	/**
	 * Re-fetch pointer rendered into the stub: file path, glob, URL, or
	 * command. Optional — stubs without one just note the omission.
	 */
	sourceRef?: string;
	/** Never truncate (e.g. the CURRENT turn's result, tiny outputs) */
	protected?: boolean;
}

export interface TruncateOptions {
	/** Stop once this many tokens are freed (default: truncate all eligible) */
	tokensToFree?: number;
	/** Results estimated smaller than this are never worth truncating */
	minVictimTokens?: number;
	/** Model id for counting (family ratio) */
	modelId?: string;
	/** Head chars kept in a stub (default 800; config toolTruncation.stubHeadChars) */
	stubHeadChars?: number;
	/** Tail chars kept in a stub (default 400; config toolTruncation.stubTailChars) */
	stubTailChars?: number;
}

export interface TruncateResult {
	/** Items with `finalContent` set — pass this to the context view */
	results: Array<ToolResultItem & { finalContent: string; truncated: boolean }>;
	tokensFreed: number;
	truncatedIds: string[];
}

// ---------------------------------------------------------------------------
// Stub rendering
// ---------------------------------------------------------------------------

/** Head/tail kept inside a truncated result (chars) — matches kernel's
 * OUT_HEAD/OUT_TAIL spirit at reduced size: these are SECONDARY results
 * being squeezed, not the active one. */
const STUB_HEAD_CHARS = 800;
const STUB_TAIL_CHARS = 400;

export function renderStub(item: ToolResultItem, originalTokens: number, head = STUB_HEAD_CHARS, tail = STUB_TAIL_CHARS): string {
	const pointer = item.sourceRef ? ` — re-fetch: ${item.sourceRef}` : "";
	const omitted = item.content.length - head - tail;

	if (omitted <= 0) return item.content;

	return (
		`${item.content.slice(0, head)}\n\n` +
		`… [${omitted} chars (~${originalTokens} tokens) omitted by context budget` +
		`${pointer}; re-run the tool if you need the full output] …\n\n` +
		`${item.content.slice(-tail)}`
	);
}

// ---------------------------------------------------------------------------
// Truncation pass
// ---------------------------------------------------------------------------

/**
 * Track sizes and truncate largest-first until tokensToFree is met.
 *
 * Ordering rationale: the biggest outputs dominate the spike; truncating one
 * 8K-token read usually beats trimming ten small ones, and each stub keeps a
 * pointer so signal loss is recoverable. Protected items (the current turn's
 * result) are skipped entirely.
 */
export function truncateToolResults(items: ToolResultItem[], options: TruncateOptions = {}): TruncateResult {
	const modelId = options.modelId ?? "";
	const tokensToFree = options.tokensToFree ?? Number.POSITIVE_INFINITY;
	const minVictimTokens = options.minVictimTokens ?? 300;
	const head = options.stubHeadChars ?? STUB_HEAD_CHARS;
	const tail = options.stubTailChars ?? STUB_TAIL_CHARS;

	// Phase 1 — size tracking: estimate every item once.
	const sized = items.map((item) => ({
		item,
		tokens: countTokens(item.content, modelId),
	}));

	// Phase 2 — pick victims: largest first, eligible only.
	const victims = sized
		.filter(({ item, tokens }) => !item.protected && tokens >= minVictimTokens)
		.sort((a, b) => b.tokens - a.tokens);

	const truncateSet = new Set<string>();
	let tokensFreed = 0;
	// Stub keeps head+tail, so freed ≈ original minus stub overhead. The stub
	// shape depends only on (head, tail, modelId), so its token cost is ONE
	// constant for the whole call — hoisted out of the victim loop (perf
	// review 2026-11-07: it was recomputed per victim, i.e. a per-item
	// `"x".repeat(1360)` allocation + full countTokens pass, for an identical
	// answer every iteration; ~1/3 of this function's measured cost on
	// 200-victim deficit paths). Bit-identical result by construction.
	const stubChars = head + tail + 160;
	const stubTokens = countTokens("x".repeat(stubChars), modelId);
	for (const { item, tokens } of victims) {
		if (tokensFreed >= tokensToFree) break;
		truncateSet.add(item.id);
		tokensFreed += Math.max(0, tokens - stubTokens);
	}

	// Phase 3 — render.
	const results = sized.map(({ item, tokens }) => {
		const truncate = truncateSet.has(item.id);
		return {
			...item,
			finalContent: truncate ? renderStub(item, tokens, head, tail) : item.content,
			truncated: truncate,
		};
	});

	return { results, tokensFreed, truncatedIds: [...truncateSet] };
}

/** Cheap aggregate for dashboards: total estimated tokens held in tool results. */
export function totalToolResultTokens(items: ToolResultItem[], modelId = ""): number {
	return items.reduce((acc, item) => acc + countTokens(item.content, modelId), 0);
}
