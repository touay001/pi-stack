/**
 * Manifest layout — the pure structure behind the Living Manifest render.
 *
 * Why this exists (the "long-session lostness" post-mortem): the old manifest
 * was `entries.slice(-20)` over an append-only log, which INVERTS information
 * value — the tail is dominated by recent-loop echoes (still semi-remembered
 * thanks to the recent-window protection), while the genuinely-forgotten
 * early/mid-session material scrolls out permanently. kernel_state
 * bookkeeping rows also consumed window slots as fake "SYSTEM turn trace"
 * rows. This module computes a two-layer layout instead:
 *
 *   Layer A (session map):   one row per merge-block (blockId) + janitor
 *                            digest rows, chronological — a stable table of
 *                            contents that does not scroll out just because
 *                            more rows were archived.
 *   Layer B (recent detail): per-entry rows for the newest content entries
 *                            (fine-grained grounding for the current loop).
 *
 * Invariants:
 *  - ABSOLUTE INDEXES are positions in the FULL ledger array (the kernel-sync
 *    list is 1:1 with ledger rows). kernel_state rows are filtered from
 *    RENDERING only — their indexes still count, so `varName[i]` pointers
 *    stay valid.
 *  - Pure: no fs, no sidecar, no clocks — fully testable in isolation.
 *  - Legacy ledgers (no blockId anywhere) degrade to flat mode (the old
 *    single-window behavior, plus the kernel_state filter); mixed ledgers
 *    fold their blockless prefix into one pseudo-block row.
 */
import { extractManifestGist } from "./manifest-gist.js";
import type { DupInfo } from "./dedup.js";

type Entry = Record<string, unknown>;

/** A merge-block (or the legacy pseudo-block) summarized as one map row. */
export interface BlockRow {
	kind: "block";
	/** Ledger blockId, or "legacy-prefix" for pre-block-format entries. */
	blockId: string;
	/** Absolute index of the first member entry (inclusive range). */
	firstIdx: number;
	/** Absolute index of the last member entry (inclusive range). */
	lastIdx: number;
	/** Member entries covered by this row. */
	count: number;
	/** Gist of the anchor entry (first user → first assistant → first member). */
	gist: string;
	/** Role label of the anchor entry. */
	role: string;
	/** Every member is a near-duplicate of an earlier canonical (Layer 4d marks). */
	allDup: boolean;
	/** >1 when consecutive similar blocks were run-collapsed into this row. */
	mergedBlocks: number;
}

/** A janitor digest row — map material wherever it sits in the ledger. */
export interface SummaryRow {
	kind: "summary";
	absIdx: number;
	gist: string;
	sourceCount: number;
}

/** A per-entry recent-detail row (or a collapsed run of consecutive echoes). */
export interface DetailRow {
	kind: "detail";
	/** First entry of the row / run (absolute ledger index). */
	absIdx: number;
	gist: string;
	role: string;
	dupOf?: DupInfo;
	/** >1 when a dust run collapsed into this row (see collapseEchoRuns). */
	mergedCount?: number;
	/** Last entry of the collapsed run (inclusive). Absent when mergedCount <= 1. */
	lastIdx?: number;
}

export interface ManifestLayout {
	/** "blocks" = two-layer layout; "flat" = legacy single window (no blockIds in ledger). */
	mode: "blocks" | "flat";
	/** Layer A rows, chronological. Empty in flat mode. */
	mapRows: Array<BlockRow | SummaryRow>;
	/** Older blocks folded out of Layer A by the maxBlocks cap. */
	foldedBlocks: number;
	/** Entries inside folded blocks (reported in the fold line). */
	foldedEntries: number;
	/** Older janitor digests folded out of Layer A by the maxDigests cap. */
	foldedDigests: number;
	/** Layer B rows, chronological (newest content entries). */
	detailRows: Array<DetailRow | SummaryRow>;
}

export interface ManifestLayoutOpts {
	/** Gist memo keyed by entry-object identity. Omitted → module-level default map.
	 *  Injectable so tests can observe/reset the cache without touching globals. */
	gistCache?: WeakMap<Entry, string>;
	/** Max block rows in Layer A before older ones fold (newest kept). */
	maxBlocks: number;
	/** Max janitor-digest rows in Layer A before older ones fold (newest kept).
	 *  Digests accumulate linearly (~1 per batchSize archived entries) — without
	 *  a cap a healthy janitor would eventually drown the map in digest rows.
	 *  Defaults to 8 when omitted. */
	maxDigests?: number;
	/** Layer B size: newest content entries rendered per-entry. */
	detailCount: number;
	/** Consecutive same-role single-entry rows at/above this run length collapse into one range row. 0/1 disables (finding #6). */
	echoRunMin?: number;
	/** Newest N detail rows are never collapsed (keeps the current loop itemised). */
	echoRunKeepTail?: number;
	/** Layer 4d near-dup marks (id → canonical). */
	dups?: Record<string, DupInfo>;
}

const isKernelState = (e: Entry): boolean => e.kind === "kernel_state";
const isSummary = (e: Entry): boolean => e.kind === "summary";

function gistOf(e: Entry): string {
	const src = typeof e.text === "string" ? e.text
		: typeof e.content === "string" ? e.content
		: JSON.stringify(e.content ?? e);
	return extractManifestGist(src);
}

// ── Gist memoization (perf fix A) ────────────────────────────────────────
// buildManifestLayout runs on EVERY LLM call once the ledger is non-empty, and
// gistOf stringifies up to 200KB of object content per rendered row (which
// extractManifestGist may then JSON.parse again) — O(ledger) CPU per request,
// growing with session length. Ledger rows are append-only and NEVER mutated
// in place (dedup/janitor/snapshot only add new rows), so a row's gist is
// stable for the life of its parsed object: memoize by OBJECT IDENTITY.
// WeakMap → no unbounded growth; when loadLedger re-parses after cache
// eviction, fresh objects miss once and repopulate (one pass).
const defaultGistCache = new WeakMap<Entry, string>();

function entryGist(e: Entry, memo?: WeakMap<Entry, string>): string {
	const m = memo ?? defaultGistCache;
	let g = m.get(e);
	if (g === undefined) { g = gistOf(e); m.set(e, g); }
	return g;
}

/**
 * Collapse a run of consecutive same-role SINGLE-ENTRY detail rows into one
 * range row (2026-11-07, finding #6).
 *
 * Measured on a live session: Layer B rendered 20 consecutive rows —
 * "ASSISTANT turn trace — Status: #5 pending…", "… — The user's message is the
 * manifest injection again…", one per LLM call, ~170 chars each (~3.4 KB /
 * ~900 tokens per request). Those turns are loop chatter: the agent answering
 * its own context injection, each archived as its own single-entry block
 * (no tool results attached = "dust"). Layer A hit the same thing at rows
 * [129..180].
 *
 * Archival is NOT the lever: the manifest injection is already exempt from
 * offload (index.ts passes manifestCustomType; the custom message is ephemeral
 * and re-rendered every call), and exempting the REPLY would pin those turns in
 * the prompt forever — strictly worse than archiving them. What costs tokens is
 * the RENDER: one full row per archived echo, every call, forever.
 *
 * So this collapses the render only. Structural trigger, no content heuristics
 * and no embeddings: >= `minRun` consecutive rows of the SAME role that are each
 * single-entry blocks. A user turn (role change) or any block with attached tool
 * results breaks the run, so real work chains stay fully itemised. LOSSLESS: the
 * ledger keeps every entry; the collapsed row exposes the inclusive
 * `varName[first..last]` range and budget.recall still addresses entries
 * individually. Kernel-sync absolute indexes are untouched.
 *
 * `keepTail` leaves the newest rows uncollapsed so the immediate loop keeps its
 * per-step detail (attention continuity) — the runaway is in the older tail.
 */
export function collapseEchoRuns<R extends DetailRow | SummaryRow>(
	rows: R[],
	minRun: number = 4,
	keepTail: number = 3,
): R[] {
	// Copy, never alias: callers may mutate the array they passed in (flat mode
	// reused `detailRows` and clearing it wiped the collapse result).
	if (minRun < 2 || rows.length < minRun) return rows.slice();
	const out: R[] = [];
	let i = 0;
	// Runs may only form in the older part; the newest `keepTail` rows stay itemised.
	const collapsibleEnd = rows.length - Math.max(0, keepTail);
	// A row is collapse-eligible only if it is a single-entry detail row; janitor
	// digests and anything already collapsed BREAK the run and pass through.
	// Dust = single-entry detail row. Multi-entry blocks (real work chains with tool
	// results attached) and janitor digests are NOT eligible, so they break runs and
	// stay itemised. No content heuristics, no embeddings.
	const eligible = (r: R): r is DetailRow & R =>
		r.kind === "detail" && (r as DetailRow).mergedCount === undefined;

	// Run-chaining class: USER vs agent-side. The real Layer B ALTERNATES
	// ASSISTANT/TOOLRESULT every row, so a same-ROLE trigger forms no run and fires
	// ~never (verified against a live manifest) — the repeating shape is agent-side
	// dust, not one role. But USER turns are NOT chained: an archived user turn is
	// the "what started this" anchor, and swallowing its gist into a run would trade
	// the one pointer that orients the model for pure noise. So runs chain within a
	// class, and a user turn always breaks one.
	const dustClass = (r: DetailRow): string => (r.role === "USER" ? "user" : "agent");
	while (i < rows.length) {
		if (!eligible(rows[i])) { out.push(rows[i]); i++; continue; }
		const head = rows[i] as DetailRow & R;
		let j = i;
		// Bind to a local: TS cannot keep the `eligible()` narrowing through
		// repeated `rows[j]` index reads.
		const headClass = dustClass(head);
		for (;;) {
			const cur = rows[j];
			if (cur === undefined || !eligible(cur) || dustClass(cur) !== headClass) break;
			j++;
		}
		// CLIP the run at the keepTail boundary rather than rejecting it: the
		// runaway run is exactly the one that runs right up to the newest rows,
		// so requiring it to end before the boundary would never fire in practice.
		const end = Math.min(j, collapsibleEnd);
		const runLen = end - i;
		if (runLen >= minRun) {
			const last = rows[end - 1] as DetailRow & R; // most recent gist represents the run
			out.push({
				kind: "detail",
				absIdx: head.absIdx,
				lastIdx: last.absIdx,
				mergedCount: runLen,
gist: last.gist,
				role: last.role, // newest row's role (a run usually mixes roles)
				...(last.dupOf ? { dupOf: last.dupOf } : {}),
			} as R);
			i = end; // resume at the clip point — the keepTail rows must still render
		} else {
			for (let k = i; k < j; k++) out.push(rows[k]);
			i = j;
		}
	}
	return out;
}

function roleOf(e: Entry): string {
	return typeof e.role === "string" ? e.role.toUpperCase() : "UNKNOWN";
}

/** Gist/role of the block's anchor entry: the user turn that opened the segment,
 *  else the first assistant turn, else the first member — the chronological
 *  "what started this" beats a mid-block tool output for map purposes. */
function blockAnchor(members: Array<{ e: Entry; i: number }>, memo?: WeakMap<Entry, string>): { gist: string; role: string } {
	const byRole = (role: string) => members.find((m) => m.e.role === role);
	const anchor = byRole("user") ?? byRole("assistant") ?? members[0];
	return { gist: entryGist(anchor.e, memo), role: roleOf(anchor.e) };
}

export function buildManifestLayout(entries: ReadonlyArray<Entry>, opts: ManifestLayoutOpts): ManifestLayout {
	const dups = opts.dups ?? {};
	const memo = opts.gistCache;

	// ── Group normal rows by blockId (global grouping — out-of-band appends
	//    like janitor/kernel_state rows may split a block's file contiguity,
	//    but never its membership). First-appearance order is chronological.
	const blocks = new Map<string, Array<{ e: Entry; i: number }>>();
	const blockless: Array<{ e: Entry; i: number }> = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (isKernelState(e) || isSummary(e)) continue;
		const bid = typeof e.blockId === "string" && e.blockId ? e.blockId : null;
		if (bid) {
			const list = blocks.get(bid) ?? [];
			list.push({ e, i });
			blocks.set(bid, list);
		} else {
			blockless.push({ e, i });
		}
	}

	// ── Flat mode: no blockIds at all → the old single-window behavior
	//    (kernel_state filtered, summaries rendered in-window as before).
	if (blocks.size === 0) {
		const detailRows: Array<DetailRow | SummaryRow> = [];
		for (let i = entries.length - 1; i >= 0 && detailRows.length < opts.detailCount; i--) {
			const e = entries[i];
			if (isKernelState(e)) continue; // bookkeeping never renders
			if (isSummary(e)) {
				detailRows.push({ kind: "summary", absIdx: i, gist: entryGist(e, memo), sourceCount: Array.isArray(e.sourceIds) ? e.sourceIds.length : 0 });
			} else {
				const dup = dups[String(e.id ?? "")];
				detailRows.push({ kind: "detail", absIdx: i, gist: entryGist(e, memo), role: roleOf(e), ...(dup ? { dupOf: dup } : {}) });
			}
		}
		detailRows.reverse();
		// Flat mode renders the same loop chatter, so it collapses identically.
		// Summary (janitor digest) rows break runs and are preserved in place.
		const flat = collapseEchoRuns(
			(detailRows as Array<DetailRow | SummaryRow>).slice(),
			opts.echoRunMin ?? 4,
			opts.echoRunKeepTail ?? 3,
		);
		detailRows.splice(0, detailRows.length, ...(flat as Array<DetailRow | SummaryRow>));
		return { mode: "flat", mapRows: [], foldedBlocks: 0, foldedEntries: 0, foldedDigests: 0, detailRows };
	}

	// ── Layer B selection first — its oldest index is the map/detail boundary.
	const detailIdx: number[] = [];
	for (let i = entries.length - 1; i >= 0 && detailIdx.length < opts.detailCount; i--) {
		if (isKernelState(entries[i]) || isSummary(entries[i])) continue;
		detailIdx.push(i);
	}
	detailIdx.reverse();
	const firstDetailIdx = detailIdx.length > 0 ? detailIdx[0] : Number.MAX_SAFE_INTEGER;

	const detailRows: Array<DetailRow> = collapseEchoRuns(
		detailIdx.map((i) => {
			const e = entries[i];
			const dup = dups[String(e.id ?? "")];
			return { kind: "detail" as const, absIdx: i, gist: entryGist(e, memo), role: roleOf(e), ...(dup ? { dupOf: dup } : {}) };
		}),
		opts.echoRunMin ?? 4,
		opts.echoRunKeepTail ?? 3,
	);

	// ── Layer A: every summary row + blocks not fully expanded in Layer B
	//    (a block straddling the boundary is listed AND partially detailed —
	//    its entries below the boundary have no other pointer).
	type Cand = { firstIdx: number; lastIdx: number; row: BlockRow | SummaryRow };
	const cands: Cand[] = [];
	for (let i = 0; i < entries.length; i++) {
		if (!isSummary(entries[i])) continue;
		const e = entries[i];
		cands.push({
			firstIdx: i, lastIdx: i,
			row: { kind: "summary", absIdx: i, gist: entryGist(e, memo), sourceCount: Array.isArray(e.sourceIds) ? e.sourceIds.length : 0 },
		});
	}
	for (const [bid, members] of blocks) {
		const firstIdx = members[0].i;
		const lastIdx = members[members.length - 1].i;
		if (firstIdx >= firstDetailIdx) continue; // fully expanded below
		const { gist, role } = blockAnchor(members, memo);
		const allDup = members.every((m) => dups[String(m.e.id ?? "")] !== undefined);
		cands.push({
			firstIdx, lastIdx,
			row: { kind: "block", blockId: bid, firstIdx, lastIdx, count: members.length, gist, role, allDup, mergedBlocks: 1 },
		});
	}
	if (blockless.length > 0) {
		// Pre-block-format prefix — one bounded pseudo-block row.
		const firstIdx = blockless[0].i;
		const lastIdx = blockless[blockless.length - 1].i;
		const { gist, role } = blockAnchor(blockless, memo);
		cands.push({
			firstIdx, lastIdx,
			row: { kind: "block", blockId: "legacy-prefix", firstIdx, lastIdx, count: blockless.length, gist, role, allDup: false, mergedBlocks: 1 },
		});
	}
	cands.sort((a, b) => a.firstIdx - b.firstIdx);

	// ── Digest folding FIRST: janitor digests accumulate linearly (~1 row per
	//    batchSize archived entries) — with no cap a healthy janitor eventually
	//    drowns the map in digest rows (the cap was designed against a STARVING
	//    janitor's 2-per-258 rate; that must not be the contract). Newest
	//    maxDigests kept, older ones fold into one recall line. Folding before
	//    run-collapse lets identical blocks separated only by a FOLDED digest
	//    merge; a KEPT digest still breaks the run — it is a visible semantic
	//    boundary.
	const summaryCands = cands.filter((c) => c.row.kind === "summary");
	const maxDigests = opts.maxDigests ?? 8;
	let foldedDigests = 0;
	const foldedDigestSet = new Set<SummaryRow>();
	if (summaryCands.length > maxDigests) {
		foldedDigests = summaryCands.length - maxDigests;
		// ascending by position → slice takes the OLDEST, keeping the newest.
		for (const c of [...summaryCands].sort((a, b) => a.firstIdx - b.firstIdx).slice(0, foldedDigests)) {
			foldedDigestSet.add(c.row as SummaryRow);
		}
	}
	const unfolded = cands.filter((c) => !(c.row.kind === "summary" && foldedDigestSet.has(c.row)));

	// ── Run-collapse: agentic loops re-inject near-identical state each
	//    turn (progress buffers, retry banners) and each re-injection archives
	//    as its own tiny block — a live session produced 32 consecutive map
	//    rows reading "Task state re-injection. Step #9 is in progress", which
	//    would have eaten the entire maxBlocks budget and folded 63 real blocks.
	//    Consecutive block rows with the SAME anchor gist+role (or both fully
	//    near-dup per Layer 4d marks) collapse into ONE row; a gist change
	//    ("Step #9" → "Step #10") is real signal and breaks the run. Kept
	//    summary rows break adjacency — digests are boundaries, not echoes.
	const similar = (a: BlockRow, b: BlockRow): boolean =>
		(a.role === b.role && a.gist === b.gist) || (a.allDup && b.allDup);
	const collapsed: Array<BlockRow | SummaryRow> = [];
	for (const c of unfolded) {
		const row = c.row;
		const prev = collapsed[collapsed.length - 1];
		if (row.kind === "block" && prev !== undefined && prev.kind === "block" && similar(prev, row)) {
			prev.lastIdx = row.lastIdx;
			prev.count += row.count;
			prev.mergedBlocks += row.mergedBlocks;
			continue;
		}
		collapsed.push(row);
	}

	// ── Then fold the OLDEST block rows beyond maxBlocks.
	const blockRows = collapsed.filter((r): r is BlockRow => r.kind === "block");
	let foldedBlocks = 0;
	let foldedEntries = 0;
	const folded = new Set<BlockRow>();
	if (blockRows.length > opts.maxBlocks) {
		foldedBlocks = blockRows.length - opts.maxBlocks;
		const oldest = [...blockRows].sort((a, b) => a.lastIdx - b.lastIdx).slice(0, foldedBlocks);
		for (const r of oldest) {
			folded.add(r);
			foldedEntries += r.count;
		}
	}
	const mapRows: Array<BlockRow | SummaryRow> = collapsed.filter((r) => !(r.kind === "block" && folded.has(r)));

	return { mode: "blocks", mapRows, foldedBlocks, foldedEntries, foldedDigests, detailRows };
}
