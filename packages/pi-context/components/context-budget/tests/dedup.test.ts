import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import { DEFAULT_CONFIG, type ContextBudgetConfig } from "../config.js";
import {
	maybeRunDeduper,
	readDupMap,
	vecStorePathForSession,
	cosine,
	isDedupArtifactText,
	DEDUP_ARTIFACT_MARKERS,
} from "../dedup.js";
import { appendLedgerEntries, ledgerPathForSession } from "../layer-kernel-offload.js";

// House idiom: real fs against the production ledger dir via unique session
// ids; the embeddings endpoint is stubbed by swapping globalThis.fetch with a
// hand-rolled recorder (no vi.mock), restored in afterEach.

let seq = 0;
const created = new Set<string>();
function freshSession(tag: string): string {
	const id = `${tag}${process.pid}_${seq++}`;
	created.add(id);
	return id;
}
function seedLedger(sessionId: string, rows: Array<Record<string, unknown>>): void {
	appendLedgerEntries(ledgerPathForSession(sessionId), rows.map((r) => JSON.stringify(r)));
}
function cfgWith(over: Partial<NonNullable<ContextBudgetConfig["dedup"]>>): ContextBudgetConfig {
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.dedup = { ...cfg.dedup, ...over };
	return cfg;
}

// Deterministic 2-d "embeddings": map input index → vector. cos([1,0],[1,0.1])≈.995, cos vs [0,1]=0.
const NEAR = [1, 0.1];
const FAR = [0, 1];
let calls: Array<{ url: string; body: any }> = [];
let responder: ((body: any) => Promise<Response>) | null = null;
const realFetch = globalThis.fetch;

function installFetch(vectors: number[][] | null): void {
	calls = [];
	responder = null;
	globalThis.fetch = (async (url: any, init: any) => {
		calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
		if (responder) return responder({ url: String(url), init });
		if (vectors === null) return new Response("boom", { status: 500 });
		const input: string[] = JSON.parse(String(init?.body ?? "{}")).input ?? [];
		return new Response(JSON.stringify({
			data: vectors.slice(0, input.length).map((embedding, index) => ({ embedding, index })),
		}), { status: 200, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = realFetch;
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* absent */ }
		try { fs.unlinkSync(vecStorePathForSession(id)); } catch { /* absent */ }
	}
});

describe("cosine", () => {
	it("identical vectors → 1, orthogonal → 0, zero-vector guarded", () => {
		expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
		expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
		expect(cosine([0, 0], [1, 1])).toBe(0); // never NaN
	});
});

describe("maybeRunDeduper — classification", () => {
	it("marks later near-duplicates against the OLDEST canonical; distinct content stays canonical", async () => {
		const sid = freshSession("dd-basic");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "original build log" },
			{ id: "u-2", role: "user", content: "re-run build log" },
			{ id: "u-3", role: "user", content: "completely different topic" },
		]);
		installFetch([[1, 0], NEAR, FAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 3 }));

		expect(calls).toHaveLength(1);
		expect(calls[0].body.input).toHaveLength(3);
		expect(calls[0].body.model).toBe(DEFAULT_CONFIG.dedup.model);
		const dups = readDupMap(sid);
		expect(dups["u-2"]).toMatchObject({ of: "u-1" }); // near-dup of the OLDEST
		expect(dups["u-2"].cos).toBeGreaterThanOrEqual(0.9);
		expect(dups["u-1"]).toBeUndefined();
		expect(dups["u-3"]).toBeUndefined(); // distinct → canonical
	});

	it("already-embedded entries never re-fetch (store coverage)", async () => {
		const sid = freshSession("dd-cover");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0], FAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(calls).toHaveLength(1);

		// second firing with nothing new → no request at all
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(calls).toHaveLength(1);
	});

	it("a fresh canonical found mid-batch classifies LATER batch members against it too", async () => {
		const sid = freshSession("dd-chain");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "one" },
			{ id: "u-2", role: "user", content: "two" },
			{ id: "u-3", role: "user", content: "two-again" },
		]);
		// u-1 far from u-2; u-3 near u-2 (u-2 became canonical during this same batch)
		installFetch([[1, 0], FAR, [0.05, 1]]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 3 }));
		const dups = readDupMap(sid);
		expect(dups["u-3"]).toMatchObject({ of: "u-2" });
	});

	it("threshold gate: fewer uncovered than batchSize → no request", async () => {
		const sid = freshSession("dd-gate");
		seedLedger(sid, [{ id: "u-1", role: "user", content: "solo" }]);
		installFetch([[1, 0]]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 4 }));
		expect(calls).toHaveLength(0);
		expect(fs.existsSync(vecStorePathForSession(sid))).toBe(false);
	});

	it("summary rows are never embedded; empty-text rows are skipped", async () => {
		const sid = freshSession("dd-skip");
		seedLedger(sid, [
			{ kind: "summary", id: "summary-x", role: "janitor-digest", text: "digest" },
			{ id: "u-1", role: "user", content: "" },
			{ id: "u-2", role: "user", content: "real" },
			{ id: "u-3", role: "user", content: "also real" },
		]);
		installFetch([[1, 0], FAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(calls[0].body.input).toEqual(["user real", "user also real"]);
	});

	it("one pass per firing: backlog beyond EMBED_BATCH_MAX waits for the next firing", async () => {
		const sid = freshSession("dd-pace");
		seedLedger(sid, Array.from({ length: 5 }, (_, i) => ({ id: `u-${i}`, role: "user", content: `c${i}` })));
		const vecs = Array.from({ length: 5 }, (_, i) => [Math.cos(i), Math.sin(i)]);
		installFetch(vecs);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 })); // all 5 uncovered, all fit 64
		expect(calls).toHaveLength(1);
		expect(calls[0].body.input).toHaveLength(5); // batch max is 64 — one request carries all
	});
});

describe("vec store read cache (hot-path guard)", () => {
	it("a store file deleted behind the cache stops serving marks (absence propagates, like the ledger cache)", async () => {
		const sid = freshSession("dd-cache");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "near a" },
		]);
		installFetch([[1, 0], NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(readDupMap(sid)["u-2"]).toMatchObject({ of: "u-1" }); // cache primed with the saved store

		// The file is the source of truth: once gone, readers must not keep serving
		// the stale snapshot (mirrors loadLedger's ENOENT → EMPTY_LEDGER behavior).
		fs.unlinkSync(vecStorePathForSession(sid));
		expect(readDupMap(sid)).toEqual({});
	});

	it("saveStore invalidates — marks written by a later pass are visible immediately", async () => {
		const sid = freshSession("dd-inval");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0], FAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(readDupMap(sid)["u-2"]).toBeUndefined(); // canonical — no mark yet

		// New entry joins and is a near-dup of u-1 → the fresh write must invalidate
		// the cached snapshot so readers see the new mark without a file change they
		// caused themselves.
		seedLedger(sid, [{ id: "u-3", role: "user", content: "near a" }]);
		installFetch([NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 1 }));
		const dups = readDupMap(sid);
		expect(dups["u-3"]).toMatchObject({ of: "u-1" });
		expect(dups["u-2"]).toBeUndefined();
	});

	it("a failed pass never leaks unsaved marks through the cache (clone-before-mutate)", async () => {
		const sid = freshSession("dd-noleak");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0], FAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		const before = readDupMap(sid);

		// A second batch that WOULD mark a near-dup, but the endpoint dies mid-pass.
		seedLedger(sid, [{ id: "u-3", role: "user", content: "near a" }]);
		installFetch(null); // HTTP 500
		await maybeRunDeduper(sid, cfgWith({ batchSize: 1, failBackoffMs: 3_600_000 }));
		expect(readDupMap(sid)).toEqual(before); // u-3 unmarked — nothing persisted, nothing leaked
	});
});

describe("maybeRunDeduper — resilience", () => {
	it("endpoint failure → backoff gates an immediate retry", async () => {
		const sid = freshSession("dd-fail");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch(null); // HTTP 500
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2, failBackoffMs: 3_600_000 }));
		expect(calls).toHaveLength(1);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2, failBackoffMs: 3_600_000 }));
		expect(calls).toHaveLength(1); // gated
		expect(fs.existsSync(vecStorePathForSession(sid))).toBe(false); // nothing persisted
	});

	it("malformed response (wrong vector count) counts as failure — no partial state saved", async () => {
		const sid = freshSession("dd-malformed");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0]]); // one vector for two inputs
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2, failBackoffMs: 3_600_000 }));
		expect(fs.existsSync(vecStorePathForSession(sid))).toBe(false);
	});

	it("concurrent firings serialize — one in-flight pass per session", async () => {
		const sid = freshSession("dd-serial");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0], FAR]);
		// deferred first response — holds the running flag
		let release!: (v: Response) => void;
		const gate = new Promise<Response>((r) => { release = r; });
		responder = () => gate;
		const p1 = maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		const p2 = maybeRunDeduper(sid, cfgWith({ batchSize: 2 })); // should return early
		await Promise.resolve();
		release(new Response(JSON.stringify({ data: [{ embedding: [1, 0], index: 0 }, { embedding: FAR, index: 1 }] }), { status: 200 }));
		await Promise.all([p1, p2]);
		expect(calls).toHaveLength(1); // second firing never reached fetch
	});

	it("switching the embedding model resets the store (cross-model cosines are noise)", async () => {
		const sid = freshSession("dd-model");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "a" },
			{ id: "u-2", role: "user", content: "b" },
		]);
		installFetch([[1, 0], NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2, model: "model-a" }));
		expect(calls).toHaveLength(1);
		expect(readDupMap(sid)["u-2"]).toMatchObject({ of: "u-1" });

		// model-b: the store resets → everything re-embeds (second fetch is the
		// proof) and classification starts fresh — the same vectors re-mark u-2,
		// but as a FRESH computation, not a carry-over from model-a's store.
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2, model: "model-b" }));
		expect(calls).toHaveLength(2);
		expect(calls[1].body.input).toHaveLength(2); // u-1 re-embedded too, not just u-2
		expect(readDupMap(sid)["u-2"]).toMatchObject({ of: "u-1" });
	});
});

// ── Finding #1: the manifest/stub exemption ───────────────────────────────
// The Living Manifest is re-rendered EVERY call, so consecutive copies are
// 0.96-0.98 cosine near-dups of each other and of Layer-3 stubs. Pre-fix they
// were embedded and marked, and the model's turns ABOUT those marks archived as
// second-order dups - the near-dup machinery emitting the tokens it exists to
// suppress. Observed live: manifest rows at cos 0.90-0.94 against the agent's
// own tool results and thinking blocks.

const MANIFEST_ROW = (n: number) =>
	`### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n| _ctxstore_offloaded_x[${n}] | 🗺 ASSISTANT block — step ${n} | 🟢 live in kernel |`;
const STUB = "head text\n\n… [4100 chars (~1100 tokens) omitted by context budget — re-fetch: src/foo.ts; re-run the tool if you need the full output] …\n\ntail text";

describe("isDedupArtifactText — mechanical-output exemption", () => {
	it("matches every marker", () => {
		for (const m of DEDUP_ARTIFACT_MARKERS) expect(isDedupArtifactText(`prefix ${m} suffix`)).toBe(true);
	});

	it("does not match ordinary conversation content", () => {
		for (const t of ["build failed: 2 errors in src/a.ts", "please refactor the parser", "yes", "restarted pi"]) {
			expect(isDedupArtifactText(t)).toBe(false);
		}
	});
});

describe("maybeRunDeduper — artifact exemption", () => {
	it("never embeds manifest injections or stubs, and they never become canonical", async () => {
		const sid = freshSession("dd-artifact");
		seedLedger(sid, [
			{ id: "a-1", role: "user", content: MANIFEST_ROW(1) },
			{ id: "a-2", role: "user", content: MANIFEST_ROW(2) }, // 0.9x vs a-1 pre-fix
			{ id: "a-3", role: "tool", content: STUB },
			{ id: "u-1", role: "user", content: "original build log" },
			{ id: "u-2", role: "user", content: "re-run build log" }, // real near-dup
		]);
		// Vectors are positional: only the two REAL rows may be requested.
		installFetch([[1, 0], NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));

		expect(calls).toHaveLength(1);
		expect(calls[0].body.input).toHaveLength(2); // u-1, u-2 only - no manifest/stub embeddings
		const dups = readDupMap(sid);
		expect(dups["u-2"]).toMatchObject({ of: "u-1" }); // real dup detection intact
		expect(dups["a-1"]).toBeUndefined();
		expect(dups["a-2"]).toBeUndefined();
		expect(dups["a-3"]).toBeUndefined();
	});

	it("real content is never marked against an artifact canonical", async () => {
		// Pre-fix the manifest was the OLDEST row, hence canonical - so a later
		// near-identical turn could be marked "near-dup of <manifest row>".
		const sid = freshSession("dd-nocanon");
		seedLedger(sid, [
			{ id: "a-1", role: "user", content: MANIFEST_ROW(9) },
			{ id: "u-1", role: "user", content: MANIFEST_ROW(9) }, // identical to the injection
		]);
		installFetch([[1, 0]]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 1 }));
		expect(calls).toHaveLength(0); // nothing embeddable at all -> no request
		expect(readDupMap(sid)["u-1"]).toBeUndefined();
	});

	it("self-heals artifact marks a pre-fix pass left in the store", async () => {
		const sid = freshSession("dd-selfheal");
		const rows = [
			{ id: "a-1", role: "user", content: MANIFEST_ROW(1) },
			{ id: "u-1", role: "user", content: "topic one" },
			{ id: "u-2", role: "user", content: "topic two" },
		];
		seedLedger(sid, rows);
		// Seed the sidecar AS IF a pre-fix pass had already embedded and marked the
		// manifest row (the fixed code would never do this itself, so the state has to
		// be written directly). u-1 is embedded too, so nothing new is uncovered: the
		// threshold gate returns early and the purge must still happen.
		const model = DEFAULT_CONFIG.dedup.model;
		fs.writeFileSync(
			vecStorePathForSession(sid),
			JSON.stringify({
				model,
				dim: 2,
				vecs: { "a-1": [1, 0], "u-1": [1, 0.1] },
				dups: { "a-1": { of: "u-1", cos: 0.995 } },
			}),
			"utf8",
		);
		expect(readDupMap(sid)["a-1"]).toMatchObject({ of: "u-1" }); // pre-fix state present

		installFetch([[1, 0], NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));

		const dups = readDupMap(sid);
		expect(dups["a-1"]).toBeUndefined(); // artifact mark purged
		expect(dups["u-1"]).toBeUndefined(); // real rows untouched
	});

	it("a pure-artifact backlog triggers no embeddings request", async () => {
		const sid = freshSession("dd-backlog");
		seedLedger(sid, Array.from({ length: 40 }, (_, i) => ({ id: `a-${i}`, role: "user", content: MANIFEST_ROW(i) })));
		installFetch([[1, 0]]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 2 }));
		expect(calls).toHaveLength(0); // threshold gate never reached -> the runaway's cost driver is gone
	});

	it("dup chains stay depth 1 - no mark points at another mark", async () => {
		const sid = freshSession("dd-depth");
		seedLedger(sid, [
			{ id: "u-1", role: "user", content: "log run" },
			{ id: "u-2", role: "user", content: "log run" },
			{ id: "u-3", role: "user", content: "log run" },
			{ id: "u-4", role: "user", content: "log run" },
		]);
		installFetch([[1, 0], NEAR, NEAR, NEAR]);
		await maybeRunDeduper(sid, cfgWith({ batchSize: 4 }));
		const dups = readDupMap(sid);
		for (const [id, d] of Object.entries(dups)) {
			expect(d.of).toBe("u-1"); // oldest owns it
			expect(dups[d.of]).toBeUndefined(); // ...and is not itself a dup (no second-order chain)
			expect(id).not.toBe(d.of);
		}
		expect(dups["u-1"]).toBeUndefined();
	});
});
