import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	stripAnsi,
	collapseBlankLines,
	formatToolResult,
	stashRaw,
	toolResultFormatters,
	MIN_FORMAT_CHARS,
} from "./tool-result-formatters.js";

const big = (n: number) => "x".repeat(n);

describe("pure cleaners", () => {
	it("stripAnsi removes CSI color sequences", () => {
		expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
		expect(stripAnsi("plain")).toBe("plain");
	});

	it("collapseBlankLines collapses 4+ newline runs", () => {
		expect(collapseBlankLines("a\n\n\n\n\nb")).toBe("a\n\n\nb");
		expect(collapseBlankLines("a\n\n\nb")).toBe("a\n\n\nb"); // 3 newlines untouched
	});
});

describe("formatToolResult", () => {
	it("skips results below the gate", () => {
		const d = formatToolResult("bash", big(MIN_FORMAT_CHARS - 1), false);
		expect(d.changed).toBe(false);
		expect(d.kind).toBe("skip");
	});

	it("bash: cleans ANSI + blank lines, keeps content", () => {
		const raw = `\x1b[32mok\x1b[0m\n\n\n\n\n${big(3000)}`;
		const d = formatToolResult("bash", raw, false);
		expect(d.changed).toBe(true);
		expect(d.kind).toBe("shell-clean");
		expect(d.text).not.toContain("\x1b[");
		expect(d.text).toContain("ok");
		expect(d.text).toContain(big(3000));
	});

	it("bash: unchanged when nothing to clean", () => {
		const d = formatToolResult("bash", big(3000), false);
		expect(d.changed).toBe(false);
	});

	it("web_fetch: head/tail truncation with marker", () => {
		const raw = `HEAD${big(10000)}TAIL`;
		const d = formatToolResult("web_fetch", raw, false);
		expect(d.changed).toBe(true);
		expect(d.kind).toBe("web-truncate");
		expect(d.text.startsWith("HEAD")).toBe(true);
		expect(d.text.endsWith("TAIL")).toBe(true);
		expect(d.text).toContain("omitted by tool-result-formatters");
		expect(d.text.length).toBeLessThan(raw.length);
	});

	it("web_fetch: small page passes through", () => {
		const d = formatToolResult("web_fetch", "short page", false);
		expect(d.changed).toBe(false);
	});

	it("error results get squeezed head/tail", () => {
		const raw = `Error: boom\n${big(6000)}\nat frame N`;
		const d = formatToolResult("mcp_thing", raw, true);
		expect(d.changed).toBe(true);
		expect(d.kind).toBe("error-squeeze");
		expect(d.text.startsWith("Error: boom")).toBe(true);
		expect(d.text.endsWith("at frame N")).toBe(true);
	});

	it("read/grep/etc. are never touched", () => {
		for (const tool of ["read", "grep", "find", "ls", "edit", "write", "python"]) {
			expect(formatToolResult(tool, big(20000), false).changed).toBe(false);
		}
	});
});

describe("stashRaw", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trf-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes the file and returns its path", () => {
		const p = stashRaw(dir, "web_fetch", "raw body");
		expect(readFileSync(p, "utf8")).toBe("raw body");
		expect(p).toMatch(/raw-0001-web_fetch\.txt$/);
	});

	it("prunes oldest beyond maxFiles", () => {
		for (let i = 0; i < 5; i++) stashRaw(dir, "bash", `body ${i}`, 3);
		const files = readdirNames(dir);
		expect(files.length).toBe(3);
		expect(files).toEqual(["raw-0003-bash.txt", "raw-0004-bash.txt", "raw-0005-bash.txt"]);
	});
});

function readdirNames(dir: string): string[] {
	return readdirSync(dir).sort();
}

describe("tool_result wiring", () => {
	let oldXdg: string | undefined;
	let dir: string;
	beforeEach(() => {
		oldXdg = process.env.XDG_STATE_HOME;
		dir = mkdtempSync(join(tmpdir(), "trf-wire-"));
		process.env.XDG_STATE_HOME = dir;
	});
	afterEach(() => {
		if (oldXdg === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = oldXdg;
		rmSync(dir, { recursive: true, force: true });
	});

	it("replaces content, stashes raw, keeps structuredContent", () => {
		let handler: any;
		const fakePi = { on: (_ev: string, h: any) => (handler = h) } as any;
		toolResultFormatters(fakePi);
		const sc = { output: "structured" };
		const res = handler(
			{
				toolName: "web_fetch",
				content: [{ type: "text", text: `HEAD${big(10000)}TAIL` }],
				isError: false,
				structuredContent: sc,
			},
			{},
		);
		expect(res).toBeDefined();
		expect(res.content[0].text).toContain("omitted by tool-result-formatters");
		expect(res.content[0].text).toContain("raw 10008 chars preserved");
		expect(res.content[0].text).toContain(join(dir, "pi-stack", "raw-results"));
		expect(res.structuredContent).toEqual(sc); // must survive the replacement
		const stashed = readFileSync(join(dir, "pi-stack", "raw-results", "raw-0001-web_fetch.txt"), "utf8");
		expect(stashed).toContain("HEAD");
		expect(stashed.length).toBe(10008);
	});

	it("small results pass through untouched", () => {
		let handler: any;
		const fakePi = { on: (_ev: string, h: any) => (handler = h) } as any;
		toolResultFormatters(fakePi);
		const res = handler({ toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false }, {});
		expect(res).toBeUndefined();
	});
});
