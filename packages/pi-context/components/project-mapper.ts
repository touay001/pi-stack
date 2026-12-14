/**
 * Project Mapper — `map_project_structure` tool.
 *
 * First move of the source-analysis protocol (see ~/.pi/agent/SYSTEM.md):
 * the model must locate relevant files from a lightweight tree instead of
 * reading source files blind. This tool produces that tree — a compact,
 * strictly capped, plain-text directory listing that costs a few hundred
 * tokens even in huge projects, never a few thousand.
 *
 * Everything is capped so the output can't flood a small context window
 * (the models here run -c 32768 behind llama-swap):
 *   - depth cap (default 4)          → deep trees stay shallow
 *   - total entry cap (default 500)  → hard stop with a truncation notice
 *   - per-directory file cap (50)    → `… +N files` instead of a wall
 *   - big files annotated `[412K]`   → signals "use read_file_chunk, not read"
 *
 * Pure Node walk — no child_process, no git dependency. Works in any
 * directory, deterministic, no quoting/injection surface. Git-aware
 * trimming is deliberately skipped: the ignore list below covers the
 * noise gitignore usually handles, and untracked files are often exactly
 * what the model is looking for. Symlinks are listed (with an `@` marker)
 * but never followed, so the walk can't cycle.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 * API contract per ToolDefinition: parameters (TypeBox-style JSON schema,
 * hand-written — runtime bare-specifier imports don't resolve here),
 * execute(toolCallId, params, signal, onUpdate, ctx) → { content, details }.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

// ─── Caps & filters ─────────────────────────────────────────────────────────

/** Directories never worth showing: VCS, deps, build output, caches. */
const IGNORE_DIRS = new Set([
	".git", ".hg", ".svn",
	"node_modules", "bower_components", "vendor",
	"dist", "build", "out", "target", "bin", "obj",
	".next", ".nuxt", ".output", ".turbo", ".parcel-cache", ".vite",
	"coverage", ".nyc_output",
	"__pycache__", ".venv", "venv", "env", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
	".gradle", ".terraform", ".idea",
	"site-packages",
]);

/** Files above this size get a `[412K]` suffix — a hint to chunk-read. */
const BIG_FILE_BYTES = 100 * 1024;
/** Max files listed inside a single directory before `… +N files`. */
const PER_DIR_FILE_CAP = 50;

function humanSize(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}M`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)}K`;
	return `${bytes}B`;
}

// ─── Walk ───────────────────────────────────────────────────────────────────

interface WalkStats {
	lines: number; // tree lines emitted so far (against the entry cap)
	dirs: number;
	files: number;
	truncated: boolean;
}

/**
 * Depth-first walk emitting indented lines: directories first (recursed
 * into), then files, both alphabetical — the order a reader scans
 * structure with. Mutates `stats`; appends to `out`.
 */
async function walk(
	dir: string,
	depth: number,
	maxDepth: number,
	maxEntries: number,
	showHidden: boolean,
	indent: string,
	stats: WalkStats,
	out: string[]
): Promise<void> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (e: any) {
		out.push(`${indent}[unreadable: ${e.code ?? e.message}]`);
		return;
	}

	const visible = entries
		.filter((e) => showHidden || !e.name.startsWith("."))
		.filter((e) => !(e.isDirectory() && IGNORE_DIRS.has(e.name)));

	const dirs = visible.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
	const files = visible.filter((e) => !e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
	const shownFiles = files.slice(0, PER_DIR_FILE_CAP);

	for (const d of dirs) {
		if (stats.lines >= maxEntries) {
			stats.truncated = true;
			return;
		}
		stats.lines++;
		stats.dirs++;
		out.push(`${indent}${d.name}/`);
		if (depth + 1 < maxDepth) {
			await walk(join(dir, d.name), depth + 1, maxDepth, maxEntries, showHidden, `${indent}  `, stats, out);
		} else {
			// At the depth limit: probe one level for an entry count, so the
			// model knows whether drilling down is worthwhile.
			let count = 0;
			try {
				count = (await readdir(join(dir, d.name))).length;
			} catch {
				/* unreadable — a bare slash is fine */
			}
			if (count > 0 && stats.lines < maxEntries) {
				stats.lines++;
				out.push(`${indent}  … (${count} entries — map this subdirectory to see them)`);
			}
		}
	}

	for (const f of shownFiles) {
		if (stats.lines >= maxEntries) {
			stats.truncated = true;
			return;
		}
		stats.lines++;
		stats.files++;
		if (f.isSymbolicLink()) {
			out.push(`${indent}${f.name} @`);
			continue;
		}
		let suffix = "";
		try {
			const st = await stat(join(dir, f.name));
			if (st.size >= BIG_FILE_BYTES) suffix = ` [${humanSize(st.size)}]`;
		} catch {
			/* stat failed — list the name without a size */
		}
		out.push(`${indent}${f.name}${suffix}`);
	}

	const skipped = files.length - shownFiles.length;
	if (skipped > 0 && stats.lines < maxEntries) {
		stats.lines++;
		out.push(`${indent}… +${skipped} more files`);
	}
}

// ─── Tool ───────────────────────────────────────────────────────────────────

export function projectMapper(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "map_project_structure",
		label: "Map project",
		description:
			"Lightweight directory tree of a project (dirs + file names, strictly capped, no file contents). " +
			"ALWAYS call this before reading source files, to locate the 1-2 files that matter instead of " +
			"opening them blind. Then read selectively (read_file_chunk for large files).",
		promptSnippet:
			"map_project_structure — capped directory tree to locate relevant files before reading anything",
		promptGuidelines: [
			"Before reading source files in an unfamiliar project, call map_project_structure and pick the 1-2 files that matter from the tree — never read files blind.",
			"Files annotated with a size like [412K] are large: read them with read_file_chunk slices, not whole-file reads.",
		],
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Directory to map (default: project root / cwd). Re-map a subdirectory to see deeper levels.",
				},
				maxDepth: { type: "number", description: "Max directory depth to show (default 4, max 8)." },
				maxEntries: { type: "number", description: "Hard cap on tree lines before truncation (default 500)." },
				showHidden: { type: "boolean", description: "Include dotfiles/dotdirs (default false)." },
			},
		} as const,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const root = resolve(ctx.cwd, params.path ?? ".");
			const maxDepth = Math.min(Math.max(params.maxDepth ?? 4, 1), 8);
			const maxEntries = Math.min(Math.max(params.maxEntries ?? 500, 50), 2000);
			const showHidden = params.showHidden === true;

			// Validate root before walking — readdir on a file throws ENOTDIR
			// and a clearer message beats a one-line "[unreadable]" tree.
			try {
				const st = await stat(root);
				if (!st.isDirectory()) {
					return { content: [{ type: "text", text: `Error: '${root}' is a file, not a directory.` }], details: undefined };
				}
			} catch (e: any) {
				return { content: [{ type: "text", text: `Error: cannot access '${root}' (${e.code ?? e.message}).` }], details: undefined };
			}

			const stats: WalkStats = { lines: 0, dirs: 0, files: 0, truncated: false };
			const out: string[] = [];
			await walk(root, 0, maxDepth, maxEntries, showHidden, "", stats, out);

			const rel = relative(ctx.cwd, root) || ".";
			const header = `${rel} — ${stats.dirs} dirs, ${stats.files} files shown` +
				(stats.truncated ? ` (TRUNCATED at ${maxEntries} lines)` : "");
			const footer = stats.truncated
				? `\n… truncated — re-run with a narrower path or a lower maxDepth.`
				: "";
			const hint = `\nNext: read only the 1-2 relevant files; large files ([size]) via read_file_chunk.`;

			return {
				content: [{ type: "text", text: `${header}\n${out.join("\n")}${footer}${hint}` }],
				details: { root, dirs: stats.dirs, files: stats.files, truncated: stats.truncated },
			};
		},
	});
}
