import { describe, expect, it } from "vitest";

import { extractManifestGist } from "../manifest-gist";

describe("extractManifestGist — serialized content blocks", () => {
	it("prefers visible text over thinking (assistant row)", () => {
		const raw = JSON.stringify([
			{ type: "thinking", thinking: "Step 1 complete. Now I have the config." },
			{ type: "text", text: "Results are in — suite is green." },
		]);
		expect(extractManifestGist(raw)).toBe("Results are in — suite is green.");
	});

	it("skips the JSON trace prefix on toolResult rows (single object)", () => {
		const raw = JSON.stringify({ type: "text", text: "Successfully replaced 1 block(s) in todo.md" });
		expect(extractManifestGist(raw)).toBe("Successfully replaced 1 block(s) in todo.md");
	});

	it("joins up to three visible fragments when one is short", () => {
		const raw = JSON.stringify([
			{ type: "text", text: "OK" },
			{ type: "text", text: "4 files / 52 tests green." },
		]);
		expect(extractManifestGist(raw)).toBe("OK 4 files / 52 tests green.");
	});

	it("falls back to thinking when a row has no visible text (reasoning-only turn)", () => {
		const raw = JSON.stringify([{ type: "thinking", thinking: "Interesting — the grep found nothing." }]);
		expect(extractManifestGist(raw)).toBe("Interesting — the grep found nothing.");
	});

	it("collapses bare toolCall rows to a short name marker instead of dumping JSON", () => {
		const raw = JSON.stringify([{ type: "toolCall", id: "call_123", name: "bash" }]);
		expect(extractManifestGist(raw)).toBe("call: bash");
	});

	it("ignores unknown block types with no text payload and falls through to plain-text path", () => {
		const raw = JSON.stringify([{ type: "image", data: null }]) + "\ntrailing note";
		expect(extractManifestGist(raw)).toBe(`[${JSON.stringify({ type: "image", data: null })}]`);
	});

	it("does not attempt to parse oversized inputs (defensive cap)", () => {
		// Starts with '[' but exceeds MAX_PARSE_INPUT — must skip JSON.parse and
		// take the plain-text path instead of stalling prompt assembly.
		const raw = "[" + "a".repeat(210_000);
		expect(extractManifestGist(raw)).toBe(`[${"a".repeat(63)}...`);
	});
});

describe("extractManifestGist — plain text", () => {
	it("takes the first non-empty line of bash output and collapses whitespace (tabs included)", () => {
		const raw = "98:\tdrive(m, TH().recoveryLine);\n\n   102\t}";
		expect(extractManifestGist(raw)).toBe("98: drive(m, TH().recoveryLine);");
	});

	it("truncates long lines at the cap with an ellipsis", () => {
		const line = "a".repeat(64) + "-tail-marker";
		expect(extractManifestGist(line)).toBe(`${"a".repeat(64)}...`);
	});

	it("returns a short complete line verbatim (no spurious ellipsis)", () => {
		expect(extractManifestGist("All done.")).toBe("All done.");
	});

	it("collapses internal whitespace runs in the first line", () => {
		expect(extractManifestGist("  lots   of    spaces\t\nsecond line ignored\n")).toBe("lots of spaces");
	});
});

describe("extractManifestGist — edge cases", () => {
	it("returns a sentinel for empty/whitespace input instead of bare '...'", () => {
		expect(extractManifestGist("")).toBe("(empty)");
		expect(extractManifestGist("   \n\t ")).toBe("(empty)");
	});

	it("falls back to the raw first line when JSON is malformed", () => {
		const prefix = '{"type":"text","broken';
		const broken = prefix + '"x'.repeat(80);
		const res = extractManifestGist(broken);
		expect(res.startsWith(prefix)).toBe(true); // plain-text first-line fallback, not a parse crash
		expect(res.endsWith("...")).toBe(true);
		expect(res.length).toBe(64 + 3); // GIST_MAX cap still applied on the fallback path
	});

	it("handles a bare string that merely starts with '{' but is prose", () => {
		const raw = "{note} shipped the fix";
		expect(extractManifestGist(raw)).toBe("{note} shipped the fix");
	});
});
