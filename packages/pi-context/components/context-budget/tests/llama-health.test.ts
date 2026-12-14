import { describe, expect, it, beforeEach } from "vitest";
import {
	probeOnce,
	startHealthWatch,
	resetHealthWatches,
	isWatchRunning,
	healthWatchUrl,
} from "../../lib/llama-health.js";
import { isLocalModelProvider, STREAM_ERROR_RE } from "@pi-context/core/lib/local-provider.js";

// House idiom: no vi.mock — globalThis.fetch swapped for a hand-rolled
// responder, plus injected clock/sleep/scheduleClear so the watch state
// machine runs deterministically without fake timers.

const realFetch = globalThis.fetch;
let nextHealth: number[] = []; // queue of HTTP statuses served per probe
let probes = 0;

function installFetch(statuses: number[]): void {
	nextHealth = [...statuses];
	probes = 0;
	globalThis.fetch = (async () => {
		const status = nextHealth.length > 0 ? nextHealth.shift()! : 200;
		probes++;
		return new Response(status === 200 ? '{"status":"ok"}' : "err", { status });
	}) as typeof fetch;
}

beforeEach(() => {
	globalThis.fetch = realFetch;
	resetHealthWatches();
});

describe("healthWatchUrl", () => {
	it("defaults to llama-swap /health; empty env disables; custom passes through", () => {
		expect(healthWatchUrl({} as NodeJS.ProcessEnv)).toBe("http://127.0.0.1:8080/health");
		expect(healthWatchUrl({ LLAMA_SWAP_HEALTH_URL: "" } as NodeJS.ProcessEnv)).toBeNull();
		expect(healthWatchUrl({ LLAMA_SWAP_HEALTH_URL: "http://127.0.0.1:9000/health" } as NodeJS.ProcessEnv)).toBe(
			"http://127.0.0.1:9000/health",
		);
	});
});

describe("probeOnce", () => {
	it("healthy on 200, unhealthy on non-2xx and network failure", async () => {
		installFetch([200]);
		expect((await probeOnce("http://x/health", 100)).healthy).toBe(true);
		installFetch([503]);
		expect((await probeOnce("http://x/health", 100)).healthy).toBe(false);
		globalThis.fetch = (async () => {
			throw new Error("ECONNREFUSED");
		}) as typeof fetch;
		expect((await probeOnce("http://x/health", 100)).healthy).toBe(false);
	});
});

describe("startHealthWatch", () => {
	function run(url: string, statuses: number[], onStatus: (s: string | null) => void) {
		installFetch(statuses);
		let clock = 1_000;
		const clears: Array<() => void> = [];
		startHealthWatch({
			url,
			onStatus,
			pollMs: 10,
			maxMs: 1_000,
			lingerMs: 5_000,
			now: () => clock,
			sleep: async () => {
				clock += 10; // each poll advances the clock past pollMs
			},
			scheduleClear: (fn) => clears.push(fn),
		});
		return { clears: () => clears, tick: () => { clock += 10; } };
	}

	it("down → back after Ns → clears on linger", async () => {
		const seen: Array<string | null> = [];
		// probe sequence: 503 (down), 503, 200 (back)
		const h = run("http://a/health", [503, 503, 200], (s) => seen.push(s));
		await new Promise((r) => setTimeout(r, 20)); // let the async loop drain
		expect(seen[0]).toBe("llama-swap: down (probing…)");
		expect(seen[1]).toMatch(/^llama-swap: back after \d+s$/);
		expect(seen.filter((s) => s === null)).toHaveLength(0); // not cleared until linger fires
		h.clears()[0](); // fire the scheduled clear manually
		expect(seen[seen.length - 1]).toBeNull();
	});

	it("healthy on first probe → informational status, no polling loop", async () => {
		const seen: Array<string | null> = [];
		run("http://b/health", [200, 200, 200, 200], (s) => seen.push(s));
		await new Promise((r) => setTimeout(r, 20));
		expect(seen).toHaveLength(1);
		expect(seen[0]).toBe("llama-swap: healthy (error was not server-down)");
	});

	it("single-flight: a second trigger while running is absorbed", async () => {
		const seen: Array<string | null> = [];
		installFetch([503, 503, 503, 200, 200]);
		let clock = 0;
		const opts = {
			url: "http://c/health",
			onStatus: (s: string | null) => seen.push(s),
			pollMs: 10,
			maxMs: 1_000,
			lingerMs: 5_000,
			now: () => clock,
			sleep: async () => {
				clock += 10;
			},
			scheduleClear: (_fn: () => void) => {},
		};
		startHealthWatch(opts);
		expect(isWatchRunning("http://c/health")).toBe(true);
		startHealthWatch(opts); // absorbed
		await new Promise((r) => setTimeout(r, 20));
		const downs = seen.filter((s) => s === "llama-swap: down (probing…)").length;
		expect(downs).toBe(1);
	});

	it("gives up after maxMs with a still-down status", async () => {
		const seen: Array<string | null> = [];
		installFetch(Array.from({ length: 50 }, () => 503));
		let clock = 0;
		startHealthWatch({
			url: "http://d/health",
			onStatus: (s) => seen.push(s),
			pollMs: 10,
			maxMs: 40, // clock advances 10/poll → gives up quickly
			lingerMs: 5_000,
			now: () => clock,
			sleep: async () => {
				clock += 10;
			},
			scheduleClear: () => {},
		});
		await new Promise((r) => setTimeout(r, 25));
		expect(seen.some((s) => typeof s === "string" && s.startsWith("llama-swap: still down"))).toBe(true);
	});
});

describe("STREAM_ERROR_RE / isLocalModelProvider", () => {
	it("matches the observed crash signature and connection-class errors", () => {
		expect(STREAM_ERROR_RE.test("Stream ended without finish_reason")).toBe(true);
		expect(STREAM_ERROR_RE.test("fetch failed")).toBe(true);
		expect(STREAM_ERROR_RE.test("Request terminated")).toBe(true);
		expect(STREAM_ERROR_RE.test("Compute error.")).toBe(true);
		expect(STREAM_ERROR_RE.test("Context window exceeded")).toBe(false);
	});

	it("classifies local providers by name or loopback baseUrl", () => {
		expect(isLocalModelProvider({ provider: "llama-swap", id: "x" })).toBe(true);
		expect(isLocalModelProvider({ provider: "anthropic", id: "claude-x" })).toBe(false);
		expect(isLocalModelProvider({ provider: "weird-name", baseUrl: "http://127.0.0.1:8080/v1" })).toBe(true);
		expect(isLocalModelProvider(undefined)).toBe(false);
	});
});
