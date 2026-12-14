import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import {
	DEFAULT_CONFIG,
	parseRelevancePolicyMd,
	RELEVANCE_PRESETS,
	resolveRelevanceConfig,
	type ContextBudgetConfig,
	type RelevanceConfig,
} from "../config.js";
import {
	buildUnits,
	unitEmbedText,
	maybeEmbedUnits,
	computeRelevanceScores,
	unitVecStorePathForSession,
} from "../layer-relevance.js";
import { offloadStaleTurns, ledgerPathForSession } from "../layer-kernel-offload.js";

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
function tok(n: number): string {
	return "x".repeat(n * 4);
}
function msg(role: string, tokens: number, id: string, text?: string): any {
	return { role, id, content: text ?? tok(tokens), timestamp: 1000 };
}

let calls: Array<{ url: string; body: any }> = [];
let vectors: number[][] | null = null;
let responder: ((body: any) => Promise<Response>) | null = null;
const realFetch = globalThis.fetch;

function installFetch(nextVectors: number[][] | null): void {
	calls = [];
	vectors = nextVectors;
	responder = null;
	globalThis.fetch = (async (url: any, init: any) => {
		calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
		if (responder) return responder(JSON.parse(String(init?.body ?? "{}")));
		if (vectors === null) return new Response("boom", { status: 500 });
		const input: string[] = JSON.parse(String(init?.body ?? "{}")).input ?? [];
		return new Response(JSON.stringify({
			data: vectors.slice(0, input.length).map((embedding, index) => ({ embedding, index })),
		}), { status: 200, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
}

function relCfg(over: Partial<RelevanceConfig> = {}): RelevanceConfig {
	return { ...DEFAULT_CONFIG.relevance, ...over };
}
function cfgWithRel(over: Partial<RelevanceConfig> = {}): ContextBudgetConfig {
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.relevance = relCfg(over);
	return cfg;
}

function seedUnitVecs(sessionId: string, vecs: Record<string, number[]>, model = DEFAULT_CONFIG.relevance.model): void {
	fs.writeFileSync(unitVecStorePathForSession(sessionId), JSON.stringify({ model, dim: 2, vecs }), "utf8");
}

afterEach(() => {
	globalThis.fetch = realFetch;
	responder = null;
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* absent */ }
		try { fs.unlinkSync(unitVecStorePathForSession(id)); } catch { /* absent */ }
	}
});

describe("parseRelevancePolicyMd", () => {
	it("extracts the pi-relevance fence, policy + overrides; malformed → null", () => {
		const md = "# Policy\n\nprose…\n\n```pi-relevance\n{ \"policy\": \"aggressive\", \"protectThreshold\": 0.7 }\n```\n";
		const parsed = parseRelevancePolicyMd(md);
		expect(parsed?.policy).toBe("aggressive");
		expect(parsed?.overrides).toEqual({ protectThreshold: 0.7 });
		expect(parseRelevancePolicyMd("no fence here")).toBeNull();
		expect(parseRelevancePolicyMd("```pi-relevance\n{broken\n```")).toBeNull();
	});
});

describe("resolveRelevanceConfig", () => {
	it("applies presets, then explicit overrides win; weights normalise; clamps hold", () => {
		const base = cfgWithRel(); // balanced defaults
		const aggressive = resolveRelevanceConfig(
			{ ...structuredClone(base), relevance: { ...base.relevance, relevanceWeight: 0.1, ageWeight: 0.1 } },
		);
		// No policy file exists in the test env → config stands (weights normalised to 0.5/0.5)
		expect(aggressive.config.relevanceWeight + aggressive.config.ageWeight).toBeCloseTo(1);
		expect(aggressive.source).toBe("config");

		// Preset table sanity — the loader's contract with the policy file.
		expect(RELEVANCE_PRESETS.conservative.relevanceWeight).toBe(0);
		expect(RELEVANCE_PRESETS.aggressive.pierceRecentWindow).toBe(true);
		expect(RELEVANCE_PRESETS.balanced.protectThreshold).toBeCloseTo(0.78);
	});

	it("clampRelevance rejects out-of-range weights/thresholds back to defaults", () => {
		const bad = cfgWithRel({ protectThreshold: 5, relevanceWeight: -3, ageWeight: 0.35 });
		// Out-of-range values reset at load time through mergeDefaults — simulate by
		// calling the loader path used in production (DEFAULT < example < user).
		const cfg = { ...structuredClone(DEFAULT_CONFIG), relevance: bad.relevance };
		const resolved = resolveRelevanceConfig(cfg);
		expect(resolved.config.protectThreshold).toBeLessThanOrEqual(1.01);
		expect(resolved.config.relevanceWeight).toBeGreaterThanOrEqual(0);
	});
});

describe("buildUnits / unitEmbedText", () => {
	it("units mirror offloadStaleTurns (lead + trailing toolResults); thinking excluded from embed text", () => {
		const messages = [
			msg("user", 10, "u0", "fix the pelican beak"),
			msg("assistant", 20, "a0"),
			{ role: "toolResult", id: "t0", content: [{ type: "text", text: "test output: OK" }] },
			msg("user", 10, "u1", "now the culmen"),
		];
		const units = buildUnits(messages);
		expect(units.map((u) => u.leadId)).toEqual(["user-u0", "assistant-a0", "user-u1"]);
		expect(units[1].messages).toHaveLength(2); // toolResult folded into its lead

		const embed = unitEmbedText(buildUnits([
			{ role: "assistant", id: "a9", content: [
				{ type: "thinking", thinking: "secret scratchpad reasoning" },
				{ type: "text", text: "Edited pelican.py" },
				{ type: "toolCall", id: "tc", name: "bash", arguments: { cmd: "pytest" } },
			] },
		])[0], 1000);
		expect(embed).toContain("Edited pelican.py");
		expect(embed).toContain("bash(");
		expect(embed).not.toContain("secret scratchpad");
	});
});

describe("maybeEmbedUnits", () => {
	it("batches uncovered units through the embeddings endpoint and persists the store", async () => {
		installFetch([[1, 0], [0, 1], [1, 1]]);
		const sid = freshSession("rel-embed");
		const messages = [msg("user", 10, "u0", "a"), msg("user", 10, "u1", "b"), msg("user", 10, "u2", "c")];
		await maybeEmbedUnits(sid, relCfg({ batchSize: 3 }), messages);
		expect(calls).toHaveLength(1);
		expect(calls[0].body.input).toHaveLength(3);
		const store = JSON.parse(fs.readFileSync(unitVecStorePathForSession(sid), "utf8"));
		expect(Object.keys(store.vecs).sort()).toEqual(["user-u0", "user-u1", "user-u2"]);

		// Second firing: nothing uncovered → no request (and prunes nothing).
		await maybeEmbedUnits(sid, relCfg({ batchSize: 3 }), messages);
		expect(calls).toHaveLength(1);
	});

	it("prunes vectors whose units left the working set", async () => {
		installFetch([[1, 0], [0, 1]]);
		const sid = freshSession("rel-prune");
		await maybeEmbedUnits(sid, relCfg({ batchSize: 2 }), [msg("user", 10, "u0", "a"), msg("user", 10, "u1", "b")]);
		// u1 gone from the set; u2 uncovered — one firing covers both jobs.
		installFetch([[1, 1]]);
		await maybeEmbedUnits(sid, relCfg({ batchSize: 1 }), [msg("user", 10, "u0", "a"), msg("user", 10, "u2", "c")]);
		const store = JSON.parse(fs.readFileSync(unitVecStorePathForSession(sid), "utf8"));
		expect(Object.keys(store.vecs).sort()).toEqual(["user-u0", "user-u2"]);
	});

	it("failure sets backoff and never throws; batch threshold gates firing", async () => {
		installFetch(null); // 500 everywhere
		const sid = freshSession("rel-fail");
		const messages = [msg("user", 10, "u0", "a"), msg("user", 10, "u1", "b")];
		await expect(maybeEmbedUnits(sid, relCfg({ batchSize: 2, failBackoffMs: 60_000 }), messages)).resolves.toBeUndefined();
		expect(fs.existsSync(unitVecStorePathForSession(sid))).toBe(false);
		const before = calls.length;
		await maybeEmbedUnits(sid, relCfg({ batchSize: 2, failBackoffMs: 60_000 }), messages);
		expect(calls.length).toBe(before); // backoff suppresses
		// Threshold gate: not enough uncovered units → no request at all.
		installFetch([[1, 0]]);
		const sid2 = freshSession("rel-gate");
		await maybeEmbedUnits(sid2, relCfg({ batchSize: 5 }), [msg("user", 10, "u0", "a")]);
		expect(calls.filter((c) => c.body.model)).toHaveLength(0);
	});
});

describe("computeRelevanceScores", () => {
	it("scores units against the focus centroid; not ready below 2 focus vectors", () => {
		const sid = freshSession("rel-score");
		const messages = [msg("user", 10, "u0", "a"), msg("user", 10, "u1", "b"), msg("user", 10, "u2", "c")];
		// Empty store → not ready.
		expect(computeRelevanceScores(sid, relCfg(), messages).ready).toBe(false);
		// Focus = centroid of the last 3 units = mean([1,0],[0,1],[1,0]) = [2,1].
		seedUnitVecs(sid, { "user-u0": [1, 0], "user-u1": [0, 1], "user-u2": [1, 0] });
		const { scores, ready } = computeRelevanceScores(sid, relCfg({ focusUnits: 3 }), messages);
		expect(ready).toBe(true);
		expect(scores.get("user-u0")).toBeCloseTo(2 / Math.sqrt(5), 2); // ≈ 0.894
		expect(scores.get("user-u1")).toBeCloseTo(1 / Math.sqrt(5), 2); // ≈ 0.447
	});
});

describe("offloadStaleTurns — relevance integration", () => {
	function scenario(): { sid: string; messages: any[] } {
		// 5 units; keepRecent=1 → units 0..3 stale (after pin 0), last unit protected.
		const messages = [
			msg("user", 40, "u0", "the task: fix the pelican"), // pinned (pinFirstUnits=1)
			msg("user", 40, "u1", "related old turn about pelican beak"),
			msg("user", 40, "u2", "totally unrelated detour about tax forms"),
			msg("user", 40, "u3", "another unrelated detour about weather"),
			msg("user", 40, "u4", "current turn: continue the pelican fix"),
		];
		return { sid: freshSession("rel-off"), messages };
	}

	function archivedIds(result: ReturnType<typeof offloadStaleTurns>): string[] {
		return [...result.archivedIds];
	}

	it("no scores → chronological oldest-first (legacy golden)", () => {
		const { sid, messages } = scenario();
		const result = offloadStaleTurns(messages, sid, 1, null, 1, 0, 1);
		expect(archivedIds(result)).toEqual(["user-u1"]);
	});

	it("protection holds related old units; unrelated mid-unit archives first", () => {
		const { sid, messages } = scenario();
		// Explicit scores for determinism: u1 clearly related, u2/u3 clearly not.
		const explicit = new Map<string, number>([["user-u1", 0.95], ["user-u2", 0.05], ["user-u3", 0.05]]);
		const result = offloadStaleTurns(
			messages, sid, 1, null, 1, 0, 1,
			explicit, { protect: true, protectThreshold: 0.78, relevanceWeight: 0.65, ageWeight: 0.35 },
		);
		// u1 held by protection; among u2/u3, u2 is older — both unrelated, age breaks the tie.
		expect(result.archivedIds.has("user-u1")).toBe(false);
		expect(result.archivedIds.has("user-u2")).toBe(true);
	});

	it("ordering: unrelated NEWER unit archives before related-but-protected older ones are gone", () => {
		const { sid, messages } = scenario();
		// batchSize 2 with protect off: both unrelated u2/u3 go first regardless of age.
		const explicit = new Map<string, number>([["user-u1", 0.95], ["user-u2", 0.05], ["user-u3", 0.05]]);
		const result = offloadStaleTurns(
			messages, sid, 1, null, 2, 0, 1,
			explicit, { protect: false, relevanceWeight: 0.9, ageWeight: 0.1, protectThreshold: 0.78 },
		);
		const archived = archivedIds(result);
		expect(archived).toContain("user-u2");
		expect(archived).toContain("user-u3");
		expect(archived).not.toContain("user-u4"); // last unit never eligible
		expect(archived).not.toContain("user-u0"); // pinned
	});

	it("pierceRecentWindow: clearly-unrelated recent unit becomes eligible; last unit still never", () => {
		const { sid, messages } = scenario();
		const explicit = new Map<string, number>([["user-u1", 0.1], ["user-u2", 0.1], ["user-u3", 0.1]]);
		const result = offloadStaleTurns(
			messages, sid, 3 /* only u1 stale by recency: u2,u3,u4 recent */, null, 5, 0, 1,
			explicit, { protect: true, protectThreshold: 0.78, pierceRecentWindow: true, relevanceWeight: 0.65, ageWeight: 0.35 },
		);
		const archived = archivedIds(result);
		expect(archived).toContain("user-u1"); // stale + unrelated
		expect(archived).toContain("user-u2"); // pierced: cos 0.1 < 0.78-0.15
		expect(archived).toContain("user-u3"); // pierced
		expect(archived).not.toContain("user-u4"); // last unit is sacred
		expect(archived).not.toContain("user-u0"); // pinned
	});

	it("hard-overflow posture: protect=false still protects the pinned + last units", () => {
		const { sid, messages } = scenario();
		const explicit = new Map<string, number>([["user-u1", 0.99], ["user-u2", 0.99], ["user-u3", 0.99]]);
		const result = offloadStaleTurns(
			messages, sid, 1, null, 5, 0, 1,
			explicit, { protect: false, relevanceWeight: 0.5, ageWeight: 0.5 },
		);
		const archived = archivedIds(result);
		expect(archived.sort()).toEqual(["user-u1", "user-u2", "user-u3"]); // progress despite high cos
	});
});
