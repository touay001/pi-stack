/**
 * Session-resume primitives (Phase 2 of the kernel-state-persistence design).
 *
 * Resume model (user spec 2026-08-25): a resumed session starts from a
 * MINIMAL WORKING PAYLOAD — system prompt + harness, the Living Manifest
 * (pointers into the disk ledger), and the last N protected turns — while
 * kernel hydration (Phase 3) rebuilds the Python namespace underneath.
 * The disk ledger stays the source of truth for content, so resume degrades
 * gracefully to PAYLOAD-ONLY mode when no kernel snapshot exists.
 *
 * This module is the pure decision layer (unit-testable, no fs, no pi):
 *   - planResumeWindow(): token-first sizing of the tail window in WHOLE
 *     units (never split at tool-call boundaries), with N as an upper bound
 *     and the token budget as the real driver.
 *   - shouldSnapshot(): the activity-based snapshot rate gate.
 */

import { estimateMessageTokens } from "./layer-kernel-offload.js";

export interface ResumeWindowPlan {
	/** Archivable units found in the conversation (same unit model as offloadStaleTurns). */
	totalUnits: number;
	/** Units kept in the resumed working window (a contiguous tail). */
	keptUnits: number;
	/** Estimated tokens of the kept units. */
	keptTokens: number;
	/** Estimated tokens of the overflow units that must be (re-)archived. */
	droppedTokens: number;
}

/**
 * Walk conversation units from the TAIL and keep whole units until either the
 * unit cap or the token budget is exhausted. A unit is a lead message plus
 * every toolResult immediately trailing it — the exact unit model of
 * offloadStaleTurns, so the plan never splits a tool call from its results
 * and `keptUnits` can be fed straight back as offloadStaleTurns' keepRecent.
 *
 * The most recent unit is kept whole even if it alone exceeds the budget:
 * the model must see the latest observation; the budget sizes the window, it
 * never amputates the live turn.
 *
 * pinFirstUnits: the FIRST N units (the task anchor, matching offloadStaleTurns'
 * own pin) count as kept regardless of the tail walk — otherwise the plan would
 * tally pinned units as droppable overflow while the offload path refuses to
 * archive them, and the resume sizing/logs would lie.
 */
export function planResumeWindow(
	messages: Array<{ role?: string; customType?: string }>,
	opts: { maxUnits: number; tokenBudget: number; skipCustomType?: string | null; pinFirstUnits?: number },
): ResumeWindowPlan {
	// Forward scan builds unit boundaries (identical rules to offloadStaleTurns).
	const units: Array<{ tokens: number }> = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		const role = m?.role;
		if (role === "system") continue; // never part of the resumable tail
		if (role === "toolResult") continue; // belongs to the previous unit
		if (role === "custom" && opts.skipCustomType && m.customType === opts.skipCustomType) continue; // our own manifest is ephemeral
		if (role !== "user" && role !== "assistant" && role !== "custom"
			&& role !== "bashExecution" && role !== "branchSummary" && role !== "compactionSummary") continue;

		let j = i;
		let tokens = 0;
		while (j < messages.length) {
			tokens += estimateMessageTokens(messages[j]);
			j++;
			if (j < messages.length && messages[j].role === "toolResult") continue;
			break;
		}
		units.push({ tokens });
		i = j - 1;
	}

	const pinCount = Math.max(0, Math.min(opts.pinFirstUnits ?? 0, units.length));
	let keptUnits = 0;
	let keptTokens = 0;
	let droppedTokens = 0;
	for (let u = units.length - 1; u >= 0; u--) {
		const unit = units[u];
		const pinned = u < pinCount;
		if (!pinned && keptUnits >= opts.maxUnits) { droppedTokens += unit.tokens; continue; }
		// First (newest) unit is unconditional; the budget gates everything older.
		// Pinned head units are likewise unconditional — see the doc note above.
		if (!pinned && keptUnits > 0 && keptTokens + unit.tokens > opts.tokenBudget) { droppedTokens += unit.tokens; continue; }
		keptUnits++;
		keptTokens += unit.tokens;
	}
	return { totalUnits: units.length, keptUnits, keptTokens, droppedTokens };
}

/** Activity-based snapshot rate gate: fire at most once per minGap window. */
export function shouldSnapshot(now: number, lastSnapshotAt: number | undefined, minGapMs: number): boolean {
	if (lastSnapshotAt === undefined) return true;
	return now - lastSnapshotAt >= minGapMs;
}
