import { describe, expect, it } from "vitest";
import { evaluateGate, type GateMirror } from "./state-gates-core.js";

const mirror: GateMirror = {
	steps: [
		{ id: 1, status: "pending", depends_on: [] },
		{ id: 2, status: "in_progress", depends_on: [1] },
		{ id: 3, status: "pending", depends_on: [2] },
		{ id: 4, status: "done", depends_on: [1] },
		{ id: 5, status: "pending", depends_on: [4] },
		{ id: 6, status: "pending", depends_on: [99] }, // missing dep id
	],
};

describe("evaluateGate — deps rule (Phase A, mirror-only)", () => {
	it("blocks complete when a dependency is not done", () => {
		const v = evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["deps"]);
		expect(v.block).toBe(true);
		expect(v.reason).toContain("#1");
	});

	it("blocks start with unmet dependencies", () => {
		const v = evaluateGate("progress", { action: "start", id: 3 }, mirror, ["deps"]);
		expect(v.block).toBe(true);
		expect(v.reason).toContain("#2");
	});

	it("blocks when a dependency id is missing from the mirror", () => {
		expect(evaluateGate("progress", { action: "start", id: 6 }, mirror, ["deps"]).block).toBe(true);
	});

	it("allows start/complete when all dependencies are done", () => {
		expect(evaluateGate("progress", { action: "start", id: 5 }, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "complete", id: 5 }, mirror, ["deps"]).block).toBe(false);
	});

	it("allows when the rule is disabled", () => {
		expect(evaluateGate("progress", { action: "complete", id: 2 }, mirror, []).block).toBe(false);
	});

	it("allows other tools, actions, unknown ids, and malformed input", () => {
		expect(evaluateGate("bash", { action: "complete", id: 2 }, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "get", id: 2 }, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "start", id: 42 }, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "start" }, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", null, mirror, ["deps"]).block).toBe(false);
	});

	it("allows on missing or corrupt mirror evidence (no-op safety)", () => {
		expect(evaluateGate("progress", { action: "complete", id: 2 }, null, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "complete", id: 2 }, undefined, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", { action: "complete", id: 2 }, { steps: "nope" } as never, ["deps"]).block).toBe(false);
	});
});
