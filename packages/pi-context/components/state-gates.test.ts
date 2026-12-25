import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./context-budget/config.js";

// Only the config loader is mocked. The mirror reader stays REAL — tests
// write genuine `<sessionFile>.progress.json` files and exercise the
// version/shape validation in readProgressMirror. state-gates.ts caches the
// gates section at module scope, so every scenario re-imports it fresh.
vi.mock("./context-budget/config.js", () => ({ loadConfig: vi.fn() }));

const loadConfigMock = loadConfig as unknown as ReturnType<typeof vi.fn>;

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function makePi() {
	const handlers = new Map<string, Handler>();
	return {
		handlers,
		on: (event: string, cb: Handler) => handlers.set(event, cb),
		registerTool: () => {},
		registerCommand: () => {},
	} as unknown as Parameters<typeof import("./state-gates.js").stateGates>[0];
}

async function setup(gates: unknown) {
	vi.resetModules();
	loadConfigMock.mockReset();
	loadConfigMock.mockReturnValue({ gates });
	const { stateGates } = await import("./state-gates.js");
	const pi = makePi();
	stateGates(pi);
	const handler = (pi as unknown as { handlers: Map<string, Handler> }).handlers.get("tool_call");
	expect(handler).toBeDefined();
	return { handler: handler!, loadConfigMock };
}

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "state-gates-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const step = (id: number, status: string, depends_on: number[] = [], artifacts?: string[]) => ({
	id,
	title: `step ${id}`,
	status,
	depends_on,
	created_at: "2026-01-01T00:00:00.000Z",
	...(artifacts ? { artifacts } : {}),
});

async function writeMirror(steps: unknown[], raw?: string) {
	const sessionFile = join(dir, "session.jsonl");
	if (raw !== undefined) {
		await writeFile(`${sessionFile}.progress.json`, raw, "utf8");
	} else {
		await writeFile(
			`${sessionFile}.progress.json`,
			JSON.stringify({ version: 1, sessionId: "t", cwd: dir, updatedAt: new Date().toISOString(), nextId: 99, steps }),
			"utf8",
		);
	}
	return sessionFile;
}

const toolResult = (toolName: string, details: unknown, isError = false) => ({
	type: "message",
	message: { role: "toolResult", toolName, isError, details, content: [] },
});

function makeCtx(sessionFile: string | undefined, branch: unknown[] = []) {
	return {
		mode: "non-tui",
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => "t",
			getCwd: () => dir,
			getBranch: () => branch,
		},
	};
}

describe("stateGates wrapper — config handling", () => {
	it("is off by default: no block, and loadConfig is cached after first call", async () => {
		const { handler, loadConfigMock: mock } = await setup({ enabled: false, rules: ["deps"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		const ctx = makeCtx(sessionFile);
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx)).resolves.toBeUndefined();
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx)).resolves.toBeUndefined();
		expect(mock).toHaveBeenCalledTimes(1);
	});

	it("requires enabled === true strictly", async () => {
		const { handler } = await setup({ enabled: 1, rules: ["deps"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile))).resolves.toBeUndefined();
	});

	it("fails open when loadConfig throws", async () => {
		vi.resetModules();
		loadConfigMock.mockReset();
		loadConfigMock.mockImplementation(() => {
			throw new Error("config boom");
		});
		const { stateGates } = await import("./state-gates.js");
		const pi = makePi();
		stateGates(pi);
		const handler = (pi as unknown as { handlers: Map<string, Handler> }).handlers.get("tool_call")!;
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile))).resolves.toBeUndefined();
	});

	it("filters invalid rules and falls back to [\"deps\"] when none remain valid", async () => {
		const { handler } = await setup({ enabled: true, rules: ["bogus", "nope"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		const v = await handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile));
		expect(v).toMatchObject({ block: true });
	});

	it("keeps only valid rules: evidence-only config does not apply deps", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1])]);
		// No branch anchor → evidence allows; deps must not fire either.
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile))).resolves.toBeUndefined();
	});
});

describe("stateGates wrapper — mirror fail-open (real readProgressMirror)", () => {
	it("blocks deps violations via the on-disk mirror", async () => {
		const { handler } = await setup({ enabled: true, rules: ["deps"] });
		const sessionFile = await writeMirror([step(1, "pending"), step(2, "in_progress", [1]), step(3, "pending", [1])]);
		const v = await handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile));
		expect(v).toMatchObject({ block: true });
		expect((v as { reason: string }).reason).toContain("#1");
	});

	it("allows --no-session (no session file)", async () => {
		const { handler } = await setup({ enabled: true, rules: ["deps"] });
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(undefined))).resolves.toBeUndefined();
	});

	it("allows when the mirror file is missing", async () => {
		const { handler } = await setup({ enabled: true, rules: ["deps"] });
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(join(dir, "session.jsonl")))).resolves.toBeUndefined();
	});

	it("allows when the mirror is corrupt JSON or has the wrong version", async () => {
		const { handler } = await setup({ enabled: true, rules: ["deps"] });
		const bad = await writeMirror([], "{not json");
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(bad))).resolves.toBeUndefined();
		const wrongVersion = await writeMirror([], JSON.stringify({ version: 2, steps: [] }));
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(wrongVersion))).resolves.toBeUndefined();
	});

	it("never throws when getSessionFile throws", async () => {
		const { handler } = await setup({ enabled: true, rules: ["deps"] });
		const ctx = {
			sessionManager: {
				getSessionFile: () => {
					throw new Error("boom");
				},
			},
		};
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx)).resolves.toBeUndefined();
	});
});

describe("stateGates wrapper — evidence rule from the session branch", () => {
	const mirrorSteps = [step(1, "pending"), step(2, "in_progress", [1])];
	const startResult = (id: number, isError = false) =>
		toolResult("progress", { action: "start", steps: [{ id, status: "in_progress" }] }, isError);

	it("blocks complete when only error tool_results follow the start anchor", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		const branch = [startResult(2), toolResult("bash", {}, true)];
		const v = await handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile, branch));
		expect(v).toMatchObject({ block: true });
		expect((v as { reason: string }).reason).toContain("#2");
	});

	it("allows complete when a successful tool_result follows the anchor", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		const branch = [startResult(2), toolResult("bash", {})];
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile, branch))).resolves.toBeUndefined();
	});

	it("allows when there is no start anchor (unknown baseline)", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile, [toolResult("bash", {})]))).resolves.toBeUndefined();
	});

	it("ignores an errored start result as an anchor", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		const branch = [startResult(2, true), toolResult("bash", {})];
		// No valid anchor → unknown → allow (even though work followed).
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile, branch))).resolves.toBeUndefined();
	});

	it("uses the latest anchor: a second start with no work after it blocks", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		const branch = [startResult(2), toolResult("bash", {}), startResult(2)];
		const v = await handler({ toolName: "progress", input: { action: "complete", id: 2 } }, makeCtx(sessionFile, branch));
		expect(v).toMatchObject({ block: true });
	});

	it("fails open when getBranch throws", async () => {
		const { handler } = await setup({ enabled: true, rules: ["evidence"] });
		const sessionFile = await writeMirror(mirrorSteps);
		const ctx = {
			sessionManager: {
				getSessionFile: () => sessionFile,
				getBranch: () => {
					throw new Error("boom");
				},
			},
		};
		await expect(handler({ toolName: "progress", input: { action: "complete", id: 2 } }, ctx)).resolves.toBeUndefined();
	});
});

describe("stateGates wrapper — artifact rule", () => {
	it("blocks edit/write outside declared artifacts, allows declared ones", async () => {
		const { handler } = await setup({ enabled: true, rules: ["artifact"] });
		const sessionFile = await writeMirror([step(1, "in_progress", [], ["src/a.ts"]), step(2, "pending", [1], ["src/c.ts"])]);
		const ctx = makeCtx(sessionFile);
		expect(await handler({ toolName: "edit", input: { path: "src/a.ts" } }, ctx)).toBeUndefined();
		expect(await handler({ toolName: "write", input: { path: "src/c.ts" } }, ctx)).toBeUndefined();
		const v = await handler({ toolName: "edit", input: { path: "src/other.ts" } }, ctx);
		expect(v).toMatchObject({ block: true });
	});
});
