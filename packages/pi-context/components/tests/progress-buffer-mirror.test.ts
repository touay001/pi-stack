import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkArtifactExistence, isMirrorStale, mirrorAgeMs, progressBuffer, readProgressMirror } from "../progress-buffer.js";

// Minimal ExtensionAPI/ExtensionContext doubles — progress-buffer's own types
// come from the (optional-peer) pi package, so the doubles stay structural.

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

type Tool = {
	name: string;
	execute: (id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: unknown; details: any }>;
};

function makePi() {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, Tool>();
	return {
		handlers,
		tools,
		on: (event: string, cb: Handler) => handlers.set(event, cb),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
	} as unknown as Parameters<typeof progressBuffer>[0] & { tools: Map<string, Tool> };
}

async function exec(pi: ReturnType<typeof makePi>, ctx: unknown, params: Record<string, unknown>) {
	const tool = pi.tools.get("progress");
	expect(tool).toBeDefined();
	return tool!.execute("test-call", params, undefined, undefined, ctx);
}

function makeCtx(sessionFile: string | undefined, cwd: string) {
	return {
		mode: "non-tui",
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => "test-session",
			getCwd: () => cwd,
			getBranch: () => [],
		},
	};
}

// writeMirror serialises through a promise chain; session_start awaits it, so
// awaiting the emitted handler is enough to observe the disk effect.
async function fire(pi: Parameters<typeof progressBuffer>[0], ctx: unknown) {
	const handler = (pi as unknown as { handlers: Map<string, Handler> }).handlers.get("session_start");
	expect(handler).toBeDefined();
	await handler!(undefined, ctx);
}

describe("progress-buffer disk mirror", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "progress-mirror-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("writes <sessionFile>.progress.json beside a persisted session", async () => {
		const pi = makePi();
		progressBuffer(pi);
		const sessionFile = join(dir, "2026-11-14-000000_test.jsonl");
		await fire(pi, makeCtx(sessionFile, dir));

		const mirrorPath = `${sessionFile}.progress.json`;
		const st = await stat(mirrorPath);
		expect(st.isFile()).toBe(true);
		const mirror = JSON.parse(await readFile(mirrorPath, "utf8"));
		expect(mirror.version).toBe(1);
		expect(mirror.sessionFile).toBe(sessionFile);
		expect(mirror.cwd).toBe(dir);
		expect(mirror.steps).toEqual([]);
	});

	// Regression: mirrorPath used to template `${getSessionFile()}.progress.json`
	// unguarded, so a mirror write before the session had a persisted file
	// dropped a literal "undefined.progress.json" into the CWD (found live in
	// the repo root 2026-11-14). The guard skips the write instead.
	it("skips the mirror entirely while the session has no persisted file", async () => {
		const pi = makePi();
		progressBuffer(pi);

		// The buggy write landed in the WRITING PROCESS's cwd — assert inside a
		// fresh dir this test owns, never in process.cwd() (which depends on
		// where vitest was invoked from and may hold unrelated strays).
		const cwdProbe = await mkdtemp(join(tmpdir(), "progress-null-cwd-"));
		const prevCwd = process.cwd();
		process.chdir(cwdProbe);
		try {
			await fire(pi, makeCtx(undefined, dir));
			await expect(stat(join(cwdProbe, "undefined.progress.json"))).rejects.toThrow();
			await expect(stat(join(cwdProbe, `undefined.progress.json.tmp-${process.pid}-0`))).rejects.toThrow();
		} finally {
			process.chdir(prevCwd);
			await rm(cwdProbe, { recursive: true, force: true });
		}
	});
});

describe("progress-buffer verify (reported vs artifact existence)", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "progress-verify-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("verify present: records existence, leaves reported status unchanged, mirrors it", async () => {
		await writeFile(join(dir, "out.txt"), "hi");
		const pi = makePi();
		progressBuffer(pi);
		const sessionFile = join(dir, "2026-11-14-000000_test.jsonl");
		const ctx = makeCtx(sessionFile, dir);
		await exec(pi, ctx, { action: "add", title: "write out" });
		await exec(pi, ctx, { action: "artifact", id: 1, artifact: "out.txt" });

		const res = await exec(pi, ctx, { action: "verify", id: 1 });
		expect(res.details.steps[0].status).toBe("pending");
		expect(res.details.steps[0].verification).toMatchObject({
			kind: "artifact_existence",
			status: "present",
			missing: [],
		});
		expect(typeof res.details.steps[0].verification.checkedAt).toBe("string");

		const mirror = await readProgressMirror(sessionFile);
		expect(mirror?.steps[0].verification.status).toBe("present");

		// complete is a report too — verify after it still does not change status.
		await exec(pi, ctx, { action: "complete", id: 1 });
		const after = await exec(pi, ctx, { action: "verify", id: 1 });
		expect(after.details.steps[0].status).toBe("done");
		expect(after.details.steps[0].verification.status).toBe("present");
	});

	it("verify missing: names the missing paths and leaves the step pending", async () => {
		const pi = makePi();
		progressBuffer(pi);
		const ctx = makeCtx(join(dir, "s.jsonl"), dir);
		await exec(pi, ctx, { action: "add", title: "write out" });
		await exec(pi, ctx, { action: "artifact", id: 1, artifact: "nope.txt" });
		const res = await exec(pi, ctx, { action: "verify", id: 1 });
		expect(res.details.steps[0].status).toBe("pending");
		expect(res.details.steps[0].verification).toMatchObject({
			kind: "artifact_existence",
			status: "missing",
			missing: ["nope.txt"],
		});
	});

	it("verify with no artifacts records none", async () => {
		const pi = makePi();
		progressBuffer(pi);
		const ctx = makeCtx(join(dir, "s.jsonl"), dir);
		await exec(pi, ctx, { action: "add", title: "think" });
		const res = await exec(pi, ctx, { action: "verify", id: 1 });
		expect(res.details.steps[0].verification).toMatchObject({
			kind: "artifact_existence",
			status: "none",
			missing: [],
		});
	});

	it("verify records unchecked when the check itself cannot complete", async () => {
		await mkdir(join(dir, "locked"));
		await writeFile(join(dir, "locked", "inner.txt"), "hi");
		await chmod(join(dir, "locked"), 0o000);
		try {
			const v = await checkArtifactExistence(["locked/inner.txt"], dir);
			expect(v.status).toBe("unchecked");
		} finally {
			await chmod(join(dir, "locked"), 0o755);
		}
	});

	it("adding an artifact clears a stale verification", async () => {
		await writeFile(join(dir, "a.txt"), "hi");
		const pi = makePi();
		progressBuffer(pi);
		const ctx = makeCtx(join(dir, "s.jsonl"), dir);
		await exec(pi, ctx, { action: "add", title: "write" });
		await exec(pi, ctx, { action: "artifact", id: 1, artifact: "a.txt" });
		await exec(pi, ctx, { action: "verify", id: 1 });
		const res = await exec(pi, ctx, { action: "artifact", id: 1, artifact: "b.txt" });
		expect(res.details.steps[0].verification).toBeUndefined();
	});

	it("readProgressMirror tolerates old mirrors without verification", async () => {
		const sessionFile = join(dir, "old.jsonl");
		await writeFile(
			`${sessionFile}.progress.json`,
			JSON.stringify({
				version: 1,
				sessionId: "old",
				sessionFile,
				cwd: dir,
				updatedAt: "2026-01-01T00:00:00.000Z",
				nextId: 2,
				steps: [
					{ id: 1, title: "old step", status: "done", depends_on: [], created_at: "2026-01-01T00:00:00.000Z" },
				],
			}),
		);
		const mirror = await readProgressMirror(sessionFile);
		expect(mirror?.steps[0].verification).toBeUndefined();
		expect(mirror?.steps[0].status).toBe("done");
	});

	it("isMirrorStale: strict threshold, null for absent/unparseable mirrors", () => {
		const mirror = { updatedAt: "2026-01-01T00:00:00.000Z" };
		const atThreshold = Date.parse("2026-01-01T00:05:00.000Z");
		expect(isMirrorStale(mirror, atThreshold, 300_000)).toBe(false);
		expect(isMirrorStale(mirror, atThreshold + 1, 300_000)).toBe(true);
		expect(isMirrorStale(null, atThreshold, 300_000)).toBeNull();
		expect(isMirrorStale({ updatedAt: "not-a-date" }, atThreshold, 300_000)).toBeNull();
		expect(mirrorAgeMs("not-a-date", atThreshold)).toBeNull();
		expect(mirrorAgeMs(mirror.updatedAt, atThreshold)).toBe(300_000);
	});
});
