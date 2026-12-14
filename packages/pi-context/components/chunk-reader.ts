/**
 * Chunk Reader — `read_file_chunk` tool.
 *
 * Second half of the source-analysis protocol (see ~/.pi/agent/SYSTEM.md):
 * once map_project_structure has located the relevant files, this is how
 * large ones get read — as bounded line slices, never whole-file dumps.
 * A 2 GB log must not cost 2 GB of RAM (or a full context window) to peek
 * at line 500.
 *
 * Implementation notes:
 *   - Streams via readline over createReadStream: only the requested
 *     window is ever held in memory. Skipping to startLine costs I/O
 *     only, not memory.
 *   - Hard byte cap on the returned chunk (~48 KB) even if lineLimit
 *     would allow more — the result lands in the LLM context, and these
 *     models run -c 32768 behind llama-swap.
 *   - Destroys the stream the moment the window is complete.
 *   - Binary guard: a NUL byte in any streamed line aborts with an error
 *     instead of pouring mojibake into context.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 * API contract per ToolDefinition: parameters (TypeBox-style JSON schema,
 * hand-written — runtime bare-specifier imports don't resolve here),
 * execute(toolCallId, params, signal, onUpdate, ctx) → { content, details }.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

/** Returned chunk can't exceed this many bytes of text (context guard). */
const BYTE_CAP = 48 * 1024;
/** Clamp: no matter what the model asks, never more than this many lines. */
const LINE_LIMIT_CAP = 1000;

interface ChunkResult {
	/** Why the read stopped — null means the stream ran to natural EOF. */
	stopCause: "limit" | "bytes" | "abort" | null;
	binary: boolean;
	text: string;
	startLine: number;
	endLine: number; // last line returned (startLine - 1 if window empty)
	/** Line count of the whole file — only known on natural EOF. */
	totalLines?: number;
}

/**
 * Stream `startLine..startLine+lineLimit-1` (1-indexed) from `file`.
 * Memory holds only the collected window. Respects an abort signal.
 */
async function readWindow(
	file: string,
	startLine: number,
	lineLimit: number,
	signal?: AbortSignal
): Promise<ChunkResult> {
	const stream = createReadStream(file, { encoding: "utf8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });

	const lines: string[] = [];
	let current = 0; // lines streamed so far (whole file, incl. skipped)
	let bytes = 0;
	let stopCause: ChunkResult["stopCause"] = null;
	let binary = false;

	try {
		for await (const line of rl) {
			current++;
			if (line.includes("\0")) {
				binary = true;
				break;
			}
			if (current < startLine) continue;
			if (lines.length >= lineLimit) {
				stopCause = "limit";
				break;
			}
			bytes += line.length + 1;
			lines.push(line);
			if (bytes >= BYTE_CAP) {
				stopCause = "bytes";
				break;
			}
			if (signal?.aborted) {
				stopCause = "abort";
				break;
			}
		}
		// Loop ended without an explicit break ⇒ natural EOF. `current`
		// then equals the file's total line count.
	} finally {
		rl.close();
		stream.destroy();
	}

	return {
		stopCause,
		binary,
		text: lines.join("\n"),
		startLine,
		endLine: startLine + lines.length - 1,
		// On EOF, `current` counted every line of the file.
		...(stopCause === null ? { totalLines: current } : {}),
	};
}

// ─── Tool ───────────────────────────────────────────────────────────────────

export function chunkReader(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "read_file_chunk",
		label: "Read chunk",
		description:
			"Reads a bounded line-range slice of a file (streaming, memory-safe, ~48KB output cap). " +
			"Use instead of whole-file reads for large files — logs, data dumps, long scripts — " +
			"or to page through a file identified by map_project_structure. " +
			"Returns the next start line so paging is seamless.",
		promptSnippet:
			"read_file_chunk — line-range slice of a large file (bounded, memory-safe pagination)",
		promptGuidelines: [
			"For large files, read targeted line ranges with read_file_chunk instead of whole-file reads; continue from the returned nextStartLine.",
		],
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Relative or absolute path to the target file." },
				startLine: { type: "number", description: "First line to return, 1-indexed (default 1)." },
				lineLimit: { type: "number", description: "Max lines in this chunk (default 200, hard cap 1000)." },
			},
			required: ["path"],
		} as const,

		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionToolContext) {
			if (!params.path?.trim()) {
				return { content: [{ type: "text", text: "Error: path required." }], details: undefined };
			}
			const file = resolve(ctx.cwd, params.path.trim());
			const startLine = Math.max(1, Math.floor(params.startLine ?? 1));
			const lineLimit = Math.min(Math.max(Math.floor(params.lineLimit ?? 200), 1), LINE_LIMIT_CAP);

			// Existence/type check up front for a clean, specific error.
			try {
				const st = await stat(file);
				if (!st.isFile()) {
					return { content: [{ type: "text", text: `Error: '${file}' is not a regular file.` }], details: undefined };
				}
				if (st.size === 0) {
					return {
						content: [{ type: "text", text: `(empty file: ${params.path.trim()})` }],
						details: { startLine: 1, endLine: 0, totalLines: 0 },
					};
				}
			} catch (e: any) {
				return { content: [{ type: "text", text: `Error: cannot access '${file}' (${e.code ?? e.message}).` }], details: undefined };
			}

			let result: ChunkResult;
			try {
				result = await readWindow(file, startLine, lineLimit, signal);
			} catch (e: any) {
				return { content: [{ type: "text", text: `Error reading chunk from '${file}': ${e.message}` }], details: undefined };
			}

			if (result.binary) {
				return {
					content: [{ type: "text", text: `Error: '${params.path.trim()}' looks binary (NUL byte) — refusing to dump it into context.` }],
					details: { startLine, binary: true },
				};
			}

			if (result.text === "" && result.stopCause === null) {
				// Streamed the whole file without collecting anything:
				// startLine is past EOF.
				return {
					content: [
						{
							type: "text",
							text: `No lines at startLine ${startLine} — file has ${result.totalLines ?? 0} lines.`,
						},
					],
					details: { startLine, endLine: startLine - 1, totalLines: result.totalLines },
				};
			}

			const atEof = result.stopCause === null;
			const nextStartLine = atEof ? null : result.endLine + 1;
			const metrics = [
				`lines ${result.startLine}-${result.endLine}`,
				atEof
					? `end of file (${result.totalLines} lines total)`
					: `nextStartLine: ${nextStartLine}`,
				result.stopCause === "bytes" ? "byte cap reached — continue with the next chunk" : null,
				result.stopCause === "abort" ? "aborted" : null,
			].filter(Boolean);

			return {
				content: [{ type: "text", text: `${result.text}\n\n─ chunk: ${metrics.join(", ")}` }],
				details: {
					startLine: result.startLine,
					endLine: result.endLine,
					nextStartLine,
					totalLines: result.totalLines,
					stopCause: result.stopCause,
				},
			};
		},
	});
}
