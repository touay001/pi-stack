/**
 * growth-analyze — post-hoc token-growth analysis over recorded payloads
 * (payload-recorder.ts). One pass per recording, no LLM calls — pure
 * deterministic analysis, matching the stack's philosophy.
 *
 * Reports, per session: per-request totals split system/tools/history,
 * deltas between consecutive requests, big-jump flags (delta > 2x avg AND
 * > 1k — verbatim from catlain/pi-context-manager (MIT), see
 * github.com/catlain/pi-context-manager), and top-N expensive
 * tool calls by (args + result) tokens.
 *
 * Token estimation reuses context-budget/token-counter (model-aware) —
 * no second estimator.
 *
 * Caveats: incremental-payload providers (Anthropic threads, Codex WS)
 * record only the delta, so totals undercount there; llama-swap
 * (OpenAI-compat, full history) is exact. Recordings contain full
 * conversation text — user-only dir outside the repo, pruned at 200 files.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { listRecordings, recordingDir } from "./payload-recorder.js";
import { countTokens } from "./context-budget/token-counter.js";

type Rec = { ts: string; sessionId: string; model: string; payload: { messages?: any[]; tools?: any[] } };

function text(c: any): string {
	if (c == null) return "";
	if (typeof c === "string") return c;
	if (Array.isArray(c)) return c.filter((p: any) => p?.type === "text").map((p: any) => p.text ?? "").join("\n");
	return String(c);
}

function analyze(files: string[]): string {
	const rows: { req: string; model: string; total: number; sys: number; tools: number; hist: number; msgs: number; delta: number }[] = [];
	const expensive = new Map<string, number>();
	let prev = 0;

	for (const f of files) {
		let r: Rec;
		try {
			r = JSON.parse(readFileSync(join(recordingDir(), f), "utf8"));
		} catch {
			continue;
		}
		const msgs = r.payload.messages ?? [];
		const model = r.model;
		const est = (t: string) => countTokens(t, model);

		let sys = 0, toolsTok = 0, hist = 0;
		const results = new Map<string, number>(); // tool_call_id -> result tokens
		for (const m of msgs) {
			if (m.role === "tool") {
				results.set(m.tool_call_id, est(text(m.content)));
				continue;
			}
			const t = est(text(m.content));
			if (m.role === "system" || m.role === "developer") {
				sys += t;
				continue;
			}
			hist += t;
			if (m.role === "assistant") {
				for (const tc of m.tool_calls ?? []) {
					const name = tc.function?.name ?? "?";
					const cost = est(tc.function?.arguments ?? "") + (results.get(tc.id) ?? 0);
					expensive.set(name, (expensive.get(name) ?? 0) + cost);
				}
			}
		}
		toolsTok = (r.payload.tools ?? []).reduce((s: number, t: any) => s + est(JSON.stringify(t)), 0);
		const total = sys + toolsTok + hist;
		rows.push({ req: f.slice(4, 8), model: model.slice(0, 14), total, sys, tools: toolsTok, hist, msgs: msgs.length, delta: prev ? total - prev : 0 });
		prev = total;
	}
	if (!rows.length) return "No recordings (or none match) — toggle with /payload-record.";

	const avg = rows.reduce((s, r) => s + Math.max(0, r.delta), 0) / Math.max(1, rows.length - 1);
	const jumps = rows.filter((r) => r.delta > 2 * avg && r.delta > 1000);
	const top = [...expensive.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

	const L = [
		`Payload growth — ${rows.length} requests`,
		"=".repeat(72),
		`  ${"Req".padEnd(6)}${"Model".padEnd(16)}${"Total".padStart(8)}${"Sys".padStart(7)}${"Tools".padStart(7)}${"Hist".padStart(7)}${"Δ".padStart(8)}${"Msgs".padStart(6)}`,
		...rows.map((r) => `  ${r.req.padEnd(6)}${r.model.padEnd(16)}${String(r.total).padStart(8)}${String(r.sys).padStart(7)}${String(r.tools).padStart(7)}${String(r.hist).padStart(7)}${(r.delta > 0 ? "+" : "") + r.delta}  ${String(r.msgs).padStart(5)}`),
		"",
		`  avg Δ/req: ${Math.round(avg)} · max: ${Math.max(...rows.map((r) => r.delta))}`,
		jumps.length ? `  ⚡ big jumps (>2x avg): ${jumps.map((j) => `req-${j.req} (+${j.delta})`).join(", ")}` : "  no big jumps",
		"",
		`  top expensive tool calls (args+result):`,
		...top.map(([n, t]) => `    ${n.padEnd(24)} ${t}`),
	];
	return L.join("\n");
}

// --- messages action: locate individual messages across recordings ---------

export type MsgFilters = {
	msgRange?: string;
	keyword?: string;
	toolName?: string;
	limit?: number;
};

type FlatMsg = { req: string; idx: number; role: string; tok: number; preview: string };

function preview(t: string): string {
	const s = t.replace(/\s+/g, " ").trim();
	return s.length > 160 ? s.slice(0, 157) + "..." : s;
}

function nameMatches(pattern: string, name: string): boolean {
	if (!pattern.includes("*")) return name === pattern;
	const re = new RegExp(
		"^" + pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
	);
	return re.test(name);
}

function sliceByRange<T>(items: T[], range: string | undefined): T[] {
	if (!range) return items;
	const last = range.match(/^last:(\d+)$/);
	if (last) return items.slice(-Math.max(1, parseInt(last[1], 10)));
	const first = range.match(/^first:(\d+)$/);
	if (first) return items.slice(0, Math.max(1, parseInt(first[1], 10)));
	const span = range.match(/^(\d+)-(\d+)$/);
	if (span) return items.slice(parseInt(span[1], 10), parseInt(span[2], 10) + 1);
	const one = range.match(/^(\d+)$/);
	if (one) return items.slice(parseInt(one[1], 10), parseInt(one[1], 10) + 1);
	return items;
}

/** Load parsed recordings in file order; skips unreadable files. */
export function loadRecords(files: string[]): { req: string; r: Rec }[] {
	const out: { req: string; r: Rec }[] = [];
	for (const f of files) {
		try {
			out.push({ req: f.slice(4, 8), r: JSON.parse(readFileSync(join(recordingDir(), f), "utf8")) });
		} catch {
			continue;
		}
	}
	return out;
}

export function analyzeMessages(entries: { req: string; r: Rec }[], f: MsgFilters = {}): string {
	const kw = f.keyword?.toLowerCase();
	const rows: FlatMsg[] = [];
	for (const { req, r } of entries) {
		const msgs = r.payload.messages ?? [];
		const toolNames = new Map<string, string>();
		for (const m of msgs) {
			if (m.role === "assistant") {
				for (const tc of m.tool_calls ?? []) toolNames.set(tc.id, tc.function?.name ?? "?");
			}
		}
		msgs.forEach((m: any, idx: number) => {
			const body = text(m.content);
			const argsTok =
				m.role === "assistant"
					? (m.tool_calls ?? []).reduce(
							(s: number, tc: any) => s + countTokens(tc.function?.arguments ?? "", r.model),
							0,
						)
					: 0;
			const tok = countTokens(body, r.model) + argsTok;
			let match = true;
			if (kw) {
				match =
					body.toLowerCase().includes(kw) ||
					(m.tool_calls ?? []).some((tc: any) => (tc.function?.name ?? "").toLowerCase().includes(kw));
			}
			if (match && f.toolName) {
				match =
					(m.role === "tool" && nameMatches(f.toolName, toolNames.get(m.tool_call_id) ?? "")) ||
					(m.role === "assistant" &&
						(m.tool_calls ?? []).some((tc: any) => nameMatches(f.toolName, tc.function?.name ?? "")));
			}
			if (match) {
				rows.push({ req, idx, role: m.role, tok, preview: preview(body || JSON.stringify(m.tool_calls ?? [])) });
			}
		});
	}
	const ranged = sliceByRange(rows, f.msgRange);
	const limit = f.limit ?? 25;
	const shown = ranged.slice(0, limit);
	const L = [
		`Payload messages — ${ranged.length} match${ranged.length === 1 ? "" : "es"}` +
			(f.keyword ? ` (keyword "${f.keyword}")` : "") +
			(f.toolName ? ` (tool ${f.toolName})` : "") +
			(f.msgRange ? ` (range ${f.msgRange})` : ""),
		"=".repeat(72),
		...shown.map((m) => `  req-${m.req} #${String(m.idx).padEnd(4)} ${m.role.padEnd(10)} ${String(m.tok).padStart(7)} tok  ${m.preview}`),
	];
	if (!shown.length) L.push("  (no matching messages)");
	if (ranged.length > shown.length) L.push(`  … ${ranged.length - shown.length} more (raise limit)`);
	return L.join("\n");
}

export function growthAnalyze(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "payload_growth",
		label: "Payload growth analysis",
		description: "Analyze recorded provider payloads: per-request token totals (system/tools/history), growth deltas, big-jump flags, top expensive tool calls. action=messages locates individual messages by range/keyword/tool name. Requires /payload-record ON during the session.",
		parameters: {
			type: "object",
			properties: {
				sessionId: { type: "string", description: "Only analyze this session (default: all recordings)" },
				action: {
					type: "string",
					enum: ["growth", "messages"],
					description: "growth (default): per-request token table. messages: locate individual messages.",
				},
				msgRange: { type: "string", description: "messages only: last:N | first:N | A-B | N (0-based indices)" },
				keyword: { type: "string", description: "messages only: case-insensitive substring in content or tool name" },
				toolName: { type: "string", description: "messages only: tool name, * globs allowed (e.g. code_graph*)" },
				limit: { type: "number", description: "messages only: max rows shown (default 25)" },
			},
			required: [],
		},
		async execute(_id, params: any) {
			const files = listRecordings().filter((f) => {
				if (!params?.sessionId) return true;
				try {
					return JSON.parse(readFileSync(join(recordingDir(), f), "utf8")).sessionId === params.sessionId;
				} catch {
					return false;
				}
			});
			if (params?.action === "messages") {
				return {
					content: [
						{
							type: "text",
							text: analyzeMessages(loadRecords(files), {
								msgRange: params.msgRange,
								keyword: params.keyword,
								toolName: params.toolName,
								limit: params.limit,
							}),
						},
					],
					details: {},
				};
			}
			return { content: [{ type: "text", text: analyze(files) }], details: {} };
		},
	});
}
