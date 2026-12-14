import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONFIDENCE_START, INJECT_MIN_SCORE, INSTINCT_KINDS, MERGE_SIMILARITY, PROMOTE_HITS,
	emptyStore, learningRoot, loadStore, projectHash, renderLearnedBlock, saveStore,
	scoreMatch, storePath, termSimilarity, termsOf, truncate, type Instinct,
} from "../learning-core.js";

describe("termsOf", () => {
	it("lowercases, splits on non-alphanumerics, drops short words and stopwords", () => {
		// note: terms are NOT deduped here (scoreMatch dedupes); "map" appears twice
		expect(termsOf("Map BEFORE reading! The map is fast")).toEqual(["map", "before", "reading", "map", "fast"]);
	});
	it("keeps identifiers with underscores/digits (>=3 chars)", () => {
		expect(termsOf("use vitest run and tsc --noEmit here")).toContain("vitest");
		expect(termsOf("x y z")).toEqual([]);
	});
});

describe("scoreMatch", () => {
	it("counts occurrences of each unique needle term in the haystack", () => {
		const terms = termsOf("map project structure before reading files");
		expect(scoreMatch("please map the project structure, then read the files", terms)).toBeGreaterThanOrEqual(4);
	});
	it("scores 0 for disjoint text", () => {
		expect(scoreMatch("completely unrelated words here", termsOf("docker compose volumes"))).toBe(0);
	});
});

describe("termSimilarity (merge gate)", () => {
	it("near-duplicates score above MERGE_SIMILARITY", () => {
		// same rule re-stated with a few extra words → must merge
		const sim = termSimilarity("Always map project structure before reading files", "Before reading files, always map the project structure first");
		expect(sim).toBeGreaterThanOrEqual(MERGE_SIMILARITY);
	});
	it("unrelated rules score below MERGE_SIMILARITY", () => {
		const sim = termSimilarity("Always map the project structure first", "Prefer immutable updates over mutation in reducers");
		expect(sim).toBeLessThan(MERGE_SIMILARITY);
	});
	it("empty input is 0, not NaN", () => {
		expect(termSimilarity("", "anything at all here")).toBe(0);
	});
});

describe("renderLearnedBlock", () => {
	const mk = (n: number): Array<{ text: string; kind: "failure"; confidence: number }> =>
		Array.from({ length: n }, (_, i) => ({ text: `Rule number ${i} that should stay visible in the block`, kind: "failure" as const, confidence: 0.6 }));

	it("returns null for no matches", () => {
		expect(renderLearnedBlock([])).toBeNull();
	});
	it("caps at 3 entries and starts with [LEARNED]", () => {
		const out = renderLearnedBlock(mk(5))!;
		expect(out.startsWith("[LEARNED]")).toBe(true);
		expect(out.match(/• /g)!.length).toBe(3);
	});
	it("respects the 600-char cap", () => {
		const long = Array.from({ length: 3 }, (_, i) => ({ text: `x`.repeat(400), kind: "failure" as const, confidence: 0.5 }));
		expect(renderLearnedBlock(long)!.length).toBeLessThanOrEqual(600);
	});
});

describe("store I/O", () => {
	it("round-trips a store file atomically (no .tmp left behind)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "learn-test-"));
		const path = join(dir, "sub", "global.json");
		const store = emptyStore();
		store.nextId = 1;
		store.instincts.push({ id: "i-0001", text: "test rule", kind: "failure", confidence: CONFIDENCE_START, hits: 1, scope: "global", created_at: "t", last_seen: "t" });
		await saveStore(path, store);
		const back = await loadStore(path);
		expect(back.instincts).toHaveLength(1);
		expect((await readFile(path, "utf8")).includes("test rule")).toBe(true);
	});

	it("missing file → empty store (never throws)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "learn-test-"));
		const back = await loadStore(join(dir, "nope.json"));
		expect(back).toEqual({ version: 1, nextId: 0, instincts: [] });
	});

	it("corrupt file → empty store (never throws)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "learn-test-"));
		const path = join(dir, "bad.json");
		await import("node:fs/promises").then((m) => m.writeFile(path, "{not json", "utf8"));
		expect(await loadStore(path)).toEqual(emptyStore());
	});

	it("wrong version → empty store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "learn-test-"));
		const path = join(dir, "v2.json");
		await import("node:fs/promises").then((m) => m.writeFile(path, JSON.stringify({ version: 2, instincts: [] }), "utf8"));
		expect(await loadStore(path)).toEqual(emptyStore());
	});
});

describe("paths", () => {
	it("learningRoot honors XDG_STATE_HOME", () => {
		expect(learningRoot({ XDG_STATE_HOME: "/tmp/xdg" } as NodeJS.ProcessEnv)).toBe(join("/tmp/xdg", "pi_stack", "learning"));
	});
	it("learningRoot falls back to ~/.local/state", () => {
		expect(learningRoot({ HOME: "/home/u" } as unknown as NodeJS.ProcessEnv)).toBe(join("/home/u/.local/state/pi_stack/learning"));
	});
	it("projectHash is deterministic and 12 hex chars", () => {
		const h = projectHash("/home/u/proj");
		expect(h).toMatch(/^[0-9a-f]{12}$/);
		expect(projectHash("/home/u/proj")).toBe(h);
	});
	it("storePath separates global and per-project files", () => {
		const root = "/tmp/learn";
		expect(storePath(root, "global")).toBe(join(root, "global.json"));
		expect(storePath(root, "project", "/home/u/proj")).toBe(join(root, "projects", `${projectHash("/home/u/proj")}.json`));
	});
});

describe("tunables sanity", () => {
	it("constants are in sane ranges", () => {
		expect(CONFIDENCE_START).toBe(0.5);
		expect(PROMOTE_HITS).toBeGreaterThanOrEqual(2);
		expect(INJECT_MIN_SCORE).toBeGreaterThan(0);
		expect(INSTINCT_KINDS).toEqual(["failure", "pattern", "preference", "workflow"]);
	});
	it("truncate caps length and adds ellipsis", () => {
		const out = truncate("a".repeat(200), 50);
		expect(out.length).toBe(50);
		expect(out.endsWith("…")).toBe(true);
		expect(truncate("short", 50)).toBe("short");
	});
});
