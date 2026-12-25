import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./context-budget/config.js";
import { evaluateGate } from "./state-gates-core.js";

// Perf guardrails for the state-gates hot path. Ceilings are deliberately
// generous (10–50x above observed medians on this machine) so the file fails
// only on a genuine regression — e.g. an accidental per-call config load or a
// quadratic scan — never on CI jitter. Medians are printed for the record.
vi.mock("./context-budget/config.js", () => ({ loadConfig: vi.fn() }));

const loadConfigMock = loadConfig as unknown as ReturnType<typeof vi.fn>;
type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function makePi() {
	const handlers = new Map<string, Handler>();
	return {
		handlers,
		on: (event: string, cb: Handler) => handlers.set(event, cb),
		registerTool: () => {},
		registerCommand: () => {},
	} as unknown as Parameters<typeof import("./state-gates.js").stateGates>[0];
}

async function setup(gates: unknown) {
	vi.resetModules();
	loadConfigMock.mockReset();
	loadConfigMock.mockReturnValue({ gates });
	const { stateGates } = await import("./state-gates.js");
	const pi = makePi();
	stateGates(pi);
	return (pi as unknown as { handlers: Map<string, Handler> }).handlers.get("tool_call")!;
}

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "state-gates-perf-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const step = (id: number, status: string, depends_on: number[] = [], artifacts?: string[]) => ({
	id,
	title: `step ${id}`,
	status,
	depends_on,
	created_at: "2026-01-01T00:00:00.000Z",
	...(artifacts ? { artifacts } : {}),
});

async function writeMirror(steps: unknown[]) {
	const sessionFile = join(dir, "session.jsonl");
	await writeFile(
		`${sessionFile}.progress.json`,
		JSON.stringify({ version: 1, sessionId: "t", cwd: dir, updatedAt: new Date().toISOString(), nextId: 999, steps }),
		"utf8",
	);
	return sessionFile;
}

function makeCtx(sessionFile: string, branch: unknown[] = []) {
	return {
		mode: "non-tui",
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => "t",
			getCwd: () => dir,
			getBranch: () => branch,
		},
	};
}

const toolResult = (toolName: string, details: unknown, isError = false) => ({
	type: "message",
	message: { role: "toolResult", toolName, isError, details, content: [] },
});

function median(samples: number[]): number {
	const s = [...samples].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)];
}

async function measure(n: number, fn: () => Promise<unknown> | unknown): Promise<number> {
	const samples: number[] = [];
	for (let i = 0; i < n; i++) {
		const t0 = performance.now();
		await fn();
		samples.push(performance.now() - t0);
	}
	return median(samples);
}

describe("state-gates performance (median, generous ceilings)", () => {
	it("disabled gates: cached-config early return is sub-millisecond", async () => {
		const handler = await setup({ enabled: false, rules: ["deps"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		const ctx = makeCtx(sessionFile);
		const med = await measure(50, () => handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx));
		console.log(`[perf] disabled handler median: ${med.toFixed(3)} ms`);
		expect(med).toBeLessThan(1);
	});

	it("deps rule: mirror read + pure check stays in low single-digit ms for a 100-step plan", async () => {
		const handler = await setup({ enabled: true, rules: ["deps"] });
		const steps = Array.from({ length: 100 }, (_, i) => step(i + 1, i === 99 ? "pending" : "done", i > 0 ? [i] : []));
		const sessionFile = await writeMirror(steps);
		const ctx = makeCtx(sessionFile);
		const med = await measure(30, () => handler({ toolName: "progress", input: { action: "start", id: 100 } }, ctx));
		console.log(`[perf] deps handler (100 steps) median: ${med.toFixed(3)} ms`);
		expect(med).toBeLessThan(10);
	});

	it("artifact rule: edit check stays in low single-digit ms", async () => {
		const handler = await setup({ enabled: true, rules: ["artifact"] });
		const sessionFile = await writeMirror([step(1, "in_progress", [], ["src/a.ts"])]);
		const ctx = makeCtx(sessionFile);
		const med = await measure(30, () => handler({ toolName: "edit", input: { path: "src/other.ts" } }, ctx));
		console.log(`[perf] artifact handler median: ${med.toFixed(3)} ms`);
		expect(med).toBeLessThan(10);
	});

	it("evidence worst case: no anchor in a 10k-entry branch is a single linear scan", async () => {
		const handler = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		// Worst case: every entry is a non-matching tool_result, so both passes
		// run to the end (first pass finds no anchor and returns).
		const branch = Array.from({ length: 10_000 }, () => toolResult("bash", {}));
		const ctx = makeCtx(sessionFile, branch);
		const med = await measure(15, () => handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx));
		console.log(`[perf] evidence worst case (10k entries, no anchor) median: ${med.toFixed(3)} ms`);
		expect(med).toBeLessThan(50);
	});

	it("pure evaluateGate: deps check on a 1k-step plan is sub-millisecond", () => {
		const steps = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, status: "done" as const, depends_on: i > 0 ? [i] : [] }));
		const mirror = { steps };
		const samples: number[] = [];
		for (let i = 0; i < 200; i++) {
			const t0 = performance.now();
			evaluateGate("progress", { action: "start", id: 1000 }, mirror, ["deps"]);
			samples.push(performance.now() - t0);
		}
		const med = median(samples);
		console.log(`[perf] pure evaluateGate (1k steps) median: ${med.toFixed(3)} ms`);
		expect(med).toBeLessThan(1);
	});
});
