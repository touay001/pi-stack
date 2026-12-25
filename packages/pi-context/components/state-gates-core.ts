/**
 * State gates — pure evidence module (no pi imports, unit-testable).
 *
 * Phase A (mirror-only): a `progress start` / `progress complete` call is
 * blocked when any `depends_on` step of the target is not `done` in the
 * disk mirror (`<sessionFile>.progress.json`, read via readProgressMirror).
 *
 * No-op safety: no mirror (missing / corrupt / --no-session) or a target
 * step absent from the mirror means no evidence — allow. The mirror is a
 * read-only convenience, not the source of truth, so it must never gate a
 * tool call on uncertainty. Ledger-backed rules (Phase B) are deliberately
 * not here yet: they ship only after Phase A is verified live.
 */

export interface GateStep {
	id: number;
	status: "pending" | "in_progress" | "done";
	/** Ids of steps that must be `done` before this one can start/complete. */
	depends_on?: number[];
}

export interface GateMirror {
	steps: GateStep[];
}

export interface GateVerdict {
	block: boolean;
	/** Short, decision-relevant reason — only the fired reason costs context. */
	reason?: string;
}

export type GateRule = "deps";

export interface GatesConfig {
	enabled: boolean;
	rules: GateRule[];
}

export const DEFAULT_GATES: GatesConfig = {
	enabled: false, // opt-in — verify end-to-end before defaulting on (house style)
	rules: ["deps"],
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

/**
 * Decide whether a tool call should be blocked by the gates, given the
 * disk-mirror evidence. Pure: no I/O, no pi types — the component wrapper
 * reads the mirror and translates the verdict into `{ block, reason }`.
 */
export function evaluateGate(
	toolName: string,
	input: unknown,
	mirror: GateMirror | null | undefined,
	rules: readonly GateRule[],
): GateVerdict {
	if (!rules.includes("deps")) return ALLOW;
	if (toolName !== "progress") return ALLOW;
	if (!mirror || !Array.isArray(mirror.steps)) return ALLOW;
	if (!input || typeof input !== "object") return ALLOW;

	const { action, id } = input as { action?: unknown; id?: unknown };
	if (action !== "start" && action !== "complete") return ALLOW;
	if (typeof id !== "number" || !Number.isFinite(id)) return ALLOW;

	const step = mirror.steps.find((s) => s.id === id);
	if (!step) return ALLOW; // no evidence — progress reports "not found" itself

	const blockers = unfinishedDeps(mirror.steps, step);
	if (blockers.length === 0) return ALLOW;
	return {
		block: true,
		reason: `progress ${action} #${id} blocked: deps not done: ${fmtIds(blockers)}`,
	};
}
