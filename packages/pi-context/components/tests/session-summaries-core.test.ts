/**
 * session-summaries-core — unit tests (pure logic, no pi imports).
 * Run: npx vitest run tests/session-summaries-core.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import {
	buildSummary,
	saveSummary,
	loadSummariesForProject,
	searchSummaries,
	renderBootstrap,
	renderSummaryLine,
	extractTaskState,
	loadMirror,
	ledgerStats,
	safeSessionKey,
	summaryFileName,
	projectDir,
	buildLlmPrompt,
	parseLlmResponse,
	type SessionSummary,
} from "../session-summaries-core.js";

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "ssum-test-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const CWD = "/home/user/projects/demo";
const SESSION_FILE = `${os.homedir()}/.pi/agent/sessions/--demo--/2026-10-05-abcd.jsonl`;

function makeSummary(over: Partial<SessionSummary> = {}): SessionSummary {
	return {
		version: 1,
		session_id: "abcd",
		project_path: CWD,
		ended_at: "2026-10-05T14:30:00.000Z",
		task_state: { done: [], open: [], artifacts: [] },
		session_file: SESSION_FILE,
		...over,
	};
}

describe("paths & naming", () => {
	it("safeSessionKey keeps only the safe charset", () => {
		expect(safeSessionKey("2026-10-05_143000_ab.cd")).toBe("2026-10-05_143000_ab.cd");
		expect(safeSessionKey("a/b c$d")).toBe("a-b-c-d");
		expect(safeSessionKey("")).toBe("unknown");
	});

	it("summaryFileName embeds the YYYY-MM-DD prefix and sanitized id", () => {
		expect(summaryFileName("2026-10-05T14:30:00.000Z", "ab/cd")).toBe("2026-10-05-ab-cd.json");
	});

	it("projectDir keys off the same project hash as learning-loop", () => {
		expect(projectDir(root, CWD)).toMatch(/session_summaries|[^/]+$/); // under root/<hash>
		expect(path.basename(projectDir(root, CWD))).toHaveLength(12);
	});
});

describe("deterministic extraction (no LLM)", () => {
	it("splits done/open by status and orders by step id", () => {
		const ts = extractTaskState([
			{ id: 3, title: "write docs", status: "pending" },
			{ id: 1, title: "core module", status: "done" },
			{ id: 2, title: "wiring", status: "in_progress", notes: "needs package.json entry" },
		]);
		expect(ts.done).toEqual([{ id: 1, title: "core module" }]);
		expect(ts.open.map((o) => o.id)).toEqual([2, 3]);
		expect(ts.open[0].notes).toBe("needs package.json entry");
	});

	it("dedupes artifacts in first-seen order", () => {
		const ts = extractTaskState([
			{ id: 1, title: "a", status: "done", artifacts: ["x.ts", "y.md"] },
			{ id: 2, title: "b", status: "pending", artifacts: ["y.md", "z.ts"] },
		]);
		expect(ts.artifacts).toEqual(["x.ts", "y.md", "z.ts"]);
	});

	it("empty/missing steps → empty core (summary still writable)", () => {
		const ts = extractTaskState();
		expect(ts).toEqual({ done: [], open: [], artifacts: [] });
	});
});

describe("loadMirror / ledgerStats — tolerant of missing & corrupt", () => {
	it("missing mirror → null, never throws", async () => {
		await expect(loadMirror("/nonexistent/path/session.jsonl")).resolves.toBeNull();
	});

	it("corrupt mirror JSON → null; valid mirror filters junk steps", async () => {
		const bad = path.join(root, "bad.progress.json");
		await writeFile(bad, "{not json", "utf8");
		await expect(loadMirror(path.join(root, "bad"))).resolves.toBeNull();

		const goodFile = path.join(root, "good");
		await writeFile(
			`${goodFile}.progress.json`,
			JSON.stringify({ steps: [{ id: 1, title: "ok", status: "done" }, { junk: true }] }),
			"utf8",
		);
		const m = await loadMirror(goodFile);
		expect(m?.steps).toHaveLength(1);
	});

	it("ledgerStats counts non-empty lines and bytes; missing → undefined", async () => {
		await expect(ledgerStats(path.join(root, "nope.jsonl"))).resolves.toBeUndefined();
		const p = path.join(root, "s.jsonl");
		const body = '{"a":1}\n{"b":2}\n\n{"c":3}\n';
		await writeFile(p, body, "utf8");
		expect(await ledgerStats(p)).toEqual({ ledger_entries: 3, bytes: Buffer.byteLength(body) });
	});
});

describe("buildSummary + save/load round-trip", () => {
	it("round-trips through disk for a project", async () => {
		const s = makeSummary({ model: "ornith1.5-35b" });
		s.task_state = extractTaskState([
			{ id: 1, title: "core module", status: "done", artifacts: ["session-summaries-core.ts"] },
			{ id: 2, title: "wiring", status: "pending" },
		]);
		const p = await saveSummary(root, CWD, s);
		expect(path.basename(p)).toBe("2026-10-05-abcd.json");

		const all = await loadSummariesForProject(root, CWD);
		expect(all).toHaveLength(1);
		expect(all[0].session_id).toBe("abcd");
		expect(all[0].task_state.artifacts).toEqual(["session-summaries-core.ts"]);
	});

	it("buildSummary attaches ledger stats when a ledger path is given", async () => {
		const led = path.join(root, "ledger.jsonl");
		await writeFile(led, '{"x":1}\n', "utf8");
		const s = await buildSummary({
			sessionId: "abcd",
			cwd: CWD,
			sessionFile: SESSION_FILE,
			mirrorSteps: [{ id: 1, title: "t", status: "done" }],
			ledgerPath: led,
			nowIso: "2026-10-05T14:30:00.000Z",
		});
		expect(s.offload_stats).toEqual({ ledger_entries: 1, bytes: Buffer.byteLength('{"x":1}\n') });
		expect(s.task_state.done).toHaveLength(1);
	});

	it("corrupt summary files are skipped, good ones survive", async () => {
		await saveSummary(root, CWD, makeSummary({ session_id: "good" }));
		const dir = projectDir(root, CWD);
		await writeFile(path.join(dir, "2026-10-04-corrupt.json"), "{broken", "utf8");
		const all = await loadSummariesForProject(root, CWD);
		expect(all.map((s) => s.session_id)).toEqual(["good"]);
	});

	it("newest summary sorts last (ended_at order)", async () => {
		await saveSummary(root, CWD, makeSummary({ session_id: "old", ended_at: "2026-10-04T10:00:00.000Z" }));
		await saveSummary(root, CWD, makeSummary({ session_id: "new", ended_at: "2026-10-05T10:00:00.000Z" }));
		const all = await loadSummariesForProject(root, CWD);
		expect(all.map((s) => s.session_id)).toEqual(["old", "new"]);
	});

	it("unknown project → empty list (first-run case)", async () => {
		await expect(loadSummariesForProject(root, "/never/used")).resolves.toEqual([]);
	});
});

describe("searchSummaries — deterministic keyword tier", () => {
	async function seed() {
		await saveSummary(
			root,
			CWD,
			makeSummary({ session_id: "docker1", executive_summary: "Configured the docker network layout with macvlan bridges" }),
		);
		await saveSummary(root, CWD, makeSummary({ session_id: "unrelated", task_state: { done: [{ id: 1, title: "fixed login form" }], open: [], artifacts: [] } }));
	}

	it("ranks term matches above non-matches; empty store → []", async () => {
		await expect(searchSummaries(root, "docker network")).resolves.toEqual([]);
		await seed();
		const hits = await searchSummaries(root, "docker network layout");
		expect(hits.map((h) => h.summary.session_id)).toEqual(["docker1"]);
		expect(hits[0].score).toBeGreaterThan(0);

		// occurrence scoring: unrelated hits 2 terms (login+form) > docker1's single "docker"
		const two = await searchSummaries(root, "login form docker");
		expect(two.map((h) => h.summary.session_id)).toEqual(["unrelated", "docker1"]);
		expect(two[0].score).toBeGreaterThan(two[1].score);
	});

	it("cwd scoping excludes other projects", async () => {
		await seed();
		const OTHER = "/home/user/projects/other";
		await saveSummary(root, OTHER, makeSummary({ session_id: "otherproj", executive_summary: "docker docker docker" }));

		const scoped = await searchSummaries(root, "docker", CWD);
		expect(scoped.map((h) => h.summary.session_id)).not.toContain("otherproj");
		const global = await searchSummaries(root, "docker");
		expect(global.some((h) => h.summary.session_id === "otherproj")).toBe(true);
	});

	it("empty query → no hits", async () => {
		await seed();
		await expect(searchSummaries(root, "   ")).resolves.toEqual([]);
	});
});

describe("renderBootstrap — the <200-token payoff", () => {
	it("renders header + open steps + detail pointer", () => {
		const s = makeSummary({
			model: "ornith1.5-35b",
			executive_summary: "Fixed the floor-bound offload loop and landed splice tests.",
			task_state: {
				done: [{ id: 1, title: "splice tests" }],
				open: [
					{ id: 2, title: "env-gated log sink", notes: "PI_STACK_CB_LOG" },
					{ id: 3, title: "docs update" },
				],
				artifacts: [],
			},
		});
		const out = renderBootstrap(s, "/state/sums/x.json");
		expect(out).toContain("[PREV SESSION] 2026-10-05 · ornith1.5-35b — \"Fixed the floor-bound offload loop and landed splice tests.\"");
		expect(out).toContain("• open #2: env-gated log sink (PI_STACK_CB_LOG)");
		expect(out).toContain("• done: splice tests");
		expect(out).toContain("• detail: /state/sums/x.json · " + SESSION_FILE);
	});

	it("stays under the hard cap even with huge fields, keeping header+pointer", () => {
		const s = makeSummary({
			executive_summary: "x".repeat(2000),
			task_state: {
				done: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: `done task number ${i} with a fairly long title to eat budget` })),
				open: Array.from({ length: 20 }, (_, i) => ({ id: i + 1, title: `open task ${i}`, notes: "n".repeat(300) })),
				artifacts: [],
			},
		});
		const out = renderBootstrap(s);
		expect(out.length).toBeLessThanOrEqual(500);
		expect(out.startsWith("[PREV SESSION]")).toBe(true);
		expect(out.split("\n").at(-1)).toContain("• detail:");
	});

	it("no tracked tasks → honest headline, no crash", () => {
		const out = renderBootstrap(makeSummary());
		expect(out).toContain("session closed — no tracked tasks");
	});
});

describe("renderSummaryLine", () => {
	it("one compact line with counts and optional summary quote", () => {
		const s = makeSummary({ executive_summary: "did the thing" });
		s.task_state.done.push({ id: 1, title: "a" }, { id: 2, title: "b" });
		expect(renderSummaryLine(s)).toBe("2026-10-05 14:30 · abcd — done=2 open=0 — \"did the thing\"");
	});
});

// ── Phase 3: LLM prompt building + response parsing (pure) ────────────────

describe("buildLlmPrompt", () => {
	const base = (): SessionSummary => ({
		version: 1,
		session_id: "s-llm",
		project_path: "/tmp/proj-x",
		ended_at: new Date().toISOString(),
		task_state: { done: ["core module"], open: ["tests"], artifacts: ["/a.ts"] },
		session_file: "(unknown)",
	});

	it("includes project, task state and the JSON instruction", () => {
		const p = buildLlmPrompt(base());
		expect(p).toContain("/tmp/proj-x");
		expect(p).toContain("- core module");
	expect(p).toContain("- tests");
		expect(p).toContain('Respond with JSON only');
	});

	it("notes when no task state was tracked", () => {
		const s = base();
		s.task_state = { done: [], open: [], artifacts: [] };
		expect(buildLlmPrompt(s)).toContain("No tracked task state");
	});
});

describe("parseLlmResponse", () => {
	it("parses strict JSON with both fields", () => {
		const r = parseLlmResponse('{"executive_summary": "Did A and B.", "key_decisions": ["use X", "", 3, "pick Y"]}');
		expect(r).toEqual({ executive_summary: "Did A and B.", key_decisions: ["use X", "pick Y"] });
	});

	it("parses JSON embedded in prose (brace scan)", () => {
		const r = parseLlmResponse('Sure! Here you go:\n{"executive_summary": "Shipped it."}\nHope that helps.');
		expect(r?.executive_summary).toBe("Shipped it.");
	});

	it("caps decisions at 5 and summary length", () => {
		const r = parseLlmResponse(JSON.stringify({ executive_summary: "x".repeat(5000), key_decisions: ["a","b","c","d","e","f"] }));
		expect(r?.executive_summary).toHaveLength(2000);
		expect(r?.key_decisions).toHaveLength(5);
	});

	it("falls back to plain text when JSON is ignored", () => {
		const r = parseLlmResponse("We finished the core module and wrote tests.");
		expect(r).toEqual({ executive_summary: "We finished the core module and wrote tests." });
	});

	it("strips code fences in the fallback path", () => {
		const r = parseLlmResponse('```json\nplain text answer, no json inside\n```');
		expect(r?.executive_summary).toBe("plain text answer, no json inside");
	});

	it("returns null for empty or unusable input", () => {
		expect(parseLlmResponse("")).toBeNull();
		expect(parseLlmResponse("   ")).toBeNull();
		expect(parseLlmResponse('{"foo": 1}')).toBeNull();
	});
});
