import { log } from "@pi-context/core/lib/log.js";
import { infraEndpoint } from "@pi-context/core/lib/optional-infra.js";
import { initializeBudgetManager, type ContextBudgetManager } from "./budget-manager.js";
import { pruneMemories, withLedgerData, setAccessLedgerCap, type MemoryItem } from "./layer-memory-prune.js";
import { truncateToolResults, type ToolResultItem } from "./layer-tool-truncate.js";
import {
	offloadStaleTurns,
	getOffloadedIds,
	stableMsgId,
	UNTRACKED_MSG,
	safeSessionKey,
	readLedgerEntries,
	searchSessionLedger,
	getHotRecalledIds,
	estimateMessageTokens,
	markRecalled,
	markRecallCopy,
	getRecallCopies,
	partitionByLiveCopy,
	RECALL_COPY_TTL_MS,
	markRecallCopyText,
	isLiveRecallCopyText,
	hasLiveRecallCopyTexts,
	ledgerPathForSession,
	ledgerStats,
	computeSyncPlan,
	buildKernelSyncCode,
	readEpoch,
	bumpEpoch,
	snapshotDirForSession,
	OFFLOAD_DIR,
	migrateLegacyOffload,
} from "./layer-kernel-offload.js";
import * as observability from "./observability.js";
import { loadConfig, resolveRelevanceConfig, endpointDisabled, type RelevanceConfig } from "./config.js";
import { exactTokensViaTokenize } from "./token-estimator.js";
import { maybeRunJanitor } from "./janitor.js";
import { maybeRunDeduper, readDupMap } from "./dedup.js";
import { registerThinkingInterceptor } from "./thinking-interceptor.js";
import { computeRelevanceScores, maybeEmbedUnits } from "./layer-relevance.js";
import { getSharedSidecarClient, type SidecarClient, type RestoreReport } from "@pi-context/core/kernel/sidecar-client.js";
import { buildManifestLayout } from "./manifest-layout.js";
import { achievableLine, floorAboveTargetLine, floorBoundEntry, OverheadTracker, shouldAutoCompactOnEntry } from "./floor-guard.js";
import { ANTI_LOOP_DEFAULTS, MitigationThrottle, type ThrottleVerdict } from "./mitigation-throttle.js";
import { computeOutputClamp } from "./output-clamp.js";
import { AutoCompactGate } from "./auto-compact-gate.js";
import { planResumeWindow, shouldSnapshot } from "./session-resume.js";
import { runStartupGuard } from "./startup-guard.js";
import { applyToolLoopGuard } from "./tool-loop-guard.js";

import { existsSync } from "node:fs";
import * as path from "path";

// ---------------------------------------------------------------------------
// Structural slices of pi's runtime types — the extension loads inside pi's
// process and pi's framework types are not a build dependency here (house
// rule: node-builtins-only at runtime; framework shapes kept structural,
// same style as janitor.ts's JanitorCtx).
// ---------------------------------------------------------------------------

interface PiContentBlock {
	type?: string;
	text?: string;
	thinking?: string;
	[key: string]: unknown;
}

interface PiMessage {
	role?: string;
	customType?: string;
	content?: string | PiContentBlock[];
	timestamp?: number;
	id?: string;
	toolCallId?: string;
	sourceRef?: string;
	lastAccessedAt?: number;
	accessCount?: number;
	[key: string]: unknown;
}

interface PiSessionManager {
	getSessionId(): string;
	getCwd?(): string;
	getSessionFile?(): string | undefined;
	/** Session entries — footer compaction counting (optional: older pi builds). */
	getEntries?(): Array<{ type?: string; [key: string]: unknown }>;
}

interface PiContext {
	sessionManager: PiSessionManager;
	model?: { id?: string; contextWindow?: number; maxTokens?: number } | null;
	/** Present on pi's context event — the janitor resolves digest models through it. */
	modelRegistry?: any;
	getContextUsage(): { tokens?: number | null; contextWindow?: number } | null | undefined;
	/** Fire-and-forget programmatic compaction (pi ≥ the build that added it to ExtensionContext); aborts the in-flight turn. Absent on older pi builds → autoCompact degrades to today's floor-bound path. */
	compact?(options?: { customInstructions?: string; onComplete?: (result: unknown) => void; onError?: (error: unknown) => void }): void;
	/** Whether the agent is idle — used only as a log annotation at firing time, never for control flow. */
	isIdle?(): boolean;
	ui?: { setStatus?(key: string, text: string): void; notify?(message: string, type?: "info" | "warning" | "error"): void };
	cwd?: string;
}

interface PiSessionCompactEvent {
	type?: string;
	compactionEntry?: unknown;
	fromExtension?: boolean;
	reason?: string;
	willRetry?: boolean;
	[key: string]: unknown;
}

interface PiSessionCompactFailedEvent {
	type?: string;
	/** pi's actual field (agent-session _emitSessionCompactFailed) — kept alongside `error` for older builds. */
	errorMessage?: unknown;
	error?: unknown;
	[key: string]: unknown;
}

interface PiContextEvent {
	messages: PiMessage[];
}

interface PiProviderRequestEvent {
	payload?: Record<string, any> | null;
}

interface PiToolResult {
	content: Array<{ type: string; text: string }>;
}

interface PiToolParams {
	query?: string;
	id?: string;
	/** Batch of exact ledger entry ids — one call fetches all (§round-trip reduction). */
	ids?: string[];
	/** Batch of search queries — one call runs all (§round-trip reduction). */
	queries?: string[];
	limit?: number;
}

interface PiExtensionApi {
	on(event: "context", handler: (event: PiContextEvent, ctx: PiContext) => Promise<{ messages: PiMessage[] } | undefined>): void;
	on(event: "before_provider_request", handler: (event: PiProviderRequestEvent, ctx: PiContext) => Record<string, any> | undefined): void;
	/** Fires after ANY compaction succeeds — manual /compact included. */
	on(event: "session_compact", handler: (event: PiSessionCompactEvent, ctx: PiContext) => void): void;
	/** Fires when a compaction attempt fails — floor-bound state must be retained on this path. */
	on(event: "session_compact_failed", handler: (event: PiSessionCompactFailedEvent, ctx: PiContext) => void): void;
	/** Fires when an agent loop ends (completion, abort, error) — used as the recency anchor for post-compaction auto-continue. */
	on(event: "agent_end", handler: (_event: { type: "agent_end" }, ctx: PiContext) => void): void;
	/**
	 * Fires the moment a generated message is finalized, BEFORE pi persists
	 * it. Returning { message } replaces the persisted message (pi ≥1.5
	 * MessageEndEventResult; role must be preserved). The thinking-interceptor
	 * uses this to swap oversized thinking blocks for ledger-backed summaries.
	 */
	on(event: "message_end", handler: (event: { message: PiMessage }, ctx: PiContext) => Promise<{ message: PiMessage } | undefined> | { message: PiMessage } | undefined): void;
	/**
	 * Send a user message to the agent — always triggers a turn (pi ≥1.1.0
	 * ExtensionAPI). Used to resume work after a compaction aborted the turn.
	 */
	sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): void;
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		promptSnippet: string;
		promptGuidelines: string[];
		parameters: unknown;
		execute: (toolCallId: string, params: PiToolParams, signal: unknown, onUpdate: unknown, ctx: PiContext) => Promise<PiToolResult>;
	}): void;
	/** Register a slash command (pi ≥1.0 ExtensionAPI). */
	registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: PiContext) => Promise<void> | void }): void;
}

// Thresholds (warning / critical / recovery line / mitigation target) live in
// config.ts — single source of truth; the manager resolves them per model at construction.
export const CONFIG = {
	// Layer 4 runs in waves until the deficit clears; cap prevents runaway loops
	MAX_OFFLOAD_WAVES: 8,

	// ── Hard-overflow de-protection tier (last resort) ────────────────
	/** Units L4 keeps when the prompt threatens ACTUAL capacity instead of just the target line — current turn + previous, so nothing older is ever archived in one stroke. Full fidelity stays in the ledger for budget.recall; a truncated response is worse than an old observation. */
	HARD_OVERFLOW_KEEP_RECENT: 2,
	// Recent-window protection: the model's ACTIVE working set (this turn's
	// tool calls + results) must never be stubbed or archived underneath it —
	// destroying fresh observations mid-task caused live py-call loops.
	// Token-bounded: unit-count alone can't protect 6×5.5k-token units in a
	// 33k window (nothing could ever trim), so protection also stops once the
	// recent window exceeds this fraction of effective capacity.
	RECENT_PROTECT_RATIO: 0.30,
	// Manifest table rows shown in-prompt (oldest rows collapse into a
	// "+N earlier entries" line — a 258-row table was 6-7k tokens of
	// attention-scattering every call and grew 2 rows per call)
	MANIFEST_MAX_ROWS: 20,
	// Layer A of the two-layer manifest: one row per merge-block (see
	// manifest-layout.ts). 32 blocks × ≥256 archived tokens/block covers ≥8k
	// tokens of "what happened where" in ~32 stable rows — the session map
	// that slice(-MANIFEST_MAX_ROWS) could never give. Older blocks fold into
	// a single "+N earlier blocks" recall line. Layer B (recent detail) still
	// uses MANIFEST_MAX_ROWS per-entry rows.
	MAP_MAX_BLOCKS: 32,
	// Layer A digest cap: janitor digests arrive ~1 per batchSize archived
	// entries — linear, so without a cap a HEALTHY janitor eventually drowns
	// the map in 🧾 rows (the map must not be sized by the starved-janitor
	// rate it was built under). Newest kept, older fold into one recall line.
	MAP_MAX_DIGESTS: 8,
	// Output re-clamp (see before_provider_request hook below).
	// OUTPUT_TOKEN_FLOOR is the max_tokens floor: whenever pi's clamp lands
	// BELOW this on ANY turn we raise it to a safe allowance. Raised from 2048
	// so ordinary long-output turns are protected, not just post-offload ones.
	OUTPUT_TOKEN_FLOOR: 4096,
	// Upper bound for the re-clamped value; raised 8192 → 16384 → 32768 as
	// observed turn shapes grew: big-output turns (file writes, long reasoning)
	// were truncated by the earlier caps, and a thinking-heavy turn plus a
	// large edit diff legitimately needs >18k (live: an `edit` cut at 18,793
	// because pi's thinking-inflated anchor depressed the allowance).
	OUTPUT_TOKEN_CAP: 32768,
	OUTPUT_SAFETY_TOKENS: 2048,
	// Correction factor applied to chars/4 when estimating payload size.
	// The token estimator has a known positive bias (+~15-25%, per DESIGN doc §2);
	// without this we under-provide `available` and falsely report "genuinely full",
	// which surfaces as random "Response was truncated" on near-full turns.
	// 1.0 = disabled (original behavior); ~0.90 counters the over-estimate bias.
	PROMPT_ESTIMATE_CORRECTION: 0.9, // experiment — revert to 1.0 if it causes overrun
	// Session resume (kernel state persistence, Phase 2): a resumed window keeps
	// whole units from the conversation tail — the token budget is the real
	// driver, RESUME_MAX_UNITS is only an upper bound (user spec: "last N (~10)").
	RESUME_MAX_UNITS: 10,
	RESUME_WINDOW_RATIO: 0.5, // resume window budget as a fraction of effective capacity
};

// Layer knobs come from the shared config (config.json overrides DEFAULT_CONFIG).
const cfg = loadConfig();
observability.setMaxLogEntries(cfg.observability.maxLogEntries);
observability.setStateTransitionLogging(cfg.observability.logStateTransitions);
	observability.setLayerActivationLogging(cfg.observability.logLayerActivations);
setAccessLedgerCap(cfg.memoryPruning.maxTrackedAccesses);

// Boot-time check for the two SILENT failure modes (missing SYSTEM.md, pi
// compaction not disabled) — warnings only, never blocks (startup-guard.ts).
runStartupGuard();

// Anti-loop guard state for Layer-4 launches, keyed by session id (one throttle per
// session so concurrent sessions can't starve each other's offload waves).
const l4Throttles = new Map<string, MitigationThrottle>();
function getL4Throttle(sessionId: string): MitigationThrottle {
	let t = l4Throttles.get(sessionId);
	if (!t) {
		t = new MitigationThrottle({ minPassCalls: cfg.compression.waveMinIntervalCalls });
		l4Throttles.set(sessionId, t);
	}
	return t;
}

// ── Floor guard (floor-aware target line — see floor-guard.ts header) ───────
/** Per-session estimator for non-message prompt overhead: system prompt + Living Manifest + tool schemas = provider usage − message-view tokens. */
const overheadTrackers = new Map<string, OverheadTracker>();
function getOverheadTracker(sessionId: string): OverheadTracker {
	let t = overheadTrackers.get(sessionId);
	if (!t) { t = new OverheadTracker(); overheadTrackers.set(sessionId, t); }
	return t;
}

/** Sessions currently FLOOR-BOUND — un-trimmable context (recent window + pinned head units + recall-hot turns + system/manifest/tools) sits at or above the mitigation target line, so no L4 launch can clear the deficit. `residual` is the configured-line deficit at entry: while bound we re-probe only if the floor-aware deficit deepens ×deepeningFactor (same "real growth always wins" contract as MitigationThrottle's own bypass). */
const floorBounds = new Map<string, { residual: number }>();

/** Last tool-loop streak length logged per session — log on growth only (a per-call repeat would be the loop-log bug we're fixing); cleared when the run breaks. */
const toolLoopLogged = new Map<string, number>();

// ── Auto-compact gate state (floor-bound escape — see auto-compact-gate.ts) ───
/** Per-session rate gates for programmatic compaction (one per session, same keying as l4Throttles). */
const autoCompactGates = new Map<string, AutoCompactGate>();
function getAutoCompactGate(sessionId: string): AutoCompactGate {
	let g = autoCompactGates.get(sessionId);
	if (!g) { g = new AutoCompactGate(cfg.autoCompact ? { cooldownMs: cfg.autoCompact.cooldownMs, maxPerSession: cfg.autoCompact.maxPerSession } : {}); autoCompactGates.set(sessionId, g); }
	return g;
}
/** One-shot "suppressed" warn per session — floor-bound persists across many calls; a per-call suppression log would be the loop-log bug we're fixing (hardOverflowLogged pattern). */
const autoCompactSuppressed = new Set<string>();
/** B″ auto-compact paused by the user, per session (/no-compact). Runtime toggle only — in-memory, resets on pi restart. Manual /compact is never gated by it; floor-bound (B′) behavior continues as usual. */
const autoCompactPausedByUser = new Set<string>();
/** One-shot process-wide warn: autoCompact enabled but the host pi build lacks ctx.compact (degrades to B′). Never re-arms — ctx.compact is a host-build property, not per-session state. */
let autoCompactHostMissingLogged = false;

/** One-shot hard-overflow de-protection log per session — re-logs on the next episode after overflow clears. */
const hardOverflowLogged = new Set<string>();

// ── Session-resume bookkeeping (kernel state persistence) ──────────────
/** Sessions observed in this process — first sighting with a non-empty ledger = resume. */
const sessionsSeen = new Set<string>();
/** Sessions whose resume window was already sized this process. */
const resumedSessions = new Set<string>();
/** Most recent session id — the restore-on-boot target. */
let lastSessionId: string | null = null;
/** Per-session rate-limit anchor for activity-based kernel snapshots. */
const lastSnapshotAt = new Map<string, number>();
/** Last snapshot's strip list (manifest ⚠ dead-variable rows). */
const snapshotReports = new Map<string, { skipped: string[] }>();
/** Last restore report (manifest ⚠ rows + degraded notes). */
const restoreReports = new Map<string, RestoreReport>();

/**
 * Layer 4c — background kernel-state snapshot (session resume Phase 3).
 * Activity-based (only after archival work), rate-limited per session, and
 * never boots a sidecar: a snapshot rides an already-live kernel or skips.
 * On success the session epoch bumps — ledger rows written afterwards carry
 * the new epoch (rows ≤ snapshot epoch are covered by disk hydration).
 */
async function maybeSnapshotKernel(sessionId: string): Promise<void> {
	if (!cfg.kernelSnapshots?.enabled) return;
	const client = getSharedSidecarClient();
	if (!client.isAlive()) return; // payload-only session — nothing to snapshot
	if (!shouldSnapshot(Date.now(), lastSnapshotAt.get(sessionId), cfg.kernelSnapshots.minGapMinutes * 60_000)) return;

	const epoch = readEpoch(sessionId);
	const res = await client.snapshot({
		dir: snapshotDirForSession(sessionId),
		ledgerFile: ledgerPathForSession(sessionId),
		epoch,
	});
	if (!res.ok) {
		log.warn(`[context-budget] kernel snapshot failed: ${res.error ?? res.status}`);
		return; // lastSnapshotAt NOT recorded → retry on the next archival pass
	}
	lastSnapshotAt.set(sessionId, Date.now());
	const next = bumpEpoch(sessionId, "kernel snapshot");
	snapshotReports.set(sessionId, { skipped: res.skipped ?? [] });
	log.info(`[context-budget] kernel snapshot: ${res.vars ?? 0} vars (${res.parquet_vars ?? 0} parquet, ${res.dill_bytes ?? 0} B dill), epoch ${epoch} → ${next}; stripped: ${res.skipped?.length ? res.skipped.join(", ") : "none"}`);
}

/** Manifest messages use a dedicated type — progress-buffer.ts defensively strips
 *  every `pi-stack.progress_buffer` message, so sharing that type would delete
 *  the Living Manifest before it ever reaches the model. */
const MANIFEST_CUSTOM_TYPE = "pi-stack.context_budget_manifest";

/** Compact k/M formatting for footer token estimates (mirrors pi's style). */
function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return `${n}`;
}

/** Recall invocations this process — shows RAG retrieval activity in the footer. */
let recallCount = 0;

/**
 * Footer status line — the extension's context-pressure numbers: offload
 * volume (the mechanism that frees context) + recall activity. Rendered by
 * pi's DEFAULT footer via ui.setStatus() — no footer component replacement.
 */


function updateFooterStatus(ctx: PiContext): void {
	try {
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId) return;

		// Cached-snapshot stats (one stat() at most) — the old form stringified
		// the whole archive on every call just to size it: O(ledger) CPU per
		// LLM request for a footer estimate. File bytes are the honest number.
		const { rows: ledgerRows, bytes: ledgerBytes } = ledgerStats(sessionId);
		const offTokens = Math.round(ledgerBytes / 4);
		const parts = [`off:${ledgerRows}t`, `archive≈${fmtTokens(offTokens)}`];

		// Compactions this session — manual /compact AND B″ auto-compact both
		// append a "compaction" entry (pi persists it BEFORE emitting
		// session_compact, so a scan here always sees the latest). When
		// autoCompact is enabled, the gate's consumed/total budget rides
		// along (`auto F/C`) so the escape's remaining ammunition is visible
		// without tailing a log. Same entries scan tok-per-sec's ⟳N does.
		let compactions = 0;
		try {
			for (const e of ctx.sessionManager.getEntries?.() ?? []) if (e?.type === "compaction") compactions++;
		} catch {
			/* entries unavailable in this mode — the counter just omits */
		}
		if (compactions > 0 || cfg.autoCompact?.enabled) {
			const gate = getAutoCompactGate(sessionId);
			const auto = cfg.autoCompact?.enabled ? `·auto ${gate.firings}/${gate.cap}${autoCompactPausedByUser.has(sessionId) ? "⏸" : ""}` : "";
			parts.push(`cmp:${compactions}${auto}`);
		}
		if (recallCount > 0) parts.push(`recall:${recallCount}`);

		// Model name + thinking level live on the footer's line 2 (tok-per-sec
		// renders "<model> (<level>)" right-aligned) — appending a spacer'd
		// duplicate here bloated line 1 past the terminal width.
		ctx.ui?.setStatus?.("budget", `budget: ${parts.join(" · ")}`);
	} catch (err) {
		log.warn(`[context-budget] Footer status update failed: ${String(err)}`);
	}
}

let manager: ContextBudgetManager | null = null;

/**
 * Effective relevance config for a session: config.json overlaid by the
 * policy metadata file (~/.config/pi_context/relevance-policy.md), mtime-cached
 * inside config.ts. The active source/level is logged once per session so a
 * policy file change is observable without guessing.
 */
const relevanceSourceLogged = new Set<string>();
function relevanceForSession(sessionId: string): { config: RelevanceConfig; source: string } {
	const resolved = resolveRelevanceConfig(cfg);
	if (relevanceSourceLogged.has(sessionId)) return resolved;
	relevanceSourceLogged.add(sessionId);
	if (resolved.config.enabled) {
		log.info(
			`[relevance] policy source: ${resolved.source} — protect ≥ ${resolved.config.protectThreshold}, ` +
			`weights rel ${resolved.config.relevanceWeight}/age ${resolved.config.ageWeight}` +
			`${resolved.config.pierceRecentWindow ? ", pierceRecentWindow ON" : ""}`,
		);
	}
	return resolved;
}

/** The text content of a message, same extraction rule as getMessageTextLength. */
function getMessageText(m: PiMessage): string {
	if (!m || !m.content) return "";
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) {
		return m.content
			.filter((c) => c && c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
	}
	return "";
}

function getMessageTextLength(m: PiMessage): number {
	return getMessageText(m).length;
}

/**
 * Ids of the model's ACTIVE working set: the last unit (current turn) always,
 * plus earlier units while both the unit count stays under keepUnits AND the
 * cumulative token budget (RECENT_PROTECT_RATIO × capacity) holds. These ids
 * are exempt from Layer-1 stubbing and Layer-4 archiving — truncating the
 * results of tool calls the model is actively using destroys its observations
 * mid-task and triggers re-run loops.
 */
function recentProtectedIds(messages: PiMessage[], keepUnits: number, tokenBudget: number): Set<string> {
	const ids = new Set<string>();
	let units = 0;
	let tokens = 0;
	let i = messages.length - 1;
	while (i >= 0 && units < keepUnits) {
		// find the lead of the unit ending at i (toolResults trail their lead)
		let start = i;
		while (start > 0 && messages[start].role === "toolResult") start--;
		if (messages[start].role === "system") break;
		let unitTokens = 0;
		for (let k = start; k <= i; k++) unitTokens += estimateMessageTokens(messages[k]);
		if (units > 0 && tokens + unitTokens > tokenBudget) break; // last unit always protected
		for (let k = start; k <= i; k++) ids.add(stableMsgId(messages[k]) ?? UNTRACKED_MSG);
		tokens += unitTokens;
		units++;
		i = start - 1;
	}
	return ids;
}

/**
 * Ids of the FIRST pinUnits conversation units (the task anchor — same unit
 * model and skip rules as offloadStaleTurns' victim selection). Merged into
 * the Layer-1 protected set: a pinned anchor whose toolResults still get
 * stubbed would be half a pin.
 */
function pinnedFirstUnitIds(messages: PiMessage[], pinUnits: number, manifestCustomType: string): Set<string> {
	const ids = new Set<string>();
	if (pinUnits <= 0) return ids;
	let units = 0;
	for (let i = 0; i < messages.length && units < pinUnits; i++) {
		const role = messages[i]?.role;
		if (role === "system") continue;
		if (role === "toolResult") continue; // belongs to the previous unit
		if (role === "custom" && messages[i].customType === manifestCustomType) continue; // ephemeral
		if (role !== "user" && role !== "assistant" && role !== "custom"
			&& role !== "bashExecution" && role !== "branchSummary" && role !== "compactionSummary") continue;

		let j = i;
		while (j < messages.length) {
			ids.add(stableMsgId(messages[j]) ?? UNTRACKED_MSG);
			j++;
			if (j < messages.length && messages[j].role === "toolResult") continue;
			break;
		}
		units++;
		i = j - 1;
	}
	return ids;
}

/** Estimated tokens of the UN-TRIMMABLE floor for this call: messages exempt from L1 (budgeted recent window + pinned head) or L4 (no-cap last keepRecent units + recall-hot). Same estimator as offload sizing, so it commensurates with the deficit arithmetic. */
function protectedFloorTokens(messages: PiMessage[], l1Protected: Set<string>, l4Protected: Set<string>): number {
	let tokens = 0;
	const seen = new Set<string>();
	for (const m of messages) {
		const id = stableMsgId(m) ?? UNTRACKED_MSG;
		if ((l1Protected.has(id) || l4Protected.has(id)) && !seen.has(id)) { seen.add(id); tokens += estimateMessageTokens(m); }
	}
	return tokens;
}

function collectToolItems(messages: PiMessage[], protectedIds?: Set<string>): ToolResultItem[] {
	// pi's tool results use role "toolResult" (NOT "tool") — see pi's
	// convertToLlm/messages.js. Matching "tool" matched nothing, which is
	// why Layer 1 never freed a single token.
	//
	// NOTE: ids MUST carry the TRUE message index — applyToolTruncations()
	// resolves them against `messages` directly. The previous filter().map()
	// form produced indexes into the *filtered* list, so stubs were written
	// onto arbitrary wrong messages (e.g. assistants losing their toolCall blocks).
	const prot = protectedIds ?? new Set<string>();
	const items: ToolResultItem[] = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (!m || m.role !== "toolResult") continue;
		const text = typeof m.content === "string" ? m.content : (Array.isArray(m.content)
			? m.content.filter(c => c && c.type === "text").map(c => c.text || "").join("\n")
			: "");
		if (!text.length) continue;

		items.push({
			id: `${m.role}-${i}`,
			toolName: (m.toolCallId ?? `call-${i}`).slice(0, 32),
			content: text,
			sourceRef: m.sourceRef,
			protected: prot.has(stableMsgId(m) ?? UNTRACKED_MSG),
		});
	}
	return items;
}

function applyToolTruncations(messages: PiMessage[], finalById: Map<string, string>): void {
	for (const [id, newContent] of finalById) {
		const parts = id.split("-");
		if (parts.length === 2 && parts[0] === "toolResult") { // role is "toolResult" in pi
			const idx = parseInt(parts[1], 10);
			if (!isNaN(idx) && messages[idx]) {
				messages[idx].content = newContent;
			}
		}
	}
}

function collectMemoryItems(messages: PiMessage[]): MemoryItem[] {
	return messages
	.filter((m) => m && m.customType === "pi-stack.progress_buffer")
	.map((m, i): MemoryItem | null => {
		const text = typeof m.content === "string" ? m.content : (Array.isArray(m.content)
		? m.content.filter(c => c && c.type === "text").map(c => c.text || "").join("\n")
		: "");
		if (!text || !text.length) return null;

		return {
			id: `${m.role}-${i}`,
			content: text,
			injectedAt: m.timestamp ?? Date.now(),
		 lastAccessedAt: m.lastAccessedAt,
		 accessCount: m.accessCount ?? 1,
		 protected: false,
		};
	})
	.filter((x): x is MemoryItem => x !== null);
}

function applyMemoryPruning(messages: PiMessage[], prunedIds: Set<string>): PiMessage[] {
	return messages.filter((m, i) => !prunedIds.has(`${m.role}-${i}`));
}

/** Background sidecar boot guard — ensure() can take minutes on first use
 *  (venv bootstrap); never block the LLM request path on it, and only try
 *  once per process. */
	let sidecarBootStarted = false;
	/** Re-clamp fires every request while pi's estimate stays stale — warn once. */
	const reClampSeen = new Set<string>(); // session ids already diagnosed for a re-clamp (keeps the log tidy)

// ── Incremental kernel sync (per-session watermark) ─────────────────────
// Rows of the session ledger already resident in the kernel variable.
// Validity relies on pi awaiting context handlers sequentially per session
// (never two concurrent syncs of ONE session — different sessions key
// different entries and serialize on the sidecar's op queue anyway) plus the
// onBoot/onExit resets registered in contextBudget(). Any run failure drops
// the session's watermark, so the next call re-sends in full — a half-applied
// append can never silently corrupt the manifest's index contract.
const kernelSyncWatermark = new Map<string, number>();

function resetKernelSyncWatermarks(): void {
	if (kernelSyncWatermark.size > 0) {
		log.info("[context-budget] kernel lifecycle event: ledger-sync watermarks reset — next sync reassigns in full");
	}
	kernelSyncWatermark.clear();
}

/**
 * Push ledger rows into the shared-kernel mirror variable.
 * Resolves TRUE when nothing was needed or the watermark advanced; FALSE on
 * any failure (bad status, timeout — a timed-out append may still land in-
 * kernel) so callers can pace retries. Never throws: failures are logged and
 * reported via the return value only.
 */
async function syncEntriesToKernel(
	client: SidecarClient,
	sessionId: string,
	varName: string,
	entries: Array<Record<string, unknown>>,
): Promise<boolean> {
	const plan = computeSyncPlan(entries, kernelSyncWatermark.get(sessionId));
	if (plan.mode === "skip") return true; // nothing to push
	const code = buildKernelSyncCode(varName, plan);
	if (code === null) return true; // invalid varName — nothing to push
	const rows = plan.mode === "full" ? plan.entries : plan.delta;
	try {
		const res = await client.run(code, 30);
		if (res.status !== "ok") {
			// Unknown kernel state (error/dead/…) — drop the baseline so the
			// next call reassigns rather than appending onto a partial list.
			kernelSyncWatermark.delete(sessionId);
			log.warn(`[context-budget] Kernel sync of offloaded turns failed (status: ${res.status})`);
			return false;
		}
		kernelSyncWatermark.set(sessionId, entries.length);
		if (plan.mode === "append") {
			log.info(`[context-budget] kernel sync: appended ${rows.length} ledger row(s) → ${entries.length} total`);
		}
		return true;
	} catch (err) {
		kernelSyncWatermark.delete(sessionId);
		log.warn(`[context-budget] Kernel sync of offloaded turns failed: ${String(err)}`);
		return false;
	}
}

// ── Sync pacing — request-path protection (2026-09-01 stall fix) ─────────────
// The manifest refresh used to AWAIT the ledger→kernel IPC round-trip on EVERY LLM call. One serialized sidecar channel + a busy kernel turned that into multi-minute "Working…" stalls with no provider request in flight (see ANALYSIS: dedup/snapshot/janitor all share the box). Sync is now fire-and-forget:
//   - one attempt per session at a time — the op queue serializes anyway, piling up only delays;
//   - after any failure/timeout the next attempt waits SYNC_FAIL_COOLDOWN_MS (rate-limited retries, never skipped forever);
//   - on timeout we drop the watermark: the timed-out append MAY still have landed in-kernel, so a full reassign is the idempotent self-heal;
//   - the per-attempt bound comes from SidecarClient's client-side budget (python deadline + interrupt grace) — no race here; awaiting even briefly would just move the stall.
const SYNC_FAIL_COOLDOWN_MS = 30_000;
const kernelSyncPace = new Map<string, { inflight: boolean; lastFailAt: number }>();

function scheduleKernelSync(
	client: SidecarClient,
	sessionId: string,
	varName: string,
	entries: Array<Record<string, unknown>>,
): void {
	const pace = kernelSyncPace.get(sessionId) ?? { inflight: false, lastFailAt: 0 };
	if (pace.inflight || Date.now() - pace.lastFailAt < SYNC_FAIL_COOLDOWN_MS) return;
	pace.inflight = true;
	kernelSyncPace.set(sessionId, pace);
	void syncEntriesToKernel(client, sessionId, varName, entries).then((ok: boolean) => {
		if (ok) {
			pace.lastFailAt = 0; // success — watermark advanced inside the helper
		} else {
			pace.lastFailAt = Date.now(); // failure/timeout — helper already warned with the reason;
			log.info(`[context-budget] kernel sync: retrying after ${SYNC_FAIL_COOLDOWN_MS / 1000}s cooldown`); // full reassign next attempt (idempotent)
		}
	}).finally(() => { pace.inflight = false; });
}

async function refreshIPythonContextStore(sessionId: string, ctx: PiContext): Promise<string> {
	try {
		const key = safeSessionKey(sessionId);

		const entries = readLedgerEntries(sessionId);
		if (entries.length === 0) return ""; // no ledger or empty — nothing to inject

		let client: SidecarClient | undefined;
		try {
			client = getSharedSidecarClient();
		} catch (err) {
			log.warn(`[context-budget] Sidecar client unavailable: ${String(err)}`);
			client = undefined;
		}

		const varName = `_ctxstore_offloaded_${key}`;

		let manifestLines = `\n\n### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n`;
		// H1: offloaded content (bash pipelines, code) may contain `|` or backticks,
		// which would corrupt the markdown table — escape them in every cell.
		const escapeCell = (s: string) => s.replace(/([|`])/g, "\\$1");
		// Liveness truthfulness (session resume): a row has live kernel backing only
		// while the sidecar is actually alive (entries sync into the kernel var on
		// every refresh); otherwise it is archive-only — still fully recallable from
		// the disk ledger, and the table must never lie about that.
		const liveStatus = client?.isAlive() ? "🟢 live in kernel" : "📦 archive-only — recall from disk";
		// Semantic dedup (Layer 4d): near-duplicate rows collapse to a one-line
		// pointer at their canonical — N copies of the same tool output were N
		// full gist rows of attention-scattering noise. Content stays fully
		// recallable by id (fidelity contract); only the RENDERING collapses.
		const dups = readDupMap(sessionId);

		// ── Two-layer layout (manifest-layout.ts) ─────────────────────────────
		// Layer A = stable session map (one row per merge-block + janitor digests)
		// that does NOT scroll out as the archive grows; Layer B = per-entry
		// recent detail for the current loop. The old slice(-N) tail window
		// inverted information value: it showed recent-loop echoes (still
		// semi-remembered via recent-window protection) and permanently buried
		// the early/mid-session material the model was actually losing, while
		// kernel_state bookkeeping rows stole window slots. Absolute indexes
		// remain positions in the FULL ledger (kernel-sync contract intact);
		// block rows expose inclusive `varName[first..last]` ranges.
		const layout = buildManifestLayout(entries, {
			maxBlocks: CONFIG.MAP_MAX_BLOCKS,
			maxDigests: CONFIG.MAP_MAX_DIGESTS,
			detailCount: CONFIG.MANIFEST_MAX_ROWS,
			dups,
		});
		const tableHeader = `| Variable Pointer | Content Origin / Tracked Gist | State Status |\n| :--- | :--- | :--- |\n`;

		const renderDetailRow = (row: typeof layout.detailRows[number]): string => {
			if (row.kind === "summary") {
				return `| \`${varName}[${row.absIdx}]\` | 🧾 janitor digest of ${row.sourceCount} archived entries — ${escapeCell(row.gist)} | ${liveStatus} |\n`;
			}
			const dupNote = row.dupOf ? `⧉ near-dup of \`${escapeCell(row.dupOf.of)}\` (cos ${row.dupOf.cos}) — ` : "";
			return `| \`${varName}[${row.absIdx}]\` | ${dupNote}${escapeCell(row.role)} turn trace — ${escapeCell(row.gist)} | ${liveStatus} |\n`;
		};

		if (layout.mode === "blocks") {
			if (layout.mapRows.length > 0 || layout.foldedBlocks > 0 || layout.foldedDigests > 0) {
				manifestLines += `\n**Layer A — session map** (stable; one row per archived block; \`varName[first..last]\` ranges are inclusive, single rows still addressable as \`varName[i]\`):\n\n`;
				manifestLines += tableHeader;
				for (const row of layout.mapRows) {
					if (row.kind === "summary") {
						manifestLines += `| \`${varName}[${row.absIdx}]\` | 🧾 janitor digest of ${row.sourceCount} archived entries — ${escapeCell(row.gist)} | ${liveStatus} |\n`;
						continue;
					}
				const range = row.firstIdx === row.lastIdx ? `${row.firstIdx}` : `${row.firstIdx}..${row.lastIdx}`;
				const dupMark = row.allDup ? "⧉ all near-dups — " : "";
				const runNote = row.mergedBlocks > 1 ? `${row.mergedBlocks} similar blocks, ` : "";
				manifestLines += `| \`${varName}[${range}]\` | 🗺 ${dupMark}${runNote}${escapeCell(row.role)} block (${row.count} entries) — ${escapeCell(row.gist)} | ${liveStatus} |\n`;
				}
			if (layout.foldedBlocks > 0 || layout.foldedDigests > 0) {
				const foldParts: string[] = [];
				if (layout.foldedBlocks > 0) foldParts.push(`**+${layout.foldedBlocks} earlier blocks** (~${layout.foldedEntries} entries)`);
				if (layout.foldedDigests > 0) foldParts.push(`**+${layout.foldedDigests} earlier janitor digests**`);
				manifestLines += `| … | ${foldParts.join(" and ")} — recover with \`budget.recall\` (text/id search) | 📦 deeper archive |\n`;
			}
			}
			manifestLines += `\n**Layer B — recent detail** (newest archived entries):\n\n`;
			manifestLines += tableHeader;
			for (const row of layout.detailRows) manifestLines += renderDetailRow(row);
		} else {
			// Flat/legacy ledger (no blockIds): the old single-window shape,
			// minus the kernel_state bookkeeping rows.
			manifestLines += tableHeader;
			for (const row of layout.detailRows) manifestLines += renderDetailRow(row);
			// Count only RENDERABLE rows (kernel_state never was content) so the
			// omitted-line never blames bookkeeping for the burial.
			const renderable = entries.filter((e) => e.kind !== "kernel_state").length;
			const hiddenContent = renderable - layout.detailRows.length;
			if (hiddenContent > 0) {
				manifestLines += `| … | **+${hiddenContent} earlier entries omitted** — recover with \`budget.recall\` (text/id search) | 📦 deeper archive |\n`;
			}
		}

		// Dead-variable transparency (session resume Phase 3): objects stripped at
		// snapshot time (modules re-import free; open handles/connections can't
		// serialize) are NEVER silently nulled — they surface as reload-needed rows.
		const deadVars = new Map<string, string>(); // name → reason
		const snapRep = snapshotReports.get(sessionId);
		if (snapRep) for (const name of snapRep.skipped) if (name && !name.startsWith("<")) deadVars.set(name, "stripped at snapshot");
		const restRep = restoreReports.get(sessionId);
		if (restRep?.strip_list) for (const s of restRep.strip_list) if (s?.name && !String(s.name).startsWith("<")) deadVars.set(String(s.name), String(s.reason ?? "stripped"));
		let deadShown = 0;
		for (const [deadName, deadReason] of deadVars) {
			if (deadShown >= 10) break;
			manifestLines += `| ⚠ ${escapeCell(deadName)} | dead variable (${escapeCell(deadReason)}) — reload from source data | ⚠ reload needed |\n`;
			deadShown++;
		}

		manifestLines += "\n\n### 🎯 EXECUTION ANCHOR & ANTI-LOOP DIRECTIVES\n";
		manifestLines += "1. **Attention Pin**: You are operating inside a compressed context layout. Long log outputs have been securely moved to the IPython pointers registered above.\n";
		manifestLines += "2. **No Hallucinations**: If past conversation or tool output is missing, call `budget.recall` (search by text or id). Only inspect the pointer variables when your TASK needs past state — never enumerate the store as routine work.\n";
		manifestLines += "3. **Loop Mitigation**: If you catch yourself repeating a command or code edit, STOP. `budget.recall` the earlier attempt and diff what changed — do NOT re-run commands to re-observe results that were archived.\n\n";

		if (client) {
			// Bind to a const so the narrowed type survives into the async closure below.
			const sidecar: SidecarClient = client;
			if (sidecar.isAlive()) {
				scheduleKernelSync(sidecar, sessionId, varName, entries); // fire-and-forget — see pacing note above
			} else if (!sidecarBootStarted) {
				// Lazy background boot so the NEXT call syncs — mirrors
				// kernel-context-store.ts ensure() params.
				sidecarBootStarted = true;
				log.info("[context-budget] Kernel sidecar not running — booting in background for offload sync...");
				const workdir = ctx?.sessionManager?.getCwd?.() || ctx?.cwd || process.cwd();
				const sessionFile = ctx?.sessionManager?.getSessionFile?.();
				// Blob fallback dir lives under the XDG-resolved OFFLOAD_DIR (legacy
			// /tmp/pi_offload is migrated there on first offload wave).
			migrateLegacyOffload();
			const outdir = sessionFile ? `${sessionFile}.pyout.d` : `${OFFLOAD_DIR}/${key}-blobs`;
				sidecar.ensure({ workdir, outdir })
					.then(() => syncEntriesToKernel(sidecar, sessionId, varName, entries))
					.catch((err: unknown) => log.warn(`[context-budget] Background sidecar boot failed: ${String(err)}`));
			}
		}

		return manifestLines;
	} catch (error) {
		log.error(`[context-budget] Unexpected error refreshing RAG injection context: ${String(error)}`);
		return "";
	}
}

export function contextBudget(pi: PiExtensionApi): void {
	// ── Kernel-state restore on sidecar boot (session resume Phase 3) ────
	// Whenever the shared sidecar (re)boots while a session with a snapshot
	// is active, re-hydrate the namespace — idempotent by construction
	// (restored values overwrite). Serialized on the client's op queue, so
	// it never races an in-flight cell. No snapshot (meta.json absent) →
	// payload-only mode stands and nothing happens.
	const sharedSidecar = getSharedSidecarClient();
	// Kernel (re)boot or death invalidates EVERY session's ledger-sync
	// watermark — the _ctxstore_offloaded_* variable dies with the kernel
	// (snapshots skip underscore-prefixed names, sidecar.py), so a stale
	// watermark would skip a needed full re-send and the manifest's
	// varName[i] pointers would dangle against a missing variable.
	sharedSidecar.onBoot(() => resetKernelSyncWatermarks());
	sharedSidecar.onExit(() => resetKernelSyncWatermarks());
	sharedSidecar.onBoot(() => {
		// Snapshot/restore is ONE feature under cfg.kernelSnapshots: disabled
		// means no new snapshots AND no boot-time hydration of stale ones —
		// old <session>-snapshots dirs on disk stay inert instead of re-
		// injecting an out-of-date namespace (and a restore op onto the op
		// queue) on every sidecar boot. Delete those dirs to reclaim space.
		if (!cfg.kernelSnapshots?.enabled) return;
		const sid = lastSessionId;
		if (!sid) return;
		const dir = snapshotDirForSession(sid);
		if (!existsSync(path.join(dir, "meta.json"))) return;
		void (async () => {
			try {
				const res = await sharedSidecar.restore({ dir, ledgerFile: ledgerPathForSession(sid) });
				if (res.ok) {
					restoreReports.set(sid, res);
					const notes: string[] = [];
					if (res.degraded?.length) notes.push(`degraded: ${res.degraded.join("; ")}`);
					if (res.failed?.length) notes.push(`failed: ${res.failed.map((f) => f.what).join(", ")}`);
					log.info(`[context-budget] kernel restore: ${res.count ?? 0} vars (epoch ${res.epoch ?? "?"}${res.cwd_restored ? ", cwd restored" : ""})${notes.length ? ` — ${notes.join(" | ")}` : ""}`);
				} else {
					log.warn(`[context-budget] kernel restore failed: ${res.error ?? res.status}`);
				}
			} catch (err) {
				log.warn(`[context-budget] kernel restore error: ${err instanceof Error ? err.message : String(err)}`);
			}
		})();
	});

	// ── Thinking-token interceptor (generation side) ─────────────────────
	// message_end replacement: oversized thinking blocks become ledger-backed
	// summaries before pi persists the message. Provider-gated to local
	// llama-swap models and fail-safe (any engine failure keeps the original).
	registerThinkingInterceptor(pi, cfg);

	pi.on("context", async (event, ctx) => {
		if (!manager) {
			// Output reserve = the model's output cap (models.json maxTokens), so
			// effectiveCapacity can never assume room the server will spend on the
			// completion. The 2026-11-19 incident: a 6000-token hardcode against a
			// strata model serving thinking+answer out of max_tokens 32768 left the
			// gauge crossing 100% while prompts still fit the raw window — the
			// budget line and the server's real split had drifted apart. Fallback
			// 6000 only for model descriptors without maxTokens.
			manager = initializeBudgetManager({
				sessionId: ctx.sessionManager.getSessionId(),
											  modelId: ctx.model?.id ?? "",
											  contextWindow: ctx.model?.contextWindow,
											  outputReserveTokens: Math.max(ctx.model?.maxTokens ?? 0, 6000)
			});
		}

		const sessionId = ctx.sessionManager.getSessionId();
		const modelId = manager.modelId;
		let workingMessages = event.messages.slice();

		// ── Persistent prompt view ─────────────────────────────────────────
		// pi's emitContext() runs on a structuredClone per LLM call and never
		// mutates session storage, so previously offloaded turns reappear on
		// EVERY call. Re-filter them from the offload ledger (the JSONL is the
		// single source of truth for what has been archived).
		const archivedSoFar = getOffloadedIds(sessionId);
		if (archivedSoFar.size > 0) {
			const stillInView = workingMessages.filter((m) => archivedSoFar.has(stableMsgId(m) ?? UNTRACKED_MSG));
			// Ledger = tokens actually hidden from the prompt view this call.
			// Measured from live messages (not the JSONL) so it self-heals after
			// a manual /compact removes those entries from the session.
			manager.setCumulativeOffloadedTokens(
				stillInView.length > 0
					? Math.max(1, Math.round(stillInView.reduce((acc, m) => acc + getMessageTextLength(m), 0) / 4))
					: 0,
			);
			workingMessages = workingMessages.filter((m) => !archivedSoFar.has(stableMsgId(m) ?? UNTRACKED_MSG));
		} else {
			manager.setCumulativeOffloadedTokens(0);
		}

		// ── Tool-loop guard (constant-result breaker — runs UNGATED) ────
		// A trailing run of identical (tool, args, byte-identical result)
		// calls is pattern-completion fuel regardless of budget state
		// (observed live: map_project_structure ×107, knowledge_search ×57
		// — see tool-loop-guard.ts). Annotates the per-call clone only, so
		// the escalated text varies with the streak and never persists.
		const loopFinding = applyToolLoopGuard(workingMessages);
		if (loopFinding) {
			const lastLogged = toolLoopLogged.get(sessionId) ?? 0;
			if (loopFinding.streak > lastLogged) {
				toolLoopLogged.set(sessionId, loopFinding.streak);
				log.warn(`[context-budget] 🔁 tool-loop guard: ${loopFinding.toolName} ×${loopFinding.streak} identical trailing calls — annotated the newest result with escalating text (session storage untouched)`);
			}
		} else {
			toolLoopLogged.delete(sessionId); // run broken (user message / changed call) — re-arm growth logging
		}

		// ── Session resume (kernel state persistence, Phase 2) ────────────
		// First sighting of this session in this process with a non-empty
		// ledger = a resumed session. Size the working window token-first:
		// keep WHOLE units from the tail (≤ RESUME_MAX_UNITS, ≤ ratio ×
		// effective capacity — never split at tool-call boundaries) and
		// re-archive the overflow through the normal offload path. Kernel
		// re-hydration runs independently at sidecar boot; without a
		// snapshot this is PAYLOAD-ONLY mode — content continuity rides
		// entirely on the disk ledger + budget.recall.
		lastSessionId = sessionId;
		if (!sessionsSeen.has(sessionId)) {
			sessionsSeen.add(sessionId);
			if (archivedSoFar.size > 0 && !resumedSessions.has(sessionId)) {
				resumedSessions.add(sessionId);
				const plan = planResumeWindow(workingMessages, {
					maxUnits: CONFIG.RESUME_MAX_UNITS,
					tokenBudget: Math.floor(manager.effectiveCapacity * CONFIG.RESUME_WINDOW_RATIO),
					skipCustomType: MANIFEST_CUSTOM_TYPE,
					pinFirstUnits: cfg.compression.pinFirstUnits,
				});
				if (plan.totalUnits > plan.keptUnits) {
					const overflow = offloadStaleTurns(
						workingMessages,
						sessionId,
						Math.max(0, plan.keptUnits),
						MANIFEST_CUSTOM_TYPE,
						Math.max(1, plan.totalUnits), // archive the whole overflow in one pass
						0, // block alignment is a steady-state WAVE policy — resume overflow must archive every unit so the plan's arithmetic stays exact
						cfg.compression.pinFirstUnits, // pinned head units survive resume exactly as the plan tallies them
					);
					if (overflow.archivedIds.size > 0) {
						for (const id of overflow.archivedIds) archivedSoFar.add(id);
						workingMessages = workingMessages.filter((m) => !overflow.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
					}
				}
				const kernelLive = getSharedSidecarClient().isAlive();
				log.info(
					`[context-budget] session resume: kept ${plan.keptUnits}/${plan.totalUnits} units (~${plan.keptTokens} tokens)` +
					`${plan.droppedTokens > 0 ? `, re-archived overflow (~${plan.droppedTokens} tokens)` : ""} — ` +
					(kernelLive
						? "kernel live (namespace re-hydrates on boot)"
						: "PAYLOAD-ONLY mode (kernel dead; budget.recall serves from disk; variables gone until next python run)"),
				);
			}
		}

		// ── State machine sync ────────────────────────────────────────────
		// transition() lives in syncFromUsage(); without this per-call sync the
		// manager can never leave NORMAL (evaluatePreRequest alone reads state,
		// it does not advance it — that was the bootstrap deadlock).
		const usage = ctx.getContextUsage();
		manager.syncFromUsage(usage?.tokens ?? null, usage?.contextWindow);

		const sourcesMapped = workingMessages.map((m, i) => ({
			name: `${m.role}[${i}]`,
			lengthHint: getMessageTextLength(m)
		}));

		const evaluation = await manager.evaluatePreRequest(
			{ tokens: usage?.tokens ?? null, contextWindow: usage?.contextWindow },
			sourcesMapped,
		);

		// Prompt-view tokens driving the deficit. Provider-anchored usage
		// describes the LAST request (post-trim if we mitigated) — it cannot
		// see that the fresh clone is fat again. The char-estimate over the
		// (already ledger-filtered) working array describes THIS request.
		// Drive the deficit off the LARGER of the two: under-trimming is what
		// caused the NORMAL-state oscillation (raw 32k prompts in a 33k
		// window on every other call).
		const providerTokens = usage?.tokens ?? null;
		// Tokenize seam (tier 0): exact server-side count when the backend
		// exposes a tokenize endpoint, the chars/4 heuristic otherwise. The
		// heuristic overestimates dense tool output/JSON (~2-3 chars/token) —
		// on 2026-11-19 that pushed the gauge past 100% while the real prompt
		// still fit the window. exactTokensViaTokenize fail-safes to null on
		// any error, so the heuristic is also the fallback mid-session.
		const heuristicTokens = Math.ceil(sourcesMapped.reduce((acc, s) => acc + s.lengthHint, 0) / 4);
		const tokenizeUrl = infraEndpoint("tokenizeUrl", undefined);
		let viewTokens = heuristicTokens;
		if (!endpointDisabled(tokenizeUrl)) {
			const exact = await exactTokensViaTokenize(
				tokenizeUrl,
				workingMessages.map(getMessageText).join("\n"),
			);
			if (exact !== null) viewTokens = exact;
		}
		const adjustedTokens = Math.max(
			providerTokens !== null && providerTokens >= 0 ? providerTokens : 0,
			viewTokens,
		);

		// ── Floor guard (A): deficit split — see floor-guard.ts ───────────
		// rawDeficit (vs the CONFIGURED target line) gates mitigation and the
		// floor-release leg below; dynamicDeficit is re-derived inside the
		// block against the floor-aware achievable line, once the protected
		// sets are known. Measuring only against the configured line makes a
		// floor-bound deficit mathematically un-clearable — no wave can ever
		// reach it, and the launch/re-arm cycle repeats forever (the reported
		// "infinite loop trying to offload old context tokens").
		const rawDeficit = Math.max(0, adjustedTokens - manager.mitigationTargetLine);
		let dynamicDeficit = rawDeficit;
		const newlyArchived: PiMessage[] = [];
		let l4WaveTurns = 0; // turns archived by ACTUAL L4 waves this call — the B′ release-leg test (flush-only archives must not release)

		// ── Hard-overflow episode bookkeeping (D) ──────────────────────────
		// utilization ≥ criticalUp threatens ACTUAL capacity, not just the
		// target line. The de-protection tier inside the block shrinks L1/L4
		// protection so archival always makes real progress; everything cut
		// stays recallable from the ledger (budget.recall). One 🚨 per
		// episode — the flag clears as soon as utilization recovers (even on
		// calls that skip the deficit block entirely), so the next episode
		// warns again.
		const hardOverflow = evaluation.hardOverflow;
		if (hardOverflow && !hardOverflowLogged.has(sessionId)) {
			hardOverflowLogged.add(sessionId);
			log.warn(
				`[context-budget] 🚨 hard overflow (utilization ${(evaluation.utilization * 100).toFixed(0)}% ≥ critical line) — ` +
				`de-protection tier active: L1 protects the current unit only, L4 archives down to the last ${CONFIG.HARD_OVERFLOW_KEEP_RECENT} unit(s); ` +
				`full fidelity stays in the ledger (budget.recall)`,
			);
		} else if (!hardOverflow) {
			hardOverflowLogged.delete(sessionId); // episode over — re-arms the one-shot warn
		}

		// ── Floor-bound release leg (B′) ──────────────────────────────────
		// Usage dropped back under the configured target line → the bound
		// state clears and normal clearance resumes (one line per episode).
		if (rawDeficit === 0 && floorBounds.delete(sessionId)) {
			log.info("[context-budget] ⚖️ floor released — usage back under the target line; normal mitigation resumes");
		}

		// ── Mitigation is DEFICIT-driven, not state-driven ─────────────────
		// The state machine provides hysteresis/logging only. Gating the
		// layers on state caused a fatal oscillation live: the trimmed call
		// succeeds → usage reports ~50% → state exits to NORMAL → next call
		// skips Layer 1 → the fat toolResults go out RAW (~32k in a 33k
		// window) → truncated response → CRITICAL → trim → NORMAL → …
		// Mitigation runs on a per-call clone, so trimming while NORMAL is
		// stable — the session is never mutated, nothing flaps.
		if (dynamicDeficit > 0) {
			// Layer 1: truncate fat tool results to stubs (biggest lever in
			// tool-heavy sessions). When over target, stub EVERY eligible
			// victim — per-item freed-token accounting diverges from the
			// view-level estimate, and stopping early left multi-k-token
			// results in the prompt on "healthy" calls (the oscillation bug).
			// The ACTIVE working set (recent units within the protection
			// budget) is exempt: stubbing the current turn's own results
			// destroyed the model's observations mid-task and drove live
			// re-run loops (py 18→26+).
			// Hard overflow (D) shrinks the exempt set to the CURRENT unit
			// only — a truncated response is worse than an old observation,
			// and everything stubbed stays in the session + ledger anyway.
			const protectedIds = hardOverflow
				? recentProtectedIds(workingMessages, 1, Number.MAX_SAFE_INTEGER)
				: recentProtectedIds(
					workingMessages,
					cfg.compression.keepRecentMessages,
					Math.floor(CONFIG.RECENT_PROTECT_RATIO * manager.effectiveCapacity),
				);
			// Task-anchor pin joins the protected set — see pinnedFirstUnitIds.
			// (Dropped under hard overflow: protection is the current unit only.)
			if (!hardOverflow) {
				for (const id of pinnedFirstUnitIds(workingMessages, cfg.compression.pinFirstUnits, MANIFEST_CUSTOM_TYPE)) protectedIds.add(id);
			}

			// ── Floor-aware achievable line (A) ─────────────────────────────
			// Union of what L1 and L4 will honor THIS call: the recent window
			// at BOTH keep values (the L4 side has no token cap), pinned head
			// units and recall-hot ids — estimated with the same estimator as
			// the deficit driver so both sides of the subtraction commensurate.
			const overhead = getOverheadTracker(sessionId);
			overhead.setCap(manager.effectiveCapacity);
			const l4KeepRecent = hardOverflow ? CONFIG.HARD_OVERFLOW_KEEP_RECENT : cfg.compression.keepRecentMessages;
			const l4Protected = recentProtectedIds(workingMessages, l4KeepRecent, Number.MAX_SAFE_INTEGER);
			for (const id of getHotRecalledIds(sessionId)) l4Protected.add(id);
			const floorTokens = protectedFloorTokens(workingMessages, protectedIds, l4Protected);
			const line = achievableLine(manager.mitigationTargetLine, floorTokens, overhead.value, manager.effectiveCapacity);
			dynamicDeficit = Math.max(0, adjustedTokens - line);

			// ── Floor-bound re-engage leg (B′) ──────────────────────────────
			// While bound (un-trimmable floor ≥ target line): L4 launches are
			// suppressed and L1/L2 logging goes quiet. Real growth always
			// wins — hard overflow in flight, or the floor-aware deficit
			// deepened past ×deepeningFactor the entry residual (same
			// "real growth" contract as MitigationThrottle's own bypass).
			const boundEntry = floorBounds.get(sessionId);
			let alreadyBound = boundEntry !== undefined;
			if (boundEntry && (hardOverflow || dynamicDeficit >= boundEntry.residual * ANTI_LOOP_DEFAULTS.deepeningFactor)) {
				floorBounds.delete(sessionId);
				alreadyBound = false;
				log.info(
					`[context-budget] ⚖️ floor-bound session re-engaging ` +
					`(${hardOverflow ? "hard overflow in flight" : `floor-aware deficit ${dynamicDeficit} ≥ ×${ANTI_LOOP_DEFAULTS.deepeningFactor} entry residual ${boundEntry.residual}`}) — resuming Layer-4 launches`,
				);
			}

			if (!alreadyBound) log.info(`[budget-manager] Deficit identified: ${rawDeficit} tokens over target limit. Processing clearance...`);

			// Layer 1 trims — the exemption set (protectedIds) is built above.
			// §recall-copy visibility: while a recall response's copies are live, the
			// pointer ("refer to the earlier budget.recall result above") must stay
			// honest — stubbing the target would leave the model pointed at ~1.2k of
			// ~12k chars. Same TTL as the id registry, so the two never disagree.
			//
			// Gated on hasLiveRecallCopyText() (perf review 2026-11-07): that filter
			// hashed the FULL text of every candidate twice via fingerprintRecallText
			// on EVERY deficit call — ~7ms at 1.9M chars, ~17ms at 5.2M — while the
			// registry it queries is empty in any session that never used
			// budget.recall (the common case, and this extension's own sessions).
			// With nothing registered the filter is a provable no-op, so the guard
			// changes no behavior; it also skips the closure + array copy.
			const collectedToolItems = collectToolItems(workingMessages, protectedIds);
			const toolItems = hasLiveRecallCopyTexts(sessionId)
				? collectedToolItems.filter((it) => !isLiveRecallCopyText(sessionId, it.content))
				: collectedToolItems;
			if (toolItems.length > 0) {
				const tr = truncateToolResults(toolItems, {
					tokensToFree: Number.MAX_SAFE_INTEGER,
					modelId,
					minVictimTokens: cfg.toolTruncation.minVictimTokens,
					stubHeadChars: cfg.toolTruncation.stubHeadChars,
					stubTailChars: cfg.toolTruncation.stubTailChars,
				});
				if (tr.truncatedIds.length > 0) {
					const finalById = new Map<string, string>();
					for (const r of tr.results) {
						if (r.truncated) finalById.set(r.id, r.finalContent);
					}
					applyToolTruncations(workingMessages, finalById);
					dynamicDeficit -= tr.tokensFreed;
					// B′: while floor-bound the stubs still run every call (the
					// safety contract — stubs never persist into the session), but
					// the activation log goes quiet instead of firing forever.
					if (!alreadyBound) {
						observability.recordFallbackActivation({
							sessionId,
							layerNumber: 1,
							layerName: "tool-truncate",
							reason: "over mitigation target line — stubbing eligible tool results",
							tokensSaved: tr.tokensFreed,
						});
					}
				}
			}

			// Layer 2: prune memory-buffer messages
			if (dynamicDeficit > 0) {
				const memItems = collectMemoryItems(workingMessages);
				if (memItems.length > 0) {
					const pr = pruneMemories(withLedgerData(memItems), {
						tokensToFree: dynamicDeficit,
						modelId,
						priorityThreshold: cfg.memoryPruning.priorityThreshold,
						recencyHalfLifeMs: cfg.memoryPruning.recencyHalfLifeMinutes * 60_000,
					});
					if (pr.pruned.length > 0) {
						workingMessages = applyMemoryPruning(workingMessages, new Set(pr.pruned.map((p) => p.id)));
						dynamicDeficit -= pr.tokensFreed;
						if (!alreadyBound) { // B′: quiet activation logging while floor-bound
							observability.recordFallbackActivation({
								sessionId,
								layerNumber: 2,
								layerName: "memory-prune",
								reason: `secondary reduction — deficit ${Math.max(0, dynamicDeficit)} tokens after tool truncation`,
								tokensSaved: pr.tokensFreed,
							});
						}
					}
				}
			}

			// ── Layer 4: kernel offload, in waves until the deficit clears ──
			// B′: skipped outright while floor-bound — any launch here can
			// only chase the un-reachable configured line (or a
			// recommendCompaction echo of it), which is exactly the
			// launch/re-arm loop from the incident. Hard overflow re-engages
			// above before control reaches this gate.
			if (!alreadyBound && (dynamicDeficit > 0 || evaluation.recommendCompaction)) {
				// Anti-loop guard (mid #2): min-gap + min-call-interval between L4
				// launches + stall detection for non-converging waves. Gates ONLY this
				// heavy launch — never the cheap in-memory L1/L2 trims: skipping stubs
				// would re-expose raw fat results and reintroduce the documented
				// NORMAL-state oscillation. The call-count interval (min-calls) batches
				// deficit-oscillation waves — every wave breaks the provider prefix
				// cache, so fewer/larger waves = far fewer full re-processes. Hard
				// overflow (capacity threat) bypasses the guard entirely.
				// recommendCompaction launches at zero deficit bypass it by design
				// (see mitigation-throttle.ts).
				const l4Verdict: ThrottleVerdict = dynamicDeficit > 0 ? getL4Throttle(sessionId).evaluate(Date.now(), dynamicDeficit, hardOverflow) : { allowed: true };
				if (!l4Verdict.allowed) log.warn(`[context-budget] anti-loop guard: Layer-4 launch suppressed (${l4Verdict.reason}) — deficit ${Math.max(0, dynamicDeficit)} tokens; L1/L2 trims still applied this call`);
				else log.warn(`[budget-manager] Target line not achieved via secondary reductions. Launching Layer 4 core offload...`);

				for (let wave = 0; l4Verdict.allowed && wave < CONFIG.MAX_OFFLOAD_WAVES; wave++) {
					if (dynamicDeficit <= 0 && !(evaluation.recommendCompaction && wave === 0)) break;

					// ── Relevance scores (Layer 4r) ─────────────────────────
					// Computed fresh per wave on the CURRENT working set (waves
					// shrink it). Not ready (no vectors / <2 focus vectors /
					// disabled) → undefined → pure chronological waves, exactly
					// today's behavior. Under hard overflow protection is OFF
					// (progress guarantee) but ordering still applies.
					const rel = relevanceForSession(sessionId);
					let relevanceScores: Map<string, number> | undefined;
					let relevanceOpts: Parameters<typeof offloadStaleTurns>[8] = undefined;
					if (rel.config.enabled) {
						const scored = computeRelevanceScores(sessionId, rel.config, workingMessages);
						if (scored.ready) {
							relevanceScores = scored.scores;
							relevanceOpts = {
								protect: !hardOverflow,
								pierceRecentWindow: rel.config.pierceRecentWindow,
								relevanceWeight: rel.config.relevanceWeight,
								ageWeight: rel.config.ageWeight,
								protectThreshold: rel.config.protectThreshold,
							};
						}
					}

					const offloadT0 = performance.now();
					const offload = offloadStaleTurns(
						workingMessages,
						sessionId,
						l4KeepRecent, // D: shrinks to HARD_OVERFLOW_KEEP_RECENT when actual capacity is threatened
						MANIFEST_CUSTOM_TYPE,
						cfg.compression.offloadBatchSize,
						cfg.compression.offloadMinBlockTokens,
						cfg.compression.pinFirstUnits,
						relevanceScores,
						relevanceOpts,
					);
					if (offload.archivedIds.size === 0) break; // nothing new to archive

					newlyArchived.push(...workingMessages.filter((m) => offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG)));
					l4WaveTurns += offload.archivedIds.size;
					workingMessages = workingMessages.filter((m) => !offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
					dynamicDeficit -= offload.tokensRemoved;
					observability.recordFallbackActivation({
						sessionId,
						layerNumber: 4,
						layerName: "kernel-offload",
						reason: `wave ${wave + 1} — deficit not cleared by L1/L2`,
						tokensSaved: offload.tokensRemoved,
					});

					log.info(`[context-budget] Layer 4 wave ${wave + 1}: archived ${offload.archivedIds.size} turns in ${offload.blocks} block(s) (~${offload.tokensRemoved} tokens), deficit now ${Math.max(0, dynamicDeficit)} (${(performance.now() - offloadT0).toFixed(1)}ms)`);
				}

				if (l4Verdict.allowed && newlyArchived.length > 0) {
					const enteredCooldown = getL4Throttle(sessionId).recordPass(Date.now(), Math.max(0, dynamicDeficit));
					if (enteredCooldown) log.warn(`[context-budget] ⚠ anti-loop guard: ${ANTI_LOOP_DEFAULTS.maxStallStreak} consecutive non-converging offload passes — suppressing new Layer-4 launches for ${Math.round(ANTI_LOOP_DEFAULTS.cooldownMs / 1000)}s. Deficit still ~${Math.max(0, dynamicDeficit)} tokens; check recentProtectedIds exemption and ledger dedup.`);
				}
			}

			// ── Pre-compact flush + programmatic compaction (B″) ───────────
			// Floor-bound ENTRY is terminal for the offload layers — no wave
			// can clear an un-trimmable floor. Last resort, in two steps:
			// (1) ONE relaxed Layer-4 wave pushes everything still eligible
			// into the ledger VERBATIM first (fidelity), then (2) pi rewrites
			// its own session storage so the projection stays lean. The gate
			// consumes its slot BEFORE ctx.compact — a failed compact must not
			// tight-retry; the cooldown doubles as the in-flight guard. Opt-in:
			// autoCompact.enabled (default off) + pi exposing ctx.compact.
			// l4WaveTurns === 0: a wave that archived this call proves archivable content existed —
			// post-wave "nothing left" is healthy convergence, not floor-bound entry (doc §7).
			// DISCRIMINATOR (2026-10-08 review): only the floor-above-line flavor fires
			// (shouldAutoCompactOnEntry). The L1-converged-alone flavor — floor < line, deficit
			// tamed by per-call stubs, the DESIGNED normal steady state of a long tool-heavy
			// session — enters bound state below but never fires: pi's compact() aborts the
			// in-flight turn WITHOUT retrying it (manual-compaction semantics, willRetry=false),
			// so firing there would kill a healthy turn to fix an already-tamed prompt.
			const atFloorEntry = floorBoundEntry(l4WaveTurns, alreadyBound, rawDeficit, dynamicDeficit);
			const autoCompactEntry = shouldAutoCompactOnEntry({
				waveArchivedTurns: l4WaveTurns,
				alreadyBound,
				rawDeficit,
				dynamicDeficit,
				floorTokens,
				overheadTokens: overhead.value,
				targetLine: manager.mitigationTargetLine,
				// Utilization gate (2026-10-09): B″ fires only at REAL capacity pressure — the
				// budget-manager's critical line by default. Without it, large-window sessions hit
				// floor-bound entry at ~45% utilization and compacted far too early.
				utilization: manager.currentUtilization(),
				minUtilization: cfg.autoCompact?.triggerUtilization ?? cfg.thresholds.critical,
			});
			// /no-compact runtime toggle: a user-paused session never fires B″ — the explicit
			// pause wins over every gate. Silent by design (state, not an incident): the footer
			// shows ⏸ and manual /compact stays open in both states.
			if (!autoCompactPausedByUser.has(sessionId) && autoCompactEntry && cfg.autoCompact?.enabled && typeof ctx.compact === "function") {
				const acGate = getAutoCompactGate(sessionId);
				const verdict = acGate.evaluate(Date.now());
				if (verdict.allowed) {
					acGate.recordFiring(Date.now()); // consume BEFORE attempting — a failed compact must not tight-loop retries
					autoCompactSuppressed.delete(sessionId);
					// Whole eligible set in one pass, no block alignment — pinned head + recall-hot units stay excluded (the kernel applies both).
					const flush = offloadStaleTurns(workingMessages, sessionId, CONFIG.HARD_OVERFLOW_KEEP_RECENT /* 2 */, MANIFEST_CUSTOM_TYPE, Math.max(1, workingMessages.length), 0, cfg.compression.pinFirstUnits);
					if (flush.archivedIds.size > 0) {
						newlyArchived.push(...workingMessages.filter((m) => flush.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG)));
						workingMessages = workingMessages.filter((m) => !flush.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
					}
					log.info(`[context-budget] 🧹 pre-compact flush: archived ${flush.archivedIds.size} turns (~${flush.tokensRemoved} tokens) verbatim to ledger — launching programmatic compaction (util=${(manager.currentUtilization() * 100).toFixed(0)}%; idle=${ctx.isIdle?.()}; NOTE: aborts the in-flight turn, pi does not retry it)`);
					ctx.compact({
						onComplete: () => log.info("[context-budget] 🧹 auto-compact complete"),
						onError: (e) => log.warn(`[context-budget] ⚠ auto-compact error callback: ${String(e)}`),
					});
				} else if (!autoCompactSuppressed.has(sessionId)) {
					autoCompactSuppressed.add(sessionId);
					log.warn(`[context-budget] 🧹 auto-compact suppressed (${verdict.reason}) — floor-bound stands; manual /compact remains available`);
				}
			} else if (atFloorEntry && cfg.autoCompact?.enabled && typeof ctx.compact !== "function" && !autoCompactHostMissingLogged) {
				// Closes the "nothing re-verifies the host bundle" gap (guide §6.4): a pi
				// upgrade that drops ctx.compact degrades silently to B′ without this warn.
				autoCompactHostMissingLogged = true;
				log.warn("[context-budget] ⚠ autoCompact is enabled but this pi build does not expose ctx.compact — degrading to floor-bound behavior; manual /compact remains available");
			}

			// ── Floor-bound entry/release update (B′) ──────────────────────
			if (l4WaveTurns > 0) {
				// Any successful WAVE archive releases — archivable content
				// reappeared, the floor moved, normal waves resume. Flush-only
				// archives deliberately do NOT release: they are an act of
				// ENTERING bound state (B″ above).
				floorBounds.delete(sessionId);
			} else if (atFloorEntry) {
				// Terminal state: the achievable line was reached, nothing
				// was archivable, yet the configured line is still exceeded.
				// Two flavors, same decision: (a) the protected floor itself
				// sits above the line (small-window incident shape — the only
				// flavor B″ may fire on), or (b) every unit is inside the
				// protected window — nothing stale to archive and L1 already
				// converged within hysteresis (normal long-session steady
				// state; bound-quiet only, never compacts). Say it once, then
				// stay quiet while bound.
				floorBounds.set(sessionId, { residual: rawDeficit });
				const floorTotal = floorTokens + overhead.value;
				const cause = floorAboveTargetLine(floorTokens, overhead.value, manager.mitigationTargetLine) // same discriminator as B″'s trigger
					? `floor ≈ ${floorTotal} (protected ${floorTokens} + system/manifest/tools ${overhead.value}) is above the mitigation target line (${manager.mitigationTargetLine})`
					: `no archivable units remain (protected window spans the session; floor ≈ ${floorTotal} < line ${manager.mitigationTargetLine}) and trimming already converged within hysteresis`;
				log.warn(
					`[context-budget] ⚖️ floor-bound: ${cause}. ` +
					`The ${rawDeficit}-token pre-trim deficit recurs every call (stubs never persist) and cannot be cleared by further offload — ` +
					`Layer-4 launches suppressed; L1/L2 keep re-stubbing silently. ` +
					`Re-engages on real growth (deficit ×${ANTI_LOOP_DEFAULTS.deepeningFactor} or hard overflow); releases when usage drops below the target line.`,
				);
			}
		}

		// ── Layer 4b (janitor) ─────────────────────────────────────────
		// Fire-and-forget LLM digest of newly archived ledger entries. Never awaited:
		// it runs in the background, appends one compact "summary" row per batch to
		// the JSONL ledger, and surfaces as a 🧾 pointer row on the NEXT manifest refresh.
		if (cfg.janitor?.enabled) {
			void maybeRunJanitor(sessionId, ctx, cfg).catch((err: unknown) =>
				log.warn(`[janitor] unhandled error: ${err instanceof Error ? err.message : String(err)}`)
			);
		}

		// ── Layer 4d (dedup) ───────────────────────────────────────────
		// Fire-and-forget semantic near-dup detection over the ledger via the
		// local embeddings endpoint (llama-embed.service). Never awaited; no-ops
		// with a backoff while the endpoint is down. Marks land in the sidecar
		// vec store — ledger rows stay full-fidelity, the kernel-sync list stays
		// 1:1 with the ledger (absoluteIndex contract).
		if (cfg.dedup?.enabled) {
			void maybeRunDeduper(sessionId, cfg).catch((err: unknown) =>
				log.warn(`[dedup] unhandled error: ${err instanceof Error ? err.message : String(err)}`)
			);
		}

		// ── Layer 4r (relevance unit embeddings) ────────────────────────
		// Fire-and-forget embed pass over the CURRENT working set so unit
		// vectors exist before pressure ever demands a wave. Same pacing
		// contract as dedup: backoff, batch threshold, never throws.
		{
			const rel = relevanceForSession(sessionId);
			if (rel.config.enabled) {
				void maybeEmbedUnits(sessionId, rel.config, workingMessages).catch((err: unknown) =>
					log.warn(`[relevance] unhandled error: ${err instanceof Error ? err.message : String(err)}`)
				);
			}
		}

		// ── Layer 4c (kernel-state snapshot) ─────────────────────────────
		// Activity-based + rate-limited + fire-and-forget (see maybeSnapshotKernel).
		if (newlyArchived.length > 0) {
			void maybeSnapshotKernel(sessionId).catch((err: unknown) =>
				log.warn(`[context-budget] kernel snapshot unhandled error: ${err instanceof Error ? err.message : String(err)}`)
			);
		}

		// ── Living Manifest ────────────────────────────────────────────────
		// Re-inject RAG pointers whenever the ledger is non-empty — not only
		// during mitigation. Turns filtered from the prompt view without their
		// pointer table would be silent data loss.
		// H3-lite/M5: no disk round-trip here — offloadStaleTurns already reported exactly which ids it appended (deduped against the live ledger at wave time), so this union equals a fresh read of the file.
		const ledgerNow = newlyArchived.length > 0
			? new Set<string>([...archivedSoFar, ...newlyArchived.flatMap((m) => { const id = stableMsgId(m); return id ? [id] : []; })])
			: archivedSoFar;
		if (ledgerNow.size > 0 && workingMessages.length > 0) {
			// Perf observability: the rebuild runs on EVERY LLM call once offloading
			// has started — log when it stops being negligible so regressions are visible.
			const tManifest = Date.now();			const manifestHeaderMarkdown = await refreshIPythonContextStore(sessionId, ctx);
			if (Date.now() - tManifest >= 75) log.info(`[context-budget] manifest rebuild took ${Date.now() - tManifest}ms (${ledgerNow.size} ledger rows)`);
			if (manifestHeaderMarkdown) {
				const manifestVirtualMessage = {
					role: "custom",
					customType: MANIFEST_CUSTOM_TYPE,
					timestamp: Date.now(),
					display: false,
					content: [{ type: "text", text: manifestHeaderMarkdown }]
				};
				// Tail placement (2026-11-07, prefix-cache stability): llama.cpp's
				// LCP prompt cache only reuses a byte-identical PREFIX. The manifest
				// changes on every ledger append (row counter, liveness flips, janitor
				// digests, dedup marks) — at the head that invalidated the whole
				// conversation every wave (measured: 100% of cache misses started at
				// byte 11-27, inside the manifest header; f_keep collapsed to 0.23).
				// At the tail, all that volatility lands in the cache-cheap append
				// region, and the head stays byte-stable between offload waves.
				// emitContext passes CONVERSATION MESSAGES ONLY — the system prompt
				// lives separately on context.systemPrompt — so [0] can be a user
				// message on cold start; nothing here needs a position probe. The
				// manifest also sits inside the recent-protected window (last
				// keepRecent units), so it can never become an offload victim itself.
				workingMessages.push(manifestVirtualMessage);
			}
		}

		// ── Overhead observation (A) ───────────────────────────────────────
		// Provider usage (when anchored) counts the LAST request's full prompt
		// — system + manifest + tools included — while the post-mitigation view
		// (manifest message included) is what THIS request's message slice
		// looks like. Their positive gap is the non-message overhead estimate
		// feeding next call's achievable line; the tracker decays stale highs
		// (post-/compact) and caps drift at 25% of capacity. Recorded every
		// call — healthy sessions learn their overhead too.
		const overheadObs = getOverheadTracker(sessionId);
		overheadObs.setCap(manager.effectiveCapacity);
		overheadObs.record(
			providerTokens,
			Math.ceil(workingMessages.reduce((acc, m) => acc + getMessageTextLength(m), 0) / 4),
		);

		// NOTE: state deliberately re-syncs at the TOP of the next call from
		// provider-anchored usage (single source of truth). No
		// syncPostMitigation() here — mixing its char/4 estimate with the
		// provider anchor made the recovery gate flap.

		// Footer status line: compactions + offload volume (per-call refresh —
		// also picks up manual /compact immediately on the next LLM call).
		updateFooterStatus(ctx);

		// pi's emitContext() only honors the RETURN value — mutating
		// event.messages is silently discarded (runner.js: handlerResult.messages).
		return { messages: workingMessages };
	});

	// ── Compaction lifecycle (B″/B′) ──────────────────────────────────────
	// Fires for ANY successful compaction — manual /compact included, and
	// clearing bound state is correct there too: the projection is lean now.
	//
	// Auto-continue (2026-10-09): pi's compact() aborts the in-flight turn BY
	// DESIGN ("manual compaction never retries or continues the interrupted
	// agent turn" — agent-session.js compact() docstring). On this stack that
	// presented as: /compact → "Compacted from N tokens" → footer gauge nulls
	// (no usage yet) → agent sits STOPPED until the user types "Continue".
	// Same for the auto-compact gate: its whole point is escaping floor-bound
	// state and resuming, but "an auto-compact aborts the turn, so no next
	// LLM call is guaranteed". sendUserMessage() always triggers a turn, so we
	// re-issue one whenever the compact interrupted a live run — detected by
	// recency, because the abort's own agent_end lands <1s before this event
	// on the deterministic path (no-LLM compaction), while an idle compact's
	// last agent_end is minutes old. Gate compacts (fromExtension) always
	// continue: they only fire mid-workload by construction.
	let lastAgentEndAt = 0;
	pi.on("agent_end", () => { lastAgentEndAt = Date.now(); });
	const COMPACT_CONTINUE_WINDOW_MS = 10_000;
	/** Margin for compaction_end to emit and the TUI to go idle before the re-issue. */
	const COMPACT_CONTINUE_DELAY_MS = 750;
	pi.on("session_compact", (event, ctx) => {
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (sessionId) {
			floorBounds.delete(sessionId); // lean projection — normal mitigation re-engages cleanly
			autoCompactSuppressed.delete(sessionId); // a new episode may warn again
		}
		log.info(`[context-budget] 🧹 session compacted (reason=${event.reason ?? "?"}, fromExtension=${String(event.fromExtension)}, willRetry=${String(event.willRetry)}) — floor-bound state cleared; ledger + budget.recall carry pre-compact fidelity`);
		updateFooterStatus(ctx); // tick the cmp:/auto counter NOW (next LLM call no longer guaranteed by the abort below)
		const gateEscape = event.fromExtension === true; // auto-compact-gate: resume is the point
		const interrupted = Date.now() - lastAgentEndAt < COMPACT_CONTINUE_WINDOW_MS;
		if (gateEscape || interrupted) {
			const why = gateEscape ? "gate escape" : "interrupted turn";
			// DEFERRED send (2026-10-10, live-debugged): calling sendUserMessage from
			// INSIDE the session_compact handler succeeds but the message is LOST —
			// this event is awaited mid-compaction, while the TUI is still in its
			// compaction flow, and prompt() lands in queue machinery whose drain
			// already ran (verified: log showed "issued", session showed nothing).
			// Let compaction_end emit and the TUI go idle first, then the bare
			// sendUserMessage (no deliverAs — "followUp" queues forever when idle)
			// triggers a fresh turn cleanly.
			setTimeout(() => {
				try {
					pi.sendUserMessage("Continue the interrupted work from where compaction paused it.");
					log.info(`[context-budget] ↻ auto-continue issued after compaction (${why})`);
				} catch (err) {
					log.warn(`[context-budget] auto-continue failed: ${String(err)}`);
				}
			}, COMPACT_CONTINUE_DELAY_MS);
		}
	});

	pi.on("session_compact_failed", (event, ctx) => {
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId) return;
		log.warn(`[context-budget] ⚠ session compact failed (${String(event.errorMessage ?? event.error ?? event.type)}) — floor-bound state retained; auto-compact retry waits out the full cooldown`);
		// Do NOT delete floorBounds: loop fuel is still there. The gate already
		// consumed its slot (recordFiring precedes ctx.compact) → no tight failure-retry.
	});

	// ── Output-allowance re-clamp ─────────────────────────────────────────
	// pi clamps max_tokens as: contextWindow − estimateContextTokens(context)
	// − 4096, floored at 1 (pi-ai simple-options.js). The estimate anchors on
	// the LAST assistant's reported usage, which counts that turn's OUTPUT
	// tokens — including thinking the local provider never replays. Two live
	// failure shapes:
	//   (a) post-offload collapse: anchor still reflects pre-offload context
	//       → max_tokens = 1 → one-token "length" truncations;
	//   (b) thinking-inflated depression (2026-11-06): consecutive 13.5k/21.3k
	//       output turns pushed the anchor to ~79.5k against a real ~34k prompt
	//       → max_tokens = 18,793 → an `edit` cut mid-arguments and pi refused
	//       to execute the truncated tool call.
	//
	// The re-clamp recomputes the allowance from the REAL payload and overrides
	// whenever the real headroom allows MORE than pi's value — pure upward
	// clamp, never lowers a healthy value. Decision logic lives in
	// output-clamp.ts (pure, unit-tested). Self-healing: once a response
	// succeeds, its usage re-anchors pi's estimate.
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event?.payload;
		if (!payload || !Array.isArray(payload.messages)) return;

		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId) return; // no session context — leave pi's clamp untouched

		const field = typeof payload.max_tokens === "number" ? "max_tokens"
			: typeof payload.max_completion_tokens === "number" ? "max_completion_tokens"
			: null;
		if (!field) return; // no output-token field in this request → nothing to clamp

		const window = ctx.model?.contextWindow ?? 0;
		const decision = computeOutputClamp(payload[field], payload, window, {
			outputTokenFloor: CONFIG.OUTPUT_TOKEN_FLOOR,
			outputTokenCap: CONFIG.OUTPUT_TOKEN_CAP,
			outputSafetyTokens: CONFIG.OUTPUT_SAFETY_TOKENS,
			promptEstimateCorrection: CONFIG.PROMPT_ESTIMATE_CORRECTION,
		});
		if (decision.fixed === null) return;

		// Diagnostic: one short per-session note so the re-clamp is visible
		// during diagnosis without spamming every long-output turn.
		if (!reClampSeen.has(sessionId)) {
			reClampSeen.add(sessionId);
			log.info(
				`[context-budget] Re-clamped ${field} ${payload[field]} → ${decision.fixed} ` +
				`(pi's clamp depressed vs real prompt ≈ ${decision.promptEstimate} tokens; window ${window})`,
			);
		}
		return { ...payload, [field]: decision.fixed };
	});

	// ── /no-compact + /compact-on — runtime B″ auto-compact toggles ────────
	// The utilization gate fixes WHEN B″ fires; these fix WHETHER, per session,
	// with no config edit and no restart. In-memory only: a pi restart reverts
	// to the config default (autoCompact.enabled). Manual /compact is never gated —
	// it stays the escape hatch in both states, so pausing can't strand a stuck loop.
	pi.registerCommand("no-compact", {
		description: "Pause auto-compaction for this session (manual /compact still works)",
		handler: async (_args, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			autoCompactPausedByUser.add(sessionId);
			log.info(`[context-budget] ⏸ /no-compact — B″ auto-compact paused for session ${sessionId.slice(0, 8)} (manual /compact unaffected; resets on pi restart)`);
			ctx.ui?.notify?.(cfg.autoCompact?.enabled ? "⏸ Auto-compaction paused for this session — manual /compact still works" : "Auto-compaction is already off via config (autoCompact.enabled) — nothing to pause");
		},
	});
	pi.registerCommand("compact-on", {
		description: "Resume auto-compaction for this session",
		handler: async (_args, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			if (autoCompactPausedByUser.delete(sessionId)) {
				log.info(`[context-budget] ▶ /compact-on — B″ auto-compact resumed for session ${sessionId.slice(0, 8)}`);
				ctx.ui?.notify?.("▶ Auto-compaction resumed");
			} else {
				ctx.ui?.notify?.("Auto-compaction is already on (it was not paused)");
			}
		},
	});

	// ── budget.recall — the "retrieval inward" half of the pipeline (C1) ────
	// Offloaded turns leave the prompt view permanently (filtering is one-way
	// by design — auto-restoration would flap the state machine and thrash the
	// provider prefix cache). This tool is the restoration path: the model
	// searches the full-fidelity ledger and the retrieved content re-enters
	// context through the tool-result channel, which persists in the session
	// going forward — a budget-capped, on-demand un-archive.
	pi.registerTool({
		name: "budget.recall",
		label: "Recall Offloaded Context",
		description:
			"Retrieve full-fidelity turns that were offloaded out of the context window by the budget manager. " +
			"The Living Manifest table (under the system prompt) lists what exists as pointer rows. " +
			"Search by case-insensitive substring across ids, roles and content, fetch exact ledger id(s), " +
			"or batch several ids/queries into ONE call (ids[]/queries[]) — prefer batching over repeated calls. " +
			"Use this whenever past conversation or tool output is missing from the visible history — " +
			"instead of redoing work or guessing.",
		promptSnippet:
			"budget.recall — fetch offloaded turns (search by text or id; batch via ids[]/queries[] in ONE call) when past context is missing from the prompt",
		promptGuidelines: [
			"When you need prior conversation or tool output that is no longer visible above (see the Living Manifest table), fetch it with budget.recall — do not re-derive or guess it.",
			"BATCH your fetches: when you need several entries, pass them all as `ids` (or several searches as `queries`) in ONE budget.recall call — one round-trip instead of N. Each call costs a full model generation; the ledger side of a batch is sub-millisecond.",
			"When a loop repeats, budget.recall the earlier attempt to diff what changed instead of retrying blind.",
		],
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search terms matched individually (case-insensitive substring) against entry ids, roles, blockIds and content. Entries containing ALL terms are returned; if none do, entries matching ANY term are shown (most term hits first)" },
				id: { type: "string", description: "Exact ledger entry id (e.g. toolResult-1787465967929) — takes precedence over query" },
				ids: { type: "array", items: { type: "string" }, description: "Batch of exact ledger entry ids — fetches ALL of them in ONE call (prefer this over N separate id recalls). Ids not found are reported; results share the total budget with any queries." },
				queries: { type: "array", items: { type: "string" }, description: "Batch of search queries — runs ALL of them in ONE call (prefer this over N separate query recalls). Each query contributes up to `limit` matches; results are deduped (ids first, then queries) and share the total budget." },
				limit: { type: "number", description: "Per-query match cap, 1–10 (default 3; most recent matches first). Id fetches return every requested id. Each entry body is capped at ~4k chars and the full response stays within a ~12k-char budget — entries that don't fit are listed as omitted." },
			},
		} as const,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			recallCount++; // surfaced in the footer status line
			// Latency instrumentation — gated log sink only (PI_STACK_CB_LOG=1), never console:
			// spans the load (ledger read + dup map) and the search/format halves so the recall
			// cost can be told apart from the model round-trip that triggered it.
			const recallT0 = performance.now();
			const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
			const loadT0 = performance.now();
			const entries = readLedgerEntries(sessionId);
			const dups = readDupMap(sessionId); // Layer 4d marks — annotate near-dups, content still returned in full
			const loadMs = performance.now() - loadT0;

			if (entries.length === 0) {
				log.info(`[context-budget] budget.recall: ledger empty — total=${(performance.now() - recallT0).toFixed(1)}ms`);
				return { content: [{ type: "text", text: "Offload ledger is empty — nothing has been archived for this session." }] };
			}

			const limit = Math.max(1, Math.min(10, Math.floor(params.limit ?? 3)));
			const PER_ENTRY_CAP = 4000;
			const TOTAL_CAP = 12000;

			const searchT0 = performance.now();
			// Batch fetch (§round-trip reduction): ids[]/queries[] let the model pull
			// everything it anticipates needing in ONE tool call. Each call costs a
			// full model generation; the ledger side of a batch is sub-millisecond,
			// so batching is nearly free. Single-value id/query still work and merge
			// into the same batch (ids first, then queries, deduped by entry id).
			const idsBatch = [
				...(Array.isArray(params.ids) ? params.ids.map(String) : []),
				...(params.id ? [String(params.id)] : []),
			];
			const queriesBatch = [
				...(Array.isArray(params.queries) ? params.queries.map(String) : []),
				...(params.query ? [String(params.query)] : []),
			];
			const batched = (Array.isArray(params.ids) && params.ids.length > 0)
				|| (Array.isArray(params.queries) && params.queries.length > 0);

			const matchesById = new Map<string, (typeof entries)[number]>(); // first-seen order
			const notFoundIds: string[] = [];
			for (const id of idsBatch) {
				const hits = entries.filter((e) => String(e.id) === id);
				if (hits.length === 0) notFoundIds.push(id);
				else for (const hit of hits) if (!matchesById.has(String(hit.id))) matchesById.set(String(hit.id), hit);
			}

			let searchNote = "";
			const queryNotes: string[] = [];
			for (const q of queriesBatch) {
				// Term-tokenized search (searchSessionLedger): every whitespace-separated
				// term must appear in the entry; a multi-term query matching nothing whole
				// falls back to ANY-term matches. The old whole-phrase substring match made
				// natural multi-keyword queries ("tray compactRepresentation rollback")
				// return false "no match" against ledgers full of the individual terms.
				// Session-keyed variant memoizes the haystacks on the ledger snapshot —
				// the O(archive) stringify runs once per append, not per query.
				const found = searchSessionLedger(sessionId, q);
				const picked = found.mode === "or"
					? found.matches.slice(0, limit) // relevance-ordered — most term hits first
					: found.matches.slice(-limit); // chronological — most recent matches
				if (found.mode === "or") {
					const note = `no entry matched ALL terms of "${q}" — ANY-term matches shown (most term hits first)`;
					queryNotes.push(note);
					if (queriesBatch.length === 1 && !batched) searchNote = ` — ${note}`;
				} else if (found.mode === "empty") {
					const note = `query "${q}" had no searchable terms`;
					queryNotes.push(note);
					if (queriesBatch.length === 1 && !batched) searchNote = ` — ${note}`;
				}
				for (const e of picked) if (!matchesById.has(String(e.id))) matchesById.set(String(e.id), e);
			}

			const matches = idsBatch.length === 0 && queriesBatch.length === 0
				? entries.slice(-limit) // no filter → newest entries as a friendly default
				: [...matchesById.values()];
			const searchMs = performance.now() - searchT0;

			if (matches.length === 0) {
				const what = idsBatch.length > 0 || queriesBatch.length > 0
					? [
						notFoundIds.length > 0 ? `ids not found: ${notFoundIds.join(", ")}` : "",
						...queryNotes,
					].filter(Boolean).join("; ")
					: `${params.id ? `id "${params.id}"` : `query "${params.query}"`}`;
				log.info(`[context-budget] budget.recall: no match — entries=${entries.length} load=${loadMs.toFixed(1)}ms search=${searchMs.toFixed(1)}ms total=${(performance.now() - recallT0).toFixed(1)}ms`);
				return {
					content: [{
						type: "text",
						text: `No offloaded entries matched ${what}. ` +
							`The ledger holds ${entries.length} entries — try a single distinctive term (terms are matched individually, not as a phrase), or check the Living Manifest table for ids.`,
					}],
				};
			}

			// Compaction-aware recall (§recall-hot): these entries were just re-fetched and are
			// actively in use — hold their original turns out of offload victim selection until they age past HOT_TTL_MS (see layer-kernel-offload).
			markRecalled(sessionId, matches.map((m) => String(m.id)));

			// §recall-copy consumer: matches whose content already has a live in-context copy
			// (emitted by a recent budget.recall, still within RECALL_COPY_TTL_MS) are NOT
			// re-emitted — the model gets a pointer to the earlier tool result instead. This
			// stops repeated recalls from spending budget twice on identical tokens (loop fuel).
			const { alreadyInContext, needed } = partitionByLiveCopy(matches, getRecallCopies(sessionId));

			// Never truncate an open <thinking> block — emitting a malformed reasoning tag can
			// break output-schema parsing for MoE/thinking models (e.g. 16k-token turns). This guard
			// keeps the recall payload well-formed by never slicing inside unclosed thinking blocks.
			const thinkUnbalanced = (body: string, limit: number): boolean => {
				let depth = 0;
				for (const m of body.matchAll(/<thinking\b[^>]*>|<\/thinking>/gi)) {
					const idx = m.index ?? body.length;
					if (idx >= limit) break; // stop at the cut boundary
					if (!m[0].startsWith("</")) depth++; else depth--;
				}
				return depth > 0; // inside an unclosed thinking block = unsafe to slice
			};

			const batchParts: string[] = [];
			if (idsBatch.length > 0) batchParts.push(`${idsBatch.length} id${idsBatch.length === 1 ? "" : "s"}`);
			if (queriesBatch.length > 0) batchParts.push(`${queriesBatch.length} quer${queriesBatch.length === 1 ? "y" : "ies"}`);
			const batchNote = batched
				? ` — batch: ${batchParts.join(" + ")}${notFoundIds.length > 0 ? ` (${notFoundIds.length} not found: ${notFoundIds.join(", ")})` : ""}`
				: "";
			const parts = [`Recalled ${matches.length} of ${entries.length} ledger entries${batchNote}${!batched && params.query ? ` (query: "${params.query}"${searchNote})` : ""}${alreadyInContext.length > 0 ? ` — ${alreadyInContext.length} already in context (pointers only)` : ""}:`];
			if (alreadyInContext.length > 0) {
				parts.push(`\nℹ️ Already in context (recalled within the last ${Math.round(RECALL_COPY_TTL_MS / 60_000)} min) — refer to the earlier budget.recall result above instead of re-fetching:`);
				for (const e of alreadyInContext) parts.push(`- ${e.id} (${e.role})`);
			}
			if (batched && queryNotes.length > 0) {
				parts.push(`\nℹ️ Query notes: ${queryNotes.join("; ")}`);
			}
			let budgetSpent = false;
			let total = 0;
			const emittedIds: string[] = []; // entries whose content was actually re-injected → recall-copy registry (§recall-copy)
			for (const e of needed) {
				const body = typeof e.content === "string" ? e.content : JSON.stringify(e.content);
				// Layer 4d annotation — near-duplicates point at their canonical so the
				// model knows the same content exists earlier; the body is still emitted
				// in full (fidelity contract — only rendering collapses, never content).
				const dup = dups[String(e.id)];
				const dupNote = dup ? ` — ⧉ near-dup of ${dup.of} (cos ${dup.cos})` : "";
				// Per-entry cap applies only when the body actually exceeds it — never truncate
				// clean content just because we're still under the total budget.
				if (body.length > PER_ENTRY_CAP && total + PER_ENTRY_CAP <= TOTAL_CAP) {
					// Only slice when it won't split an open <thinking> block. Emitting a malformed
					// reasoning tag can break output-schema parsing for MoE/thinking models — so if the
					// per-entry cap would cut mid-thought, emit the full body instead of truncating.
					if (!thinkUnbalanced(body, PER_ENTRY_CAP)) {
						total += PER_ENTRY_CAP;
						parts.push(`\n### ${e.id} (${e.role})${dupNote}\n${body.slice(0, PER_ENTRY_CAP)} …[truncated — narrow the query, fetch by id, or query the kernel variable for the rest]`);
						emittedIds.push(String(e.id)); // partial content is present in context either way
					} else {
						total += body.length;
						parts.push(`\n### ${e.id} (${e.role})${dupNote}\n${body}`);
						emittedIds.push(String(e.id));
					}
				} else if (total + body.length <= TOTAL_CAP) {
					total += body.length;
					parts.push(`\n### ${e.id} (${e.role})${dupNote}\n${body}`);
					emittedIds.push(String(e.id));
				} else {
					// Total budget spent — stop emitting further entries. Track the
					// rest so the response can tell the model what it didn't get
					// (in batch mode partial delivery is the norm, not the exception).
					budgetSpent = true;
					break;
				}
			}
			const droppedIds: string[] = [];
			if (budgetSpent) {
				const emitted = new Set(emittedIds);
				for (const e of needed) if (!emitted.has(String(e.id))) droppedIds.push(String(e.id));
			}
			// §recall-copy: mark only what was actually emitted above as having a live in-context copy
			markRecallCopy(sessionId, emittedIds);

			if (droppedIds.length > 0) {
				parts.push(`\n⚠️ ${droppedIds.length} entr${droppedIds.length === 1 ? "y" : "ies"} omitted — the ~${TOTAL_CAP}-char total budget was spent: ${droppedIds.join(", ")}. Fetch them in a follow-up call, or narrow the queries.`);
			}

			parts.push("\nℹ️ Entries containing `{$blob: path}` reference raw binary payloads (images) stored at those paths — read them with the python tool if needed.");
			// And register the FINAL response text as a live-copy carrier (pointer-only
			// responses included — they are the anchors later pointers reference): L1
			// stubbing skips it for as long as the id registry says the copies are live.
			const responseText = parts.join("\n");
			markRecallCopyText(sessionId, responseText);
			log.info(
				`[context-budget] budget.recall: ${batched ? `batch(ids=${idsBatch.length},queries=${queriesBatch.length})` : `query="${String(params.query ?? params.id ?? "")}"`} entries=${entries.length} matches=${matches.length} emitted=${emittedIds.length} pointers=${alreadyInContext.length}${notFoundIds.length > 0 ? ` notFound=${notFoundIds.length}` : ""}${droppedIds.length > 0 ? ` dropped=${droppedIds.length}` : ""} — load=${loadMs.toFixed(1)}ms search=${searchMs.toFixed(1)}ms total=${(performance.now() - recallT0).toFixed(1)}ms`,
			);
			return { content: [{ type: "text", text: responseText }] };
		},
	});
}
