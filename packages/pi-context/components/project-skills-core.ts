/**
 * project-skills-core — pure logic for the Project Skills extension.
 *
 * Declarative per-project skill selection, resolved fresh every session:
 *   <project>/.skills                  — the declaration (committed, portable intent)
 *   ~/.config/pi_context/skill-profiles.json — named profiles → glob patterns (machine-local)
 *   ~/.agents/skills/                  — the registry (source of truth, never modified)
 *
 * At session start the extension reads .skills, resolves profiles/names/exclusions
 * against the LIVE registry, and injects a pi-format <available_skills> discovery
 * block as an ephemeral custom message — descriptions only, never SKILL.md bodies,
 * so cost is bounded by what this project actually asked for (~195 tok/skill).
 *
 * .skills format (gitignore-style, order matters, later lines win):
 *   # comment / blank lines ignored
 *   @salesforce        — expand a profile from skill-profiles.json
 *   dx-org-manage      — one skill by exact registry name
 *   bailian-*          — glob (only valid with a wildcard)
 *   !education-cloud-* — subtract: remove already-selected matches (exact or glob)
 *
 * Deliberately NO pi imports — unit-testable in isolation, same contract as
 * session-summaries-core.ts. The extension wrapper resolves live paths and
 * calls these pure functions. Corrupt/missing inputs never crash a session.
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { configFilePathOrHome } from "@pi-context/core/lib/config-paths.js";

// ── Constants ───────────────────────────────────────────────────────────────

/** Agent Skills spec: description must fit this; longer ones are truncated here. */
export const MAX_DESCRIPTION_LENGTH = 1024;
/** Safety valve: a runaway .skills must not re-create the 76K-token problem. */
export const DEFAULT_MAX_SKILLS = 60;

// ── Types ───────────────────────────────────────────────────────────────────

export interface SkillEntry {
	name: string;
	description: string;
	filePath: string;
}

export type ParsedLine =
	| { kind: "profile"; value: string }
	| { kind: "add"; value: string }
	| { kind: "sub"; value: string };

export interface Resolution {
	/** Registry entries selected, in first-added order, deduped. */
	selected: SkillEntry[];
	/** Human-readable problems (unknown names/profiles) — surfaced, never fatal. */
	warnings: string[];
	/** Selection exceeded DEFAULT_MAX_SKILLS and was truncated. */
	truncated: number;
}

// ── Paths ───────────────────────────────────────────────────────────────────

export function defaultRegistryDir(): string {
	return path.join(os.homedir(), ".agents", "skills");
}

/**
 * Profiles file location, resolved by lib/config-paths.ts — the ONE owner of A's
 * config namespace (SPLIT-PLAN §S3 moved it from ~/.config/pi_stack/ to
 * ~/.config/pi_context/). The resolver prefers an existing file in the new dir,
 * then the legacy one, so a machine that has not run the migration yet still finds
 * its profiles. This caller's contract is "never null", so the homedir fallback is
 * spelled out rather than returning null when neither XDG nor HOME resolves.
 */
export function defaultProfilesFile(env: NodeJS.ProcessEnv = process.env): string {
	return configFilePathOrHome("skill-profiles.json", env);
}

/** Names already injected by pi itself (user scope ~/.pi/agent/skills and
 *  project scope <cwd>/.pi/skills) — skip them so nothing is listed twice. */
export async function loaderScopeNames(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Set<string>> {
	const names = new Set<string>();
	const dirs = [path.join(os.homedir(), ".pi", "agent", "skills"), path.resolve(cwd, ".pi", "skills")];
	for (const dir of dirs) {
		try {
			for (const e of await readdir(dir, { withFileTypes: true })) {
				if (e.isDirectory() || e.isSymbolicLink()) names.add(e.name);
			}
		} catch {
			/* scope dir absent → nothing to exclude */
		}
	}
	return names;
}

// ── .skills parsing ─────────────────────────────────────────────────────────

export function parseSkillsFile(text: string): ParsedLine[] {
	const lines: ParsedLine[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const prefix = line[0];
		const value = line.slice(1).trim();
		if (prefix === "!") {
			if (value) lines.push({ kind: "sub", value });
		} else if (prefix === "@") {
			if (value) lines.push({ kind: "profile", value });
		} else {
			lines.push({ kind: "add", value: line });
		}
	}
	return lines;
}

// ── Glob matching (wildcard `*` only — no deps, gitignore-lite) ─────────────

export function globMatch(pattern: string, name: string): boolean {
	const exact = !pattern.includes("*");
	if (exact) return pattern === name;
	const re = new RegExp(
		"^" + pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
	);
	return re.test(name);
}

// ── Frontmatter (name + description, any YAML style pi accepts) ─────────────

export function parseFrontmatter(raw: string): { name?: string; description: string } {
	const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!fmMatch) return { description: "" };
	const fm = fmMatch[1];

	const nameMatch = fm.match(/^name:[ \t]*(.+)$/m);
	const name = nameMatch ? nameMatch[1].trim().replace(/^"|"$/g, "") : undefined;

	// description payload: from `description:` to the next top-level key (or EOF of fm)
	const descMatch = fm.match(/^description:[ \t]*(.*)$/m);
	if (!descMatch) return { name, description: "" };
	const after = fm.slice((descMatch.index ?? 0) + descMatch[0].length);
	const body = after.split(/^(?=[A-Za-z][A-Za-z0-9_-]*:)/m)[0];

	let text: string;
	const first = descMatch[1].trim();
		if (first.startsWith('"')) {
			// quoted (possibly multi-line): between first and next unescaped quote
			const rest = (first.slice(1) + "\n" + body).replace(/\r/g, "");
			const end = rest.match(/(^|[^\\])"/); // match includes the char before the quote
			text = end ? rest.slice(0, (end.index ?? 0) + end[1].length) : rest;
			text = text.replace(/\\(["\\])/g, "$1");
		} else {
		text = first + "\n" + body;
	}
	// strip folded-scalar indicators (>, |, >-, ...) and join
	const cleaned = text
		.split(/\r?\n/)
		.map((l) => l.replace(/^[ \t]*[>|][+-]?[ \t]*/, ""))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	return { name, description: cleaned.slice(0, MAX_DESCRIPTION_LENGTH) };
}

// ── Registry / profiles loading ─────────────────────────────────────────────

/** All skills in the registry with parsed frontmatter; invalid entries skipped. */
export async function loadRegistrySkills(registryDir: string): Promise<SkillEntry[]> {
	const out: SkillEntry[] = [];
	let entries;
	try {
		entries = await readdir(registryDir, { withFileTypes: true });
	} catch {
		return out; // no registry → nothing resolvable
	}
	for (const e of entries) {
		if (!e.isDirectory() && !e.isSymbolicLink()) continue;
		const filePath = path.join(registryDir, e.name, "SKILL.md");
		try {
			const raw = await readFile(filePath, "utf8");
			const { name, description } = parseFrontmatter(raw);
			if (!description) continue; // Agent Skills spec: no description → not loadable
			out.push({ name: name || e.name, description, filePath });
		} catch {
			/* unreadable SKILL.md → skip */
		}
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

/** Profiles: { "salesforce": ["agentforce-*", "dx-*"], ... }; missing file → {}. */
export async function loadProfiles(file: string): Promise<Record<string, string[]>> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		const out: Record<string, string[]> = {};
		const profiles = (raw.profiles ?? raw) as Record<string, unknown>;
		for (const [key, value] of Object.entries(profiles)) {
			if (Array.isArray(value) && value.every((v) => typeof v === "string")) out[key] = value as string[];
		}
		return out;
	} catch {
		return {}; // no config / malformed → profiles simply unavailable
	}
}

// ── Resolution: .skills lines + registry + profiles → selection ─────────────

export function resolveSelection(
	lines: ParsedLine[],
	registry: SkillEntry[],
	profiles: Record<string, string[]>,
	opts: { exclude?: Set<string>; maxSkills?: number } = {},
): Resolution {
	const warnings: string[] = [];
	const byName = new Map(registry.map((s) => [s.name, s]));
	const picked = new Set<string>(); // registry names currently selected
	const order: string[] = [];

	const addMatches = (value: string): number => {
		const matches = registry.filter((s) => globMatch(value, s.name)).map((s) => s.name);
		if (matches.length === 0) return 0;
		for (const n of matches) {
			if (!picked.has(n)) {
				picked.add(n);
				order.push(n);
			}
		}
		return matches.length;
	};

	for (const line of lines) {
		if (line.kind === "profile") {
			const patterns = profiles[line.value];
			if (!patterns) {
				warnings.push(`unknown profile "@${line.value}" (not in skill-profiles.json)`);
				continue;
			}
			let added = 0;
			for (const p of patterns) added += addMatches(p);
			if (added === 0) warnings.push(`profile "@${line.value}" matched no registry skills`);
		} else if (line.kind === "add") {
			const value = line.value.includes("*") || byName.has(line.value) ? line.value : null;
			if (value === null) {
				warnings.push(`unknown skill "${line.value}"`);
				continue;
			}
			if (addMatches(value) === 0) warnings.push(`glob "${line.value}" matched no registry skills`);
		} else {
			// sub: remove selected names matched by exact value or glob
			for (const n of [...picked]) {
				if (globMatch(line.value, n)) {
					picked.delete(n);
					order.splice(order.indexOf(n), 1);
				}
			}
		}
	}

	const exclude = opts.exclude ?? new Set<string>();
	const names = order.filter((n) => {
		if (exclude.has(n)) {
			exclude.delete(n); // consumed — not reported, not injected
			return false;
		}
		return true;
	});

	const max = opts.maxSkills ?? DEFAULT_MAX_SKILLS;
	const truncated = Math.max(0, names.length - max);
	const selected = names.slice(0, max).map((n) => byName.get(n)!);
	if (truncated > 0) warnings.push(`capped at ${max} skills (${truncated} more omitted)`);
	return { selected, warnings, truncated };
}

// ── Rendering: pi-format discovery block ────────────────────────────────────

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** Rough token estimate: CJK ≈ 1/char, latin ≈ 4/char (+ path/xml overhead). */
export function estimateTokens(skills: SkillEntry[]): number {
	let tokens = 0;
	for (const s of skills) {
		const cjk = (s.description.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) ?? []).length;
		const latin = s.name.length + s.description.length + s.filePath.length + 100 - cjk;
		tokens += cjk + Math.ceil(latin / 4);
	}
	return tokens;
}

/**
 * Discovery block mirroring pi's own formatSkillsForPrompt wording, so the model
 * treats project skills exactly like loader-injected ones. Descriptions only —
 * SKILL.md bodies are read on demand via the read tool (Agent Skills pattern).
 */
export function buildSkillsBlock(skills: SkillEntry[], resolution?: { warnings?: string[]; truncated?: number }): string {
	if (skills.length === 0) return "";
	const lines = [
		`[PROJECT SKILLS] — enabled by this project's .skills file (${skills.length} skills, ≈${estimateTokens(skills)} tokens)`,
		"",
		"The following skills provide specialized instructions for specific tasks.",
		"Use the read tool to load a skill's file when the task matches its description.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		"<available_skills>",
	];
	for (const skill of skills) {
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
		lines.push("  </skill>");
	}
	lines.push("</available_skills>");
	const warnings = resolution?.warnings ?? [];
	if (warnings.length > 0) {
		lines.push("", `note: ${warnings.slice(0, 3).join("; ")}`);
	}
	return lines.join("\n");
}
