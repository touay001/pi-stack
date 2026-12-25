/**
 * State gates — evidence-based `tool_call` blocks over durable task state.
 *
 * Phase A (mirror-only): when `gates.enabled`, blocks `progress start` /
 * `progress complete` whose `depends_on` steps are not yet `done` in the
 * disk mirror (`<sessionFile>.progress.json`).
 * Phase B (opt-in per rule): "evidence" blocks completing an in-progress
 * step with no successful tool_result since its start, derived from the
 * session branch; "artifact" restricts edit/write to declared artifacts
 * while a step is in progress.
 *
 * The pure decisions live in state-gates-core.ts; this wrapper only loads
 * config, reads the mirror (via progress-buffer's single-owner path
 * helpers), derives normalized evidence, and translates the verdict into
 * `{ block, reason }`.
 *
 * Fail-open by design: no session file (--no-session), missing/corrupt
 * mirror, missing session branch, or any read error → allow. Never throws
 * into the tool-call path. Off by default (`gates.enabled: false`) until
 * verified live.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./context-budget/config.js";
import { readProgressMirror } from "./progress-buffer.js";
import {
	DEFAULT_GATES,
	evaluateGate,
	type GateEvidence,
	type GatesConfig,
	type GateRule,
} from "./state-gates-core.js";

let cached: GatesConfig | null = null;

/** Lazily load + cache the gates section; any failure falls back to defaults (disabled). */
function gatesConfig(): GatesConfig {
	if (cached) return cached;
	try {
		const g = loadConfig().gates;
		const valid: GateRule[] = ["deps", "evidence", "artifact"];
		const rules = Array.isArray(g?.rules)
			? g.rules.filter((r): r is GateRule => valid.includes(r as GateRule))
			: [];
		cached = {
			enabled: g?.enabled === true,
			rules: rules.length > 0 ? rules : [...DEFAULT_GATES.rules],
		};
	} catch {
		cached = { ...DEFAULT_GATES, rules: [...DEFAULT_GATES.rules] };
	}
	return cached;
}

/**
 * Derive "evidence" rule evidence from the session branch: the start
 * anchor is the latest successful `progress start` tool_result whose
 * details snapshot shows the target step in_progress. Any non-error
 * tool_result after the anchor counts as work done. No anchor → unknown
 * (allow). Structural access only — entry/message shapes are untrusted
 * here, so every field is checked before use.
 */
function evidenceForComplete(ctx: ExtensionContext, id: number): GateEvidence {
	const unknown: GateEvidence = { startAnchorKnown: false, hasSuccessfulToolResultSinceStart: false };
	let anchor = -1;
	try {
		const entries = ctx.sessionManager.getBranch();
		for (let i = 0; i < entries.length; i++) {
			const e = entries[i] as { type?: unknown; message?: Record<string, unknown> };
			const m = e.type === "message" ? e.message : undefined;
			if (!m || m.role !== "toolResult" || m.toolName !== "progress" || m.isError === true) continue;
			const d = m.details as { action?: unknown; steps?: Array<{ id?: unknown; status?: unknown }> } | undefined;
			if (d?.action !== "start") continue;
			if (d.steps?.some((s) => s.id === id && s.status === "in_progress")) anchor = i;
		}
		if (anchor < 0) return unknown;
		for (let i = anchor + 1; i < entries.length; i++) {
			const e = entries[i] as { type?: unknown; message?: Record<string, unknown> };
			const m = e.type === "message" ? e.message : undefined;
			if (m && m.role === "toolResult" && m.isError !== true) {
				return { startAnchorKnown: true, hasSuccessfulToolResultSinceStart: true };
			}
		}
		return { startAnchorKnown: true, hasSuccessfulToolResultSinceStart: false };
	} catch {
		return unknown;
	}
}

export function stateGates(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		try {
			const config = gatesConfig();
			if (!config.enabled) return;
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) return; // --no-session: no mirror evidence
			const mirror = await readProgressMirror(sessionFile);
			if (!mirror) return; // missing/corrupt mirror → no evidence → allow
			let evidence: GateEvidence | undefined;
			if (
				config.rules.includes("evidence") &&
				event.toolName === "progress" &&
				(event.input as { action?: unknown } | null)?.action === "complete" &&
				typeof (event.input as { id?: unknown } | null)?.id === "number"
			) {
				evidence = evidenceForComplete(ctx, (event.input as { id: number }).id);
			}
			const verdict = evaluateGate(event.toolName, event.input, mirror, config.rules, evidence);
			if (verdict.block) return { block: true, reason: verdict.reason };
		} catch {
			// Gates must never break a tool call on their own failure.
			return;
		}
	});
}
