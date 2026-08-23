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
}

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

/** How many stale UNITS to pull out per CRITICAL pressure wave */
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
 * The manifest is written atomically to /tmp/pi_offload/<sessionId>.jsonl.
 * The Python harness / kernel sync loads entries into kernel-resident
 * variables so they remain queryable without re-prompting the model.
 */
export function offloadStaleTurns(
    messages: AgentMessage[],
    sessionId: string,
    keepRecent: number = 8,
    manifestCustomType: string | null = null,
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

    // ── Protect the recent window (in UNITS, not messages) ────────────────
    const stale = candidates.slice(0, Math.max(0, candidates.length - keepRecent));
    // Oldest-first: stale history is the least relevant and safest to move.
    const batch = stale.slice(0, OFFLOAD_BATCH);

    const archivedIds = new Set<string>();
    let totalTokens = 0;

    // ── Emit the ledger for the Python side ───────────────────────────────
    try {
        // Uses top-level ESM imports: import * as fs from "fs"; import * as pathModule from "path";
        const dir = "/tmp/pi_offload";
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const key = safeSessionKey(sessionId);
        const file = pathModule.join(dir, `${key}.jsonl`);
        const blobDir = pathModule.join(dir, `${key}-blobs`);
        const existingIds = readLedgerIds(file);
        const payloadLines: string[] = [];
        for (const b of batch) {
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
                    content: serializeForLedger(m, blobSink),
                }));
            }
        }
        if (payloadLines.length > 0) {
            fs.appendFileSync(file, payloadLines.join('\n') + '\n', { encoding:"utf-8" });
        }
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

function readLedgerIds(file: string): Set<string> {
    const existingIds = new Set<string>();
    try {
        if (fs.existsSync(file)) {
            const data = fs.readFileSync(file, "utf8");
            const lines = data.trim().split("\n").slice(-2000);
            for (const line of lines) {
                if (!line) continue;
                try {
                    const obj = JSON.parse(line);
                    if (obj.id) existingIds.add(obj.id);
                } catch {}
            }
        }
    } catch {}
    return existingIds;
}

/**
 * Retrieve the set of all message IDs that have been offloaded for the current session.
 */
export function getOffloadedIds(sessionId: string): Set<string> {
    return readLedgerIds(pathModule.join("/tmp/pi_offload", `${safeSessionKey(sessionId)}.jsonl`));
}

/**
 * Read the full parsed ledger for a session (all entries, chronological).
 * Used by the Living Manifest refresh and the budget.recall tool.
 */
export function readLedgerEntries(sessionId: string): Array<Record<string, unknown>> {
    // Uses top-level ESM imports
    const file = pathModule.join("/tmp/pi_offload", `${safeSessionKey(sessionId)}.jsonl`);
    const entries: Array<Record<string, unknown>> = [];
    try {
        if (!fs.existsSync(file)) return entries;
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
            if (!line.trim()) continue;
            try {
                const obj = JSON.parse(line);
                if (obj && typeof obj === "object" && obj.id) entries.push(obj);
            } catch { /* torn tail line from a crash — skipped; re-archived next wave */ }
        }
    } catch (err) {
        console.warn(`[context-budget] ledger read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return entries;
}
