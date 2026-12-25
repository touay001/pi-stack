import { describe, expect, it } from "vitest";
import { evaluateGate, type GateEvidence, type GateMirror } from "./state-gates-core.js";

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

describe("evaluateGate — evidence rule (Phase B, session-branch)", () => {
	const noWork: GateEvidence = { startAnchorKnown: true, hasSuccessfulToolResultSinceStart: false };
	const worked: GateEvidence = { startAnchorKnown: true, hasSuccessfulToolResultSinceStart: true };
	const unknown: GateEvidence = { startAnchorKnown: false, hasSuccessfulToolResultSinceStart: false };

	it("blocks complete of an in-progress step with no successful tool_result since start", () => {
		const v = evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["evidence"], noWork);
		expect(v.block).toBe(true);
		expect(v.reason).toContain("#2");
	});

	it("allows when a successful tool_result followed the start", () => {
		expect(evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["evidence"], worked).block).toBe(false);
	});

	it("allows when the start anchor is unknown or evidence is absent", () => {
		expect(evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["evidence"], unknown).block).toBe(false);
		expect(evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["evidence"]).block).toBe(false);
	});

	it("only gates complete of in-progress steps", () => {
		expect(evaluateGate("progress", { action: "start", id: 2 }, mirror, ["evidence"], noWork).block).toBe(false);
		expect(evaluateGate("progress", { action: "complete", id: 1 }, mirror, ["evidence"], noWork).block).toBe(false); // pending
		expect(evaluateGate("progress", { action: "complete", id: 4 }, mirror, ["evidence"], noWork).block).toBe(false); // already done
	});

	it("is opt-in: deps-only config ignores evidence", () => {
		// #5's dep #4 is done, so deps passes; with evidence not enabled it must allow.
		expect(evaluateGate("progress", { action: "complete", id: 5 }, mirror, ["deps"], noWork).block).toBe(false);
	});
});

describe("evaluateGate — artifact rule (Phase B, mirror)", () => {
	const withArtifacts: GateMirror = {
		steps: [
			{ id: 1, status: "in_progress", depends_on: [], artifacts: ["src/a.ts", "src/b.ts"] },
			{ id: 2, status: "pending", depends_on: [1], artifacts: ["src/c.ts"] },
		],
	};

	it("allows edit/write to a declared artifact of any step", () => {
		expect(evaluateGate("edit", { path: "src/a.ts" }, withArtifacts, ["artifact"]).block).toBe(false);
		expect(evaluateGate("write", { path: "src/c.ts" }, withArtifacts, ["artifact"]).block).toBe(false);
	});

	it("blocks edit/write outside the declared artifacts while a step is in progress", () => {
		const v = evaluateGate("edit", { path: "src/other.ts" }, withArtifacts, ["artifact"]);
		expect(v.block).toBe(true);
		expect(v.reason).toContain("src/other.ts");
		expect(evaluateGate("write", { path: "src/other.ts" }, withArtifacts, ["artifact"]).block).toBe(true);
	});

	it("imposes no constraint when no in-progress step declares artifacts", () => {
		const noArtifacts: GateMirror = { steps: [{ id: 1, status: "in_progress", depends_on: [] }] };
		expect(evaluateGate("edit", { path: "any.ts" }, noArtifacts, ["artifact"]).block).toBe(false);
		const noActive: GateMirror = { steps: [{ id: 1, status: "pending", depends_on: [], artifacts: ["x.ts"] }] };
		expect(evaluateGate("edit", { path: "any.ts" }, noActive, ["artifact"]).block).toBe(false);
	});

	it("ignores non-edit/write tools, malformed input, and disabled rule", () => {
		expect(evaluateGate("read", { path: "src/other.ts" }, withArtifacts, ["artifact"]).block).toBe(false);
		expect(evaluateGate("edit", { path: 42 }, withArtifacts, ["artifact"]).block).toBe(false);
		expect(evaluateGate("edit", { path: "src/other.ts" }, withArtifacts, ["deps"]).block).toBe(false);
	});
});

describe("evaluateGate — edge cases", () => {
	const noWork: GateEvidence = { startAnchorKnown: true, hasSuccessfulToolResultSinceStart: false };

	it("allows an empty steps array", () => {
		expect(evaluateGate("progress", { action: "start", id: 1 }, { steps: [] }, ["deps", "evidence"], noWork).block).toBe(false);
		expect(evaluateGate("edit", { path: "x.ts" }, { steps: [] }, ["artifact"]).block).toBe(false);
	});

	it("blocks a self-dependency that is not done", () => {
		const selfDep: GateMirror = { steps: [{ id: 1, status: "pending", depends_on: [1] }] };
		expect(evaluateGate("progress", { action: "start", id: 1 }, selfDep, ["deps"]).block).toBe(true);
	});

	it("resolves duplicate step ids by first match (documented Array.find behaviour)", () => {
		const dupDoneFirst: GateMirror = {
			steps: [
				{ id: 1, status: "done", depends_on: [] },
				{ id: 1, status: "pending", depends_on: [99] },
				{ id: 2, status: "pending", depends_on: [1] },
			],
		};
		expect(evaluateGate("progress", { action: "start", id: 2 }, dupDoneFirst, ["deps"]).block).toBe(false);
		const dupPendingFirst: GateMirror = {
			steps: [
				{ id: 1, status: "pending", depends_on: [] },
				{ id: 1, status: "done", depends_on: [] },
				{ id: 2, status: "pending", depends_on: [1] },
			],
		};
		expect(evaluateGate("progress", { action: "start", id: 2 }, dupPendingFirst, ["deps"]).block).toBe(true);
	});

	it("rejects non-finite ids", () => {
		for (const id of [Number.NaN, Number.POSITIVE_INFINITY, "2", true]) {
			expect(evaluateGate("progress", { action: "start", id }, mirror, ["deps"]).block).toBe(false);
		}
	});

	it("artifact: with multiple in-progress steps, any declared artifact allows and undeclared blocks", () => {
		const multi: GateMirror = {
			steps: [
				{ id: 1, status: "in_progress", depends_on: [], artifacts: ["src/a.ts"] },
				{ id: 2, status: "in_progress", depends_on: [], artifacts: ["src/b.ts"] },
			],
		};
		expect(evaluateGate("edit", { path: "src/b.ts" }, multi, ["artifact"]).block).toBe(false);
		expect(evaluateGate("edit", { path: "src/nope.ts" }, multi, ["artifact"]).block).toBe(true);
	});

	it("artifact: an active step with empty artifacts imposes no constraint", () => {
		const emptyArt: GateMirror = { steps: [{ id: 1, status: "in_progress", depends_on: [], artifacts: [] }] };
		expect(evaluateGate("edit", { path: "anything.ts" }, emptyArt, ["artifact"]).block).toBe(false);
	});

	it("artifact: whitespace-only or missing path is allowed (fail-open)", () => {
		const active: GateMirror = { steps: [{ id: 1, status: "in_progress", depends_on: [], artifacts: ["src/a.ts"] }] };
		expect(evaluateGate("edit", { path: "   " }, active, ["artifact"]).block).toBe(false);
		expect(evaluateGate("edit", {}, active, ["artifact"]).block).toBe(false);
	});

	it("deps takes precedence over evidence when both would block", () => {
		const v = evaluateGate("progress", { action: "complete", id: 2 }, mirror, ["evidence", "deps"], noWork);
		expect(v.block).toBe(true);
		expect(v.reason).toContain("deps not done");
	});

	it("allows when input is an array or a primitive", () => {
		expect(evaluateGate("progress", ["start", 2] as never, mirror, ["deps"]).block).toBe(false);
		expect(evaluateGate("progress", "start" as never, mirror, ["deps"]).block).toBe(false);
	});
});
