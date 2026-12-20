import { log } from "@pi-context/core/lib/log.js";
/**
 * Kernel offload layer – Option C fidelity-preserving archival.
 *
 * Instead of summarising/compaction, move whole-fidelity turns out of the
 * model prompt into persistent IPython kernel variables. The TypeScript side
 * only decides WHAT to archive and HOW MANY tokens are logically removed
 * from the prompt view; actual persistence happens in the Python runtime.
 *
 * Invariants (§4.3):
 * - operates on a structuredClone of the message array only
 * - never mutates session storage
 * - reversible: removing items from the prompt view is undone automatically
 *   when the state machine relaxes to NORMAL
 */

export interface OffloadResult {
    archivedIds: Set<string>;
    tokensRemoved: number;
    /** Merge-blocks archived this call (distinct blockId values among emitted rows). */
    blocks: number;
}

type Unit = { startIdx: number; endIdx: number; size: number; ids: string[] };

type AgentMessage = any;

/**
 * Stable identity for a message across LLM calls.
 *
 * pi re-clones the message array for every context event and never mutates
 * session storage, so positional indices are NOT stable — identity must come
 * from the message itself. Session messages always carry `timestamp`; `id`
 * wins when present. Returns null when neither exists: such a message cannot
 * be tracked across calls and must never be archived (it could never be
 * re-filtered reliably on subsequent calls).
 *
 * This is the SINGLE source of offload identity — archiving and prompt-view
 * filtering must both use it or ids will never match.
 */
export function stableMsgId(m: AgentMessage): string | null {
    const base = m?.id ?? m?.timestamp;
    if (base === undefined || base === null) return null;
    return `${m.role}-${String(base)}`;
}

/** Sentinel for "untrackable message" set lookups (never matches a real id) */
export const UNTRACKED_MSG = "\u0000untracked";

/**
 * Filesystem- and kernel-safe session key (C3 fix).
 *
 * pi generates ids like `2026-08-23T07-32-56-463Z_01a02d89-...` — safe today,
 * but the raw id was interpolated into ledger paths (traversal risk) AND into
 * kernel python code (injection risk). This folds any id deterministically
 * into `[a-z0-9_]{1,30}`:
 *   - strips everything outside [a-zA-Z0-9], lowercases (timestamp T/Z markers)
 *   - ids longer than 30 chars are truncated + tagged with a sha1 fragment,
 *     keeping the mapping stable and collision-resistant
 * `offloaded_<key>` also fits context_store's NAME_RE (`[a-z][a-z0-9_]{0,40}`),
 * so the kernel variable becomes queryable via the context_store tool.
 */
// crypto and fs are only needed for specific functions (hashing, archival)
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as pathModule from "path";

export function safeSessionKey(sessionId: string): string {
    const sanitized = String(sessionId ?? "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
    if (!sanitized) return "session";
    if (sanitized.length <= 30) return sanitized;
    const hash = createHash("sha1").update(String(sessionId)).digest("hex").slice(0, 8);
    return `${sanitized.slice(0, 21)}_${hash}`; // ≤ 30 chars
}

/** How many stale BLOCKS to pull out per CRITICAL pressure wave (with merge-blocks
 *  enabled; with minBlockTokens=0 a block degenerates to one unit and this counts
 *  units again). */
const OFFLOAD_BATCH = 6;

/**
 * Selects stale conversation UNITS for archival, serialises their payload
 * to a JSON manifest for the Python side to ingest, and returns an estimate
 * of tokens removed from the prompt view.
 *
 * A UNIT = one context-visible message (user / assistant / custom / …) plus
 * every toolResult immediately following it. This mirrors pi's own compaction
 * rule ("never cut at tool results — they must follow their tool call"):
 * removing an assistant message while keeping its toolResults (or the
 * reverse) orphans a toolCall and makes providers reject the request.
 *
 * Real agent context is dominated by toolResult payloads and toolCall
 * arguments — NOT user/assistant prose — so units are what actually moves
 * the needle; prose-only offload cleared ~40 tokens against a 22k deficit.
 *
 * ── Merge-block alignment (minBlockTokens > 0) ──────────────────────────
 * Adjacent stale units are coalesced, in strict chronological/conversation
 * order, into BLOCKS of at least minBlockTokens estimated tokens — a PURE
 * merge: blocks never split a unit (tool-call invariant) and never reorder
 * (no largest-first picking). batchSize then counts BLOCKS per wave. Runs
 * that end below the threshold (the tail of the stale region, or a run cut
 * short by a recall-hot unit we cannot archive across) PARK: they wait for a
 * later wave rather than archiving dust — a parked wave returns 0 blocks and
 * the caller's wave loop breaks cleanly on it. minBlockTokens ≤ 1 disables
 * alignment (every unit is its own block, the historical behavior).
 *
 * ── First-units pin (pinFirstUnits > 0) ─────────────────────────────────
 * Waves go oldest-first, so without a pin the ORIGINAL TASK DEFINITION is
 * always the first casualty of pressure — a salience inversion (the model
 * ends up budget.recall-ing its own mission statement). The first N units
 * are exempt from victim selection, statelessly (identified positionally on
 * every call — no persisted pin file to drift).
 *
 * The manifest is written atomically to the XDG-resolved offload ledger
 * (<key>.jsonl). The Python harness / kernel sync loads entries into
 * kernel-resident variables so they remain queryable without re-prompting
 * the model; each row carries the blockId of its merge-block.
 */
/** Relevance-aware victim selection (Layer 4r). Both params optional with
 *  legacy defaults — absent scores reproduce today's chronological waves
 *  byte-for-byte. Scores are unitLeadId → cosine vs the task-focus centroid
 *  (layer-relevance.ts); `protect` removes clearly-related units from the
 *  victim pool; `pierceRecentWindow` lets clearly-unrelated units inside the
 *  recent window be archived (the LAST unit — the current turn — never is);
 *  weights blend (1−cos) against normalised age for block ordering. */
export interface RelevanceOpts {
    protect?: boolean;
    pierceRecentWindow?: boolean;
    relevanceWeight?: number;
    ageWeight?: number;
    protectThreshold?: number;
}

export function offloadStaleTurns(
    messages: AgentMessage[],
    sessionId: string,
    keepRecent: number = 8,
    manifestCustomType: string | null = null,
    batchSize: number = OFFLOAD_BATCH,
    minBlockTokens: number = 0,
    pinFirstUnits: number = 0,
    relevanceScores?: Map<string, number>,
    relevanceOpts: RelevanceOpts = {},
): OffloadResult {
    const candidates: Array<{ startIdx:number; endIdx:number; size:number; ids:string[] }> = [];

    // ── Build archivable units ────────────────────────────────────────────
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const role = m?.role;
        if (role === "system") continue;                       // never archive the system prompt
        if (role === "toolResult") continue;                   // belongs to the previous unit
        if (role === "custom" && manifestCustomType && m.customType === manifestCustomType) continue; // our own injected manifest is ephemeral
        if (role !== "user" && role !== "assistant" && role !== "custom"
            && role !== "bashExecution" && role !== "branchSummary" && role !== "compactionSummary") continue;

        const unit: { startIdx:number; endIdx:number; size:number; ids:string[] } = { startIdx:i, endIdx:i+1, size:0, ids:[] };

        // Consume the lead message + its trailing toolResults as one unit.
        let j = i;
        let trackable = true;
        while (j < messages.length) {
            const msg = messages[j];
            const id = stableMsgId(msg);
            if (!id) { trackable = false; break; }
            unit.ids.push(id);
            unit.size += messagePayloadTokens(msg);
            j++;
            if (j < messages.length && messages[j].role === "toolResult") continue;
            break;
        }
        unit.endIdx = j;
        if (!trackable || unit.ids.length === 0) continue;
        candidates.push(unit);
        i = j - 1; // next loop iteration continues after this unit
    }

    // ── First-units pin: the task anchor is never a victim ───────────────
    const pinnedCount = Math.max(0, Math.min(pinFirstUnits, candidates.length));

    // ── Protect the recent window (in UNITS, not messages) ────────────────
    const staleEnd = Math.max(pinnedCount, candidates.length - keepRecent);
    const stale: Array<{ unit: Unit; candIdx: number }> = [];
    for (let ci = pinnedCount; ci < staleEnd; ci++) stale.push({ unit: candidates[ci], candIdx: ci });

    // ── Relevance protection (Layer 4r) ────────────────────────────────────
    // Clearly-related old units (cos ≥ protectThreshold vs the task focus)
    // leave the victim pool — same shape as recall-hot protection below. Only
    // when protect is enabled: under hard overflow the caller passes
    // protect=false so waves always make progress. Un-vectorised units are
    // neutral and stay eligible.
    const hasScores = relevanceScores !== undefined && relevanceScores.size > 0;
    const protectThreshold = relevanceOpts.protectThreshold ?? 0.78;
    let eligiblePool = stale;
    if (relevanceOpts.protect !== false && hasScores) {
        const before = stale.length;
        eligiblePool = stale.filter((e) => {
            const cos = relevanceScores!.get(e.unit.ids[0] ?? "");
            return cos === undefined || cos < protectThreshold;
        });
        if (before > eligiblePool.length) {
            log.info(`[context-budget] offload wave: relevance protection held ${before - eligiblePool.length} unit(s) (cos ≥ ${protectThreshold} vs focus)`);
        }
    }

    // ── Relevance pierce (aggressive posture only) ─────────────────────────
    // Clearly-UNRELATED units inside the recent window (cos < threshold − 0.15)
    // become archivable under pressure. The LAST unit — the current turn — is
    // never eligible, whatever its score.
    if (relevanceOpts.pierceRecentWindow && hasScores) {
        const pierceBelow = protectThreshold - 0.15;
        const added: Array<{ unit: Unit; candIdx: number }> = [];
        for (let ci = staleEnd; ci < candidates.length - 1; ci++) {
            const unit = candidates[ci];
            const cos = relevanceScores!.get(unit.ids[0] ?? "");
            if (cos !== undefined && cos < pierceBelow) added.push({ unit, candIdx: ci });
        }
        if (added.length > 0) {
            eligiblePool = [...eligiblePool, ...added].sort((a, b) => a.candIdx - b.candIdx);
            log.info(`[context-budget] offload wave: relevance pierce added ${added.length} unrelated recent unit(s) (cos < ${pierceBelow.toFixed(2)})`);
        }
    }

    // Compaction-aware recall (§recall-hot): turns whose content was just re-fetched via budget.recall are "hot" until they age out of the recent window (HOT_TTL_MS). Re-archiving them immediately would thrash — retrieve → truncate → retrieve again. They stay out of victim selection; everything else stays chronological.
    const hotIds = getHotRecalledIds(sessionId);
    const eligible = eligiblePool.filter((e) => !e.unit.ids.some((id) => hotIds.has(id)));
    if (eligiblePool.length > 0 && hotIds.size > 0 && eligible.length < eligiblePool.length) {
        log.info(`[context-budget] offload wave: recall-hot protection held ${eligiblePool.length - eligible.length} unit(s)`);
    }

    // ── Merge-block alignment: contiguous chronological runs ≥ minBlockTokens ──
    // Runs break where adjacency in the CONVERSATION breaks — a recall-hot
    // unit (or the pin/recent boundaries) splits runs because archiving
    // across its protection is not allowed. Sub-threshold runs park.
    const fullBlocks: Unit[][] = [];
    let parkedRuns = 0;
    let run: Unit[] = [];
    let runTokens = 0;
    let prevCandIdx = -2; // adjacency marker (candidate indexes are contiguous ints)
    const flush = () => {
        if (run.length === 0) return;
        if (runTokens >= minBlockTokens) fullBlocks.push(run);
        else parkedRuns++;
        run = []; runTokens = 0;
    };
    for (const e of eligible) {
        // A run closes when it REACHED the threshold (greedy minimal blocks —
        // the next stale unit starts a fresh run) or when conversation
        // adjacency breaks (pin boundary / recall-hot gap — archiving across
        // a protected unit is not allowed).
        if (run.length > 0 && (runTokens >= minBlockTokens || e.candIdx !== prevCandIdx + 1)) flush();
        run.push(e.unit);
        runTokens += e.unit.size;
        prevCandIdx = e.candIdx;
    }
    flush();
    if (parkedRuns > 0) {
        log.info(`[context-budget] offload wave: ${parkedRuns} stale run(s) below minBlockTokens=${minBlockTokens} — parking (no dust archival; retried as runs grow)`);
    }

    // ── Relevance ordering (Layer 4r) ─────────────────────────────────────
    // Blocks stay internally chronological (merge invariant untouched), but
    // the WAVE picks the least-related blocks first: per-unit victim priority
    // = rw·(1−cos|missing→0.5) + aw·ageNorm, block score = token-weighted
    // mean, stable sort descending. rw=0 or no scores → today's order.
    let orderedBlocks = fullBlocks;
    const rw = relevanceOpts.relevanceWeight ?? 0;
    const aw = relevanceOpts.ageWeight ?? 0;
    if (hasScores && rw > 0) {
        const lastCandIdx = candidates.length - 1;
        const ageSpan = Math.max(1, lastCandIdx - pinnedCount);
        const candIdxByLead = new Map<string, number>();
        candidates.forEach((c, ci) => candIdxByLead.set(c.ids[0] ?? String(ci), ci));
        const unitPriority = (unit: Unit): number => {
            const cos = relevanceScores!.get(unit.ids[0] ?? "");
            const rel = 1 - (cos !== undefined ? cos : 0.5); // missing vector = neutral
            const candIdx = candIdxByLead.get(unit.ids[0] ?? "") ?? lastCandIdx;
            const ageNorm = (lastCandIdx - candIdx) / ageSpan;
            return rw * rel + aw * ageNorm;
        };
        const scored = fullBlocks.map((block, i) => {
            let weightSum = 0;
            let prioritySum = 0;
            for (const u of block) {
                weightSum += Math.max(1, u.size);
                prioritySum += unitPriority(u) * Math.max(1, u.size);
            }
            return { i, score: weightSum > 0 ? prioritySum / weightSum : 0 };
        });
        scored.sort((a, b) => b.score - a.score || a.i - b.i); // stable tie-break keeps chronology
        orderedBlocks = scored.map((s) => fullBlocks[s.i]);
    }

    const batchBlocks = orderedBlocks.slice(0, Math.max(1, batchSize));

    const archivedIds = new Set<string>();
    let totalTokens = 0;

    // Deterministic block id from member unit ids — identifies the merge-block
    // across ledger rows (manifest/recall/grouping); a run that later grows
    // re-merges into a NEW block id, which is correct: ids track archival batches.
    const blockIdFor = (units: Unit[]): string =>
        `blk-${createHash("sha1").update(units.map((u) => u.ids.join("|")).join("||")).digest("hex").slice(0, 12)}`;

    // ── Emit the ledger for the Python side ───────────────────────────────
    try {
        // Uses top-level ESM imports: import * as fs from "fs"; import * as pathModule from "path".
        // OFFLOAD_DIR is XDG-resolved (~/.local/state/pi_stack/offload by default). Legacy
        // /tmp/pi_offload ledgers/blobs are migrated there once (guarded internally).
        migrateLegacyOffload();
        const dir = OFFLOAD_DIR;
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const key = safeSessionKey(sessionId);
        const file = pathModule.join(dir, `${key}.jsonl`);
        const blobDir = pathModule.join(dir, `${key}-blobs`);
        const epoch = readEpoch(sessionId); // session-resume Phase 1: stamp every row
        const existingIds = loadLedger(file).ids; // cache-aware (H3-lite/M5): one stat() gates reuse
        const payloadLines: string[] = [];
        // Staged, not yet reported: ids/tokens commit to archivedIds/totalTokens
        // only AFTER appendLedgerEntries succeeds. Callers filter returned ids
        // out of the prompt view unconditionally, so reporting unpersisted ids
        // on a failed write would drop turns from the request with no archive.
        const pendingIds = new Set<string>();
        let pendingTokens = 0;
        for (const block of batchBlocks) {
            const blockId = blockIdFor(block);
            for (const b of block) {
            for (let k = b.startIdx; k < b.endIdx; k++) {
                const m = messages[k];
                const id = stableMsgId(m)!; // units are pre-checked trackable
                if (existingIds.has(id) || pendingIds.has(id)) continue; // crash/retry dedup
                pendingIds.add(id);
                pendingTokens += messagePayloadTokens(m);

                // C2 fix: binary blobs go to side files; the ledger keeps a
                // $blob pointer — full fidelity WITHOUT megabytes inside the
                // JSONL / per-call kernel sync line.
                let blobSeq = 0;
                const blobSink = (data: string): string => {
                    if (!fs.existsSync(blobDir)) fs.mkdirSync(blobDir, { recursive: true });
                    const fname = `${id.replace(/[^a-zA-Z0-9_-]/g, "_")}-blob${blobSeq++}.b64`;
                    fs.writeFileSync(pathModule.join(blobDir, fname), data, "utf8");
                    return pathModule.join(blobDir, fname); // absolute pointer for recall/python
                };
                payloadLines.push(JSON.stringify({
                    ts: Date.now(),
                    id,
                    role: m.role,
                    epoch,
                    blockId,
                    content: serializeForLedger(m, blobSink),
                }));
            }
            }
        }
        appendLedgerEntries(file, payloadLines);
        // Persisted — now safe to report. (blob side files written earlier
        // are harmless orphans if this line had thrown; the ledger row is
        // the commit point.)
        for (const id of pendingIds) archivedIds.add(id);
        totalTokens += pendingTokens;
    } catch (err) {
        // Best-effort by design (must not block the request) — but never
        // SILENT: fs failures must be distinguishable from success (M3).
        // Nothing commits: archivedIds stays empty, so callers keep these
        // turns in the prompt view and a later wave retries the archive.
        log.warn(`[context-budget] ledger write failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Physically remove them from the prompt view by returning ids.
    // The caller will filter them out before sending to the model.
    // blocks reflects only persisted waves: 0 on any write failure.
    return {
        archivedIds,
        tokensRemoved: totalTokens,
        blocks: archivedIds.size > 0 ? batchBlocks.length : 0,
    };
}

/** Estimated tokens of a message's full provider payload — exported for the
 *  recent-window protection budget in index.ts. */
export function estimateMessageTokens(m: AgentMessage): number {
    return messagePayloadTokens(m);
}

/** Estimated tokens of a message's full provider payload (prose, toolCall
 *  arguments, tool results, image data) — text-only sizing was missing the
 *  bulk of real agent context. */
function messagePayloadTokens(m: AgentMessage): number {
    let chars = 0;
    const content = m?.content;
    if (typeof content === "string") {
        chars = content.length;
    } else if (Array.isArray(content)) {
        for (const block of content) {
            if (!block) continue;
            if (block.type === "text" || block.type === "thinking") {
                chars += (block.text ?? block.thinking ?? "").length;
            } else if (block.type === "toolCall") {
                try { chars += JSON.stringify(block.arguments ?? {}).length; } catch { chars += 200; }
            } else if (block.type === "image") {
                const data = block.data ?? block.source ?? "";
                chars += (typeof data === "string" ? data.length : 2000);
            }
        }
    }
    if (m?.role === "bashExecution") chars += (m.command?.length ?? 0) + (m.output?.length ?? 0);
    if (m?.role === "branchSummary" || m?.role === "compactionSummary") chars += (m.summary?.length ?? 0);
    return Math.max(1, Math.round(chars / 4));
}

/** Whole-string base64 test. The old check only sampled the first 256 chars,
 *  which also matched long hex strings — now the ENTIRE string must be
 *  base64 charset before it is treated as a binary blob. */
function isBase64Blob(v: string): boolean {
    return v.length > 65536 && /^[A-Za-z0-9+/=\r\n]+$/.test(v);
}

/**
 * Whole-fidelity serialization (C2 fix). Binary blobs (image payloads etc.)
 * are extracted to side files via `onBlob` — the ledger entry keeps a
 * `{$blob: <absolute path>, chars}` pointer, so nothing is lost while the
 * JSONL and the per-call kernel sync line stay lean. Without `onBlob` (no
 * sink available) an explicit placeholder is stored and the loss is LOGGED,
 * never silent.
 */
/** Cheap pre-scan: does this payload contain any base64 string that would be
 *  treated as a binary blob? Lets serializeForLedger skip the expensive
 *  stringify→parse round-trip for text-only messages (the common case). */
function containsBase64Blob(v: unknown): boolean {
    if (typeof v === "string") return isBase64Blob(v);
    if (!v || typeof v !== "object") return false;
    if (Array.isArray(v)) return v.some(containsBase64Blob);
    for (const val of Object.values(v as Record<string, unknown>)) {
        if (containsBase64Blob(val)) return true;
    }
    return false;
}

function serializeForLedger(m: AgentMessage, onBlob?: (data: string) => string): unknown {
    const src = m.content ?? m.summary ?? m;
    // Fast path (perf fix B): most archived turns carry no >64KB base64 payload —
    // the blob-extraction round-trip is pure overhead for them. Return the source
    // object directly and let the caller's single JSON.stringify do all serialization
    // work; old behavior was stringify→parse→re-stringify (2× CPU per message).
    // pi messages arrive via structuredClone, so no cycles/functions to normalize —
    // the final stringify drops undefined/function keys exactly as before.
    if (!containsBase64Blob(src)) return src;
    const handle = (_k: string, v: unknown) => {
        if (typeof v === "string" && isBase64Blob(v)) {
            if (onBlob) return { $blob: onBlob(v), chars: v.length };
            log.warn(`[context-budget] base64 blob (${v.length} chars) reduced to placeholder — no blob sink provided`);
            return `[base64 blob omitted — ${v.length} chars]`;
        }
        return v;
    };
    try {
        return JSON.parse(JSON.stringify(src, handle));
    } catch {
        return String(m.content ?? "").slice(0, 2000);
    }
}

// ── Ledger read cache (H3-lite / M5 fix) ───────────────────────────────
// The ledger JSONL sits on the hot path of EVERY LLM call — prompt-view
// filtering, Living Manifest refresh and footer status previously each did a
// full re-read + per-line parse from disk (~ms every time). A single stat()
// syscall (µs) now gates reuse: unchanged mtime+size → cached snapshot;
// changed → one pass rebuilds both structures. The size key catches appends
// within the same-millisecond granularity, so invalidation is correct even
// when two waves land in the same tick.
// Snapshot `ids`/`entries` must be treated as READ-ONLY by callers — public
// functions hand out fresh wrappers per call to preserve today's isolation
// semantics (callers may hold results across calls).

/**
 * Resolve the offload directory per XDG spec default (~/.local/state) or
 * $XDG_STATE_HOME when set. Legacy /tmp/pi_offload ledgers/blobs are moved here
 * by migrateLegacyOffload() (see below). Exported so tests/tools can locate
 * ledgers without duplicating path logic.
 */
export function resolveOffloadDir(): string {
    const base = process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim() !== ""
        ? process.env.XDG_STATE_HOME
        : pathModule.join(os.homedir(), ".local", "state");
    return pathModule.join(base, "pi_stack", "offload");
}

// Back-compat const: resolved once at import so existing callers/tests that read
// OFFLOAD_DIR as a plain string keep working (fs.mkdirSync(OFFLOAD_DIR), etc.).
export const OFFLOAD_DIR = resolveOffloadDir();

/** One-time migration of legacy /tmp/pi_offload ledgers/blobs into the new dir. Safe to call repeatedly: copies only missing files and never clobbers newer data already in place. */
let _legacyMigrated = false;
export function migrateLegacyOffload(): void {
    if (_legacyMigrated) return;
    _legacyMigrated = true;
    const legacy = "/tmp/pi_offload";

    // Ledger/snapshot files (leaf .jsonl, *.epoch, etc.)
    let entries: string[];
    try { entries = fs.readdirSync(legacy); } catch {
        return; // no legacy dir — nothing to migrate
    }
    for (const name of entries) {
        if (!name.includes(".")) continue; // skip non-file dirs like *-blobs below
        const from = pathModule.join(legacy, name);
        let st: fs.Stats;
        try { st = fs.statSync(from); } catch { continue; }
        if (!st.isFile()) continue;
        const to = pathModule.join(OFFLOAD_DIR, name);
        if (fs.existsSync(to)) continue; // don't clobber newer file already in place
        try {
            fs.mkdirSync(pathModule.dirname(to), { recursive: true });
            fs.copyFileSync(from, to);
        } catch (err) {
            log.warn(`[context-budget] Legacy offload migration skipped ${name}: ${String(err)}`);
        }
    }

    // Blob dirs (*-blobs): copy any missing leaf blobs.
    try {
        for (const name of fs.readdirSync(legacy)) {
            if (!name.endsWith("-blobs")) continue;
            const from = pathModule.join(legacy, name);
            let st: fs.Stats;
            try { st = fs.statSync(from); } catch { continue; }
            if (!st.isDirectory()) continue;
            const to = pathModule.join(OFFLOAD_DIR, name);
            if (fs.existsSync(to)) continue; // don't clobber newer blobs dir
            try {
                fs.mkdirSync(pathModule.dirname(to), { recursive: true });
                for (const b of fs.readdirSync(from)) {
                    const bf = pathModule.join(from, b);
                    let bs: fs.Stats;
                    try { bs = fs.statSync(bf); } catch { continue; }
                    if (!bs.isFile()) continue;
                    if (!fs.existsSync(pathModule.join(to, b))) fs.copyFileSync(bf, pathModule.join(to, b));
                }
            } catch (err) {
                log.warn(`[context-budget] Legacy blob migration skipped ${name}: ${String(err)}`);
            }
        }
    } catch { /* best-effort */ }
}


/** Ledger file for a session (flat JSONL, one line per archived message). Exported so tests/tools can locate it without duplicating path logic. */
export function ledgerPathForSession(sessionId: string): string {
    return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}.jsonl`);
}

interface LedgerSnapshot {
    mtimeMs: number;
    /** File bytes already parsed into `entries` — the tail-splice cursor. Equals st.size only when the file ends on a clean line boundary at parse time (no torn tail). */
    offset: number;
    size: number;
    ids: Set<string>;
    entries: Array<Record<string, unknown>>;
    /** Lazily built search haystacks, 1:1 with `entries` (term-search cache — see searchSessionLedger). */
    haystacks?: string[];
}
const ledgerCache = new Map<string, LedgerSnapshot>();
const EMPTY_LEDGER: LedgerSnapshot = { mtimeMs: -1, offset: 0, size: 0, ids: new Set(), entries: [] };

function parseLedgerData(data: string): Pick<LedgerSnapshot, "ids" | "entries"> {
    const ids = new Set<string>();
    const entries: Array<Record<string, unknown>> = [];
    for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        try {
            const obj = JSON.parse(line);
            // No 2000-line cap here — the old slice made sessions with >2000
            // archived entries stop deduping/filtering their oldest ones (M5).
            // The snapshot is built once per file CHANGE, not per call.
            if (obj && typeof obj === "object" && obj.id) {
                entries.push(obj);
                ids.add(String(obj.id));
            }
        } catch { /* torn tail line from a crash — skipped; re-archived next wave */ }
    }
    return { ids, entries };
}

/**
 * Append JSONL lines to a session ledger, with a torn-tail guard:
 *
 * A crash mid-write can leave the file's last line unterminated. Without
 * intervention our first new entry would glue onto that partial line and BOTH
 * become permanently unparseable (JSON.parse is all-or-nothing per line). We
 * read one byte from EOF; if it isn't "\n" we prepend a newline so the torn
 * tail terminates cleanly on its own line. Its id then falls out of dedup,
 * which re-archives any affected message on this wave — self-healing, no data loss.
 *
 * Exported (not just internal) so tests exercise the exact production write path.
 */
export function appendLedgerEntries(file: string, payloadLines: string[]): void {
    if (payloadLines.length === 0) return;
    let prefix = "";
    try {
        const st = fs.statSync(file);
        if (st.size > 0) { // torn-tail guard — see doc above
            const tail = Buffer.alloc(1); // single byte from EOF: is the last line terminated?
            const fd = fs.openSync(file, "r");
            try { fs.readSync(fd, tail, 0, 1, st.size - 1); } finally { fs.closeSync(fd); }
            if (tail[0] !== 0x0a) prefix = "\n";
        }
    } catch { /* file absent — fresh append, nothing to terminate */ }
    fs.appendFileSync(file, prefix + payloadLines.join('\n') + '\n', { encoding: "utf-8" });
    // Cache deliberately RETAINED: appends only ever add bytes at EOF, and the
    // "\n" prefix above terminates exactly the bytes a previous parse left
    // unconsumed as a torn tail — so the next read takes the incremental
    // splice in loadLedger instead of re-parsing a multi-MB file after every
    // wave. (Deleting here was the old behavior; it made the heaviest writer —
    // L4 waves — the one path the splice could never serve.) Safety net: if
    // anything else DID rewrite the file in place, the splice branch's
    // shrink/mtime/boundary probes fall back to a full parse.
}

/**
 * Load (or reuse) the parsed snapshot for `file`. Never throws: file absent → empty snapshot (silent); read/parse failure → warn + drop cache entry so the next call retries fresh.
 *
 * Incremental tail-splice (2026-09-01): the JSONL is append-only by contract — TS appends go through
 * `appendLedgerEntries` and Python-side kernel_state rows use `_ledger_append`, which opens mode "a";
 * nothing ever rewrites or truncates in place. So when a cached snapshot exists, mtime has not gone
 * backwards, the file grew (or stayed equal), and our parse cursor sits on a clean line boundary,
 * we read ONLY `st.size - offset` new bytes from EOF instead of re-parsing multi-MB files — which is
 * what happened nearly every LLM call in busy long sessions, because janitor/dedup/snapshot all append
 * between calls and each write invalidated the whole snapshot.
 */
function loadLedger(file: string): LedgerSnapshot {
    let st: fs.Stats | null = null;
    try {
        st = fs.statSync(file); // throws ENOENT when absent — normal for never-offloaded sessions
    } catch {
        ledgerCache.delete(file);
        return EMPTY_LEDGER;
    }
    const cached = ledgerCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached; // hot path: one stat, no I/O parse
    try {
        let snap: LedgerSnapshot | null = null;
        if (
            cached &&
            st.size >= cached.offset &&          // grew or equal — shrink means rewrite → full re-parse below
            st.mtimeMs >= cached.mtimeMs         // mtime going backwards is impossible for appends on sane fs; treat as rewrite
        ) {
            const boundaryOk = cached.offset === 0 || (() => { // cursor still on a line boundary? (in-place edit at/after it → full re-parse)
                const b = Buffer.alloc(1);
                const fd = fs.openSync(file, "r");
                try { return fs.readSync(fd, b, 0, 1, cached.offset - 1) === 1 && b[0] === 0x0a; } finally { fs.closeSync(fd); }
            })();
            if (boundaryOk) {
                const delta = Buffer.alloc(st.size - cached.offset); // ≥ 0 — grew or equal
                let pos = 0;
                if (delta.length > 0) {
                    const fd = fs.openSync(file, "r");
                    try {
                        while (pos < delta.length) {
                            const n = fs.readSync(fd, delta, pos, delta.length - pos, cached.offset + pos);
                            if (n === 0) break; // EOF — short read → full-parse fallback below
                            pos += n;
                        }
                    } finally { fs.closeSync(fd); }
                }
                if (pos === delta.length) {
                    let cut = -1; // last newline BYTE in the new range (-1 → nothing complete yet). Byte scan, not string:
                    for (let i = delta.length - 1; i >= 0; i--) { if (delta[i] === 0x0a) { cut = i; break; } } // JSON content carries multi-byte UTF-8 — char indices are NOT byte offsets.
                    const consumed = cut === -1 ? 0 : cut + 1; // consume THROUGH the newline: next splice starts at the first
                    snap = {                                   // char of any torn tail, and the boundary probe stays "\n"
                        mtimeMs: st.mtimeMs,
                        size: st.size,
                        offset: cached.offset + consumed,
                        ids: new Set(cached.ids),
                        entries: [...cached.entries],
                    };
                    if (consumed > 0) {
                        // Torn tail from a writer crash: the final unterminated line is NOT yet an entry — it stays
                        // unconsumed and re-reads next time; once appendLedgerEntries' torn-tail guard terminates it,
                        // it parses as a normal row (self-healing, same skip semantics as full parses).
                        const added = parseLedgerData(delta.subarray(0, cut + 1).toString("utf8"));
                        for (const e of added.entries) snap.entries.push(e);
                        for (const i2 of added.ids) snap.ids.add(i2);
                    }
                } else {
                    log.warn(`[context-budget] ledger splice read short (${pos}/${delta.length} bytes) — falling back to full parse`);
                }
            }
        }
        if (!snap) {
            const buf = fs.readFileSync(file); // BYTES — the cursor is a byte offset; char math would drift on multi-byte UTF-8
            let off = 0; // cursor lands just past the final "\n" (or 0 when none) — a torn tail stays unconsumed and self-heals
            for (let i = buf.length - 1; i >= 0; i--) { if (buf[i] === 0x0a) { off = i + 1; break; } }
            snap = { mtimeMs: st.mtimeMs, size: st.size, offset: off, ...parseLedgerData(buf.toString("utf8")) };
        }
        if (ledgerCache.size >= 16) ledgerCache.clear(); // crude eviction — sessions are few; a rebuild is one pass anyway
        ledgerCache.set(file, snap);
        return snap;
    } catch (err) {
        log.warn(`[context-budget] ledger read failed: ${err instanceof Error ? err.message : String(err)}`);
        ledgerCache.delete(file); // don't fall back to a stale snapshot — contents may have been truncated/corrupted
        return EMPTY_LEDGER;
    }
}

/**
 * Retrieve the set of all message IDs that have been offloaded for the current session.
 */
export function getOffloadedIds(sessionId: string): Set<string> {
    // Fresh wrapper per call — callers may hold it across calls; the snapshot stays shared internally.
    return new Set(loadLedger(ledgerPathForSession(sessionId)).ids);
}

/**
 * Read the full parsed ledger for a session (all entries, chronological).
 * Used by the Living Manifest refresh and the budget.recall tool.
 */
export function readLedgerEntries(sessionId: string): Array<Record<string, unknown>> {
    // Shallow copy — structural isolation; element objects are shared (treat as immutable).
    return loadLedger(ledgerPathForSession(sessionId)).entries.slice();
}

/** Drop the cached snapshot for a session's ledger. Call after writing to the file so subsequent reads re-parse with the new tail. */
export function invalidateLedgerCache(sessionId: string): void {
    ledgerCache.delete(ledgerPathForSession(sessionId));
}

/** Ledger row count + raw JSONL byte size, cached-snapshot backed (one stat() at most — no parse, no stringify). Replaces the footer's old O(archive) JSON.stringify estimate; file bytes are the honest "archive size" number anyway. */
export function ledgerStats(sessionId: string): { rows: number; bytes: number } {
    const snap = loadLedger(ledgerPathForSession(sessionId));
    return { rows: snap.entries.length, bytes: snap.size };
}

// ── Ledger search (budget.recall query path) ────────────────────────────
// History: this was a whole-phrase substring match, which made natural
// multi-keyword queries ("tray compactRepresentation rollback v0.9.2")
// return "no match" even when every individual term was present in hundreds
// of archived rows — the model phrases recall like a search engine, not
// like grep. Terms are now matched individually (case-insensitive substring,
// so exact ids and blockIds still hit); a query where EVERY term must match
// runs first, and only when that yields nothing (and the query had more than
// one term) does it loosen to ANY-term matches ranked by term-hit count.

export type LedgerSearchMode = "and" | "or" | "empty";

export interface LedgerSearchResult {
    /** Matching entries. "and"/"empty": ledger (chronological) order. "or": ranked by term-hit count, ties chronological. */
    matches: Array<Record<string, unknown>>;
    mode: LedgerSearchMode;
}

/** Concatenate an entry's searchable fields — id, role, blockId, text (janitor digests) and content — lowercased once per search. */
function entrySearchHaystack(e: Record<string, unknown>): string {
    let content: string;
    if (typeof e.content === "string") content = e.content;
    else {
        try { content = JSON.stringify(e.content ?? ""); } catch { content = ""; }
    }
    const text = typeof e.text === "string" ? e.text : "";
    return `${e.id ?? ""} ${e.role ?? ""} ${e.blockId ?? ""} ${text} ${content}`.toLowerCase();
}

/** Query → individual lowercase terms; empty array for blank/whitespace queries. */
function tokenizeQuery(rawQuery: string): string[] {
    return String(rawQuery ?? "").toLowerCase().split(/\s+/).filter((t) => t.length > 0);
}

/** Score prebuilt haystacks against terms — shared by the pure and snapshot-cached search entry points. */
function scoreLedgerHaystacks(
    entries: ReadonlyArray<Record<string, unknown>>,
    hay: ReadonlyArray<string>,
    terms: string[],
): LedgerSearchResult {
    const hitCount = (h: string): number => {
        let n = 0;
        for (const t of terms) if (h.includes(t)) n++;
        return n;
    };

    const scored = entries.map((e, i) => ({ e, n: hitCount(hay[i]) }));
    const andMatches = scored.filter((s) => s.n === terms.length).map((s) => s.e);
    if (andMatches.length > 0 || terms.length === 1) {
        return { matches: andMatches, mode: "and" }; // single-term queries are plain substring — the OR pass would return the same set
    }

    // Loosened pass: any-term matches, most term hits first, ties chronological.
    const orMatches = scored.filter((s) => s.n > 0).sort((a, b) => b.n - a.n).map((s) => s.e);
    return { matches: orMatches, mode: "or" };
}

/** Term-tokenized ledger search over a caller-supplied entry array (pure — haystacks rebuilt per call). */
export function searchLedgerEntries(
    entries: ReadonlyArray<Record<string, unknown>>,
    rawQuery: string,
): LedgerSearchResult {
    const terms = tokenizeQuery(rawQuery);
    if (terms.length === 0) return { matches: [], mode: "empty" };
    return scoreLedgerHaystacks(entries, entries.map(entrySearchHaystack), terms);
}

/**
 * Term-tokenized search over a session's ledger, with haystack memoization:
 * the O(archive) stringify of every entry's content runs ONCE per ledger
 * snapshot (file change), not once per budget.recall query. Rides the same
 * mtime+size invalidation as the ledger read cache, so appends always
 * trigger a rebuild — a cached haystack set can never serve stale results.
 * Semantics identical to searchLedgerEntries (see the block comment above).
 */
export function searchSessionLedger(sessionId: string, rawQuery: string): LedgerSearchResult {
    const terms = tokenizeQuery(rawQuery);
    if (terms.length === 0) return { matches: [], mode: "empty" };
    const snap = loadLedger(ledgerPathForSession(sessionId));
    if (snap.entries.length === 0) return { matches: [], mode: "and" };
    if (!snap.haystacks) snap.haystacks = snap.entries.map(entrySearchHaystack);
    return scoreLedgerHaystacks(snap.entries, snap.haystacks, terms);
}

// ── Incremental kernel-sync planning ────────────────────────────────────
// syncEntriesToKernel used to reassign the ENTIRE ledger as one Python
// literal on every context event — O(archive) stringify + ZMQ transfer +
// IPython compile per LLM call, even in NORMAL state with an unchanged
// ledger (the ANALYSIS.md "O(ledger) per call" risk; the M5/H3-lite cache
// only fixed the disk-read half). The plan turns the push into skip /
// append-delta / full-reassign from a per-session watermark of rows already
// resident in the kernel variable. Append-only preserves the manifest's
// `varName[absoluteIndex]` contract (kernel-list position == ledger file
// order) as long as the delta is EXACTLY the ledger suffix — out-of-band
// appends (janitor summaries, sidecar kernel_state rows) are absorbed for
// free because the watermark counts file rows, not our own writes.

export type KernelSyncPlan =
    | { mode: "skip" }
    | { mode: "full"; entries: Array<Record<string, unknown>> }
    | { mode: "append"; delta: Array<Record<string, unknown>>; from: number };

export function computeSyncPlan(
    entries: Array<Record<string, unknown>>,
    watermark: number | undefined,
): KernelSyncPlan {
    if (entries.length === 0) return { mode: "skip" };
    // Unknown/invalid baseline (fresh process, kernel reboot, ledger shrunk
    // below the watermark) → full reassignment re-establishes both the
    // variable and the baseline. watermark 0 also takes full: `var += [...]`
    // on a missing name would raise NameError inside the kernel.
    if (watermark === undefined || watermark <= 0 || watermark > entries.length) {
        return { mode: "full", entries };
    }
    if (watermark === entries.length) return { mode: "skip" };
    return { mode: "append", delta: entries.slice(watermark), from: watermark };
}

/**
 * Build the Python cell that pushes a sync plan into the kernel mirror var.
 * Returns null for a skip plan (or an invalid varName — callers must only
 * pass `_ctxstore_offloaded_<safeSessionKey>` names).
 *
 * The payload is embedded as a *quoted JSON string* and parsed with
 * `json.loads`, NOT interpolated as a raw Python literal: ledger rows carry
 * the original message content, including toolCall arguments with JSON
 * `true`/`false`/`null`, which are NameErrors in Python. Double-encoding
 * (`JSON.stringify(JSON.stringify(rows))`) yields a double-quoted literal
 * whose escapes (\" \\ \n \uXXXX) Python parses identically.
 */
export function buildKernelSyncCode(
    varName: string,
    plan: KernelSyncPlan,
): string | null {
    if (plan.mode === "skip") return null;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) return null;
    const rows = plan.mode === "full" ? plan.entries : plan.delta;
    const payload = JSON.stringify(JSON.stringify(rows));
    return plan.mode === "full"
        ? `${varName} = __import__('json').loads(${payload})`
        : `${varName} += __import__('json').loads(${payload})`; // list __iadd__ ≡ in-place extend
}

// ── Recall-hot set (compaction-aware recall / §recall-hot) ────────────────
// When budget.recall returns a ledger entry, that content has just been paid for and is actively in use. Its original turn may re-enter the prompt view later — state-machine relaxation to NORMAL (§4.3 reversibility), or torn-tail recovery dropping its id from dedup — and immediately re-archiving it would thrash: retrieve → truncate → retrieve again. So recalled ids are marked "hot" here, excluded from offload victim selection, until they age out of the recent window; HOT_TTL_MS approximates that window (we can't read pi's internal recency directly).
// Ids must be stableMsgId values — the same id space as ledger entries and unit.ids.

export const HOT_TTL_MS = 15 * 60_000;
const recalledHot = new Map<string, number>(); // `${sessionId}::${msgId}` → last-recalled-at epoch ms

/** Mark message ids as just-recalled (recall-hot) for `sessionId`. Called by the budget.recall tool after a successful fetch. */
export function markRecalled(sessionId: string, ids: readonly string[], ts: number = Date.now()): void {
    const prefix = `${sessionId}::`;
    for (const id of ids) if (id) recalledHot.set(prefix + id, ts);
    // Keep the map bounded across long-lived sessions — prune with the same clock as the mark.
    for (const [key, t] of recalledHot) if (ts - t > HOT_TTL_MS) recalledHot.delete(key);
}

/** Ids currently recall-hot for `sessionId` (within HOT_TTL_MS). Expired entries are dropped on read. */
export function getHotRecalledIds(sessionId: string, now: number = Date.now()): Set<string> {
    const prefix = `${sessionId}::`;
    const hot = new Set<string>();
    for (const [key, t] of recalledHot) {
        if (!key.startsWith(prefix)) continue; // session isolation — never leak another session's recency state
        if (now - t > HOT_TTL_MS) { recalledHot.delete(key); continue; } // aged out of the recent window → protection expires
        hot.add(key.slice(prefix.length));
    }
    return hot;
}

// ── Recall-copy registry (§recall-copy) ────────────────────────────────
// markRecalled protects the ORIGINAL turn (ledger/unit ids) from immediate re-archiving.
// But budget.recall also creates a second, independent copy of that content: it is emitted
// into context as tool-result text and persists in the session until THAT new message ages
// out of the recent window. Without tracking this, nothing marks "this offloaded entry has
// become live again" — compaction decisions can't see it, and repeated recall queries happily
// re-fetch content that is already visible above (loop fuel). This registry records which
// ledger ids were last emitted by budget.recall; RECALL_COPY_TTL_MS approximates how long the
// tool-result message stays in-context (same recent-window approximation as HOT_TTL_MS).
// Keys share recalledHot's `${sessionId}::${id}` prefix scheme → same session isolation.

export const RECALL_COPY_TTL_MS = 15 * 60_000;
const recallCopies = new Map<string, number>(); // `${sessionId}::${ledgerId}` → last-emitted-at epoch ms

/**
 * Mark ledger entry ids as having a live copy in context (emitted by budget.recall).
 * Call only with entries ACTUALLY included in the tool response — not matches dropped by
 * the total char cap, and note that per-entry-capped truncations still count: partial content
 * is present either way. The registry is an approximation for consumers, never a guarantee.
 */
export function markRecallCopy(sessionId: string, ids: readonly string[], ts: number = Date.now()): void {
    const prefix = `${sessionId}::`;
    for (const id of ids) if (id) recallCopies.set(prefix + id, ts);
    // Keep the map bounded across long-lived sessions — prune with the same clock as the mark.
    for (const [key, t] of recallCopies) if (ts - t > RECALL_COPY_TTL_MS) recallCopies.delete(key);
}

/** Ledger ids that currently have a live copy in context for `sessionId` (within RECALL_COPY_TTL_MS). Expired entries are dropped on read. */
export function getRecallCopies(sessionId: string, now: number = Date.now()): Set<string> {
    const prefix = `${sessionId}::`;
    const copies = new Set<string>();
    for (const [key, t] of recallCopies) {
        if (!key.startsWith(prefix)) continue; // session isolation — never leak another session's copy state
        if (now - t > RECALL_COPY_TTL_MS) { recallCopies.delete(key); continue; } // the tool-result message has likely aged out / been archived itself
        copies.add(key.slice(prefix.length));
    }
    return copies;
}

/**
 * §recall-copy consumer primitive: split recall matches into entries that need
 * re-emission and entries whose content already has a live in-context copy
 * (emitted by a recent budget.recall, still within RECALL_COPY_TTL_MS).
 * Re-emitting content that is already visible above would spend budget twice
 * on identical tokens and feed re-recall loops — live entries get a pointer
 * back to the earlier tool result instead. Order is preserved within each
 * returned array (chronological).
 */
export function partitionByLiveCopy<T extends { id?: unknown }>(
    matches: readonly T[],
    liveCopies: ReadonlySet<string>,
): { alreadyInContext: T[]; needed: T[] } {
    const alreadyInContext: T[] = [];
    const needed: T[] = [];
    for (const m of matches) {
        if (liveCopies.has(String(m.id ?? ""))) alreadyInContext.push(m);
        else needed.push(m);
    }
    return { alreadyInContext, needed };
}

// ── Recall-copy text hashes (§recall-copy visibility) ─────────────────────
// partitionByLiveCopy hands the model a POINTER — "refer to the earlier
// budget.recall result above". That promise is only true while the earlier
// result is actually VISIBLE in the prompt view. Offload can't take it
// (markRecalled holds the original turns), but Layer-1 stubbing could: a fat
// recall payload (up to TOTAL_CAP chars) outside the recent window is a prime
// L1 victim, and a stub keeps only stubHead+stubTail chars — the pointer then
// references a stub. While a copy is live by id, its carrying tool-result text
// must be exempt from L1. The registry below stores a fingerprint of every
// emitted budget.recall response text (pointer-only responses included — they
// are the anchors being pointed at) under the SAME TTL and clock as the id
// registry, so the two views of "live copy" can never disagree.

const recallCopyTexts = new Map<string, number>(); // `${sessionId}::${fingerprint}` → last-emitted-at epoch ms

/**
 * Content fingerprint for recall-response texts: two independent 32-bit lanes
 * (djb2 forward, sdbm over the reversed string) rendered as 16 hex chars.
 * Not cryptographic — it only needs to distinguish the handful of live texts
 * within one TTL window, cheaply, on every L1 victim scan.
 */
export function fingerprintRecallText(text: string): string {
	let djb2 = 5381;
	for (let i = 0; i < text.length; i++) djb2 = ((djb2 * 33) ^ text.charCodeAt(i)) >>> 0;
	let sdbm = 5381;
	for (let i = text.length - 1; i >= 0; i--) {
		const c = text.charCodeAt(i);
		sdbm = (c + (sdbm << 6) + (sdbm << 16) - sdbm) >>> 0;
	}
	return djb2.toString(16).padStart(8, "0") + sdbm.toString(16).padStart(8, "0");
}

/** Register a budget.recall response text as carrying live copies (call with the exact text returned to the model). */
export function markRecallCopyText(sessionId: string, text: string, ts: number = Date.now()): void {
    const prefix = `${sessionId}::`;
    recallCopyTexts.set(prefix + fingerprintRecallText(text), ts);
    // Keep the map bounded across long-lived sessions — prune with the same clock as the mark.
    for (const [key, t] of recallCopyTexts) if (ts - t > RECALL_COPY_TTL_MS) recallCopyTexts.delete(key);
}

/**
 * Whether THIS session has any live recall-copy text registered (within
 * RECALL_COPY_TTL_MS). Guard for the L1 victim filter in index.ts.
 *
 * Perf (2026-11-07 review): the filter exists to keep §recall-copy pointers
 * honest, but it ran unconditionally — hashing the FULL text of every L1
 * candidate twice (`fingerprintRecallText`, two passes) on every LLM call:
 * ~7ms at 1.9M chars, ~17ms at 5.2M, in the majority of sessions that never
 * call `budget.recall` and therefore hold an empty registry. With nothing
 * registered the filter is a provable no-op (`get()` → undefined → false for
 * every candidate), so skipping it changes no behavior.
 *
 * Session-scoped rather than a global `map.size` check, so a co-resident
 * session's recalls don't re-impose the hashing on everyone else. Cheap by
 * construction: the registry is TTL-pruned on every mark, so it holds a
 * handful of keys — never the archive. Same age-on-read contract (and the
 * same delete-during-iteration idiom) as `getHotRecalledIds`.
 */
export function hasLiveRecallCopyTexts(sessionId: string, now: number = Date.now()): boolean {
    const prefix = `${sessionId}::`;
    for (const [key, t] of recallCopyTexts) {
        if (!key.startsWith(prefix)) continue; // session isolation
        if (now - t > RECALL_COPY_TTL_MS) { recallCopyTexts.delete(key); continue; } // aged out — nothing live left for this session
        return true;
    }
    return false;
}

/** Whether this exact tool-result text carries a live recall copy for `sessionId` (within RECALL_COPY_TTL_MS). L1 stubbing must skip it. */
export function isLiveRecallCopyText(sessionId: string, text: string, now: number = Date.now()): boolean {
    const key = `${sessionId}::${fingerprintRecallText(text)}`;
    const t = recallCopyTexts.get(key);
    if (t === undefined) return false;
    if (now - t > RECALL_COPY_TTL_MS) {
        recallCopyTexts.delete(key); // the tool-result message has likely aged out / been archived itself
        return false;
    }
    return true;
}

// ── Session epochs (session-resume Phase 1) ──────────────────────────────
// A session's epoch increments each time a kernel-state snapshot completes.
// Ledger rows are stamped with the epoch current at WRITE time: rows at or
// below the latest snapshot epoch are covered by on-disk kernel hydration;
// rows above it exist only in the JSONL — still fully recallable, because
// the disk ledger is the source of truth for CONTENT and snapshots are an
// optimization layered on top (keystone decision, session-resume design).

export interface EpochInfo {
    epoch: number;
    bumpedAt: number | null;
    reason: string | null;
}

function epochPathForSession(sessionId: string): string {
    return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}.epoch.json`);
}

const epochCache = new Map<string, number>();

/** Current epoch for a session (1 before the first snapshot). Never throws. */
export function readEpoch(sessionId: string): number {
    const cached = epochCache.get(sessionId);
    if (cached !== undefined) return cached;
    let epoch = 1;
    try {
        const raw = fs.readFileSync(epochPathForSession(sessionId), "utf8");
        const parsed = JSON.parse(raw) as { epoch?: unknown };
        if (typeof parsed?.epoch === "number" && Number.isFinite(parsed.epoch) && parsed.epoch >= 1) {
            epoch = Math.floor(parsed.epoch);
        }
    } catch { /* no epoch file yet — sessions start at epoch 1 */ }
    epochCache.set(sessionId, epoch);
    return epoch;
}

/** Advance the epoch after a SUCCESSFUL snapshot; returns the new epoch. */
export function bumpEpoch(sessionId: string, reason: string): number {
    const next = readEpoch(sessionId) + 1;
    try {
        if (!fs.existsSync(OFFLOAD_DIR)) fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
        const info: EpochInfo = { epoch: next, bumpedAt: Date.now(), reason };
        const file = epochPathForSession(sessionId);
        const tmp = `${file}.tmp${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(info), "utf8");
        fs.renameSync(tmp, file); // atomic — readers never see a torn file
    } catch (err) {
        log.warn(`[context-budget] epoch bump failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    epochCache.set(sessionId, next);
    return next;
}

/** Snapshot directory for a session (atomic temp+rename writes happen inside). */
export function snapshotDirForSession(sessionId: string): string {
    return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}-snapshots`);
}
