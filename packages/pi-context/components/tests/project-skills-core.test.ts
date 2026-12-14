/**
 * project-skills-core — unit tests (pure logic, no pi imports).
 * Run: npx vitest run tests/project-skills-core.test.ts
 */
import { describe, it, expect } from "vitest";
import {
	parseSkillsFile,
	globMatch,
	parseFrontmatter,
	resolveSelection,
	buildSkillsBlock,
	estimateTokens,
	loadProfiles,
	loadRegistrySkills,
	DEFAULT_MAX_SKILLS,
	type SkillEntry,
} from "../project-skills-core.js";

// ── fixtures ────────────────────────────────────────────────────────────────

const REGISTRY: SkillEntry[] = [
	{ name: "agentforce-generate", description: "Build and audit Agentforce agents.", filePath: "/r/agentforce-generate/SKILL.md" },
	{ name: "dx-org-manage", description: "Manage scratch orgs and DevHubs.", filePath: "/r/dx-org-manage/SKILL.md" },
	{ name: "dx-org-switch", description: "Switch the default scratch org.", filePath: "/r/dx-org-switch/SKILL.md" },
	{ name: "education-cloud-domain-configure", description: "Configure Education Cloud domains.", filePath: "/r/education-cloud-domain-configure/SKILL.md" },
	{ name: "bailian-gen", description: "阿里云百炼图片/视频生成入口。", filePath: "/r/bailian-gen/SKILL.md" },
	{ name: "bailian-cli", description: "Aliyun Bailian resource hub.", filePath: "/r/bailian-cli/SKILL.md" },
	{ name: "pdf", description: "Work with PDF documents.", filePath: "/r/pdf/SKILL.md" },
].map((s) => ({ ...s })); // localeCompare order is irrelevant to these tests

const PROFILES: Record<string, string[]> = {
	salesforce: ["agentforce-*", "dx-*", "education-cloud-*"],
	bailian: ["bailian-*"],
};

const names = (r: { selected: SkillEntry[] }) => r.selected.map((s) => s.name);

// ── parseSkillsFile ─────────────────────────────────────────────────────────

describe("parseSkillsFile", () => {
	it("ignores blanks, comments, and comment-only files", () => {
		expect(parseSkillsFile("# nothing\n\n   \n# more\n")).toEqual([]);
		expect(parseSkillsFile("# header\n@salesforce\n")).toHaveLength(1);
	});

	it("classifies profile / add / sub lines", () => {
		expect(parseSkillsFile("@sf\npdf\n!dx-*\n!  spaced\n")).toEqual([
			{ kind: "profile", value: "sf" },
			{ kind: "add", value: "pdf" },
			{ kind: "sub", value: "dx-*" },
			{ kind: "sub", value: "spaced" },
		]);
	});

	it("keeps lines starting with @ or ! only when they carry a value", () => {
		expect(parseSkillsFile("@\n!\n@ok\n")).toEqual([{ kind: "profile", value: "ok" }]);
	});
});

// ── globMatch ───────────────────────────────────────────────────────────────

describe("globMatch", () => {
	it("exact without wildcard, prefix/infix with", () => {
		expect(globMatch("pdf", "pdf")).toBe(true);
		expect(globMatch("pdf", "pdfx")).toBe(false);
		expect(globMatch("dx-*", "dx-org-manage")).toBe(true);
		expect(globMatch("dx-*", "agentforce-generate")).toBe(false);
		expect(globMatch("*-org-*", "dx-org-switch")).toBe(true);
	});

	it("escapes regex metacharacters", () => {
		expect(globMatch("a.b*", "axb-c")).toBe(false);
		expect(globMatch("a.b*", "a.b-c")).toBe(true);
	});
});

// ── parseFrontmatter ────────────────────────────────────────────────────────

describe("parseFrontmatter", () => {
	it("plain single-line description", () => {
		const raw = '---\nname: pdf\ndescription: Work with PDFs.\n---\n\nbody';
		expect(parseFrontmatter(raw)).toEqual({ name: "pdf", description: "Work with PDFs." });
	});

	it("multi-line quoted description", () => {
		const raw = '---\nname: q\ndescription: "First line\nsecond line"\nother: 1\n---\n';
		expect(parseFrontmatter(raw).description).toBe("First line second line");
	});

	it("folded (>-) description stops at the next key", () => {
		const raw = "---\nname: f\ndescription: >-\n  one\n  two\nmetadata:\n  version: 2\n---\n";
		expect(parseFrontmatter(raw).description).toBe("one two");
	});

	it("CJK survives and long descriptions are capped", () => {
		const long = "阿里".repeat(1000);
		const raw = `---\nname: c\ndescription: ${long}\n---\n`;
		expect(parseFrontmatter(raw).description.length).toBe(1024);
	});

	it("no frontmatter / no description → empty", () => {
		expect(parseFrontmatter("just body").description).toBe("");
		expect(parseFrontmatter("---\nname: x\n---\n").description).toBe("");
	});
});

// ── resolveSelection ────────────────────────────────────────────────────────

describe("resolveSelection", () => {
	it("expands profiles and dedupes, keeping first-added order", () => {
		const r = resolveSelection(parseSkillsFile("@salesforce\n@bailian\n"), REGISTRY, PROFILES);
		expect(names(r)).toEqual([
			"agentforce-generate", "dx-org-manage", "dx-org-switch",
			"education-cloud-domain-configure", "bailian-gen", "bailian-cli",
		]);
		expect(r.warnings).toEqual([]);
	});

	it("subtraction (!) trims a profile — the fine-grained subset case", () => {
		const r = resolveSelection(parseSkillsFile("@salesforce\n!education-cloud-*\n!agentforce-generate\n"), REGISTRY, PROFILES);
		expect(names(r)).toEqual(["dx-org-manage", "dx-org-switch"]);
	});

	it("plain names and globs mix with profiles", () => {
		const r = resolveSelection(parseSkillsFile("pdf\nbailian-*\n"), REGISTRY, PROFILES);
		expect(names(r)).toEqual(["pdf", "bailian-gen", "bailian-cli"]);
	});

	it("warns on unknown profile, unknown name, empty glob — but still resolves the rest", () => {
		const r = resolveSelection(parseSkillsFile("@nope\nghost-skill\nzzz-*\npdf\n"), REGISTRY, PROFILES);
		expect(names(r)).toEqual(["pdf"]);
		expect(r.warnings).toEqual([
			'unknown profile "@nope" (not in skill-profiles.json)',
			'unknown skill "ghost-skill"',
			'glob "zzz-*" matched no registry skills',
		]);
	});

	it("re-adding an already-selected name is a no-op (no duplicates)", () => {
		const r = resolveSelection(parseSkillsFile("@bailian\nbailian-cli\n"), REGISTRY, PROFILES);
		expect(names(r)).toEqual(["bailian-gen", "bailian-cli"]);
	});

	it("exclude skips loader-scope skills so nothing is listed twice", () => {
		const r = resolveSelection(parseSkillsFile("@bailian\npdf\n"), REGISTRY, PROFILES, {
			exclude: new Set(["bailian-cli", "pdf"]),
		});
		expect(names(r)).toEqual(["bailian-gen"]);
	});

	it("caps runaway selections with a truncation warning", () => {
		const big: SkillEntry[] = Array.from({ length: DEFAULT_MAX_SKILLS + 5 }, (_, i) => ({
			name: `s${i}`, description: "d", filePath: `/r/s${i}/SKILL.md`,
		}));
		const r = resolveSelection(parseSkillsFile("s*\n"), big, {});
		expect(r.selected).toHaveLength(DEFAULT_MAX_SKILLS);
		expect(r.truncated).toBe(5);
		expect(r.warnings.some((w) => w.includes("capped"))).toBe(true);
	});
});

// ── buildSkillsBlock / estimateTokens ───────────────────────────────────────

describe("buildSkillsBlock", () => {
	it("mirrors pi's discovery format with name/description/location", () => {
		const b = buildSkillsBlock(REGISTRY.slice(0, 1));
		expect(b).toContain("[PROJECT SKILLS]");
		expect(b).toContain("<available_skills>");
		expect(b).toContain("<name>agentforce-generate</name>");
		expect(b).toContain("<description>Build and audit Agentforce agents.</description>");
		expect(b).toContain("<location>/r/agentforce-generate/SKILL.md</location>");
		expect(b).toContain("Use the read tool to load a skill's file");
	});

	it("XML-escapes skill content", () => {
		const b = buildSkillsBlock([{ name: "x", description: "a < b & c", filePath: "/r/x/SKILL.md" }]);
		expect(b).toContain("a &lt; b &amp; c");
		expect(b).not.toContain("a < b");
	});

	it("empty selection renders empty string; warnings become one note line", () => {
		expect(buildSkillsBlock([])).toBe("");
		const b = buildSkillsBlock(REGISTRY.slice(0, 1), { warnings: ["unknown skill \"x\""], truncated: 2 });
		expect(b).toMatch(/note: .*unknown skill/);
	});
});

describe("estimateTokens", () => {
	it("counts CJK denser than latin", () => {
		const latin = estimateTokens([{ name: "a", description: "word ".repeat(20), filePath: "/r/a/SKILL.md" }]);
		const cjk = estimateTokens([{ name: "a", description: "数".repeat(100), filePath: "/r/a/SKILL.md" }]);
		expect(cjk).toBeGreaterThan(latin); // 100 CJK chars ≈ 100 tok vs ~25 latin tok
	});
});

// ── loaders (disk-backed, tolerant) ─────────────────────────────────────────

describe("loadProfiles / loadRegistrySkills", () => {
	it("missing or malformed files degrade to empty, never throw", async () => {
		await expect(loadProfiles("/nonexistent/skill-profiles.json")).resolves.toEqual({});
		await expect(loadRegistrySkills("/nonexistent/registry")).resolves.toEqual([]);
	});
});
