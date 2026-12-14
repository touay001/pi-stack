/**
 * Shared local-provider classification for the pi-stack extensions.
 *
 * Two consumers (thinking-interceptor, tok-per-sec's llama-swap health watch)
 * need the same two questions answered:
 *
 *   1. Is the model we're talking to one of OUR local llama-swap/llama-server
 *      endpoints (loopback, provider id mentions llama/swap/local…)?
 *   2. Is a given provider error message a "server-down / stream cut" class
 *      failure (the signature of a crashed or swapping llama-server), as
 *      opposed to a provider-side content/limit rejection?
 *
 * Kept dependency-free and defensive: pi's model objects are structurally
 * typed by each extension, so every field access is optional-chained and a
 * missing object simply classifies as "not local" (fail-safe no-op).
 */

/** Error text that means "the stream died / connection broke" — the signature
 *  of a crashed, restarting or swapping local llama-server (observed live:
 *  a CUDA crash at 2026-11-06 00:40:20 produced exactly
 *  "Stream ended without finish_reason" three times while llama-swap reloaded;
 *  a VRAM-pressure "Compute error." at 02:42:51 killed one request while the
 *  server stayed up — the watch correctly reports that shape as
 *  "healthy — error was not server-down"). */
export const STREAM_ERROR_RE =
	/stream ended without finish_reason|fetch failed|econnreset|econnrefused|socket hang up|terminated|network error|connection closed|aborted early|compute error|cuda error|out of memory/i;

/** Loopback / RFC1918 hostnames this stack's own services live on. */
function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		h === "localhost" ||
		h === "127.0.0.1" ||
		h === "::1" ||
		h.startsWith("127.") ||
		h.startsWith("192.168.") ||
		/^10\./.test(h) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(h)
	);
}

/**
 * True when the model descriptor points at a local llama-swap/llama-server
 * endpoint. Accepts pi's model shape loosely (`provider`, `baseUrl`) — callers
 * pass whatever their structural type exposes; undefined/missing → false.
 *
 * Server-agnostic rule (2026-11-20): LOOPBACK IS THE SIGNAL. Any backend
 * behind the local proxy qualifies, whatever it is named — the stack has
 * already served four engines (llama.cpp, Avalon, vLLM, Strata) under
 * 127.0.0.1, and per-engine name lists drift every time one is swapped. The
 * provider-name regex stays as a secondary catch (a LAN host serving our
 * models), but no engine name needs to be added to it again.
 */
export function isLocalModelProvider(model: unknown): boolean {
	const m = model as { provider?: unknown; id?: unknown; baseUrl?: unknown; api?: unknown } | null | undefined;
	if (!m || typeof m !== "object") return false;

	if (typeof m.baseUrl === "string") {
		try {
			if (isLoopbackHost(new URL(m.baseUrl).hostname)) return true;
		} catch {
			// fall through to the name heuristics below
		}
	}

	const provider = typeof m.provider === "string" ? m.provider.toLowerCase() : "";
	if (/llama|swap|local|vllm|strata|avalon/.test(provider)) return true;
	return false;
}
