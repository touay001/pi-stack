import { log } from "@pi-context/core/lib/log.js";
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
import { endpointDisabled, type ContextBudgetConfig } from "./config.js";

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

/** Mechanical artifact markers - text rendered by THIS extension, not conversation. */
export const DEDUP_ARTIFACT_MARKERS: readonly string[] = [
	"LIVING MANIFEST", // the Living Manifest block, re-injected on every call
	"EXECUTION ANCHOR", // its anti-loop directives header
	"near-dup of", // dup annotation rows carry their own marker into the next injection
	"omitted by context budget", // Layer-3 tool-result stubs (renderStub)
];

/**
 * True for mechanically-emitted ledger text: the Living Manifest injection (and
 * its anti-loop directives), dup-annotation rows, and Layer-3 tool-result stubs.
 *
 * Why this is load-bearing (2026-11-07 review): the manifest is re-rendered on
 * EVERY call, so consecutive copies score 0.96-0.98 cosine against each other and
 * against stubs sharing a marker. They were therefore embedded, marked as dups,
 * and (via offload's run-collapse) each re-injection archived as its own ledger
 * row. Worse, the model then wrote turns ABOUT those dup rows, which archived and
 * embedded as second-order dups of them - the near-dup machinery emitting the very
 * tokens it exists to suppress, with nothing bounding it. Measured on a live
 * session: manifest rows 0.90-0.94 against the agent's own tool results and
 * thinking blocks, plus a third-order layer of turns about those marks.
 *
 * Effect: artifacts are never embedded, never marked, never canonical - so they
 * can neither seed a dup wave nor be the canonical real content points at. The
 * ledger itself is untouched (rows stay 1:1 and render as ordinary rows); the vec
 * store simply holds nothing for them, and each re-injection costs zero embeddings
 * instead of one. Marks written by EARLIER passes are pruned on the next pass.
 *
 * Deliberately conservative (substring match anywhere): a turn that merely QUOTES a
 * marker is treated as an artifact and loses its dup mark. Correct trade - missing
 * one mark on a quote is cheap, marking the injection is not.
 */
export function isDedupArtifactText(content: string): boolean {
	return DEDUP_ARTIFACT_MARKERS.some((m) => content.includes(m));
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
        try {
            // Perf fix C: seed the cache with EXACTLY what we just wrote. The old
            // delete forced readDupMap to re-parse the whole ~3MB vec store on the
            // next LLM call after every dedup pass (a visible per-call spike).
            const st = fs.statSync(file);
            storeCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, store });
        } catch {
            // Stat failed — fall back to invalidation (also guards same-mtime+size rewrites).
            storeCache.delete(file);
        }
    } catch (err) {
        log.warn(`[dedup] vec store write failed: ${err instanceof Error ? err.message : String(err)}`);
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
	// Empty endpoint = the embed sidecar is not part of this install (no
	// llama-infra / pi-rag) → capability OFF. Short-circuit BEFORE the store
	// work so a standalone pi-context never burns a doomed fetch + backoff.
	if (!d || !d.enabled || endpointDisabled(d.url)) return;

	try {
		let st = state.get(sessionId);
		if (!st) { st = { running: false, lastFailAt: 0 }; state.set(sessionId, st); }
		if (st.running) return; // per-session serialization — one in-flight pass max
		const now = Date.now();
		if (now - st.lastFailAt < d.failBackoffMs) return; // failure cooldown

		const entries = readLedgerEntries(sessionId).filter((e) => e.kind !== "summary");
		let store = loadStore(sessionId, d.model);
		// Embeddable rows computed ONCE per row: entryEmbedText hashes the full text,
		// and the old inline filter hashed the same string twice per row. Artifacts
		// (manifest injections, stubs, annotation rows) are dropped here, so they are
		// never embedded, never canonical, and never drive the threshold gate below -
		// a pure-manifest backlog is not a wave worth an embeddings request.
		const embeddable: Array<{ id: string; txt: string }> = [];
		const artifactIds = new Set<string>();
		for (const e of entries) {
			const id = String(e.id ?? "");
			if (id === "") continue;
			const txt = entryEmbedText(e, d.maxEntryChars);
			if (txt.length === 0) continue;
			if (isDedupArtifactText(txt)) { artifactIds.add(id); continue; }
			embeddable.push({ id, txt });
		}
		const uncovered = embeddable.filter((r) => store.vecs[r.id] === undefined);

		// Self-heal stores written before this fix existed: they hold vectors and dup
		// marks for artifact rows, which is why manifest rows still render as
		// "⧉ near-dup of". Purged HERE rather than only inside the pass, because the
		// threshold gate below returns early — a session whose only churn is the
		// manifest would otherwise never purge. One sidecar rewrite per session, then
		// nothing to do (artifacts never re-enter the store).
		const staleArtifactIds = [...artifactIds].filter(
			(id) => store.vecs[id] !== undefined || store.dups[id] !== undefined,
		);
		if (staleArtifactIds.length > 0) {
			const healed = structuredClone(store);
			for (const id of staleArtifactIds) { delete healed.vecs[id]; delete healed.dups[id]; }
			saveStore(sessionId, healed);
			store = healed;
			log.info(`[dedup] purged ${staleArtifactIds.length} pre-fix artifact mark(s) — manifest/stub rows are no longer dedup candidates`);
		}
		if (uncovered.length < Math.max(1, d.batchSize)) return; // threshold gate

		st.running = true;
		try {
			const batch = uncovered.slice(0, EMBED_BATCH_MAX);
			const inputs = batch.map((r) => r.txt);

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

			// Canonicals = embedded, NON-dup rows (chronological - the oldest
			// occurrence owns the content). Built from `embeddable`, so artifacts are
			// excluded: real content can never be marked against a manifest/stub copy.
			// Only non-dups enter here and only non-dups are pushed below, therefore
			// every mark points DIRECTLY at a canonical - chains are depth 1 BY
			// CONSTRUCTION. That is exactly the second-order layer this fix exists to
			// prevent, and it is pinned by a test rather than a runtime chain walk.
			const canonicalIds = embeddable
				.filter((r) => working.vecs[r.id] !== undefined && working.dups[r.id] === undefined)
				.map((r) => r.id);
			// Self-heal: drop marks/vectors a pre-fix pass wrote for artifacts, so the
			// manifest stops rendering as a near-dup once this pass saves.
			for (const aid of artifactIds) { delete working.vecs[aid]; delete working.dups[aid]; }

			const round4 = (v: number[]) => v.map((x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0));
			let newDups = 0;
			for (let i = 0; i < batch.length; i++) {
				const id = batch[i].id;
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
			log.info(
				`[dedup] embedded ${batch.length} ledger entries: ${newDups} near-dup(s), ${canonicalIds.length} canonical(s)` +
				(uncovered.length > batch.length ? `; ${uncovered.length - batch.length} more next firing` : ""),
			);
		} catch (err) {
			st.lastFailAt = Date.now();
			log.warn(`[dedup] pass failed (backing off ${Math.round(d.failBackoffMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			st.running = false;
		}
	} catch (err) {
		// Last line of defense — deduper must never take down the request path.
		log.warn(`[dedup] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
	}
}
