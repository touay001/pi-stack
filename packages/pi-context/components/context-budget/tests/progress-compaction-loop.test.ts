import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { progressBuffer, buildDeterministicSummary, renderCompact } from "../../progress-buffer.js";

// Post-compaction progress.reset loop (2026-09-08): after a compaction whose
// summary baked the OLD plan's steps into immutable summary text, the model
// kept calling `progress reset` against an already-empty buffer — the constant
// "Cleared 0 steps." result carried zero information and nothing in the prompt
// contradicted the ghost plan (the live [TASK STATE] injection vanishes when
// the buffer is empty). These tests pin the three hardening pieces:
//   A. reset-on-empty returns informative, escalating text (never the constant),
//   B. an empty buffer with compacted history injects a live 0-steps contradiction,
//   C. carried-forward prior summaries are marked historical/superseded.

/** The ghost plan exactly as it rides inside a stale compaction summary. */
const GHOST_SUMMARY =
	"## Task state\n[TASK STATE] 12 steps: 3 done, 1 active, 8 pending\n" +
	"## Open steps\n#4 [in_progress] migrate fish-plugin sudo-prompt";

interface Captured {
	handlers: Map<string, (event: any, ctx?: any) => any>;
	tools: Array<Record<string, any>>;
}

/** Boot the extension against a capture-only fake pi — no pi runtime needed. */
function bootExtension(): Captured {
	const handlers = new Map<string, (event: any, ctx?: any) => any>();
	const tools: Array<Record<string, any>> = [];
	const pi = {
		on: (evt: string, fn: (event: any, ctx?: any) => any) => handlers.set(evt, fn),
		registerTool: (t: Record<string, any>) => tools.push(t),
		registerCommand: () => {},
	};
	progressBuffer(pi as any);
	return { handlers, tools };
}

/** Minimal ctx for tool execute(): mirror writes land in a throwaway tmpdir. */
function fakeCtx() {
	const dir = mkdtempSync(join(tmpdir(), "progress-buffer-test-"));
	return {
		mode: "headless", // updateStatus() is TUI-only — no ui surface needed
		sessionManager: {
			getSessionId: () => "test-session",
			getSessionFile: () => join(dir, "session.jsonl"),
			getCwd: () => dir,
		},
	};
}

describe("renderCompact (unchanged contract)", () => {
	it("returns undefined for an empty buffer — no [TASK STATE] by default", () => {
		expect(renderCompact([])).toBeUndefined();
	});
});

describe("buildDeterministicSummary — prior-summary supersession (C)", () => {
	it("empty live buffer: states that authoritatively and marks the carried ghost plan as stale history", () => {
		const summary = buildDeterministicSummary([], {
			tokensBefore: 10_000,
			messagesToSummarize: [],
			previousSummary: GHOST_SUMMARY,
		});
		expect(summary).toContain("No steps tracked");
		expect(summary).toContain("superseded");
		// The ghost text is still carried (fidelity), but only behind the marker.
		const markerAt = summary.indexOf("historical record");
		const ghostAt = summary.indexOf("migrate fish-plugin");
		expect(markerAt).toBeGreaterThan(-1);
		expect(ghostAt).toBeGreaterThan(markerAt);
	});

	it("live steps render above the marked-historical prior summary", () => {
		const steps = [{
			id: 1,
			title: "land the fix",
			status: "in_progress",
			depends_on: [],
			created_at: "2026-09-08T00:00:00.000Z",
		}];
		const summary = buildDeterministicSummary(steps, {
			tokensBefore: 10_000,
			messagesToSummarize: [],
			previousSummary: GHOST_SUMMARY,
		});
		const liveAt = summary.indexOf("land the fix");
		const markerAt = summary.indexOf("historical record");
		expect(liveAt).toBeGreaterThan(-1);
		expect(markerAt).toBeGreaterThan(liveAt); // live state leads, history follows
	});
});

describe("context handler — live empty-state contradiction (B)", () => {
	it("injects the 0-steps marker when the buffer is empty but a compactionSummary exists", () => {
		const { handlers } = bootExtension();
		const onContext = handlers.get("context")!;
		const res = onContext({
			messages: [
				{ role: "compactionSummary", summary: GHOST_SUMMARY },
				{ role: "user", content: "continue" },
			],
		});
		expect(res).toBeDefined();
		const injected = res.messages[res.messages.length - 1];
		expect(injected.customType).toBe("pi-stack.progress_buffer");
		expect(injected.content).toContain("0 steps");
		expect(injected.content).toContain("HISTORICAL");
		// Original messages preserved — the marker is appended, nothing replaced.
		expect(res.messages).toHaveLength(3);
	});

	it("also fires for branchSummary — a branch-switch ghost is the same failure shape", () => {
		const { handlers } = bootExtension();
		const res = handlers.get("context")!({
			messages: [{ role: "branchSummary", summary: GHOST_SUMMARY }],
		});
		expect(res).toBeDefined();
		expect(res.messages[res.messages.length - 1].content).toContain("0 steps");
	});

	it("no compacted history: an empty buffer still injects nothing (zero cost)", () => {
		const { handlers } = bootExtension();
		const res = handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] });
		expect(res).toBeUndefined();
	});

	it("non-empty buffer renders the live plan as before", async () => {
		const { handlers, tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		await progress.execute("tc", { action: "add", title: "ship it" }, undefined, undefined, ctx);

		const res = handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] });
		expect(res).toBeDefined();
		const injected = res.messages[res.messages.length - 1];
		expect(injected.customType).toBe("pi-stack.progress_buffer");
		expect(injected.content).toContain("[TASK STATE] 1 steps");
	});
});

describe("progress reset — anti-loop escalation (A)", () => {
	it("never returns the constant no-op text for an empty buffer, and escalates on repetition", async () => {
		const { tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		const call = (params: Record<string, unknown>) =>
			progress.execute("tc", params, undefined, undefined, ctx);

		const first = await call({ action: "reset" });
		expect(first.content[0].text).not.toBe("Cleared 0 steps.");
		expect(first.content[0].text).toContain("already empty");

		// The result text must CHANGE with repetition — a constant result is
		// the pattern-completion fuel that produced dozens of identical calls.
		const second = await call({ action: "reset" });
		expect(second.content[0].text).toContain("2 times in a row");
		expect(second.content[0].text).not.toBe(first.content[0].text);
	});

	it("a real reset still reports its count and re-arms the escalation", async () => {
		const { tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		const call = (params: Record<string, unknown>) =>
			progress.execute("tc", params, undefined, undefined, ctx);

		await call({ action: "add", title: "one step" });
		const cleared = await call({ action: "reset" });
		expect(cleared.content[0].text).toBe("Cleared 1 steps.");

		// Streak restarted by the successful reset — next empty reset is the
		// level-1 message again, not a stale escalation.
		const after = await call({ action: "reset" });
		expect(after.content[0].text).toContain("already empty");
		expect(after.content[0].text).not.toContain("in a row");
	});
});

describe("progress start — no-op escalation (the 'Started #1' ×N loop)", () => {
	it("start on an already-in_progress step says so and escalates on repetition", async () => {
		const { tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		const call = (params: Record<string, unknown>) =>
			progress.execute("tc", params, undefined, undefined, ctx);

		await call({ action: "add", title: "Run full test suite" });
		const real = await call({ action: "start", id: 1 });
		expect(real.content[0].text).toBe("Started #1: Run full test suite"); // real start unchanged

		const first = await call({ action: "start", id: 1 });
		expect(first.content[0].text).toContain("Already in progress — no change");
		expect(first.content[0].text).not.toBe(real.content[0].text);

		const second = await call({ action: "start", id: 1 });
		expect(second.content[0].text).toContain("2 times in a row");
		expect(second.content[0].text).not.toBe(first.content[0].text);
	});

	it("a real mutation between no-ops re-arms the escalation", async () => {
		const { tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		const call = (params: Record<string, unknown>) =>
			progress.execute("tc", params, undefined, undefined, ctx);

		await call({ action: "add", title: "ship it" });
		await call({ action: "start", id: 1 });
		await call({ action: "start", id: 1 }); // streak 2 — escalated
		await call({ action: "notes", id: 1, notes: "wip" }); // real mutation clears

		const after = await call({ action: "start", id: 1 });
		expect(after.content[0].text).toContain("Already in progress — no change");
		expect(after.content[0].text).not.toContain("in a row");
	});
});

describe("progress complete — no-op escalation", () => {
	it("complete on an already-done step says so, escalates, and reopen-via-start stays a real mutation", async () => {
		const { tools } = bootExtension();
		const ctx = fakeCtx();
		const progress = tools.find((t) => t.name === "progress")!;
		const call = (params: Record<string, unknown>) =>
			progress.execute("tc", params, undefined, undefined, ctx);

		await call({ action: "add", title: "one step" });
		const real = await call({ action: "complete", id: 1 });
		expect(real.content[0].text).toContain("Completed #1: one step.");

		const first = await call({ action: "complete", id: 1 });
		expect(first.content[0].text).toContain("Already done — no change");
		expect(first.content[0].text).not.toBe(real.content[0].text);

		const second = await call({ action: "complete", id: 1 });
		expect(second.content[0].text).toContain("2 times in a row");

		// Reopening a done step changes state — normal start text, no escalation.
		const reopened = await call({ action: "start", id: 1 });
		expect(reopened.content[0].text).toBe("Started #1: one step");
	});
});
