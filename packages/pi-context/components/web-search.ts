/**
 * Web Search — `web_search` tool (DESIGN.md §3.1).
 *
 * Standalone replacement for the Ollama-backed @ollama/pi-web-search package:
 * real web search over plain HTTP, zero external dependencies (Node built-ins),
 * multiple providers with keyless defaults so it works out of the box.
 *
 * Provider resolution order: explicit `provider` param → SEARCH_PROVIDER env
 * var → auto (searxng if SEARXNG_URL is set, else duckduckgo). See lib/config.ts.
 *
 * Loaded via the root package.json "pi"→"extensions" manifest.
 * API contract per ToolDefinition: parameters are a hand-written JSON schema;
 * execute(toolCallId, params, signal, onUpdate) → { content, details }.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { apiKeyFor, loadConfig, MAX_RESULTS_CAP, resolveProvider } from "./lib/config.js";

/** Explicit details shape so every execute() branch returns one uniform type (AgentToolResult contract). */
interface SearchDetails {
	results: Array<{ title: string; url: string; snippet: string }>;
	provider: string;
	totalResults: number;
}

function searchDetail(results: SearchDetails["results"], providerName: string): SearchDetails {
	return { results, provider: providerName, totalResults: results.length };
}

/** DESIGN.md §3.1 — formatted text block for the agent's context. */
function formatSearchResults(results: { title: string; url: string; snippet: string }[], provider: string): string {
	const lines = [`Search Results (provider: ${provider}, ${results.length} results):`, ""];
	results.forEach((r, i) => {
		lines.push(`${i + 1}. ${r.title}`);
		lines.push(`   URL: ${r.url}`);
		if (r.snippet) lines.push(`   Snippet: ${r.snippet}`);
		lines.push("");
	});
	return lines.join("\n").trimEnd();
}

export function webSearch(pi: ExtensionAPI): void {
	const config = loadConfig();

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web in real time. Providers: duckduckgo (default, no key), searxng (set SEARXNG_URL), " +
			"brave (BRAVE_API_KEY), serpapi (SERPAPI_KEY). Returns ranked results with title, URL and snippet.",
		promptSnippet: "web_search — real-time web search (keyless by default)",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "The search query to execute." },
				max_results: {
					type: "number",
					description: `Maximum number of results (default ${config.maxResults}, hard cap ${MAX_RESULTS_CAP}).`,
				},
				provider: {
					type: "string",
					enum: ["serpapi", "brave", "duckduckgo", "searxng"],
					description: "Search provider override. Default: auto (searxng if configured, else duckduckgo).",
				},
			},
			required: ["query"],
		} as const,

		async execute(_toolCallId, params, signal) {
			const query = (params.query ?? "").trim();
			if (!query) {
				return {
					content: [{ type: "text", text: "Error: search query cannot be empty." }],
					details: searchDetail([], "none"),
				};
			}

			let provider;
			try {
				provider = resolveProvider(params.provider, config);
			} catch (e: any) {
				return {
					content: [{ type: "text", text: `Search failed: ${e.message}` }],
					details: searchDetail([], params.provider ?? "auto"),
				};
			}

			const maxResults = Math.min(Math.max(Math.floor(params.max_results ?? config.maxResults), 1), MAX_RESULTS_CAP);

			try {
				if (signal?.aborted) throw new Error("Aborted before the request started.");
				const results = await provider.search({ query, maxResults, apiKey: apiKeyFor(provider, config) });

				if (results.length === 0) {
					return {
						content: [
							{ type: "text", text: `No results found for "${query}" (provider: ${provider.name}).` },
						],
						details: searchDetail([], provider.name),
					};
				}

				return {
					content: [{ type: "text", text: formatSearchResults(results, provider.displayName) }],
					details: searchDetail(results, provider.name),
				};
			} catch (e: any) {
				const msg = e?.name === "AbortError" ? `Search aborted.` : `Search failed (${provider.name}): ${e?.message ?? String(e)}`;
				return {
					content: [{ type: "text", text: msg }],
					details: searchDetail([], provider.name),
				};
			}
		},
	});
}
