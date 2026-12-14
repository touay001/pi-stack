import { log } from "@pi-context/core/lib/log.js";
/**
 * Layer 4r — relevance scoring for victim selection ("semantic offload").
 *
 * The offload policy was recency-only: waves archived the OLDEST stale units
 * first, regardless of what the current task still needs. This layer embeds
 * conversation units through the local /v1/embeddings endpoint (shared with
 * dedup by default), scores every archivable unit against a FOCUS vector (the
 * centroid of the last `focusUnits` unit vectors — where the task is heading
 * NOW), and hands the scores to offloadStaleTurns so:
 *
 *   - UNRELATED units archive first (victim priority = relevanceWeight·(1−cos)
 *     + ageWeight·age, blocks sorted by token-weighted mean before the batch
 *     slice), and
 *   - clearly-RELATED old units (cos ≥ protectThreshold) survive waves.
 *
 * Invariants (dedup template):
 *  - Fire-and-forget embed pass; never awaited by the request path; failures
 *    back off and retry later; NEVER throws.
 *  - Total degradation: no vectors / endpoint down / disabled → offload waves
 *    run exactly as today (chronological). Relevance can only REORDER victims
 *    and PROTECT units — it can never invent archivable content.
 *  - Embed text EXCLUDES thinking blocks: the local provider never receives
 *    replayed thinking (measured: 47.5k server prompt vs 139.5k local
 *    estimate), so unit semantics live in prose, tool calls and tool results.
 *
 * Store: <key>.uvec.json → { model, dim, vecs: {unitLeadId: [floats]} } —
 * mtime-cached like dedup's vec store, pruned to ids still in the working set
 * on every pass, reset when the embedding model changes.
 */
import * as fs from "node:fs";
import * as pathModule from "node:path";
import { OFFLOAD_DIR, safeSessionKey, stableMsgId } from "./layer-kernel-offload.js";
import { cosine } from "./dedup.js";
import { endpointDisabled, type RelevanceConfig } from "./config.js";

type AgentMessage = any;

/** Max inputs per embeddings request (janitor/dedup pacing). */
export const EMBED_BATCH_MAX = 64;

interface UnitVecStore {
	model: string;
	dim: number;
	vecs: Record<string, number[]>;
}

interface SessionState {
	running: boolean;
	lastFailAt: number;
}
const state = new Map<string, SessionState>();

/** Sidecar unit-vector store path (<key>.uvec.json beside the ledger). */
export function unitVecStorePathForSession(sessionId: string): string {
	return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}.uvec.json`);
}

// ── Store read cache (dedup's stat-gated pattern) ─────────────────────────
interface StoreSnapshot { mtimeMs: number; size: number; store: UnitVecStore | null }
const storeCache = new Map<string, StoreSnapshot>();

function readStoreFile(file: string): UnitVecStore | null {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as UnitVecStore;
		if (parsed && typeof parsed === "object" && typeof parsed.vecs === "object") return parsed;
	} catch { /* absent or corrupt — treat as none */ }
	return null;
}

function readStoreCached(sessionId: string): UnitVecStore | null {
	const file = unitVecStorePathForSession(sessionId);
	let st: fs.Stats;
	try {
		st = fs.statSync(file);
	} catch {
		storeCache.delete(file);
		return null;
	}
	const cached = storeCache.get(file);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.store;
	const parsed = readStoreFile(file);
	if (storeCache.size >= 16) storeCache.clear();
	storeCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, store: parsed });
	return parsed;
}

/** Load for mutation: a store from a DIFFERENT embedding model resets. */
function loadStore(sessionId: string, model: string): UnitVecStore {
	const s = readStoreCached(sessionId);
	return s && s.model === model ? s : { model, dim: 0, vecs: {} };
}

function saveStore(sessionId: string, store: UnitVecStore): void {
	try {
		if (!fs.existsSync(OFFLOAD_DIR)) fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
		const file = unitVecStorePathForSession(sessionId);
		const tmp = `${file}.tmp${process.pid}`;
		fs.writeFileSync(tmp, JSON.stringify(store), "utf8");
		fs.renameSync(tmp, file); // atomic — readers never see a torn file
		try {
			const st = fs.statSync(file);
			storeCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, store });
		} catch {
			storeCache.delete(file);
		}
	} catch (err) {
		log.warn(`[relevance] unit-vec store write failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ---------------------------------------------------------------------------
// Unit construction — MUST mirror offloadStaleTurns' unit rule: one
// context-visible lead (user/assistant/custom/bashExecution/…) + trailing
// toolResults, identified by stableMsgId(lead).
// ---------------------------------------------------------------------------

export interface ConversationUnit {
	leadId: string;
	messages: AgentMessage[];
	/** Index of the lead in the source array (age ordering). */
	order: number;
}

const LEAD_ROLES = new Set(["user", "assistant", "custom", "bashExecution", "branchSummary", "compactionSummary"]);

/** Split a message array into units the same way offloadStaleTurns does. */
export function buildUnits(messages: AgentMessage[]): ConversationUnit[] {
	const units: ConversationUnit[] = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (!m || !LEAD_ROLES.has(m.role)) continue; // system prompts and trailing toolResults belong elsewhere
		const id = stableMsgId(m);
		if (!id) continue;
		const unit: ConversationUnit = { leadId: id, messages: [m], order: units.length };
		let j = i + 1;
		while (j < messages.length && messages[j]?.role === "toolResult") {
			unit.messages.push(messages[j]);
			j++;
		}
		units.push(unit);
		i = j - 1;
	}
	return units;
}

/**
 * Embed input for one unit — role-prefixed digest of the lead's text/toolCall
 * head + the first toolResult's head, clipped. THINKING BLOCKS EXCLUDED (the
 * local provider never receives them; they carry no unit semantics).
 */
export function unitEmbedText(unit: ConversationUnit, maxChars: number): string {
	const parts: string[] = [];
	const lead = unit.messages[0];
	const role = String(lead?.role ?? "");
	const pushClipped = (s: string, cap: number) => {
		const t = s.trim();
		if (t.length > 0) parts.push(t.length > cap ? t.slice(0, cap) : t);
	};

	if (Array.isArray(lead?.content)) {
		for (const block of lead.content) {
			if (!block) continue;
			if (block.type === "text") pushClipped(String(block.text ?? ""), maxChars);
			else if (block.type === "toolCall" && block.name) {
				let argsHead = "";
				try { argsHead = JSON.stringify(block.arguments ?? {}).slice(0, 160); } catch { /* name alone */ }
				pushClipped(`${block.name}(${argsHead})`, maxChars);
			}
			// thinking deliberately skipped
		}
	} else if (typeof lead?.content === "string") {
		pushClipped(lead.content, maxChars);
	} else if (typeof lead?.summary === "string") {
		pushClipped(lead.summary, maxChars); // branchSummary/compactionSummary leads
	}

	// First toolResult head — often the meat of a unit (what the tool returned).
	const tr = unit.messages[1];
	if (tr && Array.isArray(tr.content)) {
		for (const block of tr.content) {
			if (block?.type === "text") { pushClipped(String(block.text ?? ""), Math.floor(maxChars / 2)); break; }
		}
	} else if (tr && typeof tr.content === "string") {
		pushClipped(tr.content, Math.floor(maxChars / 2));
	}

	const head = `${role} ${parts.join("\n")}`.trim();
	if (head.length <= role.length + 1) return ""; // role prefix alone would make empty units mutual twins
	return head.length > maxChars ? head.slice(0, maxChars) : head;
}

// ---------------------------------------------------------------------------
// Background embed pass
// ---------------------------------------------------------------------------

/**
 * If enough in-view units lack vectors, run one embeddings request (≤ EMBED_BATCH_MAX
 * inputs) and persist to the unit-vec store, pruning ids no longer in the
 * working set. Fire-and-forget contract: safe on every request, never throws.
 */
export async function maybeEmbedUnits(sessionId: string, cfg: RelevanceConfig, messages: AgentMessage[]): Promise<void> {
	// Empty endpoint = no embed sidecar in this install → OFF (no doomed fetch).
	if (!cfg || !cfg.enabled || endpointDisabled(cfg.url)) return;
	try {
		let st = state.get(sessionId);
		if (!st) { st = { running: false, lastFailAt: 0 }; state.set(sessionId, st); }
		if (st.running) return;
		const now = Date.now();
		if (now - st.lastFailAt < cfg.failBackoffMs) return;

		const units = buildUnits(messages);
		const liveIds = new Set(units.map((u) => u.leadId));
		const store = loadStore(sessionId, cfg.model);

		// Prune ids that left the working set (bounded store: in-view units only).
		const prunable = Object.keys(store.vecs).filter((id) => !liveIds.has(id));

		const uncovered = units.filter((u) => store.vecs[u.leadId] === undefined && unitEmbedText(u, cfg.maxUnitChars).length > 0);
		if (uncovered.length < Math.max(1, cfg.batchSize) && prunable.length === 0) return;

		st.running = true;
		try {
			if (uncovered.length > 0) {
				const batch = uncovered.slice(0, EMBED_BATCH_MAX);
				const inputs = batch.map((u) => unitEmbedText(u, cfg.maxUnitChars));
				const res = await fetch(cfg.url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ model: cfg.model, input: inputs }),
					signal: AbortSignal.timeout(cfg.timeoutMs),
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

				const working = structuredClone(store); // shared snapshot is read-only
				const round4 = (v: number[]) => v.map((x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0));
				let added = 0;
				for (let i = 0; i < batch.length; i++) {
					const vec = round4(byIndex.get(i) ?? []);
					if (vec.length === 0) continue;
					if (working.dim === 0) working.dim = vec.length;
					working.vecs[batch[i].leadId] = vec;
					added++;
				}
				for (const id of prunable) delete working.vecs[id];
				saveStore(sessionId, working);
				log.info(`[relevance] embedded ${added} unit(s)${prunable.length > 0 ? `, pruned ${prunable.length} stale vector(s)` : ""}${uncovered.length > batch.length ? `; ${uncovered.length - batch.length} more next firing` : ""}`);
			} else if (prunable.length > 0) {
				const working = structuredClone(store);
				for (const id of prunable) delete working.vecs[id];
				saveStore(sessionId, working);
			}
		} catch (err) {
			st.lastFailAt = Date.now();
			log.warn(`[relevance] embed pass failed (backing off ${Math.round(cfg.failBackoffMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			st.running = false;
		}
	} catch (err) {
		// Last line of defense — must never take down the request path.
		log.warn(`[relevance] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ---------------------------------------------------------------------------
// Scoring (pure, sync — hot path)
// ---------------------------------------------------------------------------

export interface RelevanceScores {
	/** unitLeadId → cosine vs the focus vector (only units with vectors) */
	scores: Map<string, number>;
	/** False when no focus could be built (<2 focus vectors) — callers skip relevance entirely */
	ready: boolean;
}

/**
 * Score every unit against the task-focus centroid. Reads only the cached
 * store; never performs IO beyond the stat-gated read. Units without vectors
 * are simply absent from the map (callers treat missing as neutral).
 */
export function computeRelevanceScores(sessionId: string, cfg: RelevanceConfig, messages: AgentMessage[]): RelevanceScores {
	const empty: RelevanceScores = { scores: new Map(), ready: false };
	if (!cfg || !cfg.enabled || endpointDisabled(cfg.url)) return empty;

	const store = readStoreCached(sessionId);
	if (!store || store.dim === 0 || Object.keys(store.vecs).length === 0) return empty;

	const units = buildUnits(messages);
	const focusLeads = units.slice(-Math.max(2, cfg.focusUnits))
		.map((u) => store.vecs[u.leadId])
		.filter((v): v is number[] => Array.isArray(v) && v.length > 0);
	if (focusLeads.length < 2) return empty; // a single unit is not a direction

	// Centroid of the focus window (normalised implicitly by cosine).
	const focus = new Array(store.dim).fill(0);
	for (const vec of focusLeads) {
		for (let i = 0; i < store.dim; i++) focus[i] += vec[i] ?? 0;
	}

	const scores = new Map<string, number>();
	for (const unit of units) {
		const vec = store.vecs[unit.leadId];
		if (!Array.isArray(vec) || vec.length === 0) continue;
		const cos = cosine(focus, vec);
		scores.set(unit.leadId, Math.round(cos * 1000) / 1000);
	}
	return { scores, ready: scores.size >= 2 };
}
