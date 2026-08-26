import { describe, expect, it } from "vitest";
import { countTokens, detectProvider, ratioForModel, TokenProvider } from "./token-counter.js";

describe("detectProvider", () => {
	it("routes OpenAI model ids to OPENAI", () => {
		expect(detectProvider("gpt-4o")).toBe(TokenProvider.OPENAI);
	});
	it("routes Anthropic model ids to ANTHROPIC", () => {
		expect(detectProvider("claude-3-5-sonnet")).toBe(TokenProvider.ANTHROPIC);
	});
	it("returns null for unknown models (safe fallback)", () => {
		expect(detectProvider("mystery-model")).toBeNull();
	});
});

describe("countTokens", () => {
	it("counts zero tokens for empty text without throwing", () => {
		expect(countTokens("", "gpt-4o")).toBe(0);
	});
	it("produces a positive ceil estimate for OpenAI input", () => {
		const n = countTokens("hello world", "gpt-4o");
		expect(n).toBeGreaterThan(0);
	});
	it("uses the Anthropic ratio (higher) than OpenAI for same length", () => {
		expect(ratioForModel("claude-3-opus")).toBeGreaterThan(ratioForModel("gpt-4o"));
	});
	it("keeps pure-ASCII counts bit-identical to the legacy chars×ratio formula", () => {
		// Guards the no-float-drift baseline: correction loop must be a no-op here.
		expect(countTokens("hello world", "gpt-4o")).toBe(Math.ceil("hello world".length * ratioForModel("gpt-4o")));
	});
});

describe("countTokens — M1 multibyte/CJK class corrections", () => {
	it("counts pure CJK at ~1 token per char instead of the family ratio", () => {
		// 4 ideographs + fullwidth comma U+FF0C, every char special-class @ 1.0
		expect(countTokens("你好，世界", "qwen3-35b")).toBe(5);
	});
	it("counts Hangul syllables at ~1 token per char", () => {
		expect(countTokens("안녕하세요", "gpt-4o")).toBe(5);
	});
	it("adds corrections on mixed ASCII+CJK text without disturbing the ASCII share", () => {
		// "hello " = 6 units × 0.275 = 1.65; 世界 = 2 × 1.0 → 3.65 → ceil 4
		expect(countTokens("hello 世界", "gpt-4o")).toBe(4);
	});
	it("counts emoji at ~2 tokens (byte-fallback cost) incl. astral surrogate pairs", () => {
		// 🚀 (U+1F680) = 2.0; " launch" = 7 × 0.275 = 1.925 → 3.925 → ceil 4
		expect(countTokens("🚀 launch", "gpt-4o")).toBe(4);
	});
	it("handles astral-plane CJK (Ext B) via the 2-UTF-16-unit correction", () => {
		// 𠀀 U+20000: baseline 2×0.275=0.55, corrected to 1.0 → ceil 1
		expect(countTokens("𠀀", "gpt-4o")).toBe(1);
	});
	it("counts kana (hiragana/katakana) at ~1 token per char", () => {
		expect(countTokens("こんにちはカタカナ", "claude-3-opus")).toBe(9);
	});
});
