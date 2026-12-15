/**
 * Pi extension: Project Skills — declarative, per-project skill discovery.
 *
 * The gap this closes: pi injects user-scope skills (~/.pi/agent/skills) into
 * EVERY session — measured 2026-10-08 at ~76K tokens for 262 skills, 99% of
 * the system prompt. The sweep (scripts/pi-skills.sh) reduced that to ~0.1K,
 * but per-project needs then have no home. This extension is that home:
 *
 *   <project>/.skills    — the declaration, read at session start (committed:
 *                          portable intent, not machine state). Lines:
 *                            @profile   expand from ~/.config/pi_context/skill-profiles.json
 *                            name       one registry skill (exact name)
 *                            glob-*     wildcard add
 *                            !pattern   subtract from what's above
 *   resolution           — fresh every session against the LIVE registry
 *                          (~/.agents/skills) — no symlink farm to go stale.
 *   inject               — pi-format <available_skills> discovery block as an
 *                          ephemeral custom message (display:false), same
 *                          mechanism as [PREV SESSION]/[TASK STATE]. Descriptions
 *                          only; SKILL.md bodies are read on demand.
 *
 * Tools: `skills` (list/search the registry, show one, reload after editing
 * .skills mid-session). Command: /skills shows the current selection.
 *
 * Pure logic lives in project-skills-core.ts (dependency-free, unit-tested);
 * this file only wires it to the extension API. House style: type-only pi
 * import; hand-written JSON schema (no runtime typebox import). Failures are
 * silent no-ops — a skills injector must never break a session.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildSkillsBlock, defaultProfilesFile, defaultRegistryDir, estimateTokens,
	loadProfiles, loadRegistrySkills, loaderScopeNames, parseSkillsFile, resolveSelection,
	type SkillEntry,
} from "./project-skills-core.js";

export function projectSkills(pi: ExtensionAPI): void {
	let cwd = "";
	/** Rendered discovery block ("" → inject nothing). Computed once per session. */
	let block = "";
	let selected: SkillEntry[] = [];
	/** Cache-buster: `skills reload` recomputes so edits apply without restart. */
	let generation = 0;
	/** In-flight resolution. The context hook awaits it, so the first request of a
	 *  session — notably `pi -p`, which fires before the async session_start work has
	 *  finished — already carries the selection instead of going out without it. */
	let pending: Promise<void> | null = null;

	// details: undefined satisfies AgentToolResult<unknown> (required field in
	// current pi typings — the older extensions' `done()` helpers predate it).
	const done = (text: string): { content: Array<{ type: "text"; text: string }>; details: undefined } => ({
		content: [{ type: "text", text }],
		details: undefined,
	});

	function captureCtx(ctx: { cwd?: string; sessionManager?: unknown }): void {
		const sm = ctx.sessionManager as { getCwd?(): string | undefined } | undefined;
		cwd = (ctx.cwd && typeof ctx.cwd === "string" ? ctx.cwd : sm?.getCwd?.()) || cwd || process.cwd();
	}

	/** Read .skills + resolve against the live registry + profiles. Never throws. */
	async function compute(): Promise<void> {
		const myGeneration = ++generation;
		try {
			const manifestPath = path.join(cwd || process.cwd(), ".skills");
			const text = readFileSync(manifestPath, "utf8");
			const lines = parseSkillsFile(text);
			if (lines.length === 0) return; // declaration file with no entries → no injection

			const [registry, profiles, exclude] = await Promise.all([
				loadRegistrySkills(defaultRegistryDir()),
				loadProfiles(defaultProfilesFile()),
				loaderScopeNames(cwd), // pi's own loader (user + .pi/skills scope) already lists these
			]);
			const resolution = resolveSelection(lines, registry, profiles, { exclude });
			if (myGeneration !== generation) return; // a newer reload won the race
			selected = resolution.selected;
			block = buildSkillsBlock(resolution.selected, resolution);
		} catch {
			block = ""; // no .skills / unreadable → stay silent and lean
			selected = [];
		}
	}

	/** Run a resolution and remember it so the context hook can wait for it. */
	function resolveNow(): Promise<void> {
		const p = compute();
		pending = p;
		const forget = () => {
			if (pending === p) pending = null;
		};
		void p.then(forget, forget);
		return p;
	}

	pi.on("session_start", (_event, ctx) => {
		captureCtx(ctx);
		block = "";
		selected = [];
		void resolveNow(); // async — don't block startup on 264 frontmatter reads
	});

	// Ephemeral custom message (namespaced; display:false keeps it out of the
	// TUI transcript; emitContext clones, so this never accumulates).
	pi.on("context", async (event) => {
		if (pending) await pending; // first request: never outrun the session_start resolution
		if (!block) return;
		const cleaned = event.messages.filter((m) => (m as { customType?: string }).customType !== "pi-stack.project_skills");
		cleaned.push({
			role: "custom",
			customType: "pi-stack.project_skills",
			content: block,
			display: false,
			timestamp: Date.now(),
		});
		return { messages: cleaned };
	});

	// ── The `skills` tool: discover what exists, inspect, re-resolve ─────────

	pi.registerTool({
		name: "skills",
		label: "Skills",
		description:
			"Registry of installable agent skills (~/.agents/skills). list/search by keyword to find skills for the task at hand, " +
			"show one in full (then read its SKILL.md), or reload the project's .skills selection after the user edits it " +
			"(applies to the next LLM call — no restart needed). The project's current selection is auto-injected as [PROJECT SKILLS].",
		promptSnippet:
			"When a task matches a skill description, read that skill's file first. When the user asks 'is there a skill for X' " +
			"or edits .skills, call this tool instead of guessing.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["list", "show", "reload"], description: "Operation to perform" },
				query: { type: "string", description: "For list: substring matched against name and description (optional)." },
				name: { type: "string", description: "For show: exact registry skill name." },
			},
			required: ["action"],
		} as const,

		execute: async (_toolCallId, params) => {
			try {
				switch (params.action) {
					case "list": {
						const registry = await loadRegistrySkills(defaultRegistryDir());
						const q = (params.query ?? "").trim().toLowerCase();
						const hits = q
							? registry.filter((s) => s.name.includes(q) || s.description.toLowerCase().includes(q))
							: registry;
						if (hits.length === 0) return done(`No registry skills match "${params.query}".`);
						const shown = hits.slice(0, 40);
						const lines = shown.map((s) => {
							const active = selected.some((p) => p.name === s.name) ? "*" : " ";
							return `${active} ${s.name} — ${s.description.slice(0, 90)}`;
						});
						return done(
							`${hits.length} skill(s)${q ? ` matching "${params.query}"` : " in registry"} (* = in this project's selection):\n` +
								lines.join("\n") +
								(hits.length > shown.length ? `\n… ${hits.length - shown.length} more (refine the query)` : ""),
						);
					}

					case "show": {
						const name = (params.name ?? "").trim();
						if (!name) return done("skills show needs `name` — an exact registry skill name.");
						const registry = await loadRegistrySkills(defaultRegistryDir());
						const hit = registry.find((s) => s.name === name);
						if (!hit) return done(`No registry skill named "${name}" — try skills list <query> first.`);
						return done(
							`${hit.name}\n${hit.description}\nSKILL.md: ${hit.filePath} — read it with the read tool before acting on it.`,
						);
					}

					case "reload": {
						await resolveNow();
						if (!block) return done("No skills selected — .skills is absent, empty, or resolved to nothing.");
						return done(
							`[PROJECT SKILLS] reloaded: ${selected.length} skill(s), ≈${estimateTokens(selected)} tokens. ` +
								"Applies from the next LLM call.",
						);
					}

					default:
						return done(`Unknown action "${params.action}" — use list / show / reload.`);
				}
			} catch (err) {
				return done(`skills failed: ${String(err)}`); // tool errors surface as text, not crashes
			}
		},
	});

	// ── /skills — human-facing snapshot of the current selection ─────────────

	pi.registerCommand("skills", {
		description: "Show this project's .skills selection (and where to edit it)",
		handler: async (_args, ctx) => {
			captureCtx(ctx);
			if (!cwd) cwd = process.cwd();
			if (!block) await resolveNow();
			if (!block) {
				ctx.ui.notify(`No .skills selection in ${cwd} — create one: @profile / name / glob / !pattern lines`, "info");
				return;
			}
			ctx.ui.notify(
				`${selected.length} skill(s) ≈ ${estimateTokens(selected)} tokens — ${path.join(cwd, ".skills")}`,
				"info",
			);
		},
	});
}
