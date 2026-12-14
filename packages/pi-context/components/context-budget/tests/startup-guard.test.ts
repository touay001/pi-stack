import { describe, expect, it } from "vitest";

import { checkStartupHealth, resolveAgentDir, type StartupHealthDeps } from "../startup-guard.js";

// Startup-guard semantics (todo.md P3 residual): the two silent failure modes
// (missing SYSTEM.md, compaction not disabled) must surface as findings, and
// a healthy config must produce ZERO findings. Deps are injected so the test
// touches no real filesystem.

const HOME = "/fake-home";

/** Fake fs: map of posix-ish paths to contents; absent paths throw ENOENT. */
function fakeReadTree(tree: Record<string, string>) {
	return (p: string): string => {
		if (p in tree) return tree[p];
		const err = new Error(`ENOENT: no such file, open '${p}'`) as NodeJS.ErrnoException;
		err.code = "ENOENT";
		throw err;
	};
}

function deps(overrides: Partial<StartupHealthDeps> = {}): StartupHealthDeps {
	return {
		env: {},
		homedir: () => HOME,
		cwd: "/fake-cwd",
		...overrides,
	};
}

const HEALTHY_SETTINGS = JSON.stringify({ compaction: { enabled: false } });

describe("resolveAgentDir", () => {
	it("honours PI_CODING_AGENT_DIR", () => {
		expect(resolveAgentDir(deps({ env: { PI_CODING_AGENT_DIR: "/custom/agent" } }))).toBe("/custom/agent");
	});

	it("falls back to ~/.pi/agent", () => {
		expect(resolveAgentDir(deps())).toBe(`${HOME}/.pi/agent`);
	});

	it("ignores whitespace-only env value", () => {
		expect(resolveAgentDir(deps({ env: { PI_CODING_AGENT_DIR: "   " } }))).toBe(`${HOME}/.pi/agent`);
	});
});

describe("checkStartupHealth — healthy install", () => {
	it("reports nothing when SYSTEM.md exists and compaction is disabled", () => {
		const findings = checkStartupHealth(
			deps({
				readFile: fakeReadTree({
					[`${HOME}/.pi/agent/SYSTEM.md`]: "# rules",
					[`${HOME}/.pi/agent/settings.json`]: HEALTHY_SETTINGS,
				}),
			}),
		);
		expect(findings).toEqual([]);
	});

	it("accepts a project-local .pi/SYSTEM.md as satisfying the rule", () => {
		const findings = checkStartupHealth(
			deps({
				readFile: fakeReadTree({
					["/fake-cwd/.pi/SYSTEM.md"]: "# project rules",
					[`${HOME}/.pi/agent/settings.json`]: HEALTHY_SETTINGS,
				}),
			}),
		);
		expect(findings.map((f) => f.kind)).toEqual([]);
	});
});

describe("checkStartupHealth — failure modes", () => {
	it("flags a missing SYSTEM.md", () => {
		const findings = checkStartupHealth(
			deps({ readFile: fakeReadTree({ [`${HOME}/.pi/agent/settings.json`]: HEALTHY_SETTINGS }) }),
		);
		expect(findings.map((f) => f.kind)).toEqual(["system-md-missing"]);
	});

	it("flags compaction enabled (the settings-drift case)", () => {
		const findings = checkStartupHealth(
			deps({
				readFile: fakeReadTree({
					[`${HOME}/.pi/agent/SYSTEM.md`]: "# rules",
					[`${HOME}/.pi/agent/settings.json`]: JSON.stringify({ compaction: { enabled: true } }),
				}),
			}),
		);
		expect(findings.map((f) => f.kind)).toEqual(["compaction-enabled"]);
	});

	it("flags compaction ABSENT (pi default = enabled)", () => {
		const findings = checkStartupHealth(
			deps({
				readFile: fakeReadTree({
					[`${HOME}/.pi/agent/SYSTEM.md`]: "# rules",
					[`${HOME}/.pi/agent/settings.json`]: JSON.stringify({ theme: "dark" }),
				}),
			}),
		);
		expect(findings.map((f) => f.kind)).toEqual(["compaction-enabled"]);
	});

	it("flags unparseable settings.json as compaction risk (fail loud)", () => {
		const findings = checkStartupHealth(
			deps({
				readFile: fakeReadTree({
					[`${HOME}/.pi/agent/SYSTEM.md`]: "# rules",
					[`${HOME}/.pi/agent/settings.json`]: "{ not json",
				}),
			}),
		);
		expect(findings.map((f) => f.kind)).toEqual(["compaction-enabled"]);
	});

	it("flags unreadable settings.json as unknown-compaction state", () => {
		const findings = checkStartupHealth(
			deps({ readFile: fakeReadTree({ [`${HOME}/.pi/agent/SYSTEM.md`]: "# rules" }) }),
		);
		expect(findings.map((f) => f.kind)).toEqual(["settings-unreadable"]);
	});

	it("reports both findings at once (SYSTEM.md gone AND compaction live)", () => {
		const findings = checkStartupHealth(
			deps({ readFile: fakeReadTree({ [`${HOME}/.pi/agent/settings.json`]: "{}" }) }),
		);
		expect(findings.map((f) => f.kind)).toEqual(["system-md-missing", "compaction-enabled"]);
	});

	it("uses PI_CODING_AGENT_DIR for both probes", () => {
		const findings = checkStartupHealth(
			deps({
				env: { PI_CODING_AGENT_DIR: "/opt/pi" },
				readFile: fakeReadTree({
					"/opt/pi/SYSTEM.md": "# rules",
					"/opt/pi/settings.json": HEALTHY_SETTINGS,
				}),
			}),
		);
		expect(findings).toEqual([]);
	});
});
