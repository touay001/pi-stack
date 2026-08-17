/**
 * Pi extension: case-insensitive file resolution for read, edit, write, grep.
 *
 * Intercepts tool calls before execution and rewrites the file path to its
 * actual case on disk. Fixes the "readme.md vs README.md" problem on
 * case-sensitive POSIX filesystems — transparently, with no new tool for the
 * model to learn.
 *
 * Only rewrites when the supplied path doesn't exist as-is but a
 * case-insensitive match does. Exact paths pass through untouched.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, basename, join, isAbsolute, resolve } from "node:path";

/**
 * Resolve a path that may have wrong casing to its actual on-disk form.
 * Walks each path segment against the parent directory's entries.
 * Returns the corrected path, or null if no unique case-insensitive match exists.
 */
function resolveCaseInsensitive(inputPath: string, cwd: string): string | null {
  // Normalize: resolve relative to cwd, expand ~, strip trailing slash
  const abs = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(cwd, inputPath);

  // Fast path: the path exists exactly as typed — nothing to do.
  if (existsSync(abs)) return null;

  // Walk segments. For each segment that doesn't match the directory listing,
  // look for a case-insensitive match.
  const segments = abs.split("/").filter(Boolean);
  const isAbs = abs.startsWith("/");
  let current = isAbs ? "/" : cwd;
  let rebuilt = isAbs ? "" : "";

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const candidate = join(current, seg);

    if (existsSync(candidate)) {
      // Exact match — keep going down.
      current = candidate;
      rebuilt = current;
      continue;
    }

    // Segment doesn't exist exactly. Scan parent for a case-insensitive match.
    let dirEntries: string[];
    try {
      dirEntries = readdirSync(current);
    } catch {
      // Can't read the directory — give up, let the tool fail naturally.
      return null;
    }

    const segLower = seg.toLowerCase();
    const matches = dirEntries.filter(
      (e) => e.toLowerCase() === segLower
    );

    if (matches.length === 0) {
      // No case-insensitive match either — genuinely missing file.
      return null;
    }
    if (matches.length > 1) {
      // Ambiguous (e.g. "Foo.txt" and "foo.txt" both exist) — don't guess.
      return null;
    }

    // Exactly one case-insensitive match — use it.
    current = join(current, matches[0]);
    // Verify it's a file or dir as we descend; last segment may be a file.
    if (i < segments.length - 1) {
      try {
        if (!statSync(current).isDirectory()) {
          // Expected a directory to descend into — bail.
          return null;
        }
      } catch {
        return null;
      }
    }
    rebuilt = current;
  }

  return rebuilt || null;
}

/**
 * Tools whose input has a `path` field that should be case-resolved.
 * `grep` uses `path` for the search root; same treatment applies.
 */
const PATH_TOOLS = new Set(["read", "edit", "write", "grep"]);

export default function caseInsensitiveRead(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => {
    if (!PATH_TOOLS.has(event.toolName)) return;
    const input = event.input as { path?: string };
    if (!input?.path) return;

    const cwd = ctx.cwd;
    const resolved = resolveCaseInsensitive(input.path, cwd);
    if (resolved && resolved !== input.path) {
      // Mutate in place — Pi uses the patched input for execution.
      input.path = resolved;
    }
  });
}
