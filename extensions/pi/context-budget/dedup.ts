/**
 * Layer 4d — "Deduper": semantic near-duplicate detection over the offload ledger.
 *
 * Agentic loops re-run similar commands and re-observe near-identical tool
 * output; those archived rows stack up in the ledger and the Living Manifest
 * as N copies of the same gist. This worker embeds ledger entries through a
 * local llama.cpp /v1/embeddings endpoint (CPU-side bge-small by default,
 * systemd/llama-embed.service) and marks entries whose cosine similarity to
 * an EARLIER canonical entry crosses the cap:
 *
 *   vec store: <key>.vec.json → { model, dim, vecs: {id:[…]}, dups: {id:{of,cos}} }
 *
 * Guarantees / invariants (janitor template):
 *  - Fire-and-forget only. The caller never awaits this; failures (endpoint
 *    down, timeout, malformed response) set a backoff cooldown and the next
 *    request retries. It can never block or break an LLM request path.
 *  - LOSSLESS by construction: ledger rows are NEVER mutated — the JSONL is
 *    the full-fidelity source of truth. Dup marks live in the sidecar store
 *    and shape RENDERING only (manifest rows collapse, recall annotates,
 *    janitor skips); the kernel-sync list stays 1:1 with ledger rows so the
 *    manifest's varName[absoluteIndex] contract holds.
 *  - Canonical = OLDEST: the first occurrence owns the content; later
 *    near-duplicates point at it.
 *  - One pass per firing, one embeddings request per pass (≤ EMBED_BATCH_MAX
 *    inputs); a deeper backlog drains across firings — never a drain loop.
 *  - Per-session serialization via an in-flight flag; model change resets the
 *    store (cosines across models/dimensions are meaningless).
 *  - HTTP via global fetch + AbortSignal.timeout — the house pattern
 *    (progress-buffer.ts digest endpoint), no HTTP module dependency.
 */

import * as fs from "node:fs";
import * as pathModule from "node:path";
import { readLedgerEntries, safeSessionKey, OFFLOAD_DIR } from "./layer-kernel-offload.js";
import type { ContextBudgetConfig } from "./config.js";

interface SessionState {
	running: boolean;
	lastFailAt: number;
}

const state = new Map<string, SessionState>();

/** Max inputs per embeddings request; one request per firing (janitor pacing). */
export const EMBED_BATCH_MAX = 64;

export interface DupInfo {
	of: string;
	cos: number;
}

interface VecStore {
	model: string;
	dim: number;
	vecs: Record<string, number[]>;
	dups: Record<string, DupInfo>;
}

/** Sidecar vector-store path for a session (<key>.vec.json beside the ledger). */
export function vecStorePathForSession(sessionId: string): string {
	return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}.vec.json`);
}

/** Raw read, no model check. Absent/corrupt → null. */
function readStoreFile(sessionId: string): VecStore | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(vecStorePathForSession(sessionId), "utf8")) as VecStore;
        if (parsed && typeof parsed === "object" && typeof parsed.vecs === "object" && typeof parsed.dups === "object") {
            return parsed;
        }
    } catch { /* absent or corrupt — treat as none */ }
    return null;
}

// ── Store read cache (hot-path guard) ────────────────────────────────────
// readDupMap runs on EVERY LLM call (Living Manifest refresh) and the dedup
// threshold gate runs per firing — both previously parsed the FULL vec store
// (all 384-dim vectors; ~3 MB JSON projected at 1000 embedded entries) just
// to glance at the tiny dups map. Same pattern as layer-kernel-offload's
// ledger cache: one stat() gates reuse, a changed mtime+size rebuilds, and
// saveStore drops the entry on write. Cached snapshots are shared READ-ONLY
// objects — the embed pass clones before mutating (see maybeRunDeduper), so
// a pass that fails mid-batch can never leak unsaved marks into readers.
interface StoreSnapshot { mtimeMs: number; size: number; store: VecStore | null }
const storeCache = new Map<string, StoreSnapshot>();

/** Cached read of a session's vec store. Absent/corrupt → null. */
function readStoreCached(sessionId: string): VecStore | null {
    const file = vecStorePathForSession(sessionId);
    let st: fs.Stats;
    try {
        st = fs.statSync(file); // throws ENOENT when absent — normal for never-deduped sessions
    } catch {
        storeCache.delete(file);
        return null;
    }
    const cached = storeCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.store;
    const parsed = readStoreFile(sessionId);
    if (storeCache.size >= 16) storeCache.clear(); // crude eviction — sessions are few; a rebuild is one parse anyway
    storeCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, store: parsed });
    return parsed;
}

/** Classification-path load: a store from a DIFFERENT embedding model resets (cosines across models are noise).
 *  The returned object is SHARED (cache-backed) — treat as read-only; the embed pass clones before mutating. */
function loadStore(sessionId: string, model: string): VecStore {
    const s = readStoreCached(sessionId);
    return s && s.model === model ? s : { model, dim: 0, vecs: {}, dups: {} };
}

function saveStore(sessionId: string, store: VecStore): void {
    try {
        if (!fs.existsSync(OFFLOAD_DIR)) fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
        const file = vecStorePathForSession(sessionId);
        const tmp = `${file}.tmp${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(store), "utf8");
        fs.renameSync(tmp, file); // atomic — readers never see a torn file
        storeCache.delete(file); // also guards same-mtime+size rewrites
    } catch (err) {
        console.warn(`[dedup] vec store write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** Dup map for render-time consumers (manifest rows, recall notes, janitor filtering). Absent store → {}. */
export function readDupMap(sessionId: string): Record<string, DupInfo> {
    return readStoreCached(sessionId)?.dups ?? {};
}

/** Cosine similarity; zero-magnitude vectors score 0 (never NaN). */
export function cosine(a: readonly number[], b: readonly number[]): number {
	const n = Math.min(a.length, b.length);
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < n; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	if (na === 0 || nb === 0) return 0;
	return dot / Math.sqrt(na * nb);
}

/** Embed input text for a ledger row — role prefix + content, clipped (mirrors recall's coercion).
 *  Empty-content rows return "" — the role prefix alone would make every empty
 *  row a mutual near-dup of every other ("user" vs "user", cos 1.0). */
function entryEmbedText(e: Record<string, unknown>, maxChars: number): string {
	let base: string;
	if (typeof e.text === "string") base = e.text;
	else if (typeof e.content === "string") base = e.content;
	else {
		try { base = JSON.stringify(e.content ?? ""); } catch { base = ""; }
	}
	if (base.trim().length === 0) return "";
	const head = `${String(e.role ?? "")} ${base}`.trim();
	return head.length > maxChars ? head.slice(0, maxChars) : head;
}

/**
 * If enough unembedded ledger entries have accumulated, run one background
 * embeddings pass and persist near-dup marks to the sidecar store.
 * Safe to call on every request; cheap no-op when there is nothing to do.
 * Never throws.
 */
export async function maybeRunDeduper(sessionId: string, cfg: ContextBudgetConfig): Promise<void> {
	const d = cfg.dedup;
	if (!d || !d.enabled) return;

	try {
		let st = state.get(sessionId);
		if (!st) { st = { running: false, lastFailAt: 0 }; state.set(sessionId, st); }
		if (st.running) return; // per-session serialization — one in-flight pass max
		const now = Date.now();
		if (now - st.lastFailAt < d.failBackoffMs) return; // failure cooldown

		const entries = readLedgerEntries(sessionId).filter((e) => e.kind !== "summary");
		const store = loadStore(sessionId, d.model);
		const uncovered = entries.filter((e) => {
			const id = String(e.id ?? "");
			return id !== "" && store.vecs[id] === undefined && entryEmbedText(e, d.maxEntryChars).length > 0;
		});
		if (uncovered.length < Math.max(1, d.batchSize)) return; // threshold gate

		st.running = true;
		try {
			const batch = uncovered.slice(0, EMBED_BATCH_MAX);
			const inputs = batch.map((e) => entryEmbedText(e, d.maxEntryChars));

			const res = await fetch(d.url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: d.model, input: inputs }),
				signal: AbortSignal.timeout(d.timeoutMs),
			});
			if (!res.ok) throw new Error(`embeddings endpoint HTTP ${res.status}`);
			const body = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
			if (!Array.isArray(body.data) || body.data.length !== batch.length) {
				throw new Error(`embeddings endpoint returned ${body.data?.length ?? 0} of ${batch.length} vectors`);
			}
			const byIndex = new Map<number, number[]>();
			for (const item of body.data) {
				if (Array.isArray(item.embedding)) byIndex.set(item.index ?? 0, item.embedding);
			}

			// Mutations go to a CLONE of the cached store — loadStore hands out
			// the shared snapshot object (readDupMap / the threshold gate above),
			// so this pass must never write into it directly.
			const working = structuredClone(store);

			// Canonicals = embedded entries that are not themselves dups.
			// Chronological (ledger order) — the oldest occurrence owns the content.
			const canonicalIds = entries
				.filter((e) => { const id = String(e.id ?? ""); return id !== "" && working.vecs[id] !== undefined && working.dups[id] === undefined; })
				.map((e) => String(e.id));

			const round4 = (v: number[]) => v.map((x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0));
			let newDups = 0;
			for (let i = 0; i < batch.length; i++) {
				const id = String(batch[i].id ?? "");
				const vec = round4(byIndex.get(i) ?? []);
				if (id === "" || vec.length === 0) continue;
				if (working.dim === 0) working.dim = vec.length;

				let dupOf: DupInfo | null = null;
				for (const cid of canonicalIds) {
					const cos = cosine(vec, working.vecs[cid]);
					if (cos >= d.similarityCap) { dupOf = { of: cid, cos: Math.round(cos * 1000) / 1000 }; break; }
				}
				working.vecs[id] = vec;
				if (dupOf) { working.dups[id] = dupOf; newDups++; }
				else canonicalIds.push(id); // fresh canonical for the rest of this batch
			}

			saveStore(sessionId, working);
			console.info(
				`[dedup] embedded ${batch.length} ledger entries: ${newDups} near-dup(s), ${canonicalIds.length} canonical(s)` +
				(uncovered.length > batch.length ? `; ${uncovered.length - batch.length} more next firing` : ""),
			);
		} catch (err) {
			st.lastFailAt = Date.now();
			console.warn(`[dedup] pass failed (backing off ${Math.round(d.failBackoffMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			st.running = false;
		}
	} catch (err) {
		// Last line of defense — deduper must never take down the request path.
		console.warn(`[dedup] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
	}
}
