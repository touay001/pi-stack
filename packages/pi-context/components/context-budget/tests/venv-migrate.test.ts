import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { migrateLegacyVenvAt, venvPython } from "@pi-context/core/kernel/sidecar-client.js";

// migrateLegacyVenvAt is the parameterized core behind migrateLegacyVenv():
// it must move a legacy in-package venv into the XDG state dir WITHOUT ever
// clobbering a venv that is already staged there (the cp fallback would
// union-merge two venvs into a corrupt hybrid — duplicate dists, mismatched
// site-packages — which is how the live staged venv got damaged).

const created: string[] = [];

function scratch(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `venv-migrate-${name}-`));
	created.push(dir);
	return dir;
}

/** Minimal fake venv: bin/python sentinel + pyvenv.cfg + one lib file. */
function fakeVenv(root: string, marker: string): string {
	mkdirSync(join(root, "bin"), { recursive: true });
	mkdirSync(join(root, "lib"), { recursive: true });
	writeFileSync(join(root, "bin", "python"), `#!/bin/sh\n# ${marker}\n`);
	writeFileSync(join(root, "pyvenv.cfg"), `home = /fake\nversion = 3.14\n`);
	writeFileSync(join(root, "lib", "marker.txt"), marker);
	return root;
}

afterEach(() => {
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migrateLegacyVenvAt", () => {
	it("no legacy dir → skipped-absent, target untouched (not even created)", async () => {
		const root = scratch("absent");
		const legacy = join(root, "legacy");
		const target = join(root, "staged");
		const result = await migrateLegacyVenvAt(legacy, target);
		expect(result).toBe("skipped-absent");
		expect(existsSync(target)).toBe(false);
	});

	it("legacy + absent target → moved, content preserved, legacy gone", async () => {
		const root = scratch("move");
		const legacy = fakeVenv(join(root, "legacy"), "legacy-marker");
		const target = join(root, "deep", "parents", "staged");
		const result = await migrateLegacyVenvAt(legacy, target);
		expect(result).toBe("moved");
		expect(existsSync(legacy)).toBe(false);
		expect(readFileSync(join(target, "bin", "python"), "utf8")).toContain("legacy-marker");
		expect(readFileSync(join(target, "lib", "marker.txt"), "utf8")).toBe("legacy-marker");
		expect(readFileSync(join(target, "pyvenv.cfg"), "utf8")).toContain("3.14");
	});

	it("legacy + staged target (bin/python present) → skipped-staged, BOTH untouched", async () => {
		const root = scratch("noclobber");
		const legacy = fakeVenv(join(root, "legacy"), "legacy-marker");
		const target = fakeVenv(join(root, "staged"), "staged-marker");
		// A staged-only file that a union-merge cp would leave behind but a
		// clobber-then-delete would never restore if the legacy overwrote it.
		writeFileSync(join(target, "lib", "staged-only.txt"), "only-in-staged");
		const result = await migrateLegacyVenvAt(legacy, target);
		expect(result).toBe("skipped-staged");
		// Legacy left in place (regenerable bootstrap output, but not ours to delete).
		expect(existsSync(join(legacy, "bin", "python"))).toBe(true);
		// Staged venv byte-identical: no legacy content bled in, nothing removed.
		expect(readFileSync(join(target, "bin", "python"), "utf8")).toContain("staged-marker");
		expect(readFileSync(join(target, "lib", "marker.txt"), "utf8")).toBe("staged-marker");
		expect(existsSync(join(target, "lib", "staged-only.txt"))).toBe(true);
	});

	it("target dir existing but WITHOUT bin/python (partial/inert) → still moves into it", async () => {
		const root = scratch("partial");
		const legacy = fakeVenv(join(root, "legacy"), "legacy-marker");
		const target = join(root, "staged");
		mkdirSync(target); // exists but empty — not a staged venv
		const result = await migrateLegacyVenvAt(legacy, target);
		expect(result).toBe("moved");
		expect(existsSync(legacy)).toBe(false);
		expect(existsSync(join(target, "bin", "python"))).toBe(true);
	});
});

describe("venvPython", () => {
	it("win32 → Scripts/python.exe", () => {
		expect(venvPython(join("state", "venv"), "win32")).toBe(
			join("state", "venv", "Scripts", "python.exe"),
		);
	});

	it("darwin → bin/python", () => {
		expect(venvPython(join("state", "venv"), "darwin")).toBe(
			join("state", "venv", "bin", "python"),
		);
	});

	it("linux → bin/python", () => {
		expect(venvPython(join("state", "venv"), "linux")).toBe(
			join("state", "venv", "bin", "python"),
		);
	});

	it("defaults to process.platform", () => {
		const expected = process.platform === "win32"
			? join("state", "venv", "Scripts", "python.exe")
			: join("state", "venv", "bin", "python");
		expect(venvPython(join("state", "venv"))).toBe(expected);
	});
});
