/**
 * A's config namespace — the ONE place pi-context names its config directory.
 *
 * Why this exists: `~/.config/pi_stack/config.json` was resolved independently in
 * four TypeScript sites and three shell sites (config.ts for config.json, config.ts
 * for relevance-policy.md, project-skills-core.ts for skill-profiles.json,
 * session-summariser.ts re-deriving it inline, plus install-lib.sh and two test
 * scripts). "Where does A keep its config" was therefore a fact with seven owners,
 * and SPLIT-PLAN §S3 asks to move it — a move that updates one of seven owners
 * leaves six readers pointing at a file that no longer gets read, which is a silent
 * behaviour change, not a loud breakage. The gate mentioned neither `pi_stack` nor
 * `pi_context`, so nothing would have caught that. So the name lives here and every
 * reader asks this file.
 *
 * The rename itself: `pi_stack` was one namespace shared by A (behaviour knobs,
 * skill profiles, relevance policy), D (stack.env, once) and the plasmoid. Per
 * SPLIT-PLAN §S3/S4 the per-concern prefixes are `pi_context/` (A), `llama_infra/`
 * (D) and `pi_rag/` (B). Endpoints left this file long ago — resolveInfraEndpoints()
 * takes them from lib/optional-infra.ts (env > stack.env > default), so what moved
 * here is purely behaviour, which is exactly why it can belong to A alone.
 *
 * Legacy handling mirrors the two patterns already in the repo:
 *   · stackEnvCandidates() keeps the pre-split path as a LOWER-precedence candidate,
 *     so an untouched machine keeps working (P1.2 lineage);
 *   · migrateLegacyConfigFile() in context-budget/config.ts moves a file once,
 *     never clobbers a newer file already in place, copies before unlinking, and
 *     warns instead of throwing.
 * NOT THIS FILE'S BUSINESS, DELIBERATELY: the STATE namespace is still
 * (XDG_STATE_HOME)/pi_stack — learning-core.ts (learning/), kernel/sidecar-client.ts
 * (venv/), context-budget/layer-kernel-offload.ts (offload/), session-summaries-core.ts
 * (session_summaries/) — and SPLIT-PLAN §S4 renames that in its own single, visible
 * pass. Renaming state alongside config would bundle two user-visible moves into one
 * commit and make it impossible to revert one without the other, so this resolver
 * covers config only and gate G10 asserts the asymmetry is documented, not forgotten.
 *
 * The one-release window means: read the old path if the new one is absent, and
 * move it. After one release the legacy candidate can be deleted in a single edit
 * here — which is the whole point of having one owner.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A's config directory name, post-split. */
export const A_CONFIG_DIR = "pi_context";
/** The pre-split shared namespace, honoured as a legacy source for one release. */
export const LEGACY_A_CONFIG_DIR = "pi_stack";

/**
 * Files A owns inside its config directory. Listed here because this file owns the
 * directory layout, so it is also the thing that knows what a directory rename has
 * to carry across. Owners: config.json + relevance-policy.md (context-budget),
 * skill-profiles.json (project-skills).
 */
export const A_CONFIG_FILES = ["config.json", "relevance-policy.md", "skill-profiles.json"] as const;

/** Injectable fs so a test can exercise both the "legacy only" and "both present"
 *  cases on a machine that really has a config, exactly like optional-infra.ts does
 *  for stack.env reads. */
export interface ConfigPathIo {
	existsSync(p: string): boolean;
	statSync(p: string): { isFile(): boolean };
	copyFileSync(from: string, to: string): void;
	mkdirSync(p: string, opts: { recursive: boolean }): unknown;
	rmSync(p: string, opts: { force: boolean }): unknown;
}

const nodeIo: ConfigPathIo = fs as unknown as ConfigPathIo;

/** $XDG_CONFIG_HOME, else ~/.config; null when neither is set (same rule as before). */
export function xdgConfigBase(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
	const xdg = (env.XDG_CONFIG_HOME ?? "").trim();
	if (xdg) return xdg;
	const h = (home || env.HOME || env.USERPROFILE || "").trim();
	return h ? path.join(h, ".config") : null;
}

/** Candidate config directories, new first. Empty when no base dir resolves. */
export function configDirCandidates(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
	const base = xdgConfigBase(env, home);
	if (!base) return [];
	return [path.join(base, A_CONFIG_DIR), path.join(base, LEGACY_A_CONFIG_DIR)];
}

/** Where a NEW file (or a migrated one) belongs. New dir always, even if absent. */
export function configDirForWriting(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
	const cands = configDirCandidates(env, home);
	return cands.length ? cands[0] : null;
}

/**
 * Resolve one file in A's config namespace: the new path when it exists, else the
 * legacy path, else the new path (so a caller with nothing on disk still gets a
 * canonical target to create rather than a path in a directory nothing reads).
 *
 * New-wins-when-both-exist matches the existing migration rule (never clobber what
 * is already at the target, leave the older copy alone): a deliberate edit goes to
 * the new namespace, so it must be the one that takes effect.
 */
export function configFilePath(name: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir(), io: ConfigPathIo = nodeIo): string | null {
	const cands = configDirCandidates(env, home);
	if (!cands.length) return null;
	for (const dir of cands) {
		const p = path.join(dir, name);
		try {
			if (io.existsSync(p) && io.statSync(p).isFile()) return p;
		} catch {
			/* unreadable stat → treat as absent and keep looking */
		}
	}
	return path.join(cands[0], name);
}

/**
 * Non-null variant for callers whose contract is "always give me a path" (e.g.
 * project-skills-core's defaultProfilesFile). Without this, such a caller writes its
 * own `path.join(home, ".config", A_CONFIG_DIR, name)` fallback to cover the null case
 * — which re-composes the directory layout outside the resolver and re-creates the
 * multi-owner fact this file exists to remove. Gate G10 caught exactly that in the
 * first wiring pass, which is why the fallback lives here instead of in the caller.
 * Composition still runs through the same rules; only the "nothing resolves" case is
 * answered here rather than by the caller guessing.
 */
export function configFilePathOrHome(name: string, env: NodeJS.ProcessEnv = process.env, io: ConfigPathIo = nodeIo): string {
	const home = (env.HOME || env.USERPROFILE || os.homedir() || "").trim();
	const p = configFilePath(name, env, home, io);
	// configFilePath() returns null only when neither XDG_CONFIG_HOME nor a home dir
	// resolves, so this is the deliberate last resort, not a second resolution path.
	if (p) return p;
	return path.join(home || ".", ".config", A_CONFIG_DIR, name);
}

/** True when a file exists only in the legacy namespace (i.e. migration is due). */
export function legacyOnlyFiles(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), io: ConfigPathIo = nodeIo): string[] {
	const cands = configDirCandidates(env, home);
	if (cands.length < 2) return [];
	return A_CONFIG_FILES.filter((name) => {
		const legacy = path.join(cands[1], name);
		const current = path.join(cands[0], name);
		try {
			return io.existsSync(legacy) && io.statSync(legacy).isFile() && !io.existsSync(current);
		} catch {
			return false;
		}
	});
}

let _migrated = false;

/**
 * One-release directory rename, per file. Returns the names it moved.
 *
 * Semantics inherited from migrateLegacyConfigFile(): absent → silent no-op; a file
 * already at the target → leave the legacy copy alone (never clobber newer data that
 * is already in place); copy, then best-effort unlink so a failed removal cannot
 * break a migration that already succeeded; every failure path warns and continues
 * rather than throwing — a config layout that cannot be migrated must not be able to
 * stop the extension from loading.
 *
 * Once-guarded per process: several extensions in one pi process each load config,
 * and migrating twice in a process would race on the unlink.
 */
export function migrateLegacyAConfig(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), io: ConfigPathIo = nodeIo, warn: (msg: string) => void = () => {}): string[] {
	if (_migrated) return [];
	_migrated = true;

	const cands = configDirCandidates(env, home);
	if (cands.length < 2) return [];
	const [target, legacy] = cands;
	if (!legacy) return [];

	const moved: string[] = [];
	for (const name of A_CONFIG_FILES) {
		const from = path.join(legacy, name);
		const to = path.join(target, name);
		let isFile = false;
		try {
			isFile = io.existsSync(from) && io.statSync(from).isFile();
		} catch (err) {
			warn(`[config-paths] legacy ${from} not inspectable, skipping migration: ${String(err)}`);
			continue;
		}
		if (!isFile) continue; // nothing to move — the normal case on a fresh install
		if (io.existsSync(to)) {
			warn(`[config-paths] ${to} already exists; leaving legacy ${from} in place (not clobbering).`);
			continue;
		}
		try {
			io.mkdirSync(target, { recursive: true });
			io.copyFileSync(from, to);
			moved.push(name);
			warn(`[config-paths] migrated ${name} from the pre-split ${LEGACY_A_CONFIG_DIR}/ namespace to ${A_CONFIG_DIR}/ (${from} → ${to})`);
		} catch (err) {
			warn(`[config-paths] failed to migrate ${name}: ${(err as Error).message}`);
			continue;
		}
		try {
			io.rmSync(from, { force: true });
		} catch (err) {
			warn(`[config-paths] left legacy ${from} in place: ${(err as Error).message}`);
		}
	}
	return moved;
}

/** Test hook: reset the once-guard so each case starts clean. */
export function resetMigrationGuard(): void {
	_migrated = false;
}

/** One-line snapshot for status output ("config: pi_context (3 files)"). */
export function configNamespaceSummary(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), io: ConfigPathIo = nodeIo): string {
	const dir = configDirForWriting(env, home);
	if (!dir) return "config: no XDG base dir";
	const present = A_CONFIG_FILES.filter((n) => {
		try {
			return io.existsSync(path.join(dir, n));
		} catch {
			return false;
		}
	});
	const legacy = legacyOnlyFiles(env, home, io);
	const tail = legacy.length ? ` · ${legacy.length} still in legacy ${LEGACY_A_CONFIG_DIR}/` : "";
	return `config: ${path.basename(dir)} (${present.length}/${A_CONFIG_FILES.length})${tail}`;
}
