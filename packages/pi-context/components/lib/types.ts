/**
 * Shared types for the web-search / web-fetch extensions (DESIGN.md §2).
 * Zero-dependency: Node built-ins only.
 */

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	position: number;
}

export type ProviderName = "serpapi" | "brave" | "duckduckgo" | "searxng";

/** Normalized search request handed to a provider. */
export interface SearchRequest {
	query: string;
	maxResults: number;
	/** Only set for providers that require an API key (or SearXNG's base URL). */
	apiKey?: string;
}

/** A search backend. `search` must return normalized results in rank order. */
export interface Provider {
	name: ProviderName;
	displayName: string;
	requiresKey: boolean;
	envVar: string | null;
	search(req: SearchRequest): Promise<SearchResult[]>;
}

/** Runtime configuration, parsed from environment variables (DESIGN.md §7). */
export interface ExtensionConfig {
	maxResults: number;
	maxContentLength: number;
	timeoutMs: number;
	serpapiKey: string;
	braveKey: string;
	searxngUrl: string;
}

/** Structured payload for the web_fetch tool's `details` field. */
export interface FetchResultDetail {
	title: string;
	wordCount: number;
	linkCount: number;
	links: string[];
	truncated: boolean;
}
