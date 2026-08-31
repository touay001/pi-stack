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
export function offloadStaleTurns(
    messages: AgentMessage[],
    sessionId: string,
    keepRecent: number = 8,
    manifestCustomType: string | null = null,
    batchSize: number = OFFLOAD_BATCH,
    minBlockTokens: number = 0,
    pinFirstUnits: number = 0,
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

    // Compaction-aware recall (§recall-hot): turns whose content was just re-fetched via budget.recall are "hot" until they age out of the recent window (HOT_TTL_MS). Re-archiving them immediately would thrash — retrieve → truncate → retrieve again. They stay out of victim selection; everything else stays chronological.
    const hotIds = getHotRecalledIds(sessionId);
    const eligible = stale.filter((e) => !e.unit.ids.some((id) => hotIds.has(id)));
    if (stale.length > 0 && hotIds.size > 0 && eligible.length < stale.length) {
        console.info(`[context-budget] offload wave: recall-hot protection held ${stale.length - eligible.length} unit(s)`);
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
        console.info(`[context-budget] offload wave: ${parkedRuns} stale run(s) below minBlockTokens=${minBlockTokens} — parking (no dust archival; retried as runs grow)`);
    }

    const batchBlocks = fullBlocks.slice(0, Math.max(1, batchSize));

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
        for (const block of batchBlocks) {
            const blockId = blockIdFor(block);
            for (const b of block) {
            for (let k = b.startIdx; k < b.endIdx; k++) {
                const m = messages[k];
                const id = stableMsgId(m)!; // units are pre-checked trackable
                if (existingIds.has(id) || archivedIds.has(id)) continue; // crash/retry dedup
                archivedIds.add(id);
                totalTokens += messagePayloadTokens(m);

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
    } catch (err) {
        // Best-effort by design (must not block the request) — but never
        // SILENT: fs failures must be distinguishable from success (M3).
        console.warn(`[context-budget] ledger write failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Physically remove them from the prompt view by returning ids.
    // The caller will filter them out before sending to the model.
    return {
        archivedIds,
        tokensRemoved: totalTokens,
        blocks: batchBlocks.length,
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
function serializeForLedger(m: AgentMessage, onBlob?: (data: string) => string): unknown {
    const handle = (_k: string, v: unknown) => {
        if (typeof v === "string" && isBase64Blob(v)) {
            if (onBlob) return { $blob: onBlob(v), chars: v.length };
            console.warn(`[context-budget] base64 blob (${v.length} chars) reduced to placeholder — no blob sink provided`);
            return `[base64 blob omitted — ${v.length} chars]`;
        }
        return v;
    };
    try {
        return JSON.parse(JSON.stringify(m.content ?? m.summary ?? m, handle));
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
        : (process.env.HOME || "/") + "/.local/state";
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
            console.warn(`[context-budget] Legacy offload migration skipped ${name}: ${String(err)}`);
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
                console.warn(`[context-budget] Legacy blob migration skipped ${name}: ${String(err)}`);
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
    size: number;
    ids: Set<string>;
    entries: Array<Record<string, unknown>>;
    /** Lazily built search haystacks, 1:1 with `entries` (term-search cache — see searchSessionLedger). */
    haystacks?: string[];
}
const ledgerCache = new Map<string, LedgerSnapshot>();
const EMPTY_LEDGER: LedgerSnapshot = { mtimeMs: -1, size: 0, ids: new Set(), entries: [] };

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
    ledgerCache.delete(file); // invalidate so the next read re-parses with the new tail — also guards same-mtime+size appends
}

/** Load (or reuse) the parsed snapshot for `file`. Never throws: file absent → empty snapshot (silent); read/parse failure → warn + drop cache entry so the next call retries fresh. */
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
        const data = fs.readFileSync(file, "utf8");
        const snap: LedgerSnapshot = { mtimeMs: st.mtimeMs, size: st.size, ...parseLedgerData(data) };
        if (ledgerCache.size >= 16) ledgerCache.clear(); // crude eviction — sessions are few; a rebuild is one pass anyway
        ledgerCache.set(file, snap);
        return snap;
    } catch (err) {
        console.warn(`[context-budget] ledger read failed: ${err instanceof Error ? err.message : String(err)}`);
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
        console.warn(`[context-budget] epoch bump failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    epochCache.set(sessionId, next);
    return next;
}

/** Snapshot directory for a session (atomic temp+rename writes happen inside). */
export function snapshotDirForSession(sessionId: string): string {
    return pathModule.join(OFFLOAD_DIR, `${safeSessionKey(sessionId)}-snapshots`);
}
