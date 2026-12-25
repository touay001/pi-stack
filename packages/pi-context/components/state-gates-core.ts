/**
 * State gates — pure evidence module (no pi imports, unit-testable).
 *
 * Rules:
 * - "deps" (Phase A, mirror-only): a `progress start` / `progress complete`
 *   call is blocked when any `depends_on` step of the target is not `done`
 *   in the disk mirror (`<sessionFile>.progress.json`).
 * - "evidence" (Phase B, session-branch): a `progress complete` for an
 *   in-progress step is blocked when the session branch shows the step was
 *   started but no successful (non-error) tool_result followed it. The
 *   ledger cannot serve as this evidence — archived rows keep only
 *   `content`, dropping `toolName`/`isError` — so the wrapper derives this
 *   from `ctx.sessionManager.getBranch()` and passes it in normalized.
 * - "artifact" (Phase B, mirror): an `edit` / `write` to a path is blocked
 *   only when an in-progress step has declared artifacts and the path is
 *   not among any step's recorded artifacts. Steps that declare no files
 *   impose no constraint — the rule never gates ordinary work.
 *
 * No-op safety everywhere: no mirror, no evidence anchor, unknown step,
 * malformed input → allow. The mirror is a read-only convenience, not the
 * source of truth, so it must never gate a tool call on uncertainty.
 */

export interface GateStep {
	id: number;
	status: "pending" | "in_progress" | "done";
	/** Ids of steps that must be `done` before this one can start/complete. */
	depends_on?: number[];
	/** Declared output paths, recorded via `progress artifact`. */
	artifacts?: string[];
}

export interface GateMirror {
	steps: GateStep[];
}

export interface GateVerdict {
	block: boolean;
	/** Short, decision-relevant reason — only the fired reason costs context. */
	reason?: string;
}

export type GateRule = "deps" | "evidence" | "artifact";

/**
 * Normalized session-branch evidence for the "evidence" rule, computed by
 * the wrapper (which owns pi types). `startAnchorKnown` is false when no
 * successful `progress start` for the target step was found on the branch —
 * then there is no baseline to measure against, so the rule must allow.
 */
export interface GateEvidence {
	startAnchorKnown: boolean;
	/** A non-error tool_result occurred after the start anchor. */
	hasSuccessfulToolResultSinceStart: boolean;
}

export interface GatesConfig {
	enabled: boolean;
	rules: GateRule[];
}

export const DEFAULT_GATES: GatesConfig = {
	enabled: false, // opt-in — verify end-to-end before defaulting on (house style)
	rules: ["deps"], // Phase B rules are opt-in separately
};

const ALLOW: GateVerdict = { block: false };

function unfinishedDeps(steps: GateStep[], step: GateStep): number[] {
	return (step.depends_on ?? []).filter((dep) => {
		const d = steps.find((s) => s.id === dep);
		return d === undefined || d.status !== "done";
	});
}

function fmtIds(ids: number[]): string {
	return [...new Set(ids)].map((id) => `#${id}`).join(",");
}

/** deps rule: progress start/complete with unmet dependencies. */
function depsVerdict(
	action: "start" | "complete",
	step: GateStep,
	steps: GateStep[],
): GateVerdict {
	const blockers = unfinishedDeps(steps, step);
	if (blockers.length === 0) return ALLOW;
	return {
		block: true,
		reason: `progress ${action} #${step.id} blocked: deps not done: ${fmtIds(blockers)}`,
	};
}

/** evidence rule: completing an in-progress step with no successful tool_result since its start. */
function evidenceVerdict(step: GateStep, evidence: GateEvidence | undefined): GateVerdict {
	if (!evidence || !evidence.startAnchorKnown) return ALLOW; // no baseline → no evidence → allow
	if (evidence.hasSuccessfulToolResultSinceStart) return ALLOW;
	return {
		block: true,
		reason: `progress complete #${step.id} blocked: no successful tool result since start`,
	};
}

/** artifact rule: edit/write outside the declared artifacts of an active step. */
function artifactVerdict(toolName: "edit" | "write", input: unknown, mirror: GateMirror): GateVerdict {
	const active = mirror.steps.find((s) => s.status === "in_progress");
	if (!active || !(active.artifacts?.length ?? 0)) return ALLOW; // no declared file set → no constraint
	if (!input || typeof input !== "object") return ALLOW;
	const path = (input as { path?: unknown }).path;
	if (typeof path !== "string" || !path.trim()) return ALLOW;
	const recorded = new Set(mirror.steps.flatMap((s) => s.artifacts ?? []));
	if (recorded.has(path)) return ALLOW;
	return {
		block: true,
		reason: `${toolName} ${path} blocked: not a declared artifact of any step (active #${active.id})`,
	};
}

/**
 * Decide whether a tool call should be blocked by the gates, given mirror
 * evidence and (for the evidence rule) normalized session-branch evidence.
 * Pure: no I/O, no pi types — the component wrapper reads the mirror,
 * derives evidence, and translates the verdict into `{ block, reason }`.
 */
export function evaluateGate(
	toolName: string,
	input: unknown,
	mirror: GateMirror | null | undefined,
	rules: readonly GateRule[],
	evidence?: GateEvidence,
): GateVerdict {
	if (!mirror || !Array.isArray(mirror.steps)) return ALLOW;
	if (!input || typeof input !== "object") return ALLOW;

	if (toolName === "progress") {
		const { action, id } = input as { action?: unknown; id?: unknown };
		if (action !== "start" && action !== "complete") return ALLOW;
		if (typeof id !== "number" || !Number.isFinite(id)) return ALLOW;
		const step = mirror.steps.find((s) => s.id === id);
		if (!step) return ALLOW; // no evidence — progress reports "not found" itself
		if (rules.includes("deps")) {
			const v = depsVerdict(action, step, mirror.steps);
			if (v.block) return v;
		}
		if (action === "complete" && rules.includes("evidence") && step.status === "in_progress") {
			const v = evidenceVerdict(step, evidence);
			if (v.block) return v;
		}
		return ALLOW;
	}

	if ((toolName === "edit" || toolName === "write") && rules.includes("artifact")) {
		return artifactVerdict(toolName, input, mirror);
	}
	return ALLOW;
}
