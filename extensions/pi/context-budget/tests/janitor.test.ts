import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";

import { maybeRunJanitor } from "../janitor.js";
import { DEFAULT_CONFIG, type ContextBudgetConfig } from "../config.js";
import { ledgerPathForSession, OFFLOAD_DIR } from "../layer-kernel-offload.js";

// Locks the backlog-pacing contract (todo.md janitor residual, resolved by code
// audit 2026-08-26 and pinned here): maybeRunJanitor runs ONE digest pass per
// firing — never a drain loop. batchSize is the FIRING THRESHOLD only; the batch
// itself is capped by maxPromptChars (oldest uncovered entries first). Backlog
// therefore drains across successive LLM requests, one char-capped batch per
// firing, with a tail smaller than batchSize waiting for more material.
// Per-session serialization caps in-flight digests at one; failures take a
// backoff cooldown.
//
// Char arithmetic (kept deterministic): seeded entries render as
//   `[#toolResult-1000N] (toolResult turn)\n` + 100-char content + `\n` = 139 chars/line.
// maxPromptChars 417 admits exactly 3 lines (139×3 = 417; the 4th would hit 556).

const LINE_CHARS = 139;
const THREE_LINE_CAP = LINE_CHARS * 3;

interface FakeMsg { stopReason: string; content: Array<{ type: string; text: string }> }

function makeRegistry(text = "- digested fact") {
	const calls: Array<{ model: unknown; opts: unknown }> = [];
	const registry = {
		complete: async (model: unknown, _req: unknown, opts: unknown): Promise<FakeMsg> => {
			calls.push({ model, opts });
			return { stopReason: "stop", content: [{ type: "text", text }] };
		},
	};
	return { registry, calls };
}

let seq = 0;
const created = new Set<string>();

function makeSession(tag: string): string {
	const id = `janitortest${tag}${process.pid}_${seq++}`;
	created.add(id);
	fs.mkdirSync(OFFLOAD_DIR, { recursive: true });
	return id;
}

/** Seed uniform-size entries so the maxPromptChars arithmetic is exact. */
function seedLedger(sessionId: string, count: number): string[] {
	const file = ledgerPathForSession(sessionId);
	const ids: string[] = [];
	const lines: string[] = [];
	for (let i = 0; i < count; i++) {
		const id = `toolResult-1000${i}`; // uniform 16-char ids → uniform line length
		ids.push(id);
		lines.push(JSON.stringify({ ts: 1_700_000_000_000 + i, id, role: "toolResult", content: "x".repeat(100) }));
	}
	fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return ids;
}

function readRows(sessionId: string): Array<Record<string, unknown>> {
	const file = ledgerPathForSession(sessionId);
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function janitorCfg(overrides: Partial<ContextBudgetConfig["janitor"]>): ContextBudgetConfig {
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.janitor = { ...cfg.janitor, enabled: true, batchSize: 3, failBackoffMs: 50, timeoutMs: 2_000, ...overrides };
	return cfg;
}

const ctxFor = (registry: unknown): Parameters<typeof maybeRunJanitor>[1] => ({
	modelRegistry: registry,
	model: { provider: "test", id: "test-model", contextWindow: 8192 },
});

afterEach(() => {
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* absent — fine */ }
	}
	created.clear();
});

describe("maybeRunJanitor — threshold gate", () => {
	it("does nothing below batchSize (no LLM call, no summary row)", async () => {
		const sessionId = makeSession("below");
		seedLedger(sessionId, 2); // batchSize 3 → gate holds
		const { registry, calls } = makeRegistry();
		await maybeRunJanitor(sessionId, ctxFor(registry), janitorCfg({}));
		expect(calls).toHaveLength(0);
		expect(readRows(sessionId).filter((r) => r.kind === "summary")).toHaveLength(0);
	});

	it("is a no-op when disabled (master switch)", async () => {
		const sessionId = makeSession("disabled");
		seedLedger(sessionId, 5);
		const { registry, calls } = makeRegistry();
		await maybeRunJanitor(sessionId, ctxFor(registry), janitorCfg({ enabled: false }));
		expect(calls).toHaveLength(0);
	});

	it("at threshold: one LLM call, ONE appended summary row covering the batch, raw rows kept (lossless)", async () => {
		const sessionId = makeSession("exact");
		const ids = seedLedger(sessionId, 3);
		const { registry, calls } = makeRegistry();
		await maybeRunJanitor(sessionId, ctxFor(registry), janitorCfg({}));

		expect(calls).toHaveLength(1);
		const rows = readRows(sessionId);
		const summaries = rows.filter((r) => r.kind === "summary");
		expect(summaries).toHaveLength(1);
		expect(summaries[0].role).toBe("janitor-digest");
		expect(summaries[0].sourceIds).toEqual(ids); // oldest first
		expect(rows.filter((r) => r.kind !== "summary")).toHaveLength(3); // raw entries never replaced
	});
});

describe("maybeRunJanitor — pacing: one pass per firing, batch capped by maxPromptChars (not batchSize)", () => {
	it("digests only ONE char-capped batch per call even with a deep backlog", async () => {
		const sessionId = makeSession("onepass");
		seedLedger(sessionId, 9); // 3 batches of backlog under the 3-line cap
		const { registry, calls } = makeRegistry();
		await maybeRunJanitor(sessionId, ctxFor(registry), janitorCfg({ maxPromptChars: THREE_LINE_CAP }));

		expect(calls).toHaveLength(1); // no drain loop within one firing
		const summaries = readRows(sessionId).filter((r) => r.kind === "summary");
		expect(summaries).toHaveLength(1);
		expect(summaries[0].sourceIds).toHaveLength(3); // char cap — NOT the full 9-entry backlog
	});

	it("successive firings drain oldest-first, batch-by-batch, without double-digesting; a sub-threshold tail waits", async () => {
		const sessionId = makeSession("drain");
		const ids = seedLedger(sessionId, 7); // 3 + 3 digested, tail of 1 < batchSize
		const { registry, calls } = makeRegistry();
		const cfg = janitorCfg({ maxPromptChars: THREE_LINE_CAP });

		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // digests entries 0–2
		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // digests entries 3–5
		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // 1 uncovered < batchSize 3 → gated no-op

		expect(calls).toHaveLength(2); // NOT 3 — the residual waits for more material
		const summaries = readRows(sessionId).filter((r) => r.kind === "summary");
		expect(summaries.map((s) => s.sourceIds)).toEqual([ids.slice(0, 3), ids.slice(3, 6)]);
		// The newest entry stays uncovered until more archives accumulate
		const covered = summaries.flatMap((s) => s.sourceIds as string[]);
		expect(covered).not.toContain(ids[6]);
	});

	it("a concurrent second firing while a digest is in flight is serialized away (per-session flag)", async () => {
		const sessionId = makeSession("serial");
		seedLedger(sessionId, 6);
		let resolveComplete!: (m: FakeMsg) => void;
		const calls: unknown[] = [];
		const registry = {
			complete: () => {
				calls.push(1);
				return new Promise<FakeMsg>((resolve) => { resolveComplete = resolve; });
			},
		};
		const cfg = janitorCfg({ maxPromptChars: THREE_LINE_CAP });

		const first = maybeRunJanitor(sessionId, ctxFor(registry), cfg); // starts, holds st.running
		await new Promise((r) => setTimeout(r, 10)); // let the first call reach the in-flight flag
		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // must no-op: one in-flight digest max

		resolveComplete({ stopReason: "stop", content: [{ type: "text", text: "- done" }] });
		await first;

		expect(calls).toHaveLength(1);
		expect(readRows(sessionId).filter((r) => r.kind === "summary")).toHaveLength(1);
	});
});

describe("maybeRunJanitor — failure handling", () => {
	it("a failed completion takes the backoff cooldown (immediate retry is gated)", async () => {
		const sessionId = makeSession("backoff");
		seedLedger(sessionId, 3);
		let calls = 0;
		const registry = {
			complete: async (): Promise<FakeMsg> => { calls++; throw new Error("provider down"); },
		};
		const cfg = janitorCfg({ failBackoffMs: 60 });

		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // fails → lastFailAt set
		await maybeRunJanitor(sessionId, ctxFor(registry), cfg); // inside cooldown → no call
		expect(calls).toBe(1);

		await new Promise((r) => setTimeout(r, 70)); // outlive the cooldown
		await maybeRunJanitor(sessionId, ctxFor(registry), cfg);
		expect(calls).toBe(2); // cooldown expired → retried
	});

	it("an empty completion counts as failure (no summary row appended)", async () => {
		const sessionId = makeSession("empty");
		seedLedger(sessionId, 3);
		const { registry } = makeRegistry("   "); // whitespace-only text → extractText null
		await maybeRunJanitor(sessionId, ctxFor(registry), janitorCfg({}));
		expect(readRows(sessionId).filter((r) => r.kind === "summary")).toHaveLength(0);
	});
});
