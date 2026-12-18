import { log } from "@pi-context/core/lib/log.js";
/**
 * Thinking-token interceptor — generation-side semantic compression.
 *
 * pi's message_end handlers may return a REPLACEMENT for the finalized
 * message (MessageEndEventResult.message) and pi persists that replacement
 * into the session. This module uses that contract to rewrite oversized
 * `thinking` blocks into a semantic summary the instant a message completes,
 * BEFORE the block ever re-enters the context:
 *
 *   1. PRESERVE — the full original thinking is appended to the offload
 *      ledger as a `kind:"thinking"` row (id `<msgId>-thinking-<n>`, sourceMsgId
 *      link) so budget.recall can always retrieve it verbatim.
 *   2. SUMMARISE — engine fallback chain:
 *        abstractive  systemd/llama-summarizer.service (:8084, GPU0-resident
 *                     qwen2.5-coder-3b) — a coherent rewrite, bounded by
 *                     abstractiveTimeoutMs
 *          → extractive  llama-rerank (:8083) — head+tail kept verbatim,
 *                     middle segments ranked against the message's own final
 *                     text + tool calls, top segments re-joined in original
 *                     order, bounded by rerankTimeoutMs
 *            → untouched  any failure returns undefined; the original
 *                     message persists unchanged.
 *   3. REPLACE — return { message } with qualifying thinking blocks swapped
 *      for pointer + head + summary + tail (block type stays "thinking";
 *      signature fields are copied verbatim).
 *
 * Why: a live session measured 139.5k LOCAL context estimate vs 50.7k
 * server-anchored truth — the delta was ~90k of replayed `thinking` the local
 * provider never receives but pi's estimator counts. Rewriting at the source
 * fixes the phantom reading, shrinks session files, and yields real wire
 * savings on any provider that does replay reasoning.
 *
 * Safety invariants (dedup/janitor template):
 *  - Provider-gated: rewrites ONLY when the active model classifies as a
 *    local llama-swap/llama-server endpoint. Providers that validate thinking
 *    signatures on replay (Anthropic-style) must never see rewritten thinking.
 *  - Fail-safe: any engine error/timeout sets a per-engine backoff and falls
 *    through; the handler can never break a turn.
 *  - Lossless: ledger rows carry the full original; the pointer in the
 *    replacement names the exact row id for budget.recall.
 */
import { appendLedgerEntries, ledgerPathForSession, readEpoch, safeSessionKey } from "./layer-kernel-offload.js";
import { endpointDisabled, type ContextBudgetConfig, type ThinkingInterceptorConfig } from "./config.js";
import { isLocalModelProvider } from "@pi-context/core/lib/local-provider.js";

type AgentMessage = any;

interface EngineResult {
	text: string;
	engine: "abstractive" | "extractive";
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface InterceptorDeps {
	fetchFn?: FetchLike;
	now?: () => number;
}

/** Per-session+engine failure backoff (mirrors dedup's SessionState). */
const engineState = new Map<string, { lastFailAt: number }>();

function engineInBackoff(sessionId: string, engine: string, cfg: ThinkingInterceptorConfig, now: number): boolean {
	const st = engineState.get(`${sessionId}::${engine}`);
	return st !== undefined && now - st.lastFailAt < cfg.failBackoffMs;
}

function markEngineFailure(sessionId: string, engine: string, now: number): void {
	engineState.set(`${sessionId}::${engine}`, { lastFailAt: now });
}

export function resetInterceptorState(): void {
	engineState.clear();
}

// ---------------------------------------------------------------------------
// Extractive engine — segment, rerank, reassemble in original order
// ---------------------------------------------------------------------------

/** Pack the middle of a thinking block into segments ≤ segmentMaxChars,
 *  preferring sentence/clause boundaries. Pure; exported for tests. */
export function splitSegments(middle: string, maxChars: number): string[] {
	if (middle.trim().length === 0 || maxChars <= 0) return [];
	const rawParts = middle
		.split(/(?<=[.!?;:])\s+|\n+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	const segments: string[] = [];
	let cur = "";
	for (const part of rawParts) {
		if (part.length > maxChars) {
			if (cur) { segments.push(cur); cur = ""; }
			for (let i = 0; i < part.length; i += maxChars) segments.push(part.slice(i, i + maxChars));
			continue;
		}
		if (cur.length + (cur.length ? 1 : 0) + part.length > maxChars) {
			segments.push(cur);
			cur = part;
		} else {
			cur = cur.length ? `${cur} ${part}` : part;
		}
	}
	if (cur) segments.push(cur);
	return segments;
}

/** The semantic anchor reranked against: what this message actually DID —
 *  its final text and tool calls — not the meandering that preceded them. */
export function buildQueryAnchor(msg: AgentMessage, maxChars = 600): string {
	const parts: string[] = [];
	const content = msg?.content;
	if (Array.isArray(content)) {
		for (const block of content) {
			if (!block) continue;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text);
			else if (block.type === "toolCall" && block.name) {
				let argsHead = "";
				try {
					argsHead = JSON.stringify(block.arguments ?? {}).slice(0, 120);
				} catch { /* unserialisable args — name alone */ }
				parts.push(`${block.name}(${argsHead})`);
			}
		}
	}
	const joined = parts.join("\n").trim();
	return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

/** Engine failure classification: `backoff:false` for input-shaped errors
 *  (HTTP 4xx — the endpoint is healthy, the request was wrong for it), which
 *  must not poison later blocks. Network/timeout/5xx stay backoff-worthy. */
class EngineError extends Error {
	constructor(message: string, readonly backoff: boolean) {
		super(message);
	}
}

/** Evenly sample `docs` down to `cap` entries, preserving order. Returns the
 *  sample plus the original indexes for result mapping. */
function sampleEvenly<T>(items: T[], cap: number): { sample: T[]; origIdx: number[] } {
	if (cap <= 0 || items.length <= cap) return { sample: items, origIdx: items.map((_, i) => i) };
	const origIdx: number[] = [];
	for (let i = 0; i < cap; i++) {
		origIdx.push(Math.round((i * (items.length - 1)) / (cap - 1)));
	}
	return { sample: origIdx.map((i) => items[i]), origIdx };
}

async function extractiveSummary(
	thinking: string,
	anchor: string,
	cfg: ThinkingInterceptorConfig,
	fetchFn: FetchLike,
): Promise<string> {
	const head = thinking.slice(0, cfg.keepHeadChars).trimEnd();
	const tail = thinking.slice(-cfg.keepTailChars).trimStart();
	const middle = thinking.slice(cfg.keepHeadChars, Math.max(cfg.keepHeadChars, thinking.length - cfg.keepTailChars));
	const segments = splitSegments(middle, cfg.segmentMaxChars);
	if (segments.length === 0) return `${head}\n${tail}`.trim();

	const budgetForSegments = Math.max(0, cfg.summaryBudgetChars - head.length - tail.length - 40 /* pointer overhead */);
	if (budgetForSegments === 0) {
		return `${head}\n${tail}`.trim(); // degenerate budget — nothing can fit, skip the rerank call
	}

	// Giant middles would blow the rerank timeout (observed: 166-doc batch vs
	// 3s on the 0.6B sidecar) — sample evenly so coverage spans the whole
	// block while the request stays small enough to answer inside it.
	const { sample, origIdx } = sampleEvenly(segments, cfg.rerankMaxDocs);

	const res = await fetchFn(cfg.rerankUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ query: anchor, documents: sample, top_n: sample.length }),
		signal: AbortSignal.timeout(cfg.rerankTimeoutMs),
	});
	if (!res.ok) throw new EngineError(`rerank endpoint HTTP ${res.status}`, res.status >= 500);
	const body = (await res.json()) as { results?: Array<{ index?: number; relevance_score?: number }> };
	if (!Array.isArray(body.results)) throw new EngineError("rerank endpoint returned no results", true);

	// Rank → keep top until the char budget is spent → reassemble ORIGINAL order.
	const byScore = [...body.results]
		.filter((r) => typeof r.index === "number" && r.index >= 0 && r.index < sample.length)
		.sort((a, b) => (b.relevance_score ?? 0) - (a.relevance_score ?? 0));
	const kept = new Set<number>();
	let used = 0;
	for (const r of byScore) {
		const sampledIdx = r.index as number;
		const idx = origIdx[sampledIdx]; // map back to the unsampled segment order
		if (kept.has(idx)) continue;
		if (used + segments[idx].length > budgetForSegments && kept.size > 0) continue; // try smaller ones
		kept.add(idx);
		used += segments[idx].length;
	}
	const keptSegments = segments.filter((_, i) => kept.has(i));
	return [head, ...keptSegments, tail].filter((s) => s.trim().length > 0).join("\n");
}

// ---------------------------------------------------------------------------
// Abstractive engine — GPU0 sidecar completion
// ---------------------------------------------------------------------------

const ABSTRACTIVE_INSTRUCTION = (budgetChars: number) =>
	`You compress an AI assistant's internal reasoning notes into a brief. Rules:\n` +
	`- Output at most ${budgetChars} characters. Output ONLY the summary, no preamble.\n` +
	`- Preserve: the problem being solved, decisions taken and why, file/function/variable names, exact commands, numbers and error messages.\n` +
	`- Drop: hedging, second-guessing, restated context, dead ends that were abandoned (unless the abandonment itself was a decision).\n` +
	`- Write dense prose or bullets, not narration.`;

async function abstractiveSummary(
	thinking: string,
	cfg: ThinkingInterceptorConfig,
	fetchFn: FetchLike,
): Promise<string> {
	const maxTokens = Math.max(64, Math.ceil(cfg.summaryBudgetChars / 4));
	const res = await fetchFn(cfg.summarizerUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: cfg.summarizerModel,
			messages: [
				{ role: "system", content: ABSTRACTIVE_INSTRUCTION(cfg.summaryBudgetChars) },
				{ role: "user", content: thinking },
			],
			max_tokens: maxTokens,
			temperature: 0,
			stream: false,
		}),
		signal: AbortSignal.timeout(cfg.abstractiveTimeoutMs),
	});
	if (!res.ok) throw new EngineError(`summarizer endpoint HTTP ${res.status}`, res.status >= 500);
	const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
	const content = body.choices?.[0]?.message?.content;
	const text = typeof content === "string" ? content.trim() : "";
	if (text.length === 0) throw new Error("summarizer returned empty content");
	return text.length > cfg.summaryBudgetChars ? text.slice(0, cfg.summaryBudgetChars) : text;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export interface ThinkingRewrite {
	message: AgentMessage;
	originalChars: number;
	summaryChars: number;
	engine: "abstractive" | "extractive";
}

/**
 * Intercept one finalized assistant message. Returns the replacement-carrying
 * result pi persists, or undefined when nothing should change (short thinking,
 * non-local provider, engines failed, or the rewrite would not shrink).
 * Pure-ish: ledger archival happens here (preserve-first contract).
 */
export async function interceptThinking(
	msg: AgentMessage,
	sessionId: string | null,
	cfg: ThinkingInterceptorConfig,
	deps: InterceptorDeps = {},
): Promise<ThinkingRewrite | null> {
	if (!cfg?.enabled) return null;
	if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return null;

	const fetchFn = deps.fetchFn ?? ((u, i) => fetch(u, i) as Promise<Response>);
	const now = deps.now ?? Date.now;

	const qualifying = msg.content
		.map((block: any, idx: number) => ({ block, idx }))
		.filter(({ block }: any) => block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length >= cfg.minThinkingChars);
	if (qualifying.length === 0) return null;

	const anchor = buildQueryAnchor(msg);

	// Engine chain: requested engine first, then the other ("auto" = abstractive→extractive).
	// PER-BLOCK selection: a block larger than maxAbstractiveChars cannot fit
	// the summarizer's context (observed live: 66.9k-char blocks → HTTP 400),
	// so it skips abstractive regardless of chain position instead of burning
	// a doomed request and poisoning the engine for healthy-sized blocks.
	// Endpoint availability gates the chain as well as the requested engine: an
	// empty URL means that sidecar is NOT part of this install (no llama-rerank /
	// pi-rag, or PI_CONTEXT_NO_INFRA), so the engine needing it is OFF — exactly
	// like the decommissioned :8084 summarizer. If both are empty there is nothing
	// to summarise against, so the rewrite is skipped instead of burning requests
	// into a backoff cycle.
	const engineAvailable = (e: "abstractive" | "extractive"): boolean =>
		!endpointDisabled(e === "abstractive" ? cfg.summarizerUrl : cfg.rerankUrl);
	const engines: Array<"abstractive" | "extractive"> =
		cfg.engine === "abstractive"
			? ["abstractive"]
			: cfg.engine === "extractive"
				? ["extractive"]
				: ["abstractive", "extractive"];
	const chain = engines.filter(engineAvailable);
	if (chain.length === 0) return null;
	const enginesFor = (thinkingLen: number): Array<"abstractive" | "extractive"> =>
		chain.filter((e) => e !== "abstractive" || thinkingLen <= Math.max(1, cfg.maxAbstractiveChars));

	const summaries: Array<string | null> = new Array(qualifying.length).fill(null);
	const enginesUsed = new Map<EngineResult["engine"], number>();
	let poisonedByInput = false; // a 4xx happened — retrying the same class of input can't help, but the ENDPOINT is fine

	for (let i = 0; i < qualifying.length; i++) {
		const block = qualifying[i].block;
		for (const e of enginesFor(block.thinking.length)) {
			if (poisonedByInput && e === "abstractive") continue; // skip doomed retries within this message
			if (sessionId !== null && engineInBackoff(sessionId, e, cfg, now())) continue;
			try {
				const summary = e === "abstractive"
					? await abstractiveSummary(block.thinking, cfg, fetchFn)
					: await extractiveSummary(block.thinking, anchor, cfg, fetchFn);
				if (summary.length > 0) {
					summaries[i] = summary;
					enginesUsed.set(e, (enginesUsed.get(e) ?? 0) + 1);
					break;
				}
			} catch (err) {
				const backoff = !(err instanceof EngineError) || err.backoff;
				if (sessionId !== null && backoff) markEngineFailure(sessionId, e, now());
				if (err instanceof EngineError && !err.backoff) poisonedByInput = true;
				log.warn(
					`[thinking-interceptor] ${e} engine failed on block ${i} (${block.thinking.length} chars): ` +
					`${err instanceof Error ? err.message : String(err)}` +
					(backoff && sessionId !== null ? ` (backing off ${Math.round(cfg.failBackoffMs / 1000)}s)` : " (input-shaped — no backoff)"),
				);
			}
		}
	}
	if (!summaries.some((s) => s !== null)) return null; // every engine failed → original stands

	// Precompute the row id for every qualifying block (stable, index-aligned).
	const rowIdFor = (i: number): string => `${stableLocalId(msg)}-thinking-${qualifying[i].idx}`;

	// Draft the rewrites FIRST (pure — no persistence yet). Blocks whose engine
	// pass returned nothing keep their ORIGINAL text: a partial rewrite must
	// never leave a summary-less pointer behind, and only blocks that actually
	// shrink get archived below.
	const replacement = structuredClone(msg);
	const drafts: Array<{ idx: number; i: number; newText: string; original: string }> = [];
	for (let i = 0; i < qualifying.length; i++) {
		const { block, idx } = qualifying[i];
		const original: string = block.thinking;
		const summary = summaries[i];
		if (summary === null) continue; // this block's engines all failed → keep original
		const head = original.slice(0, cfg.keepHeadChars).trimEnd();
		const tail = original.slice(-cfg.keepTailChars).trimStart();
		const pointer = cfg.preserveInLedger && sessionId !== null
			? `[thinking summary — full reasoning archived; budget.recall id "${rowIdFor(i)}" retrieves it]`
			: "[thinking summary]";
		const newText = [pointer, head, summary, tail].filter((s) => s.trim().length > 0).join("\n");
		if (newText.length >= original.length) continue; // never grow a block
		drafts.push({ idx, i, newText, original });
	}
	if (drafts.length === 0) return null; // nothing actually shrank

	// Preserve-first: archive the full original of every block we are about to
	// rewrite. Still precedes persistence (pi stores the replacement only after
	// this handler returns), so losslessness holds; failed blocks are NOT
	// archived — their original text stays in the session itself.
	if (cfg.preserveInLedger && sessionId !== null) {
		try {
			const msgId = String(msg.id ?? msg.timestamp ?? "msg");
			const epoch = readEpoch(sessionId);
			const lines = drafts.map(({ idx, i, original }) => JSON.stringify({
				ts: now(),
				id: rowIdFor(i),
				role: "assistant",
				kind: "thinking",
				sourceMsgId: msgId,
				epoch,
				blockId: "thk",
				content: original,
			}));
			appendLedgerEntries(ledgerPathForSession(sessionId), lines);
		} catch (err) {
			log.warn(`[thinking-interceptor] ledger preserve failed: ${err instanceof Error ? err.message : String(err)} — keeping original (losslessness over compression)`);
			return null;
		}
	}

	// Apply the drafts to the clone (never mutate the event's object).
	let originalChars = 0;
	let summaryChars = 0;
	for (const d of drafts) {
		const block = replacement.content[d.idx];
		replacement.content[d.idx] = { ...block, thinking: d.newText };
		originalChars += d.original.length;
		summaryChars += d.newText.length;
	}
	if (originalChars === 0) return null; // nothing actually shrank

	const engine: EngineResult["engine"] = [...enginesUsed.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "extractive";
	log.info(`[thinking-interceptor] ${qualifying.length} thinking block(s): ${originalChars} → ${summaryChars} chars (engine=${engine})`);
	return { message: replacement, originalChars, summaryChars, engine };
}

/** Message identity matching stableMsgId's format (role-id), without importing
 *  the offload layer's exported helper twice — kept in sync with it. */
function stableLocalId(msg: AgentMessage): string {
	return `${msg.role}-${String(msg.id ?? msg.timestamp ?? "msg")}`;
}

/**
 * Register the message_end hook. Called from context-budget's index.ts so the
 * interceptor shares its config/log/ledger machinery. The structural pi type
 * there carries the event shape; pi's runtime API supports message_end
 * replacement on the same build that tok-per-sec registers message_end on.
 */
export function registerThinkingInterceptor(
	pi: {
		on(event: "message_end", handler: (event: { message: AgentMessage }, ctx: any) => Promise<{ message: AgentMessage } | undefined>): void;
	},
	cfg: ContextBudgetConfig,
	deps: InterceptorDeps = {},
): void {
	const tcfg = cfg.thinkingInterceptor;
	if (!tcfg?.enabled) return;

	log.info("[thinking-interceptor] handler registered on message_end");

	pi.on("message_end", async (event, ctx) => {
		try {
			// Provider gate — missing model info means we cannot prove "local",
			// and an unproved provider must never get rewritten thinking.
			const isLocal = isLocalModelProvider(ctx?.model);
			log.info(`[thinking-interceptor] gate: provider=${ctx?.model?.provider ?? "none"} local=${isLocal}`);
			if (!isLocal) return undefined;
			const sessionId = ctx?.sessionManager?.getSessionId?.() ?? null;
			const rewrite = await interceptThinking(event?.message, sessionId, tcfg, deps);
			return rewrite ? { message: rewrite.message } : undefined;
		} catch (err) {
			log.warn(`[thinking-interceptor] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
			return undefined; // last line of defense — never break a turn
		}
	});
}
