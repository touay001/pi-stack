/**
 * HTTP client for the web extensions (DESIGN.md §5.3) + shared text helpers.
 * Node built-ins only: global fetch, AbortSignal, URL, Buffer.
 *
 * Two entry points, deliberately different:
 *   - `fetchWithRetry` — operator-configured endpoints (search providers). The
 *     URL is not model input, so it keeps plain redirect-following.
 *   - `fetchGuardedPage` — model-supplied URLs (`web_fetch`). Per-hop SSRF
 *     revalidation, redirect:manual, a hard byte cap and a content-type gate.
 */
import { assertPublicHttpUrl, MAX_FETCH_BYTES, MAX_REDIRECTS } from "./net-guard.js";

export interface FetchOptions {
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	timeoutMs: number;
	/** External (tool-call) abort signal, if the runtime provides one. */
	signal?: AbortSignal;
}

const USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 PI-Agent/1.0";

/** Named entities that show up in real-world HTML titles/snippets. */
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lteq: "≤", // (rare; kept for completeness)
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	copy: "©",
	reg: "®",
};

/** Decode HTML entities (named + numeric decimal/hex). */
export function decodeEntities(input: string): string {
	return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body: string) => {
		if (body[0] === "#") {
			const code =
				body[1] === "x" || body[1] === "X"
					? parseInt(body.slice(2), 16)
					: parseInt(body.slice(1), 10);
			try {
				return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
			} catch {
				return m; // out-of-range code point — leave as-is
			}
		}
		const named = NAMED_ENTITIES[body.toLowerCase()];
		return named ?? m;
	});
}

/** Combine an external abort signal with a per-request timeout. */
function combinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (external && typeof AbortSignal.any === "function") {
		return AbortSignal.any([timeoutSig, external]);
	}
	return timeoutSig;
}

/** True when the failure is worth retrying: network-level errors and aborts. */
function isRetryableError(e: unknown): boolean {
	if (e instanceof Error) {
		const name = e.name; // AbortError on timeout/abort, TypeError on fetch network failures
		return name === "AbortError" || name === "TypeError";
	}
	return true;
}

/**
 * Fetch with retries and exponential backoff (DESIGN.md §5.3):
 *   - 3 attempts total; delay doubles each retry (1s → 2s)
 *   - network errors, timeouts, HTTP 429/5xx are retried
 *   - other 4xx fail immediately with an `HTTP {status}` error
 */
export async function fetchWithRetry(url: string, options: FetchOptions): Promise<Response> {
	const maxAttempts = 3;
	let delayMs = 1000;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			const res = await fetch(url, {
				method: options.method ?? "GET",
				headers: { "User-Agent": USER_AGENT, ...options.headers },
				body: options.body,
				signal: combinedSignal(options.timeoutMs, options.signal),
				redirect: "follow",
			});

			if (res.ok) return res;

			const retryable = res.status === 429 || res.status >= 500;
			res.body?.cancel().catch(() => {}); // don't leak the socket on failure paths
			if (!retryable) {
				throw new Error(`HTTP ${res.status}${res.statusText ? `: ${res.statusText}` : ""}`);
			}

			const last = attempt === maxAttempts;
			if (last) throw new Error(`Request failed after ${maxAttempts} attempts (HTTP ${res.status})`);
			await sleep(delayMs, options.signal);
			delayMs *= 2;
		} catch (e: any) {
			const last = attempt === maxAttempts;
			if (!isRetryableError(e)) throw e; // non-retryable (4xx HTTP error) — propagate as-is
			if (last) {
				throw new Error(
					e?.name === "AbortError" && !options.signal?.aborted
						? `Request timed out after ${Math.round(options.timeoutMs / 1000)}s`
						: e?.message ?? String(e)
				);
			}
			await sleep(delayMs, options.signal);
			delayMs *= 2;
		}
	}

	throw new Error("Unreachable"); // satisfies control-flow analysis
}

export interface GuardedPageOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	/** Ceiling on the downloaded body, compressed or not (default MAX_FETCH_BYTES). */
	maxBytes?: number;
	/** Allow non-public addresses (PI_WEB_ALLOW_PRIVATE). Off by default. */
	allowPrivate?: boolean;
}

export interface GuardedPage {
	body: string;
	finalUrl: URL;
	contentType: string;
}

/** Types we are willing to pour into context. Anything else is a download. */
const TEXTUAL_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"text/plain",
	"text/markdown",
	"text/xml",
	"application/xml",
	"application/rss+xml",
	"application/atom+xml",
	// JSON APIs are textual, and the pre-gate code returned them — refusing them here
	// would be a behaviour regression, not a security fix. Binary types stay refused.
	"application/json",
	"application/ndjson",
	"application/x-ndjson",
]);

/** `text/html; charset=iso-8859-1` → { type: "text/html", charset: "iso-8859-1" }. */
function parseContentType(header: string | null): { type: string; charset?: string } {
	const [rawType, ...params] = (header ?? "").split(";");
	const type = rawType.trim().toLowerCase();
	for (const p of params) {
		const m = p.trim().match(/^charset\s*=\s*"?([^";]+)"?$/i);
		if (m) return { type, charset: m[1].trim() };
	}
	return { type };
}

/**
 * Decode a capped body honouring the declared charset. Undici's own decoder is
 * reached by re-wrapping the bytes in a Response, so a wrong/mojibake-prone
 * label degrades exactly the way a browser's does instead of throwing.
 */
function decodeBody(bytes: Uint8Array, charset?: string): string {
	if (!charset || /^utf-?8$/i.test(charset)) return Buffer.from(bytes).toString("utf8");
	try {
		return new TextDecoder(charset, { fatal: false }).decode(bytes);
	} catch {
		return Buffer.from(bytes).toString("utf8"); // unknown label → utf-8, never a crash
	}
}

/**
 * Stream a response body into memory, refusing anything past `maxBytes`.
 * `res.text()` is unbounded, and a page can be arbitrarily large (or a gzip
 * bomb behind a small content-length), so the cap is enforced while reading.
 */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		res.body?.cancel().catch(() => {});
		throw new Error(`response is ${declared} bytes, over the ${maxBytes}-byte limit`);
	}

	const charset = parseContentType(res.headers.get("content-type")).charset;
	const reader = res.body?.getReader();
	if (!reader) return decodeBody(new Uint8Array(0), charset);

	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {}); // stop pulling; free the socket
				throw new Error(`response body exceeded the ${maxBytes}-byte limit`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock?.();
	}

	const bytes = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		bytes.set(c, at);
		at += c.byteLength;
	}
	return decodeBody(bytes, charset);
}

/**
 * Fetch a model-supplied URL the careful way (review finding H2).
 *
 * `web_fetch`'s URL comes from the model, so a hostile page can point it at
 * 127.0.0.1:8080 (llama-swap control plane) or 169.254.169.254 (cloud metadata).
 * Every hop is re-validated through net-guard, redirects are followed manually
 * so a 302 cannot cross the boundary, the body is capped while streaming, and a
 * non-textual content-type is refused instead of being decoded into context.
 *
 * Retry policy matches fetchWithRetry (3 attempts, 1s → 2s backoff) so the two
 * paths behave alike. See lib/net-guard.ts for the TOCTOU caveat.
 */
export async function fetchGuardedPage(url: string, options: GuardedPageOptions): Promise<GuardedPage> {
	const maxBytes = options.maxBytes ?? MAX_FETCH_BYTES;
	const maxAttempts = 3;
	let delayMs = 1000;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await guardedPageOnce(url, options, maxBytes);
		} catch (e: any) {
			// Refusals are policy decisions, not flakiness — never retried.
			if (e?.name === "SsrfBlockedError") throw e;
			const retryable = e?.name === "RetryableHttpError" || isRetryableError(e);
			const last = attempt === maxAttempts;
			if (!retryable) throw e;
			if (last) {
				throw new Error(
					e?.name === "AbortError" && !options.signal?.aborted
						? `Request timed out after ${Math.round(options.timeoutMs / 1000)}s`
						: e?.message ?? String(e)
				);
			}
			await sleep(delayMs, options.signal);
			delayMs *= 2;
		}
	}

	throw new Error("Unreachable"); // satisfies control-flow analysis
}

async function guardedPageOnce(url: string, options: GuardedPageOptions, maxBytes: number): Promise<GuardedPage> {
	let current = await guardUrl(url, options);

	for (let hop = 0; ; hop++) {
		const res = await fetch(current.toString(), {
			method: "GET",
			headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8" },
			signal: combinedSignal(options.timeoutMs, options.signal),
			redirect: "manual", // the whole point: we decide whether a redirect is allowed
		});

		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get("location");
			res.body?.cancel().catch(() => {});
			if (!location) throw new Error(`HTTP ${res.status} redirect with no Location header`);
			if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (>${MAX_REDIRECTS})`);
			let next: URL;
			try {
				next = new URL(location, current);
			} catch {
				throw new Error(`redirect to an unparseable Location: ${location.slice(0, 200)}`);
			}
			current = await guardUrl(next.toString(), options); // revalidate the redirect target
			continue;
		}

		if (!res.ok) {
			res.body?.cancel().catch(() => {});
			const err = new Error(`HTTP ${res.status}${res.statusText ? `: ${res.statusText}` : ""}`);
			// Name it so the retry loop can tell 429/5xx flakiness from a hard 4xx,
			// since a bare Error is not "retryable" by isRetryableError.
			if (res.status === 429 || res.status >= 500) err.name = "RetryableHttpError";
			throw err;
		}

		const { type } = parseContentType(res.headers.get("content-type"));
		if (type && !TEXTUAL_TYPES.has(type)) {
			res.body?.cancel().catch(() => {});
			const err = new Error(
				`content-type '${type}' is not a supported text type (HTML, plain text, XML or JSON) — binary bodies are not decoded into context`,
			);
			err.name = "SsrfBlockedError"; // policy refusal: no point retrying three times
			throw err;
		}

		const body = await readBodyCapped(res, maxBytes);
		return { body, finalUrl: current, contentType: type };
	}
}

/** Validate a URL, tagging the failure so retries do not waste attempts on it. */
async function guardUrl(url: string, options: GuardedPageOptions): Promise<URL> {
	try {
		return await assertPublicHttpUrl(url, { allowPrivate: options.allowPrivate });
	} catch (e: any) {
		const err = new Error(e?.message ?? String(e));
		err.name = "SsrfBlockedError";
		throw err;
	}
}

/** Sleep that resolves early (with an abort error) if the signal fires. */
export function sleep(ms: number, external?: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (external?.aborted) return rejectPromise(abortError());
		const t = setTimeout(() => {
			cleanup();
			resolvePromise();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			cleanup();
			rejectPromise(abortError());
		};
		function cleanup() {
			external?.removeEventListener("abort", onAbort);
		}
		external?.addEventListener("abort", onAbort, { once: true });
	});
}

function abortError(): Error {
	const e = new Error("Aborted");
	e.name = "AbortError";
	return e;
}
