import { initializeBudgetManager } from "./budget-manager";
import { SourceCategory } from "./layer-compression";
import { pruneMemories, withLedgerData } from "./layer-memory-prune";
import { truncateToolResults } from "./layer-tool-truncate";
import { offloadStaleTurns, getOffloadedIds, stableMsgId, UNTRACKED_MSG } from "./layer-kernel-offload";
import { getSharedSidecarClient } from "../kernel/sidecar-client";

import { promises as fsp } from "node:fs";
import * as path from "path";

export const CONFIG = {
	CRITICAL_UTILIZATION: 0.82,
	WARNING_UTILIZATION: 0.70,
	RECOVERY_UTILIZATION: 0.45,
	KEEP_RECENT_ON_OFFLOAD: 6,
	// Layer 4 runs in waves until the deficit clears; cap prevents runaway loops
	MAX_OFFLOAD_WAVES: 8,
	// Output re-clamp (see before_provider_request hook below)
	OUTPUT_TOKEN_FLOOR: 2048,
	OUTPUT_TOKEN_CAP: 8192,
	OUTPUT_SAFETY_TOKENS: 2048,
};

/** Manifest messages use a dedicated type — progress-buffer.ts defensively strips
 *  every `pi-stack.progress_buffer` message, so sharing that type would delete
 *  the Living Manifest before it ever reaches the model. */
const MANIFEST_CUSTOM_TYPE = "pi-stack.context_budget_manifest";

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
			return SourceCategory.USER_INPUT;
		case "tool":
			return SourceCategory.TOOL_OUTPUT;
		case "assistant":
			return SourceCategory.ASSISTANT_RESPONSE;
		default:
			return SourceCategory.GENERAL_TEXT;
	}
}

function collectToolItems(messages) {
	// pi's tool results use role "toolResult" (NOT "tool") — see pi's
	// convertToLlm/messages.js. Matching "tool" matched nothing, which is
	// why Layer 1 never freed a single token.
	//
	// NOTE: ids MUST carry the TRUE message index — applyToolTruncations()
	// resolves them against `messages` directly. The previous filter().map()
	// form produced indexes into the *filtered* list, so stubs were written
	// onto arbitrary wrong messages (e.g. assistants losing their toolCall blocks).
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
			protected: false,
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
		const dir = "/tmp/pi_offload";
		const file = path.join(dir, `${sessionId}.jsonl`);

		const fileExists = await fsp.access(file).then(() => true).catch(() => false);
		if (!fileExists) return "";

		let raw;
		try {
			raw = (await fsp.readFile(file, "utf-8")).trim();
		} catch (err) {
			console.error(`[context-budget] Failed to read offload file ${file}: ${String(err)}`);
			return "";
		}
		if (!raw) return "";

		let entries;
		try {
			entries = raw.split("\n")
				.filter(Boolean)
				.map((line) => { try { return JSON.parse(line); } catch { return null; } })
				.filter(Boolean);
		} catch (err) {
			console.error(`[context-budget] Malformed JSONL in offload file: ${String(err)}`);
			return "";
		}
		if (entries.length === 0) return "";

		let client;
		try {
			client = getSharedSidecarClient();
		} catch (err) {
			console.warn(`[context-budget] Sidecar client unavailable: ${String(err)}`);
			client = undefined;
		}

		const varName = `_ctxstore_offloaded_${sessionId}`;

		let manifestLines = `\n\n### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n`;
		manifestLines += `| Variable Pointer | Content Origin / Tracked Gist | State Status |\n`;
		manifestLines += `| :--- | :--- | :--- |\n`;

		entries.forEach((e, index) => {
			// Ledger content may be an object (serialized content blocks) — coerce to string first.
			const gistSource = typeof e.text === "string" ? e.text
				: typeof e.content === "string" ? e.content
				: JSON.stringify(e.content ?? e);
			const gistSummary = gistSource.substring(0, 50).replace(/\n/g, " ") + "...";
			manifestLines += `| \`${varName}[${index}]\` | ${e.role?.toUpperCase() || "UNKNOWN"} turn trace — ${gistSummary} | 🔒 Immutable Memory Node |\n`;
		});

		manifestLines += "\n\n### 🎯 EXECUTION ANCHOR & ANTI-LOOP DIRECTIVES\n";
		manifestLines += "1. **Attention Pin**: You are operating inside a compressed context layout. Long log outputs have been securely moved to the IPython pointers registered above.\n";
		manifestLines += "2. **No Hallucinations**: Do not repeat code analysis steps blindly. To inspect historical states, execute short python tracking lines against the variables.\n";
		manifestLines += "3. **Loop Mitigation Instruction**: If you detect yourself entering a repeating terminal command or code repair loop, STOP immediately. Query your offloaded pointer frames to pinpoint execution differences and break the loop cycle.\n\n";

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
				const outdir = sessionFile ? `${sessionFile}.pyout.d` : path.join(dir, sessionId);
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

		// Prompt-view tokens driving the deficit. Provider-anchored usage already
		// reflects the trimmed view (pi anchors to the last assistant's reported
		// usage); the estimator path runs over the already-filtered message list.
		const providerTokens = usage?.tokens ?? null;
		const adjustedTokens = providerTokens !== null && providerTokens >= 0
			? providerTokens
			: evaluation.estimation.totalEstimatedTokens;

		let dynamicDeficit = Math.max(0, adjustedTokens - Math.floor(CONFIG.RECOVERY_UTILIZATION * manager.effectiveCapacity));
		const newlyArchived = [];

		if (evaluation.mitigation === "none") {
			// NORMAL: no trimming to do — fall through to manifest injection.
			dynamicDeficit = 0;
		} else {
			if (dynamicDeficit > 0) {
				console.info(`[budget-manager] Deficit identified: ${dynamicDeficit} tokens over target limit. Processing clearance...`);
			}

			if (evaluation.mitigation === "layers1to3" && dynamicDeficit > 0) {
				const toolItems = collectToolItems(workingMessages);
				if (toolItems.length > 0) {
					const tr = truncateToolResults(toolItems, { tokensToFree: dynamicDeficit, modelId });
					if (tr.truncatedIds.length > 0) {
						const finalById = new Map();
						for (const r of tr.results) {
							if (r.truncated) finalById.set(r.id, r.finalContent);
						}
						applyToolTruncations(workingMessages, finalById);
						dynamicDeficit -= tr.tokensFreed;
					}
				}

				if (dynamicDeficit > 0) {
					const memItems = collectMemoryItems(workingMessages);
					if (memItems.length > 0) {
						const pr = pruneMemories(withLedgerData(memItems), { tokensToFree: dynamicDeficit, modelId });
						if (pr.pruned.length > 0) {
							workingMessages = applyMemoryPruning(workingMessages, new Set(pr.pruned.map((p) => p.id)));
							dynamicDeficit -= pr.tokensFreed;
						}
					}
				}
			}

			// ── Layer 4: kernel offload, in waves until the deficit clears ──
			if (dynamicDeficit > 0 || evaluation.recommendCompaction) {
				console.warn(`[budget-manager] Target line not achieved via secondary reductions. Launching Layer 4 core offload...`);

				for (let wave = 0; wave < CONFIG.MAX_OFFLOAD_WAVES; wave++) {
					if (dynamicDeficit <= 0 && !(evaluation.recommendCompaction && wave === 0)) break;

					const offload = offloadStaleTurns(workingMessages, sessionId, CONFIG.KEEP_RECENT_ON_OFFLOAD, MANIFEST_CUSTOM_TYPE);
					if (offload.archivedIds.size === 0) break; // nothing new to archive

					newlyArchived.push(...workingMessages.filter((m) => offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG)));
					workingMessages = workingMessages.filter((m) => !offload.archivedIds.has(stableMsgId(m) ?? UNTRACKED_MSG));
					dynamicDeficit -= offload.tokensRemoved;

					console.info(`[context-budget] Layer 4 wave ${wave + 1}: archived ${offload.archivedIds.size} turns (~${offload.tokensRemoved} tokens), deficit now ${Math.max(0, dynamicDeficit)}`);
				}
			}
		}

		// ── Living Manifest ────────────────────────────────────────────────
		// Re-inject RAG pointers whenever the ledger is non-empty — not only
		// during mitigation. Turns filtered from the prompt view without their
		// pointer table would be silent data loss.
		const ledgerNow = newlyArchived.length > 0 ? getOffloadedIds(sessionId) : archivedSoFar;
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
	// has collapsed below the floor AND our offload ledger is non-empty.
	// Self-healing: once a response succeeds, its usage re-anchors pi's
	// estimate and this becomes a no-op.
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event?.payload;
		if (!payload || !Array.isArray(payload.messages)) return;

		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId || getOffloadedIds(sessionId).size === 0) return; // no trim → pi's clamp is right

		const field = typeof payload.max_tokens === "number" ? "max_tokens"
			: typeof payload.max_completion_tokens === "number" ? "max_completion_tokens"
			: null;
		if (!field || payload[field] >= CONFIG.OUTPUT_TOKEN_FLOOR) return;

		const window = ctx.model?.contextWindow ?? 0;
		if (window <= 0) return;

		// Estimate the prompt we are ACTUALLY sending (chars/4 over the payload).
		let chars = JSON.stringify(payload.messages).length;
		if (Array.isArray(payload.tools)) chars += JSON.stringify(payload.tools).length;
		if (typeof payload.system === "string") chars += payload.system.length;
		const promptEstimate = Math.ceil(chars / 4);

		const available = window - promptEstimate - CONFIG.OUTPUT_SAFETY_TOKENS;
		if (available <= 0) return; // genuinely full — pi's clamp stands

		const fixed = Math.floor(Math.min(CONFIG.OUTPUT_TOKEN_CAP, available));
		if (fixed <= payload[field]) return;

		console.warn(
			`[context-budget] Re-clamping ${field} ${payload[field]} → ${fixed} ` +
			`(pi's clamp used the stale pre-offload estimate; actual prompt ≈ ${promptEstimate} tokens)`,
		);
		return { ...payload, [field]: fixed };
	});
}
