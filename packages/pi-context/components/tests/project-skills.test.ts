/**
 * project-skills — wiring test (no pi): the selection resolved at session_start must be
 * on the very first request, which is the `pi -p` path. The context hook has to wait for
 * the async resolution instead of outrunning it.
 * Run: npx vitest run tests/project-skills.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectSkills } from "../project-skills.js";

// ── fixtures ────────────────────────────────────────────────────────────────

type Handler = (event: unknown, ctx: unknown) => unknown;
type Pi = Parameters<typeof projectSkills>[0];

/** Just enough of ExtensionAPI for this extension: events in, tools/commands ignored. */
function fakePi(): { api: Pi; handlers: Record<string, Handler> } {
	const handlers: Record<string, Handler> = {};
	const api = {
		on: (event: string, handler: Handler) => {
			handlers[event] = handler;
		},
		registerTool: () => {},
		registerCommand: () => {},
	};
	return { api: api as unknown as Pi, handlers };
}

// `os.homedir()` and the config resolver both follow $HOME / $XDG_CONFIG_HOME, so a temp
// HOME is the sandbox: the registry and the profiles file resolve inside it.
let savedHome: string | undefined;
let savedConfigHome: string | undefined;
let home = "";
beforeEach(() => {
	savedHome = process.env.HOME;
	savedConfigHome = process.env.XDG_CONFIG_HOME;
	home = mkdtempSync(path.join(tmpdir(), "project-skills-"));
	process.env.HOME = home;
	process.env.XDG_CONFIG_HOME = path.join(home, ".config");
});
afterEach(() => {
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
	if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = savedConfigHome;
	rmSync(home, { recursive: true, force: true });
});

function registrySkill(name: string, description: string): void {
	const dir = path.join(home, ".agents", "skills", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
}

function project(name: string, dotSkills?: string): string {
	const dir = path.join(home, name);
	mkdirSync(dir, { recursive: true });
	if (dotSkills !== undefined) writeFileSync(path.join(dir, ".skills"), dotSkills);
	return dir;
}

const USER_MESSAGE = { role: "user", content: "hi", timestamp: 0 };
type ContextResult = { messages: Array<{ customType?: string; content?: unknown }> } | undefined;

function projectSkillsBlocks(res: unknown): string[] {
	const messages = (res as ContextResult)?.messages ?? [];
	return messages.filter((m) => m.customType === "pi-stack.project_skills").map((m) => String(m.content));
}

// ── tests ───────────────────────────────────────────────────────────────────

describe("project-skills wiring", () => {
	it("puts the .skills selection on the very first request (the `pi -p` path)", async () => {
		registrySkill("skill-a", "First.");
		registrySkill("skill-b", "Second.");
		const cwd = project("proj", "skill-b\n");
		const { api, handlers } = fakePi();
		projectSkills(api);

		// session_start returns nothing; the resolution is still in flight at this point.
		handlers.session_start({ type: "session_start" }, { cwd });
		const res = await handlers.context({ type: "context", messages: [USER_MESSAGE], timestamp: 0 }, {});

		const [block] = projectSkillsBlocks(res);
		expect(block).toContain("<name>skill-b</name>");
		expect(block).not.toContain("skill-a");
		const messages = (res as ContextResult)?.messages;
		expect(messages).toHaveLength(2); // the user's turn, untouched, then the block
		expect(messages?.[0]).toEqual(USER_MESSAGE);
	});

	it("injects nothing, and still resolves promptly, when the project has no .skills", async () => {
		const cwd = project("proj-empty");
		const { api, handlers } = fakePi();
		projectSkills(api);

		handlers.session_start({ type: "session_start" }, { cwd });
		const res = await handlers.context({ type: "context", messages: [USER_MESSAGE], timestamp: 0 }, {});

		expect(res).toBeUndefined();
	});

	it("replaces its own block on the next request instead of stacking another", async () => {
		registrySkill("skill-a", "First.");
		const cwd = project("proj", "skill-a\n");
		const { api, handlers } = fakePi();
		projectSkills(api);
		handlers.session_start({ type: "session_start" }, { cwd });

		const first = (await handlers.context({ type: "context", messages: [USER_MESSAGE], timestamp: 0 }, {})) as ContextResult;
		const second = (await handlers.context({ type: "context", messages: first?.messages ?? [], timestamp: 0 }, {})) as ContextResult;

		expect(projectSkillsBlocks(second)).toHaveLength(1);
		expect(second?.messages).toHaveLength(2);
	});
});
