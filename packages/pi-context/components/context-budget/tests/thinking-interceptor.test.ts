import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import { DEFAULT_CONFIG, type ContextBudgetConfig, type ThinkingInterceptorConfig } from "../config.js";
import {
	interceptThinking,
	splitSegments,
	buildQueryAnchor,
	registerThinkingInterceptor,
	resetInterceptorState,
} from "../thinking-interceptor.js";
import { ledgerPathForSession } from "../layer-kernel-offload.js";

// House idiom: real fs against the production ledger dir via unique session
// ids; engines stubbed by swapping globalThis.fetch with a hand-rolled
// recorder (no vi.mock), restored in afterEach.

let seq = 0;
const created = new Set<string>();
function freshSession(tag: string): string {
	const id = `${tag}${process.pid}_${seq++}`;
	created.add(id);
	return id;
}

let calls: Array<{ url: string; body: any }> = [];
let responder: ((url: string, body: any) => Promise<Response>) | null = null;
const realFetch = globalThis.fetch;

function installFetch(): void {
	calls = [];
	globalThis.fetch = (async (url: any, init: any) => {
		const body = JSON.parse(String(init?.body ?? "{}"));
		calls.push({ url: String(url), body });
		if (responder) return responder(String(url), body);
		return new Response("boom", { status: 500 });
	}) as typeof fetch;
}

function okJson(payload: unknown): Response {
	return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
}

function cfgWith(over: Partial<ThinkingInterceptorConfig> = {}): ThinkingInterceptorConfig {
	// Pin "auto" so the engine-chain tests keep exercising the full fallback
	// chain regardless of the SHIPPED default (extractive — the reranker serves
	// RAG + summarisation on the consolidated stack).
	return { ...DEFAULT_CONFIG.thinkingInterceptor, engine: "auto", ...over };
}

function longThinking(chars: number, filler = "decide the beak curve, check pelican.py tests, measure apex slope 0.47, rerun render. "): string {
	let s = "";
	while (s.length < chars) s += filler;
	return s.slice(0, chars);
}

function assistantMsg(thinking: string, opts: { id?: string; text?: string; toolCalls?: boolean } = {}) {
	return {
		role: "assistant",
		id: opts.id ?? "m1",
		content: [
			{ type: "thinking", thinking, thinkingSignature: "sig-keep" },
			...(opts.text !== undefined ? [{ type: "text", text: opts.text }] : []),
			...(opts.toolCalls ? [{ type: "toolCall", id: "tc1", name: "edit", arguments: { path: "pelican.py" } }] : []),
		],
	};
}

afterEach(() => {
	globalThis.fetch = realFetch;
	responder = null;
	resetInterceptorState();
	for (const id of created) {
		try { fs.unlinkSync(ledgerPathForSession(id)); } catch { /* absent */ }
	}
});

describe("splitSegments", () => {
	it("packs sentence parts into segments within the cap and preserves text", () => {
		const segments = splitSegments("One. Two! Three; Four: Five. " + "x".repeat(50), 30);
		expect(segments.length).toBeGreaterThan(1);
		for (const s of segments) expect(s.length).toBeLessThanOrEqual(30);
		expect(segments.join(" ")).toContain("One.");
	});
	it("hard-splits parts longer than the cap", () => {
		const segments = splitSegments("x".repeat(100), 30);
		expect(segments).toEqual(["x".repeat(30), "x".repeat(30), "x".repeat(30), "x".repeat(10)]);
	});
});

describe("buildQueryAnchor", () => {
	it("anchors on final text + tool calls, never thinking", () => {
		const anchor = buildQueryAnchor(assistantMsg(longThinking(2000), { text: "Fix the culmen apex.", toolCalls: true }));
		expect(anchor).toContain("Fix the culmen apex.");
		expect(anchor).toContain("edit(");
		expect(anchor).not.toContain("beak curve");
	});
});

describe("interceptThinking", () => {
	it("short thinking is a no-op (no fetch, no ledger)", async () => {
		installFetch();
		const result = await interceptThinking(assistantMsg("short thought"), freshSession("ti-short"), cfgWith());
		expect(result).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it("non-assistant messages are ignored", async () => {
		installFetch();
		const result = await interceptThinking({ role: "user", id: "u1", content: longThinking(3000) }, freshSession("ti-user"), cfgWith());
		expect(result).toBeNull();
	});

	it("abstractive engine rewrites, archives the original to the ledger, keeps head/tail verbatim", async () => {
		installFetch();
		const summaryText = "Decided: apex at 40% span, monotone taper; pelican.py tests stay green.";
		responder = (url) => {
			if (url.includes(":8084")) return okJson({ choices: [{ message: { content: summaryText } }] });
			throw new Error("rerank should not be called when abstractive succeeds");
		};
		const sid = freshSession("ti-abs");
		const original = longThinking(4000);
		const msg = assistantMsg(original, { id: "abs1", text: "Applying the fix." });
		const result = await interceptThinking(msg, sid, cfgWith());

		expect(result).not.toBeNull();
		expect(result!.engine).toBe("abstractive");
		const block = (result!.message.content as any[]).find((b) => b.type === "thinking");
		expect(block.thinking.length).toBeLessThan(original.length);
		expect(block.thinking).toContain(summaryText);
		expect(block.thinking.startsWith("[thinking summary")).toBe(true); // pointer first
		expect(block.thinking).toContain(original.slice(0, 200).trimEnd()); // head verbatim
		expect(block.thinking.endsWith(original.slice(-200).trimStart())).toBe(true); // tail verbatim
		expect(block.thinkingSignature).toBe("sig-keep"); // signature untouched
		// Other blocks preserved as-is
		expect((result!.message.content as any[]).some((b) => b.type === "text" && b.text === "Applying the fix.")).toBe(true);
		// Original archived full-fidelity with a recall pointer naming the row id
		const rows = fs.readFileSync(ledgerPathForSession(sid), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		expect(rows).toHaveLength(1);
		expect(rows[0].kind).toBe("thinking");
		expect(rows[0].content).toBe(original);
		expect(rows[0].sourceMsgId).toBe("abs1");
		expect(block.thinking).toContain(rows[0].id); // pointer names the exact row
		// The event's message object was never mutated
		expect((msg.content as any[])[0].thinking).toBe(original);
	});

	it("abstractive failure falls back to extractive rerank (original order preserved)", async () => {
		installFetch();
		responder = (url, body) => {
			if (url.includes(":8084")) return new Response("down", { status: 500 });
			if (url.includes(":8083")) {
				// Rank the LAST segment highest — the summary must still reassemble in original order.
				return okJson({ results: body.documents.map((_: string, i: number) => ({ index: i, relevance_score: i })).reverse() });
			}
			throw new Error("unexpected url");
		};
		const sid = freshSession("ti-ext");
		const result = await interceptThinking(assistantMsg(longThinking(4000), { id: "ext1" }), sid, cfgWith());
		expect(result!.engine).toBe("extractive");
		expect(calls.some((c) => c.url.includes(":8084"))).toBe(true);
		expect(calls.some((c) => c.url.includes(":8083"))).toBe(true);
		const block = (result!.message.content as any[]).find((b) => b.type === "thinking");
		expect(block.thinking.length).toBeLessThan(4000);
		// head span is still the original opening (after the pointer line)
		expect(block.thinking).toContain(longThinking(4000).slice(0, 200).trimEnd());
	});

	it("both engines fail → original stands, ledger stays empty, then backoff suppresses retries", async () => {
		installFetch(); // default responder = 500 everywhere
		const sid = freshSession("ti-fail");
		const msg = assistantMsg(longThinking(3000), { id: "fail1" });
		const result = await interceptThinking(msg, sid, cfgWith({ failBackoffMs: 60_000 }));
		expect(result).toBeNull();
		expect(fs.existsSync(ledgerPathForSession(sid))).toBe(false); // preserve-first: no summary → no archive
		// Backoff: a fresh call within the window must not even hit the engines.
		const before = calls.length;
		const retry = await interceptThinking(msg, sid, cfgWith({ failBackoffMs: 60_000 }));
		expect(retry).toBeNull();
		expect(calls.length).toBe(before);
	});

	it("engine=extractive never calls the summarizer endpoint", async () => {
		installFetch();
		responder = (_url, body) => okJson({ results: body.documents.map((_: string, i: number) => ({ index: i, relevance_score: 0.5 })) });
		const result = await interceptThinking(assistantMsg(longThinking(3000), { id: "p1" }), freshSession("ti-pin"), cfgWith({ engine: "extractive" }));
		expect(result!.engine).toBe("extractive");
		expect(calls.some((c) => c.url.includes(":8084"))).toBe(false);
	});

	it("SHIPPED DEFAULT runs extractive-only — no summarizer endpoint dependency on the consolidated stack", async () => {
		installFetch();
		responder = (_url, body) => okJson({ results: body.documents.map((_: string, i: number) => ({ index: i, relevance_score: 0.5 })) });
		// Raw DEFAULT_CONFIG — not cfgWith's pinned "auto".
		const shipped = { ...DEFAULT_CONFIG.thinkingInterceptor };
		expect(shipped.engine).toBe("extractive");
		const result = await interceptThinking(assistantMsg(longThinking(3000), { id: "d1" }), freshSession("ti-def"), shipped);
		expect(result!.engine).toBe("extractive");
		expect(calls.some((c) => c.url.includes(":8084"))).toBe(false);
		expect(calls.some((c) => c.url.includes(":8083"))).toBe(true);
	});

	it("giant block skips abstractive (would 400 against the sidecar ctx), goes extractive, no backoff poison", async () => {
		installFetch();
		let rerankDocs = -1;
		responder = (url, body) => {
			if (url.includes(":8084")) throw new Error("abstractive must not be called for an oversized block");
			if (url.includes(":8083")) {
				rerankDocs = body.documents.length;
				return okJson({ results: body.documents.map((_: string, i: number) => ({ index: i, relevance_score: 1 - i / body.documents.length })) });
			}
			throw new Error("unexpected url");
		};
		const sid = freshSession("ti-giant");
		// 66.9k chars — the live escapee's exact size class, far above maxAbstractiveChars.
		const giant = longThinking(66_900);
		const result = await interceptThinking(assistantMsg(giant, { id: "g1" }), sid, cfgWith());
		expect(result).not.toBeNull();
		expect(result!.engine).toBe("extractive");
		expect(calls.some((c) => c.url.includes(":8084"))).toBe(false); // skipped before any doomed request
		expect(rerankDocs).toBeLessThanOrEqual(cfgWith().rerankMaxDocs); // sampled down
		const block = (result!.message.content as any[]).find((b: any) => b.type === "thinking");
		expect(block.thinking.length).toBeLessThan(giant.length);
		// Original archived in full.
		const rows = fs.readFileSync(ledgerPathForSession(sid), "utf8").trim().split("\n").map((l: string) => JSON.parse(l));
		expect(rows[0].content).toBe(giant);
	});

	it("HTTP 4xx from the summarizer does NOT engage backoff (endpoint healthy, input-shaped)", async () => {
		installFetch();
		responder = (url) => {
			if (url.includes(":8084")) return new Response("context overflow", { status: 400 });
			return okJson({ results: [{ index: 0, relevance_score: 0.9 }] });
		};
		const sid = freshSession("ti-4xx");
		const cfg = cfgWith({ failBackoffMs: 60_000 });
		const first = await interceptThinking(assistantMsg(longThinking(3000), { id: "a1" }), sid, cfg);
		expect(first!.engine).toBe("extractive"); // abstractive 400'd, extractive caught it
		// Second call: abstractive is NOT in backoff — it is tried again (and 400s again),
		// so extractive must have received a second rerank request.
		const before = calls.filter((c) => c.url.includes(":8083")).length;
		const second = await interceptThinking(assistantMsg(longThinking(3000), { id: "a2" }), sid, cfg);
		expect(second!.engine).toBe("extractive");
		expect(calls.filter((c) => c.url.includes(":8083")).length).toBe(before + 1);
	});

	it("engine failure on ONE block does not abort the others (per-block outcomes)", async () => {
		installFetch();
		responder = (url) => {
			if (url.includes(":8084")) {
				// Fail the second summarisation (empty output), succeed the first.
				const served = calls.filter((c) => c.url.includes(":8084")).length;
				if (served >= 2) return okJson({ choices: [{ message: { content: "" } }] });
				return okJson({ choices: [{ message: { content: "ok summary" } }] });
			}
			// Rerank (block 2's fallback) is DOWN too — block 2 must keep its original.
			return new Response("down", { status: 500 });
		};
		const msg = {
			role: "assistant",
			id: "mix1",
			content: [
				{ type: "thinking", thinking: longThinking(2000) },
				{ type: "thinking", thinking: longThinking(2500) },
			],
		};
		const sid = freshSession("ti-mix");
		const result = await interceptThinking(msg, sid, cfgWith());
		expect(result).not.toBeNull();
		const blocks = (result!.message.content as any[]).filter((b: any) => b.type === "thinking");
		expect(blocks[0].thinking).toContain("ok summary"); // succeeded → rewritten
		expect(blocks[1].thinking).toBe(longThinking(2500)); // both engines failed → original kept
		// Only the rewritten block was archived.
		const rows = fs.readFileSync(ledgerPathForSession(sid), "utf8").trim().split("\n").map((l: string) => JSON.parse(l));
		expect(rows).toHaveLength(1);
		expect(rows[0].sourceMsgId).toBe("mix1");
	});

	it("multi-block messages get per-block summaries", async () => {
		installFetch();
		const summaries = ["first block summary", "second block summary"];
		let served = 0;
		responder = () => okJson({ choices: [{ message: { content: summaries[served++] ?? "?" } }] });
		const msg = {
			role: "assistant",
			id: "multi1",
			content: [
				{ type: "thinking", thinking: longThinking(2000) },
				{ type: "text", text: "mid" },
				{ type: "thinking", thinking: longThinking(2500) },
			],
		};
		const sid = freshSession("ti-multi");
		const result = await interceptThinking(msg, sid, cfgWith());
		expect(result).not.toBeNull();
		const blocks = (result!.message.content as any[]).filter((b) => b.type === "thinking");
		expect(blocks[0].thinking).toContain("first block summary");
		expect(blocks[1].thinking).toContain("second block summary");
		const rows = fs.readFileSync(ledgerPathForSession(sid), "utf8").trim().split("\n");
		expect(rows).toHaveLength(2);
	});
});

describe("registerThinkingInterceptor", () => {
	it("replaces via the handler contract; provider-gated to local models; never throws", async () => {
		installFetch();
		responder = (url) => {
			if (url.includes(":8084")) return okJson({ choices: [{ message: { content: "summary" } }] });
			return okJson({ results: [] });
		};
		let handler: ((event: { message: any }, ctx: any) => Promise<{ message: any } | undefined>) | undefined;
		const pi = {
			on: (_event: "message_end", h: typeof handler) => {
				handler = h;
			},
		};
		const cfg = { ...DEFAULT_CONFIG, thinkingInterceptor: cfgWith() } as ContextBudgetConfig;
		registerThinkingInterceptor(pi as any, cfg);

		const sid = freshSession("ti-reg");
		const localCtx = { model: { provider: "llama-swap", id: "qwen" }, sessionManager: { getSessionId: () => sid } };
		const result = await handler!( { message: assistantMsg(longThinking(3000), { id: "r1" }) }, localCtx);
		expect(result).toBeDefined();
		expect(result!.message).toBeDefined();

		// Non-local provider: untouched.
		const cloudResult = await handler!({ message: assistantMsg(longThinking(3000), { id: "r2" }) }, { model: { provider: "anthropic" } });
		expect(cloudResult).toBeUndefined();

		// Missing model info: unproved provider — also untouched.
		const blindResult = await handler!({ message: assistantMsg(longThinking(3000), { id: "r3" }) }, {});
		expect(blindResult).toBeUndefined();
	});

	it("does not register when disabled", () => {
		let registered = false;
		const pi = { on: () => { registered = true; } };
		registerThinkingInterceptor(pi as any, { ...DEFAULT_CONFIG, thinkingInterceptor: cfgWith({ enabled: false }) } as ContextBudgetConfig);
		expect(registered).toBe(false);
	});
});
