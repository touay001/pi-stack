/**
 * Web Fetch — `web_fetch` tool (DESIGN.md §3.2).
 *
 * Standalone companion to web-search.ts: fetch a URL over plain HTTP and
 * extract readable text + links, zero external dependencies (Node built-ins).
 * No JS rendering in v1 (non-goal per DESIGN.md §1.3) — server-rendered pages only.
 *
 * Loaded via the root package.json "pi"→"extensions" manifest.
 * API contract per ToolDefinition: parameters are a hand-written JSON schema;
 * execute(toolCallId, params, signal, onUpdate) → { content, details }.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./lib/config.js";
import { decodeEntities, fetchGuardedPage } from "./lib/http.js";
import { envAllowsPrivate } from "./lib/net-guard.js";
import type { FetchResultDetail } from "./lib/types.js";

/** Binary file types we refuse to pour into context (DESIGN.md §5.2). */
const UNSUPPORTED_EXT = new Set([
	"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
	"zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
	"exe", "msi", "dmg", "iso", "apk", "deb", "rpm",
	"mp3", "wav", "flac", "ogg", "mp4", "mkv", "avi", "mov", "wmv",
	"png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff",
]);

const MAX_DISPLAY_LINKS = 25; // keep the formatted block context-light

/** DESIGN.md §5.2 — strip noise, prefer main/article, tags → text. */
function extractText(html: string): { title: string; content: string } {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

	let body = html;

	// 1. Remove non-content elements entirely (their text is noise).
	for (const tag of ["script", "style", "noscript", "svg", "template"]) {
		body = body.replace(new RegExp(`<${tag}[\\s\\S]*?</${tag}>`, "gi"), "");
	}
	for (const tag of ["nav", "footer", "header", "aside"]) {
		body = body.replace(new RegExp(`<${tag}[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "");
	}

	// 2. Heuristic: prefer <main>, then <article>, else the whole document.
	const mainMatch = body.match(/<main[^>]*>([\s\S]*)<\/main>/i) ?? body.match(/<article[^>]*>([\s\S]*)<\/article>/i);
	if (mainMatch) body = mainMatch[1];

	// 3. Block boundaries → newlines; then strip whatever tags remain.
	body = body.replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n");
	const text = decodeEntities(body.replace(/<[^>]*>/g, " "));

	// 4. Normalize whitespace: tidy lines, collapse blank runs.
	return { title, content: normalizeWhitespace(text) };
}

function normalizeWhitespace(text: string): string {
	return text
		.split("\n")
		.map((l) => l.replace(/\s+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** DESIGN.md §5.2 — hrefs resolved to absolute URLs, deduped in order. */
function extractLinks(html: string, baseUrl: string): string[] {
	const seen = new Set<string>();
	const links: string[] = [];
	const re = /<a[^>]*href=["']([^"']+)["']/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) !== null) {
		try {
			const abs = new URL(m[1], baseUrl);
			if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
			if (!seen.has(abs.toString())) {
				seen.add(abs.toString());
				links.push(abs.toString());
			}
		} catch {
			/* malformed href — skip */
		}
	}
	return links;
}

/** DESIGN.md §3.2 — formatted text block for the agent's context. */
function formatFetchResult(opts: { title: string; content: string; truncated: boolean; links: string[] }): string {
	const { title, content, truncated, links } = opts;
	const shown = links.slice(0, MAX_DISPLAY_LINKS);
	const lines = [
		title ? `Title: ${title}` : "Title: (none)",
		"",
		"Content:",
		content || "(no readable text extracted — the page may be JavaScript-rendered.)",
		truncated ? "\n…[content truncated]" : "",
		"",
		`Links found (${links.length}${links.length > shown.length ? `, showing first ${shown.length}` : ""}):`,
		...shown.map((l) => `  - ${l}`),
	];
	return lines.join("\n").trimEnd();
}

export function webFetch(pi: ExtensionAPI): void {
	const config = loadConfig(); // parsed once, from the environment

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a URL and extract its readable text content plus links. Server-rendered HTML only — no JavaScript rendering. Refuses non-public targets (loopback, RFC1918, link-local/metadata, .local/.internal) and caps the downloaded body; set PI_WEB_ALLOW_PRIVATE=1 when you deliberately want a LAN doc site.",
		promptSnippet: "web_fetch — fetch a page, get clean text + links (no JS rendering)",
		parameters: {
			type: "object",
			properties: {
				url: { type: "string", description: "URL to fetch and extract content from." },
				max_content_length: {
					type: "number",
					description: `Max extracted text length in characters (default ${config.maxContentLength}).`,
				},
			},
			required: ["url"],
		} as const,

		async execute(_toolCallId, params, signal) {
			const rawUrl = (params.url ?? "").trim();
			if (!rawUrl) {
				return {
					content: [{ type: "text", text: "Error: URL cannot be empty." }],
					details: emptyFetchDetail(),
				};
			}

			let parsed: URL;
			try {
				parsed = new URL(rawUrl);
			} catch {
				return {
					content: [{ type: "text", text: `Error: invalid URL format — '${rawUrl}'.` }],
					details: emptyFetchDetail(),
				};
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return {
					content: [{ type: "text", text: `Error: only http/https URLs are supported (got ${parsed.protocol}).` }],
					details: emptyFetchDetail(),
				};
			}

			const ext = parsed.pathname.split(".").pop()?.toLowerCase() ?? "";
			if (UNSUPPORTED_EXT.has(ext)) {
				return {
					content: [{ type: "text", text: `Error: unsupported file type '.${ext}' — only HTML pages are supported.` }],
					details: emptyFetchDetail(),
				};
			}

			const maxLen = Math.min(Math.max(Math.floor(params.max_content_length ?? config.maxContentLength), 200), 100_000);

			let html: string;
			try {
				if (signal?.aborted) throw new Error("Aborted before the request started.");
				// Guarded, not fetchWithRetry: this URL is model-supplied, so the target is
				// validated (and revalidated on every redirect hop) and the body is capped.
				const page = await fetchGuardedPage(parsed.toString(), {
					timeoutMs: config.timeoutMs,
					signal,
					allowPrivate: envAllowsPrivate(),
				});
				html = page.body;
			} catch (e: any) {
				return {
					content: [{ type: "text", text: friendlyFetchError(e, parsed.hostname) }],
					details: emptyFetchDetail(),
				};
			}

			const { title, content } = extractText(html);
			const truncated = content.length > maxLen;
			const clipped = truncated ? `${content.slice(0, maxLen)}…` : content;
			const links = extractLinks(html, parsed.toString());
			const wordCount = clipped.trim() ? clipped.trim().split(/\s+/).length : 0;

			const text = formatFetchResult({ title, content: clipped, truncated, links });
			return {
				content: [{ type: "text", text }],
				details: { title, wordCount, linkCount: links.length, links, truncated },
			};
		},
	});
}

/** Structured no-op payload for error paths (AgentToolResult requires `details`). */
function emptyFetchDetail(): FetchResultDetail {
	return { title: "", wordCount: 0, linkCount: 0, links: [], truncated: false };
}

/** DESIGN.md §6.2 — map low-level failures to actionable messages. */
function friendlyFetchError(e: any, host: string): string {
	const msg = String(e?.message ?? e);
	if (e?.name === "AbortError") return `Fetch aborted.`;
	if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
		return `Fetch failed: could not connect to ${host}. Check if the site is reachable.`;
	}
	if (/refused:/i.test(msg)) return `Fetch refused: ${msg}`; // SSRF guard (lib/net-guard.ts)
	if (/not textual|byte limit/i.test(msg)) return `Fetch failed (${host}): ${msg}`;
	if (/HTTP 403/.test(msg)) return "Fetch failed: access denied (403). The site may block automated fetches.";
	if (/HTTP 404/.test(msg)) return `Fetch failed: page not found (404) at ${host}.`;
	return `Fetch failed (${host}): ${msg}`;
}
