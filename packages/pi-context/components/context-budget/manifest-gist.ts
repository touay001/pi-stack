/**
 * Role-aware gist extraction for Living Manifest rows (index.ts manifest table).
 *
 * Old behavior: raw `substring(0, 50)` of the offloaded content — so a row's
 * "gist" was often JSON trace scaffolding (`[{"type":"thinking","thinking":...`)
 * instead of what the turn actually said or returned. This module extracts the
 * first meaningful line per role:
 *   - serialized content blocks (JSON array/object): visible `text` fragments win;
 *     `thinking` is used only when no text exists; bare toolCall rows collapse to
 *     a short "call: <name>" marker instead of dumping their JSON envelope.
 *   - plain text (bash output, prose digests): first non-empty line.
 * Output is whitespace-collapsed and capped at GIST_MAX chars ("..." when cut).
 */

const GIST_MAX = 64;
/** Never feed the parser more than this — offloaded rows are bounded in practice,
 * but a pathological multi-MB string shouldn't stall prompt assembly on JSON.parse. */
const MAX_PARSE_INPUT = 200_000;

function collapse(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

interface Fragments {
	text: string[];
	thinking: string[];
	calls: string[];
}

/** Walk serialized content blocks (depth-bounded) and bucket their payloads. */
function collectFragments(v: unknown, depth: number, out: Fragments): void {
	if (depth > 2 || (out.text.length + out.thinking.length >= 3 && out.calls.length >= 1)) return;
	if (Array.isArray(v)) {
		for (const x of v) collectFragments(x, depth + 1, out);
		return;
	}
	if (!v || typeof v !== "object") return;
	const o = v as Record<string, unknown>;
	const kind = typeof o.type === "string" ? o.type.toLowerCase() : "";
	if (kind === "thinking") {
		// Reasoning blocks keep their payload under `thinking` — bucketed separately so
		// visible text always wins in the join.
		for (const key of ["thinking", "text", "content"]) {
			const val = o[key];
			if (typeof val === "string" && collapse(val)) { out.thinking.push(collapse(val)); break; }
		}
		return; // a thinking block never carries toolCall metadata
	}
	for (const key of ["text", "content"]) {
		const val = o[key];
		if (typeof val === "string" && collapse(val)) out.text.push(collapse(val));
	}
	const callType = typeof o.type === "string" ? o.type.toLowerCase() : "";
	if ((callType === "toolcall" || callType === "tool_call") && typeof o.name === "string" && collapse(o.name)) {
		out.calls.push(collapse(o.name));
	}
}

/** Extract a short, human-readable gist from offloaded turn content. */
export function extractManifestGist(source: string): string {
	const raw = source ?? "";
	if (!raw.trim()) return "(empty)";

	const trimmed = raw.trim();
	if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && trimmed.length < MAX_PARSE_INPUT) {
		try {
			const out: Fragments = { text: [], thinking: [], calls: [] };
			collectFragments(JSON.parse(trimmed), 0, out);
			const frags = (out.text.length > 0 ? out.text : out.thinking).slice(0, 3);
			if (frags.length > 0) return truncate(collapse(frags.join(" ")));
			if (out.calls.length > 0) return `call: ${collapse(out.calls.slice(0, 2).join(", "))}`;
		} catch {
			// Not valid JSON — fall through to plain-text extraction.
		}
	}

	const firstLine = raw.split("\n").map((l) => l.trim()).find(Boolean);
	return truncate(collapse(firstLine ?? raw));
}

function truncate(s: string): string {
	if (s.length <= GIST_MAX) return s;
	return `${s.slice(0, GIST_MAX).trimEnd()}...`;
}
