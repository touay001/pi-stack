import { log } from "@pi-context/core/lib/log.js";
/**
 * startup-guard.ts — boot-time check for the two SILENT failure modes proven
 * during the packaging track (todo.md P3 residual):
 *
 *   1. SYSTEM.md absent — pi starts with a generic system prompt, so every
 *      hand-tuned rule (tool discipline, manifest contract, kernel protocol)
 *      is simply gone. No error, no clue; the only symptom is the model
 *      behaving badly. The "model discipline fully restored" incident was
 *      exactly this class of invisible misconfiguration.
 *   2. pi's built-in compaction NOT disabled — pi summarizes the tail on its
 *      own thresholds and races the budget manager (the context-event
 *      handler already returns a modified message array; pi then compacts
 *      that array). This silently defeats the whole state machine.
 *
 * Both are cheap to check and impossible to notice otherwise, so we check
 * them once per process at extension load and warn loudly. Warnings only:
 * never block boot (sidecar lesson — a guard that blocks is a deadlock).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type StartupFindingKind = "system-md-missing" | "compaction-enabled" | "settings-unreadable";

export interface StartupFinding {
	kind: StartupFindingKind;
	/** Human-readable, actionable one-liner (console.warn-ready). */
	message: string;
}

export interface StartupHealthDeps {
	/** Injectable for tests; defaults to process.env. */
	env?: Record<string, string | undefined>;
	/** Injectable for tests; defaults to os.homedir(). */
	homedir?: () => string;
	/** Injectable for tests; defaults to process.cwd(). */
	cwd?: string;
	/** Injectable for tests; defaults to fs.readFileSync (utf8). */
	readFile?: (p: string) => string;
}

/**
 * pi's agent dir: $PI_CODING_AGENT_DIR, else ~/.pi/agent (the canonical
 * location — settings.json and SYSTEM.md both live there).
 */
export function resolveAgentDir(deps: StartupHealthDeps = {}): string {
	const env = deps.env ?? process.env;
	const dir = env.PI_CODING_AGENT_DIR?.trim();
	if (dir) return dir;
	const home = (deps.homedir ?? os.homedir)();
	return path.join(home, ".pi", "agent");
}

/** Pure check — no console, no process access beyond injected deps. */
export function checkStartupHealth(deps: StartupHealthDeps = {}): StartupFinding[] {
	const cwd = deps.cwd ?? process.cwd();
	const readFile = deps.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const agentDir = resolveAgentDir(deps);
	const findings: StartupFinding[] = [];

	const readIf = (p: string): string | null => {
		try {
			return readFile(p);
		} catch {
			return null; // ENOENT and friends = absent, which the checks handle
		}
	};

	// 1. SYSTEM.md — agent-dir OR project-local (.pi/SYSTEM.md) both count.
	const sysCandidates = [path.join(agentDir, "SYSTEM.md"), path.join(cwd, ".pi", "SYSTEM.md")];
	if (!sysCandidates.some((p) => readIf(p) !== null)) {
		findings.push({
			kind: "system-md-missing",
			message:
				`SYSTEM.md not found (${sysCandidates.join(" or ")}). pi boots with a GENERIC system prompt — ` +
				"the hand-tuned discipline/rules this stack depends on are silently absent.",
		});
	}

	// 2. pi settings — compaction must be explicitly disabled.
	const settingsPath = path.join(agentDir, "settings.json");
	const rawSettings = readIf(settingsPath);
	if (rawSettings === null) {
		findings.push({
			kind: "settings-unreadable",
			message: `pi settings.json unreadable at ${settingsPath} — compaction state unknown (cannot verify it is disabled).`,
		});
	} else {
		let settings: any = null;
		try {
			settings = JSON.parse(rawSettings);
		} catch {
			settings = null;
		}
		if (!settings || settings?.compaction?.enabled !== false) {
			const shown = settings ? JSON.stringify(settings?.compaction ?? "compaction absent") : "unparseable JSON";
			findings.push({
				kind: "compaction-enabled",
				message:
					`pi compaction is NOT explicitly disabled in ${settingsPath} (found: ${shown}). ` +
					'pi will summarize the context on its own thresholds and race the budget manager. ' +
					'Set {"compaction":{"enabled":false}}.',
			});
		}
	}

	return findings;
}

/** Boot-time entry point: log findings once, never throw, never block. */
export function runStartupGuard(deps: StartupHealthDeps = {}): StartupFinding[] {
	let findings: StartupFinding[] = [];
	try {
		findings = checkStartupHealth(deps);
	} catch (err) {
		// The guard itself must never take the extension down.
		log.warn(`[context-budget] startup guard skipped: ${err instanceof Error ? err.message : String(err)}`);
		return findings;
	}
	for (const f of findings) log.warn(`[context-budget] ⚠ startup: ${f.message}`);
	return findings;
}
