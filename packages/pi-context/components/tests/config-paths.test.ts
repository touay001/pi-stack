import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	A_CONFIG_DIR,
	LEGACY_A_CONFIG_DIR,
	configDirCandidates,
	configDirForWriting,
	configFilePath,
	legacyOnlyFiles,
	migrateLegacyAConfig,
	resetMigrationGuard,
	type ConfigPathIo,
} from "@pi-context/core/lib/config-paths.js";

/**
 * The config namespace has TWO implementations, because it is read from two
 * languages: lib/config-paths.ts (TypeScript) and scripts/config-path.sh (shell:
 * installers and the floor-bound / marathon harnesses, which rewrite config.json
 * and restore it). Shell cannot import TypeScript, so the rules are mirrored —
 * which is exactly how "one fact, two owners" drifts back into existence after a
 * namespace move.
 *
 * This file is the thing that prevents that. ONE golden matrix, consumed by both
 * implementations: every case asserts the same expectation against the TS resolver
 * (on a fake fs, so the fixture is deterministic on any machine) and against the
 * shell resolver (on real temp dirs). If either side's rule changes — precedence,
 * the legacy window, "new wins when both exist", no-base-dir handling — exactly one
 * of the two assertions breaks and says which one.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..", "..", "..");
const shellResolver = path.join(repoRoot, "scripts", "config-path.sh");

const NEW = A_CONFIG_DIR; // pi_context
const LEG = LEGACY_A_CONFIG_DIR; // pi_stack — honoured for one release

/** A base path that need not exist: the TypeScript half never touches the disk. */
const FAKE_BASE = "/fixture-config-base";

interface Case {
	name: string;
	file: string;
	/** Files that exist, relative to the base dir. */
	files: string[];
	/** Paths that exist but are NOT files (a directory squatting on the target). */
	dirs?: string[];
	/** Expected path relative to the base dir. */
	expect: string;
}

const CASES: Case[] = [
	{ name: "new namespace has the file", file: "config.json", files: [`${NEW}/config.json`], expect: `${NEW}/config.json` },
	{
		name: "legacy only — the one-release window still finds it",
		file: "config.json",
		files: [`${LEG}/config.json`],
		expect: `${LEG}/config.json`,
	},
	{
		name: "both exist — new wins (a deliberate edit must take effect)",
		file: "config.json",
		files: [`${NEW}/config.json`, `${LEG}/config.json`],
		expect: `${NEW}/config.json`,
	},
	{
		name: "nothing on disk — canonical target is the new dir",
		file: "config.json",
		files: [],
		expect: `${NEW}/config.json`,
	},
	{
		name: "legacy has it, new path is a directory — falls back to the legacy file",
		file: "config.json",
		files: [`${LEG}/config.json`],
		dirs: [`${NEW}/config.json`],
		expect: `${LEG}/config.json`,
	},
	{
		name: "skill-profiles.json legacy only",
		file: "skill-profiles.json",
		files: [`${LEG}/skill-profiles.json`],
		expect: `${LEG}/skill-profiles.json`,
	},
	{
		name: "relevance-policy.md new only",
		file: "relevance-policy.md",
		files: [`${NEW}/relevance-policy.md`],
		expect: `${NEW}/relevance-policy.md`,
	},
	{
		name: "other files in the dir do not make it 'present'",
		file: "config.json",
		files: [`${LEG}/skill-profiles.json`],
		expect: `${NEW}/config.json`,
	},
];

function fakeIo(files: string[], dirs: string[], base: string): ConfigPathIo {
	const fileSet = new Set(files.map((f) => path.join(base, f)));
	const dirSet = new Set((dirs ?? []).map((d) => path.join(base, d)));
	return {
		existsSync: (p) => fileSet.has(p) || dirSet.has(p.replace(/\/+$/, "")),
		statSync: (p) => ({ isFile: () => fileSet.has(p) }),
		copyFileSync: () => {},
		mkdirSync: () => undefined,
		rmSync: () => undefined,
	};
}

/** Materialise the same layout on a real disk for the shell half to read. */
function realBaseWith(c: Case): string {
	const base = mkdtempSync(path.join(tmpdir(), "cfg-ns-"));
	for (const rel of c.files) {
		const p = path.join(base, rel);
		mkdirSync(path.dirname(p), { recursive: true });
		writeFileSync(p, `contents of ${rel}\n`);
	}
	for (const rel of c.dirs ?? []) mkdirSync(path.join(base, rel), { recursive: true });
	return base;
}

function shellResolve(base: string, file: string): string {
	return execFileSync(shellResolver, [file], { encoding: "utf8", env: { ...process.env, HOME: "", XDG_CONFIG_HOME: base } }).trim();
}

/**
 * Run the shell resolver capturing BOTH streams without depending on an exception.
 * execFileSync only surfaces stderr when it throws (non-zero exit), so a successful
 * run that *warns* on stderr — the "already exists, not clobbering" case exits 0 and
 * prints nothing to stdout — looked silent and the assertion could never see the
 * notice. stdout carries moved names (callers parse them), stderr carries the notice,
 * so both must be readable regardless of exit status.
 */
function shellRun(args: string[], base: string, home = "") { 
	const r = spawnSync(shellResolver, args, { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: base } });
	return { stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim(), status: r.status ?? -1 };
}

describe("config namespace: one golden matrix, two implementations", () => {
	it("the shell resolver exists and is executable", () => {
		expect(existsSync(shellResolver)).toBe(true);
	});

	for (const c of CASES) {
		it(`${c.name} — TS and shell agree`, () => {
			const ts = configFilePath(c.file, { XDG_CONFIG_HOME: FAKE_BASE }, FAKE_BASE, fakeIo(c.files, c.dirs, FAKE_BASE));
			expect(ts).toBe(path.join(FAKE_BASE, c.expect));

			const base = realBaseWith(c);
			const sh = shellResolve(base, c.file);
			expect(sh).toBe(path.join(base, c.expect));
		});
	}

	it("both sides refuse to guess when no base dir resolves", () => {
		// TS: null, so a caller cannot write to a path built from an empty string.
		expect(configFilePath("config.json", {}, "", fakeIo([], [], FAKE_BASE))).toBeNull();
		// Shell: exit 2. Without this the shell would resolve "/.config/pi_context/…"
		// from an empty HOME and silently read/write a file nothing else uses.
		let code = 0;
		try {
			execFileSync(shellResolver, ["config.json"], { encoding: "utf8", env: { ...process.env, HOME: "", XDG_CONFIG_HOME: "" } });
		} catch (err) {
			code = (err as { status?: number }).status ?? 0;
		}
		expect(code).toBe(2);
	});

	it("candidate order is new-then-legacy, and writing always targets the new dir", () => {
		const cands = configDirCandidates({ XDG_CONFIG_HOME: FAKE_BASE });
		expect(cands.map((p) => path.basename(p))).toEqual([NEW, LEG]);
		expect(configDirForWriting({ XDG_CONFIG_HOME: FAKE_BASE })).toBe(path.join(FAKE_BASE, NEW));
	});

	it("legacyOnlyFiles names exactly what a migration must carry", () => {
		// config.json migrated, profiles not, policy absent → only profiles is due.
		const io = fakeIo([`${NEW}/config.json`, `${LEG}/skill-profiles.json`], [], FAKE_BASE);
		expect(legacyOnlyFiles({ XDG_CONFIG_HOME: FAKE_BASE }, FAKE_BASE, io)).toEqual(["skill-profiles.json"]);
	});
});

describe("migration: never clobber, copy before unlink, per file", () => {
	function layout(seed: { newFiles?: string[]; legacyFiles?: string[] }): string {
		const base = mkdtempSync(path.join(tmpdir(), "cfg-mig-"));
		const put = (dir: string, names: string[]) => {
			for (const n of names) {
				const p = path.join(base, dir, n);
				mkdirSync(path.dirname(p), { recursive: true });
				writeFileSync(p, `${dir}/${n} original\n`);
			}
		};
		put(NEW, seed.newFiles ?? []);
		put(LEG, seed.legacyFiles ?? []);
		return base;
	}

	it("moves a legacy-only file and removes the source", () => {
		resetMigrationGuard();
		const base = layout({ legacyFiles: ["config.json"] });
		const warns: string[] = [];
		const moved = migrateLegacyAConfig({ XDG_CONFIG_HOME: base }, base, undefined, (m) => warns.push(m));
		expect(moved).toEqual(["config.json"]);
		expect(readFileSync(path.join(base, NEW, "config.json"), "utf8")).toContain(`${LEG}/config.json original`);
		expect(existsSync(path.join(base, LEG, "config.json"))).toBe(false);
		expect(warns.some((w) => w.includes("migrated"))).toBe(true);
	});

	it("leaves a legacy copy alone when the target already exists", () => {
		resetMigrationGuard();
		const base = layout({ newFiles: ["config.json"], legacyFiles: ["config.json"] });
		const target = path.join(base, NEW, "config.json");
		const before = readFileSync(target, "utf8");
		const warns: string[] = [];
		const moved = migrateLegacyAConfig({ XDG_CONFIG_HOME: base }, base, undefined, (m) => warns.push(m));
		expect(moved).toEqual([]);
		expect(readFileSync(target, "utf8")).toBe(before); // never clobbered
		expect(existsSync(path.join(base, LEG, "config.json"))).toBe(true); // and nothing deleted
		expect(warns.some((w) => w.includes("not clobbering"))).toBe(true);
	});

	it("is once-guarded per process (several extensions load config in one pi run)", () => {
		resetMigrationGuard();
		const base = layout({ legacyFiles: ["config.json"] });
		expect(migrateLegacyAConfig({ XDG_CONFIG_HOME: base }, base).length).toBe(1);
		// A second caller in the same process must not re-run the move/unlink.
		expect(migrateLegacyAConfig({ XDG_CONFIG_HOME: base }, base).length).toBe(0);
	});

	it("the shell --migrate keeps the same two guarantees", () => {
		const base = layout({ legacyFiles: ["config.json"] });
		const out = execFileSync(shellResolver, ["--migrate"], { encoding: "utf8", env: { ...process.env, HOME: "", XDG_CONFIG_HOME: base } });
		expect(out.trim().split("\n")).toContain("config.json");
		expect(existsSync(path.join(base, NEW, "config.json"))).toBe(true);
		expect(existsSync(path.join(base, LEG, "config.json"))).toBe(false);

		// Both present → nothing moved, nothing clobbered, legacy left in place, and
		// the reason is said out loud on stderr (stdout stays parseable).
		const base2 = layout({ newFiles: ["config.json"], legacyFiles: ["config.json"] });
		const before = readFileSync(path.join(base2, NEW, "config.json"), "utf8");
		const run = shellRun(["--migrate"], base2);
		expect(readFileSync(path.join(base2, NEW, "config.json"), "utf8")).toBe(before);
		expect(existsSync(path.join(base2, LEG, "config.json"))).toBe(true);
		expect(run.stdout).toBe(""); // nothing was moved
		expect(run.stderr).toMatch(/clobber|exists/);
	});

	it("a missing legacy dir is a silent no-op on both sides", () => {
		resetMigrationGuard();
		const base = mkdtempSync(path.join(tmpdir(), "cfg-none-"));
		expect(migrateLegacyAConfig({ XDG_CONFIG_HOME: base }, base)).toEqual([]);
		const out = execFileSync(shellResolver, ["--migrate"], { encoding: "utf8", env: { ...process.env, HOME: "", XDG_CONFIG_HOME: base } });
		expect(out.trim()).toBe("");
	});
});
