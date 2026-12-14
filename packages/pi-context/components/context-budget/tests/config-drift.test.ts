import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../config.js";

// Config-drift gate (todo.md packaging residual #3): the reference config
// copy in config/pi/ went stale once already — enough to have silently
// re-enabled pi compaction, the one setting that defeats the whole budget
// manager. The drift class asserted here:
//
//   config.example.json must match the config.ts schema EXACTLY (both
//   directions) — stale example keys silently reshape merged defaults,
//   and undocumented DEFAULT_CONFIG keys never get discovered.

const here = path.dirname(fileURLToPath(import.meta.url));
const examplePath = path.join(here, "..", "config.example.json");

/** Flatten an object to dotted key-paths → leaf type names ("array" for arrays). */
function leafTypes(obj: unknown, prefix = ""): Map<string, string> {
	const out = new Map<string, string>();
	if (Array.isArray(obj)) {
		out.set(prefix, "array");
		return out;
	}
	if (obj !== null && typeof obj === "object") {
		for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
			for (const [kp, t] of leafTypes(v, prefix ? `${prefix}.${k}` : k)) out.set(kp, t);
		}
		return out;
	}
	out.set(prefix, obj === null ? "null" : typeof obj);
	return out;
}

describe("config.example.json ↔ config.ts schema", () => {
	const example = JSON.parse(readFileSync(examplePath, "utf8"));
	const schema = leafTypes(DEFAULT_CONFIG);
	const doc = leafTypes(example);

	it("has no stale keys (every example key exists in DEFAULT_CONFIG)", () => {
		const stale = [...doc.keys()].filter((k) => !schema.has(k));
		expect(stale, `keys in config.example.json but NOT in DEFAULT_CONFIG: ${stale.join(", ")}`).toEqual([]);
	});

	it("documents every DEFAULT_CONFIG key (no undocumented settings)", () => {
		const undocumented = [...schema.keys()].filter((k) => !doc.has(k));
		expect(undocumented, `DEFAULT_CONFIG keys missing from config.example.json: ${undocumented.join(", ")}`).toEqual([]);
	});

	it("uses the same types as the schema where keys overlap", () => {
		const mismatches = [...doc.keys()]
			.filter((k) => schema.has(k) && schema.get(k) !== doc.get(k))
			.map((k) => `${k}: example=${doc.get(k)} schema=${schema.get(k)}`);
		expect(mismatches, `type mismatches: ${mismatches.join("; ")}`).toEqual([]);
	});
});


