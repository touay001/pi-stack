import { initializeBudgetManager } from "./budget-manager";
import { SourceCategory } from "./layer-compression";
import { pruneMemories, withLedgerData, setAccessLedgerCap } from "./layer-memory-prune";
import { truncateToolResults } from "./layer-tool-truncate";
import {
	offloadStaleTurns,
	getOffloadedIds,
	stableMsgId,
	UNTRACKED_MSG,
	safeSessionKey,
	readLedgerEntries,
	estimateMessageTokens,
	markRecalled,
	markRecallCopy,
} from "./layer-kernel-offload";
import * as observability from "./observability";
import { loadConfig } from "./config";
import { maybeRunJanitor } from "./janitor";
import { getSharedSidecarClient } from "../kernel/sidecar-client";

import { promises as fsp } from "node:fs";
import * as path from "path";

// Thresholds (warning / critical / recovery line / mitigation target) live in
// config.ts — single source of truth; the manager resolves them per model at construction.
export const CONFIG = {
	// Layer 4 runs in waves until the deficit clears; cap prevents runaway loops
	MAX_OFFLOAD_WAVES: 8,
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
	// Output re-clamp (see before_provider_request hook below)
	// Output re-clamp (see before_provider_request hook below).
	// OUTPUT_TOKEN_FLOOR is the max_tokens floor: whenever pi's clamp lands
	// BELOW this on ANY turn we raise it to a safe allowance. Raised from 2048
	// so ordinary long-output turns are protected, not just post-offload ones.
	OUTPUT_TOKEN_FLOOR: 4096,
	// Upper bound for the re-clamped value; raised from 8192 so big-output
	// turns (file writes, long reasoning) aren't themselves truncated again.
	OUTPUT_TOKEN_CAP: 16384,
	OUTPUT_SAFETY_TOKENS: 2048,
	// Correction factor applied to chars/4 when estimating payload size.
	// The token estimator has a known positive bias (+~15-25%, per DESIGN doc §2);
	// without this we under-provide `available` and falsely report "genuinely full",
	// which surfaces as random "Response was truncated" on near-full turns.
	// 1.0 = disabled (original behavior); ~0.90 counters the over-estimate bias.
	PROMPT_ESTIMATE_CORRECTION: 0.9, // experiment — revert to 1.0 if it causes overrun
};

// Layer knobs come from the shared config (config.json overrides DEFAULT_CONFIG).
const cfg = loadConfig();
observability.setMaxLogEntries(cfg.observability.maxLogEntries);
observability.setStateTransitionLogging(cfg.observability.logStateTransitions);
	observability.setLayerActivationLogging(cfg.observability.logLayerActivations);
setAccessLedgerCap(cfg.memoryPruning.maxTrackedAccesses);

/** Manifest messages use a dedicated type — progress-buffer.ts defensively strips
 *  every `pi-stack.progress_buffer` message, so sharing that type would delete
 *  the Living Manifest before it ever reaches the model. */
const MANIFEST_CUSTOM_TYPE = "pi-stack.context_budget_manifest";

/** Compact k/M formatting for footer token estimates (mirrors pi's style). */
function fmtTokens(n) {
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


function updateFooterStatus(ctx) {
	try {
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId) return;

		const ledger = readLedgerEntries(sessionId);
		const offTokens = Math.round(JSON.stringify(ledger).length / 4);
		const parts = [`off:${ledger.length}t`, `archive≈${fmtTokens(offTokens)}`];
		if (recallCount > 0) parts.push(`recall:${recallCount}`);

		// Model name + thinking level live on the footer's line 2 (tok-per-sec
		// renders "<model> (<level>)" right-aligned) — appending a spacer'd
		// duplicate here bloated line 1 past the terminal width.
		ctx.ui?.setStatus?.("budget", `budget: ${parts.join(" · ")}`);
	} catch (err) {
		console.warn(`[context-budget] Footer status update failed: ${String(err)}`);
	}
}

let manager = null;

function getMessageTextLength(m) {
	if (!m || !m.content) return 0;
	if (typeof m.content === "string") return m.content.length;
	if (Array.isArray(m.content)) {
		return m.content
		.filter((c) => c && c.type === "text")
		.map((c) => c.text || "")
		.join("\n").length;
	}
	return 0;
}

function getSourceCategory(m) {
	if (!m) return SourceCategory.GENERAL_TEXT;
	switch (m.customType ?? m.role) {
		case "system":
			return SourceCategory.SYSTEM_PROMPT;
		case "user":
			return SourceCategory.USER_MESSAGE;
		case "tool":
			return SourceCategory.TOOL_OUTPUT;
		case "assistant":
			return SourceCategory.ASSISTANT_RESPONSE;
		default:
			return SourceCategory.GENERAL_TEXT;
	}
}

/**
 * Ids of the model's ACTIVE working set: the last unit (current turn) always,
 * plus earlier units while both the unit count stays under keepUnits AND the
 * cumulative token budget (RECENT_PROTECT_RATIO × capacity) holds. These ids
 * are exempt from Layer-1 stubbing and Layer-4 archiving — truncating the
 * results of tool calls the model is actively using destroys its observations
 * mid-task and triggers re-run loops.
 */
function recentProtectedIds(messages, keepUnits, tokenBudget) {
	const ids = new Set();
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

function collectToolItems(messages, protectedIds) {
	// pi's tool results use role "toolResult" (NOT "tool") — see pi's
	// convertToLlm/messages.js. Matching "tool" matched nothing, which is
	// why Layer 1 never freed a single token.
	//
	// NOTE: ids MUST carry the TRUE message index — applyToolTruncations()
	// resolves them against `messages` directly. The previous filter().map()
	// form produced indexes into the *filtered* list, so stubs were written
	// onto arbitrary wrong messages (e.g. assistants losing their toolCall blocks).
	const prot = protectedIds ?? new Set();
	const items = [];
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

function applyToolTruncations(messages, finalById) {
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

function collectMemoryItems(messages) {
	return messages
	.filter((m) => m && m.customType === "pi-stack.progress_buffer")
	.map((m, i) => {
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
	.filter((x) => x !== null);
}

function applyMemoryPruning(messages, prunedIds) {
	return messages.filter((m, i) => !prunedIds.has(`${m.role}-${i}`));
}

/** Background sidecar boot guard — ensure() can take minutes on first use
 *  (venv bootstrap); never block the LLM request path on it, and only try
 *  once per process. */
	let sidecarBootStarted = false;
	/** Re-clamp fires every request while pi's estimate stays stale — warn once. */
	const reClampSeen = new Set<string>(); // session ids already diagnosed for a re-clamp (keeps the log tidy)

async function syncEntriesToKernel(client, varName, entries, ctx) {
	const code = `${varName} = ${JSON.stringify(entries)}`;
	try {
		await client.run(code, 30);
	} catch (err) {
		console.warn(`[context-budget] Kernel sync of offloaded turns failed: ${String(err)}`);
	}
}

async function refreshIPythonContextStore(sessionId, ctx) {
	try {
		const key = safeSessionKey(sessionId);

		const entries = readLedgerEntries(sessionId);
		if (entries.length === 0) return ""; // no ledger or empty — nothing to inject

		let client;
		try {
			client = getSharedSidecarClient();
		} catch (err) {
			console.warn(`[context-budget] Sidecar client unavailable: ${String(err)}`);
			client = undefined;
		}

		const varName = `_ctxstore_offloaded_${key}`;

		let manifestLines = `\n\n### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n`;
		manifestLines += `| Variable Pointer | Content Origin / Tracked Gist | State Status |\n`;
		manifestLines += `| :--- | :--- | :--- |\n`;

		// Cap the table: a 258-row manifest was 6-7k tokens of attention
		// scattering in every prompt (and grew 2 rows/call in agentic loops).
		// Show the most recent rows; absolute indexes are preserved so
		// `varName[index]` references stay valid.
		const shown = entries.slice(-CONFIG.MANIFEST_MAX_ROWS);
		const hidden = entries.length - shown.length;
		// H1: offloaded content (bash pipelines, code) may contain `|` or backticks,
		// which would corrupt the markdown table — escape them in every cell.
		const escapeCell = (s: string) => s.replace(/([|`])/g, "\\$1");
		shown.forEach((e, idx) => {
			const absoluteIndex = hidden + idx;
			if (e.kind === "summary") {
				// Janitor digest row — one compact pointer per batch of archived entries.
				const n = Array.isArray(e.sourceIds) ? e.sourceIds.length : 0;
				const gistSource = typeof e.text === "string" ? e.text : JSON.stringify(e);
				const gistSummary = escapeCell(gistSource.substring(0, 50).replace(/\n/g, " ")) + "...";
				manifestLines += `| \`${varName}[${absoluteIndex}]\` | 🧾 janitor digest of ${n} archived entries — ${gistSummary} | 🔒 Immutable Memory Node |\n`;
				return;
			}
			// Ledger content may be an object (serialized content blocks) — coerce to string first.
			const gistSource = typeof e.text === "string" ? e.text
				: typeof e.content === "string" ? e.content
				: JSON.stringify(e.content ?? e);
			const gistSummary = escapeCell(gistSource.substring(0, 50).replace(/\n/g, " ")) + "...";
			// e.role is not guaranteed on the ledger entry shape — guard before use.
			const roleLabel = typeof e.role === "string" ? e.role.toUpperCase() : "UNKNOWN";
			manifestLines += `| \`${varName}[${absoluteIndex}]\` | ${escapeCell(roleLabel)} turn trace — ${gistSummary} | 🔒 Immutable Memory Node |\n`;
		});
		if (hidden > 0) {
			manifestLines += `| … | **+${hidden} earlier entries omitted** — recover with \`budget.recall\` (text/id search) | 📦 deeper archive |\n`;
		}

		manifestLines += "\n\n### 🎯 EXECUTION ANCHOR & ANTI-LOOP DIRECTIVES\n";
		manifestLines += "1. **Attention Pin**: You are operating inside a compressed context layout. Long log outputs have been securely moved to the IPython pointers registered above.\n";
		manifestLines += "2. **No Hallucinations**: If past conversation or tool output is missing, call `budget.recall` (search by text or id). Only inspect the pointer variables when your TASK needs past state — never enumerate the store as routine work.\n";
		manifestLines += "3. **Loop Mitigation**: If you catch yourself repeating a command or code edit, STOP. `budget.recall` the earlier attempt and diff what changed — do NOT re-run commands to re-observe results that were archived.\n\n";

		if (client) {
			if (client.isAlive()) {
				await syncEntriesToKernel(client, varName, entries, ctx);
			} else if (!sidecarBootStarted) {
				// Lazy background boot so the NEXT call syncs — mirrors
				// kernel-context-store.ts ensure() params.
				sidecarBootStarted = true;
				console.info("[context-budget] Kernel sidecar not running — booting in background for offload sync...");
				const workdir = ctx?.sessionManager?.getCwd?.() || ctx?.cwd || process.cwd();
				const sessionFile = ctx?.sessionManager?.getSessionFile?.();
				const outdir = sessionFile ? `${sessionFile}.pyout.d` : `/tmp/pi_offload/${key}-blobs`;
				client.ensure({ workdir, outdir })
					.then(() => syncEntriesToKernel(client, varName, entries, ctx))
					.catch((err) => console.warn(`[context-budget] Background sidecar boot failed: ${String(err)}`));
			}
		}

		return manifestLines;
	} catch (error) {
		console.error(`[context-budget] Unexpected error refreshing RAG injection context: ${String(error)}`);
		return "";
	}
}

export default function contextBudget(pi) {
	pi.on("context", async (event, ctx) => {
		if (!manager) {
			manager = initializeBudgetManager({
				sessionId: ctx.sessionManager.getSessionId(),
											  modelId: ctx.model?.id ?? "",
											  contextWindow: ctx.model?.contextWindow,
											  outputReserveTokens: 6000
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
		const viewTokens = Math.ceil(sourcesMapped.reduce((acc, s) => acc + s.lengthHint, 0) / 4);
		const adjustedTokens = Math.max(
			providerTokens !== null && providerTokens >= 0 ? providerTokens : 0,
			viewTokens,
		);

		let dynamicDeficit = Math.max(0, adjustedTokens - manager.mitigationTargetLine);
		const newlyArchived = [];

		// ── Mitigation is DEFICIT-driven, not state-driven ─────────────────
		// The state machine provides hysteresis/logging only. Gating the
		// layers on state caused a fatal oscillation live: the trimmed call
		// succeeds → usage reports ~50% → state exits to NORMAL → next call
		// skips Layer 1 → the fat toolResults go out RAW (~32k in a 33k
		// window) → truncated response → CRITICAL → trim → NORMAL → …
		// Mitigation runs on a per-call clone, so trimming while NORMAL is
		// stable — the session is never mutated, nothing flaps.
		if (dynamicDeficit > 0) {
			console.info(`[budget-manager] Deficit identified: ${dynamicDeficit} tokens over target limit. Processing clearance...`);

			// Layer 1: truncate fat tool results to stubs (biggest lever in
			// tool-heavy sessions). When over target, stub EVERY eligible
			// victim — per-item freed-token accounting diverges from the
			// view-level estimate, and stopping early left multi-k-token
			// results in the prompt on "healthy" calls (the oscillation bug).
			// The ACTIVE working set (recent units within the protection
			// budget) is exempt: stubbing the current turn's own results
			// destroyed the model's observations mid-task and drove live
			// re-run loops (py 18→26+).
			const protectedIds = recentProtectedIds(
				workingMessages,
				cfg.compression.keepRecentMessages,
				Math.floor(CONFIG.RECENT_PROTECT_RATIO * manager.effectiveCapacity),
			);
			const toolItems = collectToolItems(workingMessages, protectedIds);
			if (toolItems.length > 0) {
				const tr = truncateToolResults(toolItems, {
			tokensToFree: Number.MAX_SAFE_INTEGER,
			modelId,
			minVictimTokens: cfg.toolTruncation.minVictimTokens,
			stubHeadChars: cfg.toolTruncation.stubHeadChars,
			stubTailChars: cfg.toolTruncation.stubTailChars,
		});
				if (tr.truncatedIds.length > 0) {
					const finalById = new Map();
					for (const r of tr.results) {
						if (r.truncated) finalById.set(r.id, r.finalContent);
					}
					applyToolTruncations(workingMessages, finalById);
					dynamicDeficit -= tr.tokensFreed;
					observability.recordFallbackActivation({
						sessionId,
						layerNumber: 1,
						layerName: "tool-truncate",
						reason: "over mitigation target line — stubbing eligible tool results",
						tokensSaved: tr.tokensFreed,
					});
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

			// ── Layer 4: kernel offload, in waves until the deficit clears ──
			if (dynamicDeficit > 0 || evaluation.recommendCompaction) {
				console.warn(`[budget-manager] Target line not achieved via secondary reductions. Launching Layer 4 core offload...`);

				for (let wave = 0; wave < CONFIG.MAX_OFFLOAD_WAVES; wave++) {
					if (dynamicDeficit <= 0 && !(evaluation.recommendCompaction && wave === 0)) break;

					const offload = offloadStaleTurns(
			workingMessages,
			sessionId,
			cfg.compression.keepRecentMessages,
			MANIFEST_CUSTOM_TYPE,
			cfg.compression.offloadBatchSize,
	);
					if (offload.archivedIds.size === 0) break; // nothing new to archive

					newlyArchived.push(...workingMessages.filter((m) => offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG)));
					workingMessages = workingMessages.filter((m) => !offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
					dynamicDeficit -= offload.tokensRemoved;
					observability.recordFallbackActivation({
						sessionId,
						layerNumber: 4,
						layerName: "kernel-offload",
						reason: `wave ${wave + 1} — deficit not cleared by L1/L2`,
						tokensSaved: offload.tokensRemoved,
					});

					console.info(`[context-budget] Layer 4 wave ${wave + 1}: archived ${offload.archivedIds.size} turns (~${offload.tokensRemoved} tokens), deficit now ${Math.max(0, dynamicDeficit)}`);
				}
			}
		}

		// ── Layer 4b (janitor) ─────────────────────────────────────────
		// Fire-and-forget LLM digest of newly archived ledger entries. Never awaited:
		// it runs in the background, appends one compact "summary" row per batch to
		// the JSONL ledger, and surfaces as a 🧾 pointer row on the NEXT manifest refresh.
		if (cfg.janitor?.enabled) {
			void maybeRunJanitor(sessionId, ctx, cfg).catch((err: unknown) =>
				console.warn(`[janitor] unhandled error: ${err instanceof Error ? err.message : String(err)}`)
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
			const manifestHeaderMarkdown = await refreshIPythonContextStore(sessionId, ctx);
			if (manifestHeaderMarkdown) {
				const manifestVirtualMessage = {
					role: "custom",
					customType: MANIFEST_CUSTOM_TYPE,
					timestamp: Date.now(),
					display: false,
					content: [{ type: "text", text: manifestHeaderMarkdown }]
				};
				// [System Prompt, Manifest, ...Dialogue]
				workingMessages = [workingMessages[0], manifestVirtualMessage, ...workingMessages.slice(1)];
			}
		}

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

	// ── Output-allowance re-clamp ─────────────────────────────────────────
	// pi clamps max_tokens as: contextWindow − estimateContextTokens(context)
	// − 4096, floored at 1 (pi-ai simple-options.js). The estimate anchors on
	// the LAST assistant's reported usage — generated against the FULL
	// pre-offload context. So on the first request AFTER a big offload, pi
	// believes the context is still ~full and sends max_tokens = 1 → the model
	// emits one token and stops with reason "length" ("Response was truncated
	// before completion"). The actual trimmed prompt has plenty of room.
	//
	// This hook re-clamps from the REAL request payload whenever pi's clamp
	// has collapsed below our floor — on ANY turn (not just right after an
	// offload). Self-healing: once a response succeeds, its usage re-anchors
	// pi's estimate and this becomes a no-op.
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event?.payload;
		if (!payload || !Array.isArray(payload.messages)) return;

		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId) return; // no session context — leave pi's clamp untouched

		const field = typeof payload.max_tokens === "number" ? "max_tokens"
			: typeof payload.max_completion_tokens === "number" ? "max_completion_tokens"
			: null;
		if (!field) return; // no output-token field in this request → nothing to clamp

		// Fire whenever pi's clamp lands below our floor, on ANY turn — not just
		// after an offload. This covers ordinary long-output turns that would
		// otherwise be truncated by pi's stale usage anchor.
		if (payload[field] >= CONFIG.OUTPUT_TOKEN_FLOOR) return; // above the floor — leave alone

		const window = ctx.model?.contextWindow ?? 0;
		if (window <= 0) return; // no known window → can't safely recompute

		// Estimate the prompt we are ACTUALLY sending (chars/4 over the payload).
		let chars = JSON.stringify(payload.messages).length;
		if (Array.isArray(payload.tools)) chars += JSON.stringify(payload.tools).length;
		if (typeof payload.system === "string") chars += payload.system.length;
		// Apply the inflation-correction factor so an over-estimated prompt
		// doesn't eat into real output headroom (see PROMPT_ESTIMATE_CORRECTION).
		const promptEstimate = Math.ceil((chars / 4) * CONFIG.PROMPT_ESTIMATE_CORRECTION);

		const available = window - promptEstimate - CONFIG.OUTPUT_SAFETY_TOKENS;
		if (available <= 0) return; // genuinely full — pi's clamp stands

		const fixed = Math.floor(Math.min(CONFIG.OUTPUT_TOKEN_CAP, available));
		if (fixed <= payload[field]) return; // no real gain → leave alone

		// Diagnostic: one short per-session note so the re-clamp is visible
		// during diagnosis without spamming every long-output turn.
		if (!reClampSeen.has(sessionId)) {
			reClampSeen.add(sessionId);
			console.log(
				`[context-budget] Re-clamped ${field} ${payload[field]} → ${fixed} ` +
				`(pi's clamp <${CONFIG.OUTPUT_TOKEN_FLOOR}; actual prompt ≈ ${promptEstimate} tokens; window ${window})`,
			);
		}
		return { ...payload, [field]: fixed };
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
			"Search by case-insensitive substring across ids, roles and content, or fetch an exact ledger id. " +
			"Use this whenever past conversation or tool output is missing from the visible history — " +
			"instead of redoing work or guessing.",
		promptSnippet:
			"budget.recall — fetch offloaded turns (search by text or id) when past context is missing from the prompt",
		promptGuidelines: [
			"When you need prior conversation or tool output that is no longer visible above (see the Living Manifest table), fetch it with budget.recall — do not re-derive or guess it.",
			"When a loop repeats, budget.recall the earlier attempt to diff what changed instead of retrying blind.",
		],
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Case-insensitive substring matched against entry ids, roles, and content" },
				id: { type: "string", description: "Exact ledger entry id (e.g. toolResult-1787465967929) — takes precedence over query" },
				limit: { type: "number", description: "Max entries to return, 1–10 (default 3; most recent matches first). Each entry body is capped at ~4k chars and the full response stays within a ~12k-char budget." },
			},
		} as const,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			recallCount++; // surfaced in the footer status line
			const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
			const entries = readLedgerEntries(sessionId);

			if (entries.length === 0) {
				return { content: [{ type: "text", text: "Offload ledger is empty — nothing has been archived for this session." }] };
			}

			const limit = Math.max(1, Math.min(10, Math.floor(params.limit ?? 3)));
			const PER_ENTRY_CAP = 4000;
			const TOTAL_CAP = 12000;

			let matches;
			if (params.id) {
				const exact = entries.filter((e) => e.id === params.id);
				matches = exact;
			} else if (params.query) {
				const q = String(params.query).toLowerCase();
				const all = entries.filter((e) =>
					`${e.id} ${e.role} ${JSON.stringify(e.content ?? "")}`.toLowerCase().includes(q),
				);
				matches = all.slice(-limit); // most recent matches, kept chronological
			} else {
				matches = entries.slice(-limit); // no filter → newest entries as a friendly default
			}

			if (matches.length === 0) {
				return {
					content: [{
						type: "text",
						text: `No offloaded entries matched ${params.id ? `id "${params.id}"` : `query "${params.query}"`}. ` +
							`The ledger holds ${entries.length} entries — try a different substring, or check the Living Manifest table for ids.`,
					}],
				};
			}

			// Compaction-aware recall (§recall-hot): these entries were just re-fetched and are
			// actively in use — hold their original turns out of offload victim selection until they age past HOT_TTL_MS (see layer-kernel-offload).
			markRecalled(sessionId, matches.map((m) => String(m.id)));

			// Never truncate an open <thinking> block — emitting a malformed reasoning tag can
			// break output-schema parsing for MoE/thinking models (e.g. 16k-token turns). This guard
			// keeps the recall payload well-formed by never slicing inside unclosed thinking blocks.
			const thinkUnbalanced = (body, limit) => {
				let depth = 0;
				for (const m of body.matchAll(/<thinking\b[^>]*>|<\/thinking>/gi)) {
					if (m.index >= limit) break; // stop at the cut boundary
					if (!m[0].startsWith("</")) depth++; else depth--;
				}
				return depth > 0; // inside an unclosed thinking block = unsafe to slice
			};

			const parts = [`Recalled ${matches.length} of ${entries.length} ledger entries${params.query ? ` (query: "${params.query}")` : ""}:`];
			let total = 0;
			const emittedIds: string[] = []; // entries whose content was actually re-injected → recall-copy registry (§recall-copy)
			for (const e of matches) {
				const body = typeof e.content === "string" ? e.content : JSON.stringify(e.content);
				// Per-entry cap applies only when the body actually exceeds it — never truncate
				// clean content just because we're still under the total budget.
				if (body.length > PER_ENTRY_CAP && total + PER_ENTRY_CAP <= TOTAL_CAP) {
					// Only slice when it won't split an open <thinking> block. Emitting a malformed
					// reasoning tag can break output-schema parsing for MoE/thinking models — so if the
					// per-entry cap would cut mid-thought, emit the full body instead of truncating.
					if (!thinkUnbalanced(body, PER_ENTRY_CAP)) {
						total += PER_ENTRY_CAP;
						parts.push(`\n### ${e.id} (${e.role})\n${body.slice(0, PER_ENTRY_CAP)} …[truncated — narrow the query, fetch by id, or query the kernel variable for the rest]`);
						emittedIds.push(e.id); // partial content is present in context either way
					} else {
						total += body.length;
						parts.push(`\n### ${e.id} (${e.role})\n${body}`);
						emittedIds.push(e.id);
					}
				} else if (total + body.length <= TOTAL_CAP) {
					total += body.length;
					parts.push(`\n### ${e.id} (${e.role})\n${body}`);
					emittedIds.push(e.id);
				} else {
					// Total budget spent — stop emitting further entries.
					break;
				}
			}
			// §recall-copy: mark only what was actually emitted above as having a live in-context copy
			markRecallCopy(sessionId, emittedIds);

			parts.push("\nℹ️ Entries containing `{$blob: path}` reference raw binary payloads (images) stored at those paths — read them with the python tool if needed.");
			return { content: [{ type: "text", text: parts.join("\n") }] };
		},
	});
}
