import { describe, expect, it } from "vitest";
import {
	applyToolLoopGuard,
	canonicalizeArgs,
	findTrailingToolLoop,
	fingerprintText,
	toolLoopAnnotation,
	TOOL_LOOP_DEFAULTS,
	type GuardMessage,
} from "../tool-loop-guard.js";

// Pins the constant-tool-result loop breaker. Live incidents this guards
// against (session data 2026-09/10): map_project_structure ×107 and
// knowledge_search ×57 — identical args, byte-identical output, nothing in
// the prompt contradicted repeating, until a fresh user message arrived.
// progress ×233 was the same shape and self-escalates at the source.

/** Shapes mirror pi's session jsonl exactly (verified against real sessions). */
function call(id: string, name: string, args: Record<string, unknown>): GuardMessage {
	return { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] };
}
function result(id: string, name: string, text: string): GuardMessage {
	return { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }] };
}

const KS_ARGS = { query: "M3 milestone status phase 3", kb_id: "Genea Project", limit: 5 };
const KS_OUT = "27 results (showing 1-5): …";

/** N identical knowledge_search call+result pairs. */
function loop(n: number, args = KS_ARGS, out = KS_OUT): GuardMessage[] {
	const msgs: GuardMessage[] = [];
	for (let i = 0; i < n; i++) {
		msgs.push(call(`c${i}`, "knowledge_search", args));
		msgs.push(result(`c${i}`, "knowledge_search", out));
	}
	return msgs;
}

describe("canonicalizeArgs (streak-key stability)", () => {
	it("is invariant to argument key order, at any depth", () => {
		expect(canonicalizeArgs({ a: 1, b: { x: 1, y: [2, 3] } })).toBe(
			canonicalizeArgs({ b: { y: [2, 3], x: 1 }, a: 1 }),
		);
	});
	it("distinguishes values that matter", () => {
		expect(canonicalizeArgs({ limit: 5 })).not.toBe(canonicalizeArgs({ limit: 10 }));
		expect(canonicalizeArgs(["a", "b"])).not.toBe(canonicalizeArgs(["b", "a"])); // array order is semantic
	});
});

describe("fingerprintText", () => {
	it("equal texts collide, different texts do not", () => {
		expect(fingerprintText(KS_OUT)).toBe(fingerprintText(`${KS_OUT}`));
		expect(fingerprintText(KS_OUT)).not.toBe(fingerprintText(`${KS_OUT} `));
	});
});

describe("findTrailingToolLoop", () => {
	it("detects the observed shape: a trailing run of identical call+result pairs", () => {
		const msgs = loop(4);
		const f = findTrailingToolLoop(msgs)!;
		expect(f).not.toBeNull();
		expect(f.streak).toBe(4);
		expect(f.toolName).toBe("knowledge_search");
		expect(f.lastIndex).toBe(msgs.length - 1); // newest result is the annotation target
	});

	it("a different call at the tail ends the run (trailing means newest-first)", () => {
		const msgs = [...loop(3), call("cx", "knowledge_search", { ...KS_ARGS, limit: 10 }), result("cx", "knowledge_search", KS_OUT)];
		expect(findTrailingToolLoop(msgs)).toBeNull(); // trailing run = 1
	});

	it("a trailing user message means the loop is over", () => {
		const msgs = [...loop(3), { role: "user", content: "what is the meaning of cadence?" }];
		expect(findTrailingToolLoop(msgs)).toBeNull();
	});

	it("a user message BETWEEN repeats resets the count — fresh input is the observed breaker", () => {
		const msgs = [...loop(2), { role: "user", content: "keep going" }, ...loop(1)];
		expect(findTrailingToolLoop(msgs)).toBeNull(); // trailing run = 1, not 3
	});

	it("identical args with a CHANGED result is not a loop (new information arrived)", () => {
		const msgs = [...loop(2), call("c9", "knowledge_search", KS_ARGS), result("c9", "knowledge_search", "3 results (fresh index)")];
		expect(findTrailingToolLoop(msgs)).toBeNull();
	});

	it("injected custom rows (manifest etc.) are transparent to the run", () => {
		const msgs = [...loop(2), { role: "user", customType: "pi-stack.manifest", content: "table…" }, ...loop(1)];
		const f = findTrailingToolLoop(msgs)!;
		expect(f.streak).toBe(3);
	});

	it("falls back to toolName+content when assistant toolCall blocks are absent", () => {
		const msgs = loop(3).filter((m) => m.role !== "assistant");
		const f = findTrailingToolLoop(msgs)!;
		expect(f.streak).toBe(3);
		expect(f.toolName).toBe("knowledge_search");
	});
});

describe("applyToolLoopGuard", () => {
	it("annotates ONLY the newest result, only at minStreak or beyond", () => {
		const below = loop(2);
		expect(applyToolLoopGuard(below)).toBeNull();
		expect(below[below.length - 1].content).toEqual([{ type: "text", text: KS_OUT }]); // untouched

		const at = loop(3);
		const f = applyToolLoopGuard(at)!;
		expect(f.streak).toBe(3);
		const last = at[at.length - 1].content as string;
		expect(last).toContain(KS_OUT); // original content preserved
		expect(last).toContain("[loop-guard]");
		expect(last).toContain("knowledge_search");
		// Earlier results stay raw — the run's history is evidence, not the target.
		expect(at[at.length - 3].content).toEqual([{ type: "text", text: KS_OUT }]);
	});

	it("escalation text VARIES with the streak (constant nag = constant-result fuel)", () => {
		const l3 = toolLoopAnnotation(3, "t");
		const l5 = toolLoopAnnotation(5, "t");
		const l9 = toolLoopAnnotation(9, "t");
		expect(new Set([l3, l5, l9]).size).toBe(3);
		expect(l3).not.toContain("STOP"); // level 1 is advisory
		expect(l9).toContain("Do NOT call");
		expect(toolLoopAnnotation(3, "t")).toBe(l3); // deterministic per level
	});

	it("skips tools that already self-escalate (progress)", () => {
		const msgs: GuardMessage[] = [];
		for (let i = 0; i < 4; i++) {
			msgs.push(call(`p${i}`, "progress", { action: "reset" }));
			msgs.push(result(`p${i}`, "progress", "nothing to clear"));
		}
		expect(applyToolLoopGuard(msgs)).toBeNull();
	});

	it("string-content results are annotated to strings", () => {
		const msgs = loop(3).map((m) =>
			m.role === "toolResult" ? { ...m, content: KS_OUT } : m,
		);
		expect(applyToolLoopGuard(msgs)).not.toBeNull();
		expect(typeof msgs[msgs.length - 1].content).toBe("string");
	});

	it("threshold matches the documented default (3)", () => {
		expect(TOOL_LOOP_DEFAULTS.minStreak).toBe(3);
	});
});
