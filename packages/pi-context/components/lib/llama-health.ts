/**
 * llama-swap health watch — classifies stream-cut errors as server-down and
 * reports recovery in the footer.
 *
 * Motivation (live incident, 2026-11-06 00:40): the Avalon llama-server died
 * with `CUDA error: too many resources requested for launch` mid-stream; pi
 * surfaced three bare "Stream ended without finish_reason" errors while
 * llama-swap reloaded the 60 GB model for ~2.5 minutes. The errors were
 * infrastructure, not context pressure — but nothing in the UI said so.
 *
 * Contract:
 *  - `startHealthWatch` is single-flight per URL: repeated triggers while a
 *    watch is running are absorbed (no duplicate polls, no status flapping).
 *  - The watch probes immediately, then every `pollMs` until healthy or
 *    `maxMs` elapses. Status text flows to `onStatus`:
 *        "llama-swap: down (probing…)"          first unhealthy probe
 *        "llama-swap: back after Xs"            transition to healthy
 *        "llama-swap: healthy (error not server-down)"  probe-healthy edge case
 *    and auto-clears (`onStatus(null)`) after `lingerMs`.
 *  - All timers are `.unref()`ed — the watch never keeps a pi process alive.
 *  - Everything is injectable (fetch, now, sleep) so tests run deterministically
 *    with the house recorder idiom and no fake timers.
 */
import { INFRA_DEFAULTS, infraEndpoint } from "@pi-context/core/lib/optional-infra.js";

export interface HealthProbeResult {
	healthy: boolean;
	status: number;
	ms: number;
}

/**
 * Default llama-swap health endpoint.
 *
 * The URL itself is NOT owned here — it comes from lib/optional-infra.ts
 * (env `PI_INFRA_CHAT_HEALTH_URL` → stack.env → built-in default), so pi-context
 * can run with no llama-swap installed at all. `DEFAULT_HEALTH_URL` is kept as a
 * re-export for callers/tests that want the resolved default.
 *
 * Operator override `LLAMA_SWAP_HEALTH_URL` stays supported and acts as the
 * user-level value in the resolution ladder; an explicit empty string disables
 * the watch entirely.
 */
export const DEFAULT_HEALTH_URL = INFRA_DEFAULTS.chatHealthUrl;

export function healthWatchUrl(env: NodeJS.ProcessEnv = process.env): string | null {
	if (env.LLAMA_SWAP_HEALTH_URL !== undefined) {
		const raw = env.LLAMA_SWAP_HEALTH_URL.trim();
		return raw === "" ? null : raw; // explicit empty string disables the watch
	}
	// Registry handles PI_INFRA_CHAT_HEALTH_URL, stack.env, defaults and the
	// PI_CONTEXT_NO_INFRA opt-out (which resolves to "" → no watch).
	return infraEndpoint("chatHealthUrl", undefined, env) || null;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function probeOnce(
	url: string,
	timeoutMs = 2000,
	fetchFn: FetchLike = (u, i) => fetch(u, i) as Promise<Response>,
): Promise<HealthProbeResult> {
	const t0 = Date.now();
	try {
		const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
		return { healthy: res.ok, status: res.status, ms: Date.now() - t0 };
	} catch {
		return { healthy: false, status: 0, ms: Date.now() - t0 };
	}
}

export interface HealthWatchOptions {
	url: string;
	onStatus: (text: string | null) => void;
	pollMs?: number;
	maxMs?: number;
	lingerMs?: number;
	timeoutMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Schedule the post-recovery status clear. Injectable for tests. */
	scheduleClear?: (fn: () => void, ms: number) => void;
	fetchFn?: FetchLike;
}

interface WatchState {
	running: boolean;
}

const watches = new Map<string, WatchState>();

export function isWatchRunning(url: string): boolean {
	return watches.get(url)?.running ?? false;
}

/** Test hook — drop all in-flight watch state. */
export function resetHealthWatches(): void {
	watches.clear();
}

const UNREF = (t: { unref?: () => void }) => {
	try {
		t.unref?.();
	} catch {
		/* not a timer-like — ignore */
	}
};

/**
 * Start (or join) the health watch for `url`. Fire-and-forget: the caller
 * never awaits the returned promise; errors can only reach onStatus, never
 * the caller's request path.
 */
export function startHealthWatch(opts: HealthWatchOptions): void {
	const { url, onStatus } = opts;
	const pollMs = opts.pollMs ?? 5_000;
	const maxMs = opts.maxMs ?? 180_000;
	const lingerMs = opts.lingerMs ?? 15_000;
	const timeoutMs = opts.timeoutMs ?? 2_000;
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		UNREF(t);
	}));
	const fetchFn = opts.fetchFn ?? ((u, i) => fetch(u, i) as Promise<Response>);

	const existing = watches.get(url);
	if (existing?.running) return; // single-flight: a running watch absorbs retriggers
	watches.set(url, { running: true });

	let cleared = false;
	const scheduleClear = opts.scheduleClear ?? ((fn: () => void, ms: number) => {
		const t = setTimeout(fn, ms);
		UNREF(t);
	});
	const clearLater = (finalText: string) => {
		onStatus(finalText);
		scheduleClear(() => {
			if (watches.get(url)?.running) return; // a new episode began meanwhile
			cleared = true;
			onStatus(null);
		}, lingerMs);
	};

	void (async () => {
		const startedAt = now();
		let everDown = false;
		try {
			// First probe decides the episode's shape.
			let probe = await probeOnce(url, timeoutMs, fetchFn);
			if (probe.healthy) {
				// The error already recovered (fast swap / brief blip) — say so once.
				clearLater(`llama-swap: healthy (error was not server-down)`);
				return;
			}
			everDown = true;
			onStatus(`llama-swap: down (probing…)`);

			while (now() - startedAt < maxMs) {
				await sleep(pollMs);
				probe = await probeOnce(url, timeoutMs, fetchFn);
				if (probe.healthy) {
					const secs = Math.max(1, Math.round((now() - startedAt) / 1000));
					clearLater(`llama-swap: back after ${secs}s`);
					return;
				}
			}
			// Give up quietly — the watch exhausted maxMs; pi's own retries have
			// long since surfaced whatever the server state is.
			onStatus(everDown ? `llama-swap: still down after ${Math.round(maxMs / 1000)}s` : null);
			scheduleClear(() => onStatus(null), lingerMs);
		} catch {
			onStatus(null); // never leave a stale status line behind
		} finally {
			watches.set(url, { running: false });
			if (cleared) watches.delete(url);
		}
	})();
}
