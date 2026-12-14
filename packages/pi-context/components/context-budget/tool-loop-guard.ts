/**
 * Tool-loop guard — the constant-tool-result loop breaker.
 *
 * Observed live in session data (2026-09/10): a tool called with unchanged
 * arguments returns a byte-identical result — zero information delta — and the
 * model pattern-completes the same call again. map_project_structure ×107 and
 * knowledge_search ×57 ran until a fresh user message arrived; progress reset
 * ×233 was the same shape and is now fixed at the source (progress-buffer.ts
 * escalates no-op text itself). Only progress self-escalates; every other tool
 * could loop forever. This module generalizes the escalation.
 *
 * Detection is STATELESS in the per-call prompt view: a trailing run of
 * toolResults from the same tool with identical canonical arguments and
 * identical content (assistant toolCall blocks and injected custom rows are
 * transparent; any other message — a user message above all — ends the run).
 * At ≥ minStreak the newest result of the run gets escalating text appended.
 * Annotation happens on pi's per-call clone only (event.messages is a fresh
 * structuredClone every LLM call), so session storage stays raw: the
 * annotation re-arms every call, the streak count grows, and the escalated
 * text VARIES with it — a constant nag would itself be constant-result fuel.
 *
 * Known limits (v1): single-tool runs only — an interleaved A,B,A,B loop
 * breaks the run on the first differing key; multi-tool loops are unobserved.
 */

/** Structural slice of pi's message shape — keep loose, index.ts's PiMessage is compatible. */
export interface GuardMessage {
	role?: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	customType?: string;
}

export const TOOL_LOOP_DEFAULTS = Object.freeze({
	/** Identical trailing calls before annotation fires. 3 = the model has already received the same answer twice and is looking at a third. */
	minStreak: 3,
});

/** Tools that already self-escalate on repetition (progress-buffer.ts) — a second annotation is noise, not signal. */
const SELF_ESCALATING_TOOLS = new Set(["progress"]);

export interface ToolLoopFinding {
	/** Length of the trailing identical run (call+result pairs). */
	streak: number;
	/** Index into the input array of the run's NEWEST toolResult — the annotation target. */
	lastIndex: number;
	toolName: string;
}

/**
 * Stable argument serialization for streak keys: object keys sorted
 * recursively, so argument key ORDER (which models and providers freely
 * shuffle) never defeats detection. JSON-shaped values round-trip exactly.
 */
export function canonicalizeArgs(value: unknown): string {
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "number":
		case "boolean":
			return String(value);
		case "object":
			if (value === null) return "null";
			if (Array.isArray(value)) return `[${value.map(canonicalizeArgs).join(",")}]`;
			{
				const rec = value as Record<string, unknown>;
				return `{${Object.keys(rec)
					.sort()
					.map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(rec[k])}`)
					.join(",")}}`;
			}
		default:
			return String(value); // undefined/function/symbol/bigint — stable enough for a streak key
	}
}

/**
 * Content fingerprint: two independent 32-bit lanes (djb2 forward, sdbm over
 * the reversed string) rendered as 16 hex chars. Mirrors
 * fingerprintRecallText in layer-kernel-offload.ts — kept local so this
 * module stays dependency-free and unit-testable in isolation.
 */
export function fingerprintText(text: string): string {
	let djb2 = 5381;
	for (let i = 0; i < text.length; i++) djb2 = ((djb2 * 33) ^ text.charCodeAt(i)) >>> 0;
	let sdbm = 5381;
	for (let i = text.length - 1; i >= 0; i--) {
		const c = text.charCodeAt(i);
		sdbm = (c + (sdbm << 6) + (sdbm << 16) - sdbm) >>> 0;
	}
	return djb2.toString(16).padStart(8, "0") + sdbm.toString(16).padStart(8, "0");
}

function resultText(m: GuardMessage): string {
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) {
		return (m.content as Array<{ type?: string; text?: string }>)
			.filter((c) => c && c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
	}
	return "";
}

/**
 * Find the trailing run of identical (tool, canonical args, byte-identical
 * result) calls. Returns the finding for ANY run ≥ 2 — callers apply the
 * minStreak gate — or null when the view ends on anything else.
 */
export function findTrailingToolLoop(messages: readonly GuardMessage[]): ToolLoopFinding | null {
	// toolCallId → `${name}|${canonicalArgs}` from assistant toolCall blocks.
	const calls = new Map<string, string>();
	for (const m of messages) {
		if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content as Array<{ type?: string; id?: unknown; name?: unknown; arguments?: unknown }>) {
			if (b && b.type === "toolCall" && typeof b.id === "string") {
				calls.set(b.id, `${String(b.name ?? "?")}|${canonicalizeArgs(b.arguments)}`);
			}
		}
	}

	let streak = 0;
	let lastIndex = -1;
	let toolName = "";
	let key = "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m) break;
		if (m.role === "toolResult") {
			const callKey = calls.get(String(m.toolCallId ?? "")) ?? `nocall:${String(m.toolName ?? "?")}`;
			const k = `${callKey}|${fingerprintText(resultText(m))}`;
			if (streak === 0) {
				key = k;
				streak = 1;
				lastIndex = i;
				toolName = String(m.toolName ?? callKey.split("|")[0]);
			} else if (k === key) {
				streak++;
			} else {
				break; // a different call/result at the tail — the run is over
			}
		} else if (m.role === "assistant" || m.customType) {
			continue; // the calls themselves + injected bookkeeping rows are transparent to the run
		} else {
			break; // user message (or anything else) — the loop is over
		}
	}
	return streak >= 2 ? { streak, lastIndex, toolName } : null;
}

/** Escalation text for a detected run — MUST vary with the streak: constant text is constant-result fuel (the progress-buffer lesson). */
export function toolLoopAnnotation(streak: number, toolName: string): string {
	const t = toolName || "this tool";
	if (streak >= 8) {
		return `\n\n[loop-guard] ⛔ ${streak} identical consecutive ${t} calls, byte-identical output every time — this is an infinite loop. Do NOT call ${t} again with these arguments. Summarize what the repeated output already tells you, pick the next concrete step yourself, and if genuinely blocked, stop and ask the user.`;
	}
	if (streak >= 5) {
		return `\n\n[loop-guard] ⚠⚠ ${streak} identical consecutive ${t} calls, same output each time. Repeating the exact call cannot produce new information. State what you are trying to learn from it, then use different arguments or a different tool — or move on with what you already have.`;
	}
	return `\n\n[loop-guard] ⚠ Call #${streak} of ${t} with unchanged arguments, and the output has not changed. If you need different information, change the arguments or the tool; if not, proceed with the result you already have.`;
}

/**
 * Detect + annotate in place. Mutates ONLY the per-call clone pi hands the
 * extension (event.messages is a structuredClone per LLM call and never
 * persisted), exactly like L1 stubs. Returns the finding when an annotation
 * was written, else null.
 */
export function applyToolLoopGuard(messages: GuardMessage[]): ToolLoopFinding | null {
	const f = findTrailingToolLoop(messages);
	if (!f || f.streak < TOOL_LOOP_DEFAULTS.minStreak) return null;
	if (SELF_ESCALATING_TOOLS.has(f.toolName)) return null; // already self-escalating
	const target = messages[f.lastIndex];
	target.content = resultText(target) + toolLoopAnnotation(f.streak, f.toolName);
	return f;
}
