import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { progressBuffer } from "../progress-buffer.js";

// Minimal ExtensionAPI/ExtensionContext doubles — progress-buffer's own types
// come from the (optional-peer) pi package, so the doubles stay structural.

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

function makePi() {
	const handlers = new Map<string, Handler>();
	return {
		handlers,
		on: (event: string, cb: Handler) => handlers.set(event, cb),
		registerTool: () => {},
		registerCommand: () => {},
	} as unknown as Parameters<typeof progressBuffer>[0];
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
