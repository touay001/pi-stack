import { afterAll, beforeAll, describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
	DEFAULT_CONFIG,
	resolveInfraEndpoints,
	endpointDisabled,
	type ContextBudgetConfig,
	type ThinkingInterceptorConfig,
} from "../config.js";
import { maybeRunDeduper, readDupMap, vecStorePathForSession } from "../dedup.js";
import { maybeEmbedUnits, unitVecStorePathForSession } from "../layer-relevance.js";
import { interceptThinking, resetInterceptorState } from "../thinking-interceptor.js";
import { appendLedgerEntries, ledgerPathForSession } from "../layer-kernel-offload.js";
import { INFRA_DEFAULTS, clearStackEnvCache, infraEndpoint, infraHost, infraPortWindow, infraUpstreamUrl } from "@pi-context/core/lib/optional-infra.js";

// The seam gate. lib/optional-infra.ts owns every endpoint/port fact; these
// tests assert the two properties that make "pi-context without llama-infra or
// pi-rag" real rather than aspirational:
//
//   1. LADDER — a config.json URL (user intent) beats env, env beats stack.env,
//      and config.example.json / DEFAULT_CONFIG never shadow env or stack.env.
//   2. EMPTY MEANS OFF — an unresolved endpoint is "", and every consumer
//      short-circuits on "" WITHOUT dialing it (no doomed fetch, no backoff).

let seq = 0;
const created = new Set<string>();
function freshSession(tag: string): string {
	const id = `seam-${tag}${process.pid}_${seq++}`;
	created.add(id);
	return id;
}

const realFetch = globalThis.fetch;
let calls: string[] = [];
function installFetch(): void {
	calls = [];
	globalThis.fetch = (async (url: any) => {
		calls.push(String(url));
		return new Response("should never be called", { status: 500 });
	}) as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = realFetch;
	resetInterceptorState();
	for (const id of created) {
		for (const p of [ledgerPathForSession(id), vecStorePathForSession(id), unitVecStorePathForSession(id)]) {
			try { fs.unlinkSync(p); } catch { /* absent */ }
		}
	}
	created.clear();
});

/** A fully-populated config whose endpoints we then resolve explicitly. */
function baseCfg(): ContextBudgetConfig {
	return structuredClone(DEFAULT_CONFIG);
}

// ── HERMETICITY ──────────────────────────────────────────────────────────────
// readStackEnv() probes ~/.config/llama_infra/stack.env and the pre-split
// ~/.config/pi_stack/stack.env. Those are THIS machine's llama-infra contract, so
// a test asserting "no stack.env opinion → built-in defaults" passes on a box
// with no llama-infra and fails on a dev box that runs it: it would be testing
// the operator's file rather than the registry. An empty fixture pointed at via
// PI_INFRA_STACK_ENV does NOT help — the real candidates are still read and
// contribute every key the fixture omits. So sandbox HOME + XDG_CONFIG_HOME at an
// empty temp dir: os.homedir() honours process.env.HOME and stackEnvCandidates()
// reads XDG_CONFIG_HOME, which hides every real candidate. The only stack.env in
// play is one the test writes itself.
const SBX = fs.mkdtempSync(path.join(os.tmpdir(), "seam-hermetic-"));
// ".config", not "config": a test that passes {} as env makes the resolver ignore
// XDG_CONFIG_HOME and probe $HOME/.config, so the sandbox must be reachable by
// BOTH routes or the fixture is invisible and the built-in default resolves.
const SBX_CONFIG = path.join(SBX, ".config");
const CONTRACT_DIR = path.join(SBX_CONFIG, "llama_infra"); // $XDG_CONFIG_HOME/llama_infra == $HOME/.config/llama_infra
let prevHome: string | undefined;
let prevXdg: string | undefined;

/** Write this test machine's llama-infra contract (the only one the resolver sees). */
function writeContract(text: string): void {
	fs.mkdirSync(CONTRACT_DIR, { recursive: true });
	fs.writeFileSync(path.join(CONTRACT_DIR, "stack.env"), text);
	clearStackEnvCache();
}

/** Remove it → "no llama-infra installed", i.e. pure built-in defaults. */
function dropContract(): void {
	try { fs.rmSync(path.join(CONTRACT_DIR, "stack.env"), { force: true }); } catch { /* absent */ }
	clearStackEnvCache();
}

// Every test that writes a contract must leave it behind: infraPortWindow()
// reserves every DECLARED endpoint port, so a contract left from an earlier test
// leaks its ports (9002/8083 in the declared-empty case) into a later test that
// expects pure built-ins. afterEach resets to "nothing declared".
afterEach(() => dropContract());

beforeAll(() => {
	prevHome = process.env.HOME;
	prevXdg = process.env.XDG_CONFIG_HOME;
	process.env.HOME = SBX;
	process.env.XDG_CONFIG_HOME = SBX_CONFIG;
	dropContract();
});

afterAll(() => {
	if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
	if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
	try { fs.rmSync(SBX, { recursive: true, force: true }); } catch { /* already gone */ }
	clearStackEnvCache();
});

describe("resolveInfraEndpoints — the precedence ladder", () => {
	it("fills empty config URLs from env, so a stack.env-only install works", () => {
		const cfg = resolveInfraEndpoints(baseCfg(), {}, {
			PI_INFRA_EMBED_URL: "http://gpu-box:9002/v1/embeddings",
			PI_INFRA_RERANK_URL: "http://gpu-box:9003/rerank",
			PI_INFRA_SUMMARY_URL: "http://gpu-box:9004/v1/chat/completions",
		} as NodeJS.ProcessEnv);
		expect(cfg.dedup.url).toBe("http://gpu-box:9002/v1/embeddings");
		expect(cfg.relevance.url).toBe("http://gpu-box:9002/v1/embeddings"); // same sidecar, one env var
		expect(cfg.thinkingInterceptor.rerankUrl).toBe("http://gpu-box:9003/rerank");
		expect(cfg.thinkingInterceptor.summarizerUrl).toBe("http://gpu-box:9004/v1/chat/completions");
	});

	it("an explicit config.json URL is user intent and BEATS env", () => {
		// This is the distinction the whole seam rests on: DEFAULT_CONFIG and
		// config.example.json also carry URL strings, and if those counted as
		// "user values" they would outrank PI_INFRA_* — i.e. the hard-coded
		// coupling would survive under a new name.
		const user = { dedup: { url: "https://mine.example/embed" } } as Partial<ContextBudgetConfig>;
		const cfg = resolveInfraEndpoints(baseCfg(), user, { PI_INFRA_EMBED_URL: "http://gpu:9002/v1/embeddings" } as NodeJS.ProcessEnv);
		expect(cfg.dedup.url).toBe("https://mine.example/embed");
	});

	it("PI_CONTEXT_NO_INFRA resolves every endpoint to '' (capability off)", () => {
		const cfg = resolveInfraEndpoints(baseCfg(), {}, { PI_CONTEXT_NO_INFRA: "1" } as NodeJS.ProcessEnv);
		for (const url of [cfg.dedup.url, cfg.relevance.url, cfg.thinkingInterceptor.rerankUrl, cfg.thinkingInterceptor.summarizerUrl]) {
			expect(endpointDisabled(url)).toBe(true);
		}
		// …and the port window is gone too, so /cc cannot probe anything.
		expect(infraPortWindow({ PI_CONTEXT_NO_INFRA: "1" } as NodeJS.ProcessEnv)).toBeNull();
	});

	it("opt-out does NOT override a URL the operator typed on purpose", () => {
		const cfg = resolveInfraEndpoints(baseCfg(), { relevance: { url: "https://remote.example/embed" } } as Partial<ContextBudgetConfig>,
			{ PI_CONTEXT_NO_INFRA: "1" } as NodeJS.ProcessEnv);
		expect(cfg.relevance.url).toBe("https://remote.example/embed");
		expect(cfg.dedup.url).toBe("");
	});

	it("built-in defaults are byte-for-byte the historical hard-coded URLs", () => {
		// Guards the "existing installs behave identically" promise. Isolated via
		// isolatedEnv() — with a real stack.env present, stack.env OUTRANKS the
		// built-in defaults, so asserting defaults against a live install is testing
		// the operator's file, not the registry.
		dropContract(); // sandbox is empty → nothing declares an endpoint → built-ins
		const cfg = resolveInfraEndpoints(baseCfg(), {}, {} as NodeJS.ProcessEnv);
		expect(cfg.dedup.url).toBe("http://127.0.0.1:8082/v1/embeddings");
		expect(cfg.thinkingInterceptor.rerankUrl).toBe("http://127.0.0.1:8083/rerank");
		expect(cfg.thinkingInterceptor.summarizerUrl).toBe("http://127.0.0.1:8084/v1/chat/completions");
		expect(cfg.dedup.url).toBe(INFRA_DEFAULTS.embedUrl);
	});

	it("a stack.env key declared EMPTY is an explicit OFF, not a fall-through to the default", () => {
		// The contract semantic that makes "llama-infra decommissions a tier by
		// declaring it empty" work. The resolver used to test truthiness here, so
		// PI_INFRA_SUMMARY_URL= looked unset and fell through to :8084 — the
		// interceptor then dialled a dead port and burned a timeout per thinking
		// block instead of going straight to extractive.
		writeContract("PI_INFRA_EMBED_URL=http://box:9002/v1/embeddings\nPI_INFRA_SUMMARY_URL=\n");
		const cfg = resolveInfraEndpoints(baseCfg(), {}, {} as NodeJS.ProcessEnv);
		expect(cfg.dedup.url).toBe("http://box:9002/v1/embeddings"); // declared value wins
		expect(cfg.thinkingInterceptor.summarizerUrl).toBe(""); // declared-empty wins over the default
		expect(endpointDisabled(cfg.thinkingInterceptor.summarizerUrl)).toBe(true);
		// An ABSENT key is still "no opinion" → the built-in default applies.
		expect(cfg.thinkingInterceptor.rerankUrl).toBe(INFRA_DEFAULTS.rerankUrl);
	});
});

describe("endpointDisabled", () => {
	it("treats missing/empty/whitespace as OFF, and a real URL as ON", () => {
		expect(endpointDisabled(undefined)).toBe(true);
		expect(endpointDisabled("")).toBe(true);
		expect(endpointDisabled("   ")).toBe(true);
		expect(endpointDisabled("http://x/y")).toBe(false);
	});
});

describe("consumers short-circuit on an empty endpoint (no doomed fetch)", () => {
	it("dedup: enabled=true + empty url → no fetch, no dup marks", async () => {
		const sid = freshSession("dedup-off");
		appendLedgerEntries(ledgerPathForSession(sid), [
			{ id: "u-1", role: "user", content: "alpha" },
			{ id: "u-2", role: "user", content: "beta" },
			{ id: "u-3", role: "user", content: "gamma" },
		].map((r) => JSON.stringify(r)));
		const cfg = baseCfg();
		cfg.dedup = { ...cfg.dedup, enabled: true, url: "", batchSize: 1 };
		installFetch();
		await maybeRunDeduper(sid, cfg);
		expect(calls).toEqual([]);
		expect(readDupMap(sid)).toEqual({});
	});

	it("relevance: enabled=true + empty url → no fetch, scores degrade to empty", async () => {
		const sid = freshSession("rel-off");
		const cfg = baseCfg();
		cfg.relevance = { ...cfg.relevance, enabled: true, url: "", batchSize: 1 };
		installFetch();
		const msgs = [1, 2, 3].map((i) => ({ role: "user", id: `m-${i}`, content: "x".repeat(400), timestamp: 1000 + i })) as any;
		await maybeEmbedUnits(sid, cfg.relevance, msgs);
		expect(calls).toEqual([]);
	});

	it("thinkingInterceptor: both engines unavailable → no rewrite, zero requests", async () => {
		const thinking = "decide the beak curve. ".repeat(120); // > minThinkingChars
		const msg = { role: "assistant", id: "m1", content: [{ type: "thinking", thinking, thinkingSignature: "sig" }] } as any;
		const cfg: ThinkingInterceptorConfig = {
			...structuredClone(DEFAULT_CONFIG.thinkingInterceptor),
			enabled: true,
			engine: "auto",
			rerankUrl: "",
			summarizerUrl: "",
		};
		const seen: string[] = [];
		const out = await interceptThinking(msg, null, cfg, {
			fetchFn: (u: string) => {
				seen.push(u);
				return Promise.resolve(new Response("nope", { status: 500 }));
			},
		} as any);
		expect(out).toBeNull();
		expect(seen).toEqual([]);
	});

	it("thinkingInterceptor: one sidecar missing → the other engine still works", async () => {
		// The :8084 summarizer is deliberately decommissioned on this stack; an
		// empty summaryUrl must degrade to extractive, not disable the tier.
		const thinking = "decide the beak curve. ".repeat(120);
		const msg = { role: "assistant", id: "m1", content: [{ type: "thinking", thinking, thinkingSignature: "sig" }] } as any;
		const cfg: ThinkingInterceptorConfig = {
			...structuredClone(DEFAULT_CONFIG.thinkingInterceptor),
			enabled: true,
			engine: "auto",
			summarizerUrl: "", // no abstractive endpoint
			rerankUrl: "http://127.0.0.1:8083/rerank",
		};
		const seen: string[] = [];
		await interceptThinking(msg, null, cfg, {
			fetchFn: (u: string, i?: any) => {
				seen.push(String(u));
				const body = JSON.parse(String(i?.body ?? "{}"));
				return Promise.resolve(
					new Response(JSON.stringify({ results: (body.documents ?? []).map((_: string, k: number) => ({ index: k, relevance_score: 0.5 })) }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
			},
		} as any);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((u) => u.includes(":8083"))).toBe(true); // never dialed :8084
	});
});

describe("change-context probe window (the 5800 bug)", () => {
	it("starts at llama-swap's startPort, not the old guessed 5800", () => {
		const w = infraPortWindow({} as NodeJS.ProcessEnv)!;
		expect(w.startPort).toBe(5810);
		expect(w.ports[0]).toBe(5810);
		expect(w.ports).not.toContain(5800);
	});

	it("skips ports owned by other services so the manifest cannot attach to the wrong process", () => {
		const w = infraPortWindow({} as NodeJS.ProcessEnv)!;
		expect(w.reserved).toEqual(expect.arrayContaining([5804, 8080, 8082, 8083]));
		for (const p of w.reserved) expect(w.ports).not.toContain(p);
	});

	it("host follows the resolved chat endpoint, so a remote stack needs no second literal", () => {
		const env = { PI_INFRA_CHAT_URL: "http://gpu-box:8080/v1/chat/completions" } as NodeJS.ProcessEnv;
		expect(infraHost(env)).toBe("gpu-box");
		expect(infraUpstreamUrl(5811, env)).toBe("http://gpu-box:5811");
		expect(infraHost({} as NodeJS.ProcessEnv)).toBe("127.0.0.1"); // loopback default
	});
});
