/**
 * Configuration + search-provider registry for the web extensions (DESIGN.md §4, §5.4).
 * Zero-dependency: Node built-ins only.
 *
 * Provider resolution order (web_search):
 *   1. explicit `provider` parameter on the tool call
 *   2. SEARCH_PROVIDER env var
 *   3. auto — searxng if SEARXNG_URL is set, else duckduckgo (keyless by default:
 *      serpapi/brave would just fail without keys)
 */
import { decodeEntities, fetchWithRetry, readBodyCapped } from "./http.js";
import type { ExtensionConfig, Provider, ProviderName, SearchRequest, SearchResult } from "./types.js";

export const MAX_RESULTS_CAP = 20; // DESIGN.md §8.1: max_results is capped to 20
const SNIPPET_MAX = 200; // DESIGN.md §5.1 normalizeResults

function clean(s: unknown): string {
	return typeof s === "string" ? decodeEntities(s).replace(/\s+/g, " ").trim() : "";
}

/** Clamp + sanitize a search result into the normalized shape. */
export function normalizeResult(raw: any, index: number): SearchResult | null {
	const url = clean(raw?.url ?? raw?.link ?? "");
	if (!/^https?:\/\//i.test(url)) return null; // drop junk entries with no usable URL
	return {
		title: clean(raw?.title) || "(untitled)",
		url,
		snippet: (clean(raw?.snippet ?? raw?.description) || "").slice(0, SNIPPET_MAX),
		position: Number.isFinite(Number(raw?.position)) ? Number(raw.position) : index + 1,
	};
}

// ─── Providers ──────────────────────────────────────────────────────────────

const serpapi: Provider = {
	name: "serpapi",
	displayName: "SerpAPI (Google)",
	requiresKey: true,
	envVar: "SERPAPI_KEY",
	async search(req) {
		const url = new URL("https://serpapi.com/search");
		url.searchParams.set("engine", "google");
		url.searchParams.set("q", req.query);
		url.searchParams.set("num", String(req.maxResults));
		if (req.apiKey) url.searchParams.set("api_key", req.apiKey);

		const res = await fetchWithRetry(url.toString(), { timeoutMs: 15000 });
		let data: any;
		try {
			data = await res.json();
		} catch {
			throw new Error(`SerpAPI returned a non-JSON response (check SERPAPI_KEY)`);
		}
		if (data?.error) throw new Error(`SerpAPI error: ${String(data.error).slice(0, 200)}`);
		const rows = Array.isArray(data?.organic_results) ? data.organic_results : [];
		return rows.map((r: any, i: number) => normalizeResult(r, i)).filter(Boolean) as SearchResult[];
	},
};

const brave: Provider = {
	name: "brave",
	displayName: "Brave Search",
	requiresKey: true,
	envVar: "BRAVE_API_KEY",
	async search(req) {
		const url = new URL("https://api.search.brave.com/res/v1/web/search");
		url.searchParams.set("q", req.query);
		url.searchParams.set("count", String(req.maxResults));

		if (!req.apiKey) throw new Error("API key required for brave. Set BRAVE_API_KEY.");
		const res = await fetchWithRetry(url.toString(), {
			timeoutMs: 15000,
			headers: { "X-Subscription-Token": req.apiKey },
		});
		let data: any;
		try {
			data = await res.json();
		} catch {
			throw new Error(`Brave returned a non-JSON response (check BRAVE_API_KEY)`);
		}
		const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
		return rows.map((r: any, i: number) => normalizeResult(r, i)).filter(Boolean) as SearchResult[];
	},
};

/** Decode DDG's redirect wrapper (//duckduckgo.com/l/?uddg=<urlencoded>) to the real URL. */
function unwrapDdgHref(href: string): string {
	try {
		const abs = new URL(href, "https://html.duckduckgo.com");
		if (abs.hostname.endsWith("duckduckgo.com") && abs.pathname === "/l/") {
			const target = abs.searchParams.get("uddg");
			if (target) return decodeURIComponent(target);
		}
		return abs.toString();
	} catch {
		return href;
	}
}

/**
 * True for DDG-internal hrefs — ad trackers (/y.js?ad_domain=…), self-links.
 * Organic results always leave via the /l/?uddg= wrapper, so anything else on a
 * duckduckgo.com host is an ad or internal link and must not reach the agent.
 */
function isDdgAdOrInternal(rawHref: string): boolean {
	try {
		const abs = new URL(decodeEntities(rawHref), "https://html.duckduckgo.com");
		return abs.hostname.endsWith("duckduckgo.com") && !abs.pathname.startsWith("/l/");
	} catch {
		return true; // unparseable href → drop the result rather than emit junk
	}
}

const duckduckgo: Provider = {
	name: "duckduckgo",
	displayName: "DuckDuckGo HTML",
	requiresKey: false,
	envVar: null,
	async search(req) {
		let html = "";
		for (let attempt = 1; attempt <= 2; attempt++) {
			const res = await fetchWithRetry("https://html.duckduckgo.com/html/", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: `q=${encodeURIComponent(req.query)}`,
				timeoutMs: 15000,
			});
			// Cap the HTML body: a hostile/broken upstream must not OOM the
			// extension process via an unbounded res.text().
			html = await readBodyCapped(res, 2_000_000);
			if (html.includes('class="result__a"') || attempt === 2) break; // empty page → soft-blocked, retry once
			await new Promise((r) => setTimeout(r, 750));
		}

		// DESIGN.md §4.3: results live in `.result__a` (title + link) and
		// `.result__snippet`. Pair them by document order — DDG emits one of each
		// per result block, in the same sequence. Ad blocks reuse these classes,
		// so BOTH arrays are filtered through isDdgAdOrInternal to keep 1:1 alignment.
		const titleRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
		const snipRe = /<(?:a|div)\b[^>]*?class="(?:result__snippet|result__excerpt)"([^>]*)>([\s\S]*?)<\//g;

		const titles: { url: string; title: string }[] = [];
		let m: RegExpExecArray | null;
		while ((m = titleRe.exec(html)) !== null) {
			if (isDdgAdOrInternal(m[1])) continue; // skip ads / internal links
			titles.push({ url: unwrapDdgHref(decodeEntities(m[1])), title: stripTags(m[2]) });
		}
		const snippets: string[] = [];
		while ((m = snipRe.exec(html)) !== null) {
			const hm = m[1].match(/href="([^"]*)"/);
			if (hm && isDdgAdOrInternal(hm[1])) continue; // drop ad-block snippets too
			snippets.push(stripTags(m[2]));
		}

		return titles.slice(0, req.maxResults).map((t, i) => ({
			title: t.title || "(untitled)",
			url: t.url,
			snippet: (snippets[i] ?? "").slice(0, SNIPPET_MAX),
			position: i + 1,
		}));
	},
};

const searxng = (baseUrl?: string): Provider => ({
	name: "searxng",
	displayName: `SearXNG${baseUrl ? ` (${new URL(baseUrl).hostname})` : ""}`,
	requiresKey: false,
	envVar: "SEARXNG_URL",
	async search(req) {
		const base = baseUrl ?? process.env.SEARXNG_URL;
		if (!base) throw new Error("SearXNG not configured. Set SEARXNG_URL (e.g. https://searx.be).");
		const url = new URL(base.replace(/\/+$/, "") + "/search");
		url.searchParams.set("q", req.query);
		url.searchParams.set("format", "json"); // instance must have the JSON format enabled

		const res = await fetchWithRetry(url.toString(), { timeoutMs: 15000 });
		let data: any;
		try {
			data = await res.json();
		} catch {
			throw new Error(
				`SearXNG at ${base} returned no JSON — the instance may not have format=json enabled.`
			);
		}
		const rows = Array.isArray(data?.results) ? data.results : [];
		return rows.slice(0, req.maxResults).map((r: any, i: number) => normalizeResult(r, i)).filter(Boolean) as SearchResult[];
	},
});

export const PROVIDERS: Record<ProviderName, Provider> = {
	serpapi,
	brave,
	duckduckgo,
	searxng: searxng(), // baseUrl resolved from env at call time
};

// ─── Config ─────────────────────────────────────────────────────────────────

function intFromEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const n = parseInt(raw, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Parse runtime configuration from the environment (DESIGN.md §7.1). */
export function loadConfig(): ExtensionConfig {
	return {
		maxResults: Math.min(intFromEnv("MAX_RESULTS", 5), MAX_RESULTS_CAP),
		maxContentLength: intFromEnv("MAX_CONTENT_LENGTH", 10000),
		timeoutMs: intFromEnv("FETCH_TIMEOUT", 10000),
		serpapiKey: process.env.SERPAPI_KEY ?? "",
		braveKey: process.env.BRAVE_API_KEY ?? "",
		searxngUrl: (process.env.SEARXNG_URL ?? "").trim(),
	};
}

/** Resolve which provider a search should use (see file header for the order). */
export function resolveProvider(explicit?: string, config?: ExtensionConfig): Provider {
	const cfg = config ?? loadConfig();
	let name: string | undefined;

	if (explicit) {
		name = explicit.trim().toLowerCase();
	} else if (process.env.SEARCH_PROVIDER?.trim()) {
		name = process.env.SEARCH_PROVIDER.trim().toLowerCase();
	} else {
		name = cfg.searxngUrl ? "searxng" : "duckduckgo"; // keyless by default
	}

	const provider: Provider | undefined = (PROVIDERS as Record<string, Provider>)[name];
	if (!provider) {
		throw new Error(
			`Unknown search provider '${explicit ?? process.env.SEARCH_PROVIDER}'. ` +
				`Available: ${Object.keys(PROVIDERS).join(", ")}.`
		);
	}

	if (provider.requiresKey && !apiKeyFor(provider, cfg)) {
		throw new Error(`API key required for ${provider.name}. Set ${provider.envVar}.`);
	}
	return provider;
}

export function apiKeyFor(provider: Provider, config?: ExtensionConfig): string | undefined {
	const cfg = config ?? loadConfig();
	switch (provider.name) {
		case "serpapi":
			return cfg.serpapiKey || undefined;
		case "brave":
			return cfg.braveKey || undefined;
		default:
			return undefined;
	}
}

/** Strip all HTML tags and decode entities — used by the DDG parser. */
function stripTags(html: string): string {
	return decodeEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
