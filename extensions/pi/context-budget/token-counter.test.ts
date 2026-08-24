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
});
