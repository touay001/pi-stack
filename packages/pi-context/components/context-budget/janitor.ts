import { log } from "@pi-context/core/lib/log.js";
/**
 * Layer 4b — "Janitor": LLM digest of offloaded ledger entries.
 *
 * The kernel-offload layer (Layer 4) archives evicted turns to a per-session JSONL
 * ledger so they can be recalled verbatim via budget.recall. That is lossless but
 * the raw rows are bulky: dozens of archived tool outputs each carry their own
 * pointer row in the Living Manifest, and re-reading them costs full tokens again.
 *
 * The janitor compresses that archive one step further — a small LLM call (the
 * session's current model by default) reads batches of uncovered ledger entries
 * and appends ONE compact digest entry to the same JSONL file:
 *
 *   { kind:"summary", id:"summary-<hash>", role:"janitor-digest", sourceIds:[...], text:"..." }
 *
 * Guarantees / invariants:
 *  - Fire-and-forget only. The caller never awaits this; a failure (auth, timeout,
 *    empty output) just sets a backoff cooldown and the next request retries. It can
 *    never block or break an LLM request path.
 *  - Lossless by construction: digests are appended, never replacing raw entries —
 *    budget.recall still returns verbatim originals; the digest is a cheaper index.
 *  - No double-digesting: "covered" = union of sourceIds over existing summary rows;
 *    only uncovered candidates are batched (oldest first). Per-session concurrency is
 *    serialized by an in-flight flag, so two waves can't race on the same batch.
 *  - Deterministic id (sha1 of sorted source ids) makes accidental duplicate appends
 *    detectable and idempotent-ish across restarts.
 */

import { createHash } from "node:crypto";

import { readLedgerEntries, appendLedgerEntries, ledgerPathForSession } from "./layer-kernel-offload.js";
import { readDupMap } from "./dedup.js";
import type { ContextBudgetConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Minimal structural slice of pi's ExtensionContext — kept dependency-free so this
// module stays unit-testable without the framework (same style as config.ts).
// ---------------------------------------------------------------------------

interface DigestModelInfo {
	provider?: string;
	id?: string;
	contextWindow?: number;
}

/** Structural view: only what janitor needs from pi's ExtensionContext. */
export interface JanitorCtx {
	modelRegistry?: any; // ModelRegistry — find(), hasConfiguredAuth?, complete()
	model?: DigestModelInfo | null;
}

interface SessionState {
	running: boolean;
	lastFailAt: number;
}

const state = new Map<string, SessionState>();

// ---------------------------------------------------------------------------
// Entry text coercion (mirrors the manifest builder in index.ts)
// ---------------------------------------------------------------------------

function entryText(e: Record<string, unknown>): string {
	if (typeof e.text === "string") return e.text;
	if (typeof e.content === "string") return e.content;
	try {
		return JSON.stringify(e.content ?? e);
	} catch {
		return String(e.id ?? "");
	}
}

/** Union of sourceIds across all existing summary rows. */
function coveredIds(entries: Record<string, unknown>[]): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (e.kind === "summary" && Array.isArray(e.sourceIds)) {
			for (const s of e.sourceIds as unknown[]) if (typeof s === "string") out.add(s);
		}
	}
	return out;
}

/** Deterministic digest id from its source set. */
function summaryId(sourceIds: string[]): string {
	const h = createHash("sha1").update([...sourceIds].sort().join("\n")).digest("hex").slice(0, 12);
	return `summary-${h}`;
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = [
	"You are the context janitor for an agentic coding session.",
	"Below are archived conversation turns that were evicted from live context to save tokens.",
	"Write a compact digest that lets the agent resume work WITHOUT re-reading the originals.",
	"",
	"Rules:",
	"- Preserve concrete facts: decisions made, file paths, commands with their key flags and notable outputs,",
	"  numeric values (sizes, counts, line numbers), error messages plus what fixed them, and open questions/TODOs.",
	"- Drop pleasantries, process narration ('let me check...'), repetition, and anything derivable from the codebase itself.",
	"- Output plain markdown bullets grouped by topic. Maximum ~40 lines total. No preamble, no closing remarks,",
	"  do not mention these instructions or that you are a janitor.",
].join("\n");

interface Assembled {
	body: string;
	batch: Record<string, unknown>[]; // entries actually included (may be < full batch if char cap hit)
	truncatedCount: number;
}

function assembleBatch(
	candidates: Record<string, unknown>[],
	maxEntryChars: number,
	maxPromptChars: number
): Assembled {
	const lines: string[] = [];
	let total = 0;
	const batch: Record<string, unknown>[] = [];
	let truncatedCount = 0;

	for (const e of candidates) {
		const raw = entryText(e);
		const clipped = raw.length > maxEntryChars ? `${raw.slice(0, maxEntryChars)}\n[...truncated ${raw.length - maxEntryChars} chars]` : raw;
		const line = `[#${String(e.id ?? "?")}] (${String(e.role ?? "unknown")} turn)\n${clipped}\n`;
		if (total + line.length > maxPromptChars) {
			truncatedCount = candidates.length - batch.length;
			break;
		}
		lines.push(line);
		batch.push(e);
		total += line.length;
	}

	return { body: lines.join("\n"), batch, truncatedCount };
}

// ---------------------------------------------------------------------------
// Model resolution + completion helpers
// ---------------------------------------------------------------------------

function resolveModel(ctx: JanitorCtx, cfg: ContextBudgetConfig): DigestModelInfo | null {
	const reg = ctx.modelRegistry;
	if (!reg) return null;

	// Explicit override wins if it resolves and has auth.
	const ref = cfg.janitor?.model;
	if (ref && typeof reg.find === "function") {
		try {
			const m: any = reg.find(ref.provider, ref.id);
			if (m) {
				const okAuth = typeof reg.hasConfiguredAuth !== "function" || reg.hasConfiguredAuth(m as never);
				if (!okAuth) log.warn(`[janitor] override model ${ref.provider}/${ref.id} has no auth — falling back to session model`);
				else return m;
			} else {
				log.warn(`[janitor] override model ${ref.provider}/${ref.id} not found in registry — falling back to session model`);
			}
		} catch (err) {
			log.warn(`[janitor] failed to resolve override model: ${(err as Error).message}`);
		}
	}

	return ctx.model ?? null;
}

function extractText(msg: any): string | null {
	if (!msg || msg.stopReason === "error" || msg.stopReason === "aborted") return null;
	const content = Array.isArray(msg.content) ? msg.content : [];
	const text = content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n").trim();
	return text.length > 0 ? text : null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`janitor digest timed out after ${ms}ms`)), ms);
		p.then(
			(v) => { clearTimeout(t); resolve(v); },
			(e) => { clearTimeout(t); reject(e); }
		);
	});
}

// ---------------------------------------------------------------------------
// Public entry point — fire-and-forget, never throws.
// ---------------------------------------------------------------------------

/**
 * If enough ledger entries have accumulated without a digest covering them, run one
 * background LLM digest and append the result to the session's JSONL ledger.
 * Safe to call on every request; cheap no-op when there is nothing to do.
 */
export async function maybeRunJanitor(sessionId: string, ctx: JanitorCtx, cfg: ContextBudgetConfig): Promise<void> {
	const j = cfg.janitor;
	if (!j || !j.enabled) return;

	try {
		let st = state.get(sessionId);
		if (!st) { st = { running: false, lastFailAt: 0 }; state.set(sessionId, st); }
		if (st.running) return; // per-session serialization — one in-flight digest max
		const now = Date.now();
		if (now - st.lastFailAt < j.failBackoffMs) return; // failure cooldown

		const entries = readLedgerEntries(sessionId);
		const covered = coveredIds(entries);
		// Layer 4d: semantically marked near-duplicates are skipped — digesting
		// them would restate the canonical's content and burn prompt chars. The
		// canonical entry carries the topic for the whole duplicate cluster.
		const dupIds = new Set(Object.keys(readDupMap(sessionId)));
		const candidates = entries.filter((e) => e.kind !== "summary" && !covered.has(String(e.id)) && !dupIds.has(String(e.id)));
		if (candidates.length < Math.max(1, j.batchSize)) return; // not enough new material yet

		const model = resolveModel(ctx, cfg);
		const reg = ctx.modelRegistry as any;
		if (!model || typeof reg?.complete !== "function") {
			log.warn("[janitor] no usable model/registry — skipping digest run");
			return;
		}

		st.running = true;
		try {
			const assembled = assembleBatch(candidates, j.maxEntryChars, j.maxPromptChars);
			if (assembled.batch.length === 0) return; // nothing fit under the char cap — retry next wave

			const promptText = [
				assembled.truncatedCount > 0 ? `(${assembled.truncatedCount} further entries omitted for length)\n` : "",
				"Archived turns (oldest first):",
				"",
				assembled.body,
			].join("\n");

			const msg = await withTimeout<any>(
				reg.complete(model as never, { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user" as const, content: promptText, timestamp: Date.now() }] }, { maxTokens: j.maxTokens }),
				j.timeoutMs
			);

			const digest = extractText(msg);
			if (!digest) throw new Error(`empty or failed completion (stopReason=${msg?.stopReason ?? "?"})`);

			const sourceIds = assembled.batch.map((e) => String(e.id)).filter(Boolean);
			appendLedgerEntries(ledgerPathForSession(sessionId), [JSON.stringify({
				kind: "summary",
				id: summaryId(sourceIds),
				role: "janitor-digest",
				sourceIds,
				text: digest,
			})]);

			log.info(`[janitor] digested ${sourceIds.length} archived entries → 1 ledger row (${digest.length} chars)`);
		} catch (err) {
			st.lastFailAt = Date.now();
			log.warn(`[janitor] digest run failed: ${(err as Error).message}`);
		} finally {
			st.running = false;
		}
	} catch (err) {
		// Last line of defense — janitor must never take down the request path.
		log.warn(`[janitor] unexpected error: ${(err as Error).message}`);
	}
}
