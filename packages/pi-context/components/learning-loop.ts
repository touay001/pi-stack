/**
 * Pi extension: Learning Loop — durable cross-session lessons for pi.
 *
 * The gap this closes (vs the rest of pi-stack): [TASK STATE], the recall
 * archive and budget.recall all serve THIS session. Nothing in the stack wrote
 * a lesson back for NEXT time. This is the compounding layer, adapted from ECC's
 * continuous-learning / growth-log discipline:
 *
 *   capture  — `learn add` (explicit; I call it after non-trivial work).
 *              Failures are weighted over successes (growth-log rule): a lesson
 *              that stops me repeating a mistake is worth more than one that
 *              describes what went well. Near-duplicate adds MERGE into the
 *              existing entry (hits++) instead of duplicating it.
 *   store    — XDG state: $XDG_STATE_HOME/pi_stack/learning/{global.json,
 *              projects/<hash>.json}. Project scope = cwd hash; global = all.
 *   recall   — keyword-scored injection via the `context` event (same mechanism
 *              as [TASK STATE]: ephemeral custom message, display:false) when a
 *              user message matches stored instincts, plus on-demand
 *              `learn search`. No LLM calls in this path — deterministic and free.
 *   promote  — instinct with hits >= PROMOTE_HITS can move project → global;
 *              the tool then suggests writing it out as a real SKILL.md under
 *              ~/.pi/agent/skills/.
 *
 * Deliberate v1 limits: capture is explicit (no automatic LLM extraction pass),
 * relevance scoring is keyword-based, and there is no forgetting decay beyond
 * `learn forget`. All three are cheap to add later without a format change.
 *
 * Pure logic lives in learning-core.ts (dependency-free, unit-tested); this file
 * only wires it to the extension API. House style: type-only pi import;
 * hand-written JSON schema object (no runtime typebox import).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	CONFIDENCE_BUMP, CONFIDENCE_MAX, CONFIDENCE_START, INJECT_MIN_SCORE, INSTINCT_KINDS,
	MERGE_SIMILARITY, PROMOTE_HITS, emptyStore, learningRoot, loadStore, projectHash,
	renderLearnedBlock, saveStore, scoreMatch, storePath, termSimilarity, termsOf, truncate,
	type Instinct, type InstinctFile, type InstinctKind,
} from "./learning-core.js";

export function learningLoop(pi: ExtensionAPI): void {
	let root = "";
	let cwd = "";
	/** Last user-message text that already produced an injection (dedupe per message). */
	let lastInjectedFor = "";
	let syncGlobal: InstinctFile = emptyStore();
	let syncProject: InstinctFile = emptyStore();

	const nowIso = () => new Date().toISOString();
	const allInstinctsSync = (): Instinct[] => [...syncProject.instincts, ...syncGlobal.instincts];

	async function refreshSync(): Promise<void> {
		if (!root) root = learningRoot();
		const [g, p] = await Promise.all([loadStore(storePath(root, "global")), loadStore(storePath(root, "project", cwd))]);
		syncGlobal = g;
		syncProject = p;
	}

	// pi's AgentToolResult requires `details` (the UI renders it). This tool has no
	// dedicated renderer, so it carries the action plus the lesson id when there is one.
	function done(
		text: string,
		details: Record<string, unknown> = {},
	): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
		return { content: [{ type: "text", text }], details };
	}

	pi.on("session_start", async (_event, ctx) => {
		root = learningRoot();
		cwd = (ctx as unknown as { sessionManager?: { getCwd?(): string } }).sessionManager?.getCwd?.() ?? process.cwd();
		lastInjectedFor = "";
		await refreshSync();
	});

	// ── Recall: inject matching lessons when a user message hits the store ───

	pi.on("context", (event) => {
		let lastUserText = "";
		for (const m of [...event.messages].reverse()) {
			if ((m as { role?: string }).role === "user") {
				const c = (m as { content?: unknown }).content;
				lastUserText = typeof c === "string" ? c : textOfContent(c);
				break;
			}
		}
		const trimmed = lastUserText.trim();
		if (!trimmed || trimmed.length < 12) return; // too short to be meaningful / avoid noise
		if (trimmed === lastInjectedFor) return; // already injected for this message

		let block: string | null = null;
		try {
			const combined = allInstinctsSync();
			if (combined.length > 0) {
				const scored = combined
					.map((i) => ({ i, score: scoreMatch(trimmed, termsOf(`${i.text} ${i.situation ?? ""}`)) }))
					.filter((e) => e.score >= INJECT_MIN_SCORE)
					.sort((a, b) => b.score - a.score || b.i.confidence - a.i.confidence);
				if (scored.length > 0) {
					block = renderLearnedBlock(scored.map(({ i }) => ({ text: i.text, kind: i.kind, confidence: i.confidence })));
					lastInjectedFor = trimmed; // inject once per user message
				}
			}
		} catch {
			return; // never break context emission over the learning loop
		}
		if (!block) return;

		// Defensive strip: if a `pi-stack.learning_loop` custom message ever
		// reaches the message list, drop it so renders cannot accumulate. The
		// type is namespaced so a foreign extension using a bare "learning_loop"
		// customType is not stomped.
		const cleaned = event.messages.filter((m) => (m as { customType?: string }).customType !== "pi-stack.learning_loop");

		// role "custom" projects to a user-role message in convertToLlm().
		// display: false keeps it out of the TUI transcript. Because emitContext
		// operates on a structuredClone, this message is ephemeral: the next
		// LLM call re-renders from live state instead of trusting a stale copy.
		cleaned.push({
			role: "custom",
			customType: "pi-stack.learning_loop",
			content: block,
			display: false,
			timestamp: Date.now(),
		});
		return { messages: cleaned };
	});

	// ── The single writer + reader: the `learn` tool ────────────────────────

	pi.registerTool({
		name: "learn",
		label: "Learn",
		description:
			"Cross-session learning loop. add a lesson after non-trivial work (failures first — they are worth more), " +
			"search stored lessons, list them, promote a proven project lesson to global scope, or forget one. " +
			"Matching lessons are auto-injected as [LEARNED] when relevant.",
		promptSnippet:
			"After completing non-trivial work — especially after fixing something that resisted you, discovering a " +
			"project convention the hard way, or repeating a mistake — call learn add with ONE imperative rule " +
			"(kind=failure for mistakes, pattern/preference/workflow otherwise). Search before adding: near-duplicates merge. " +
			"When an instinct reaches 3 hits, promote it and consider writing ~/.pi/agent/skills/<name>/SKILL.md.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["add", "search", "list", "promote", "forget"], description: "Operation to perform" },
				text: { type: "string", description: "For add: the rule (1-2 imperative sentences). For search: query terms." },
				situation: { type: "string", description: "For add: when this applies (optional)" },
				kind: { type: "string", enum: ["failure", "pattern", "preference", "workflow"], description: "Lesson kind for add" },
				id: { type: "string", description: "Instinct id (for promote/forget; see list output)" },
			},
			required: ["action"],
		} as const,

		execute: async (_toolCallId, params) => {
			await refreshSync();

			switch (params.action) {
				case "add": {
					const text = (params.text ?? "").trim();
					if (!text) return done("learn add needs `text` — the rule itself.");
					const kind: InstinctKind = INSTINCT_KINDS.includes(params.kind as InstinctKind) ? (params.kind as InstinctKind) : "failure";

					// Merge-don't-duplicate across BOTH scopes.
					let best: { inst: Instinct; sim: number } | null = null;
					for (const i of allInstinctsSync()) {
						const sim = termSimilarity(text, i.text);
						if (!best || sim > best.sim) best = { inst: i, sim };
					}
					if (best && best.sim >= MERGE_SIMILARITY) {
						best.inst.hits += 1;
						best.inst.confidence = Math.min(CONFIDENCE_MAX, +(best.inst.confidence + CONFIDENCE_BUMP).toFixed(2));
						best.inst.last_seen = nowIso();
						const store = best.inst.scope === "global" ? syncGlobal : syncProject;
						await saveStore(storePath(root, best.inst.scope, cwd), store);
						await refreshSync();
						return done(`Merged into existing ${best.inst.scope} lesson ${best.inst.id} (hits=${best.inst.hits}, conf=${Math.round(best.inst.confidence * 100)}%): "${truncate(best.inst.text, 120)}"`);
					}

					syncProject.nextId += 1; // new lessons start project-scoped
					const inst: Instinct = {
						id: `i-${String(syncProject.nextId).padStart(4, "0")}`,
						text,
						situation: params.situation?.trim() || undefined,
						kind,
						confidence: CONFIDENCE_START,
						hits: 1,
						scope: "project",
						created_at: nowIso(),
						last_seen: nowIso(),
					};
					syncProject.instincts.push(inst);
					await saveStore(storePath(root, "project", cwd), syncProject);
					await refreshSync();
					return done(`Stored project lesson ${inst.id} [${kind}] (conf 50%): "${truncate(text, 120)}"`);
				}

				case "search": {
					const q = (params.text ?? "").trim();
					if (!q) return done("learn search needs `text` — query terms.");
					const scored = allInstinctsSync()
						.map((i) => ({ i, score: scoreMatch(`${q} ${i.situation ?? ""}`, termsOf(i.text)) }))
						.filter((e) => e.score >= 1)
						.sort((a, b) => b.score - a.score || b.i.confidence - a.i.confidence);
					if (scored.length === 0) return done("No stored lessons match.");
					const lines = scored.slice(0, 8).map(({ i }) => `${i.id} [${i.scope}/${i.kind}] hits=${i.hits} conf=${Math.round(i.confidence * 100)}% — ${truncate(i.text, 120)}`);
					return done(lines.join("\n"));
				}

				case "list": {
					const p = syncProject.instincts;
					const g = syncGlobal.instincts;
					if (p.length === 0 && g.length === 0) return done("No lessons stored yet. Add one with learn add after non-trivial work.");
					const fmt = (i: Instinct) => `${i.id} [${i.kind}] hits=${i.hits} conf=${Math.round(i.confidence * 100)}% — ${truncate(i.text, 120)}`;
					return done(`project (${p.length})\n${p.map(fmt).join("\n") || "(none)"}\nglobal (${g.length})\n${g.map(fmt).join("\n") || "(none)"}`);
				}

				case "promote": {
					const id = (params.id ?? "").trim();
					if (!id) return done("learn promote needs `id` (see learn list).");
					const inst = syncProject.instincts.find((i) => i.id === id);
					if (!inst) return done(`No project lesson with id ${id}.`);
					if (inst.hits < PROMOTE_HITS && params.text !== "--force") {
						return done(`${id} has hits=${inst.hits}; promote needs >=${PROMOTE_HITS} proven hits (or pass text="--force").`);
					}
					syncProject.instincts = syncProject.instincts.filter((i) => i.id !== id);
					inst.scope = "global";
					inst.last_seen = nowIso();
					const dupe = syncGlobal.instincts.find((i) => termSimilarity(i.text, inst.text) >= MERGE_SIMILARITY);
					if (dupe) {
						// Never clobber an existing global entry — merge into it.
						syncProject.instincts.push(inst); // put the project copy back…
						dedupeIntoGlobal(dupe, syncProject, inst.id);
						await saveStore(storePath(root, "project", cwd), syncProject);
					} else {
						syncGlobal.nextId = Math.max(syncGlobal.nextId, parseInt(id.slice(2), 10) || 0);
						syncGlobal.instincts.push(inst);
						await Promise.all([saveStore(storePath(root, "global"), syncGlobal), saveStore(storePath(root, "project", cwd), syncProject)]);
					}
					await refreshSync();
					return done(
						`Promoted ${id} to global scope — it now applies across all projects.\n` +
							`Consider making it a durable skill: write ~/.pi/agent/skills/<name>/SKILL.md with the rule as its core instruction.`,
					);
				}

				case "forget": {
					const id = (params.id ?? "").trim();
					if (!id) return done("learn forget needs `id` (see learn list).");
					for (const [scope, store] of [["project", syncProject], ["global", syncGlobal]] as const) {
						const idx = store.instincts.findIndex((i) => i.id === id);
						if (idx !== -1) {
							store.instincts.splice(idx, 1);
							await saveStore(storePath(root, scope, cwd), store);
							await refreshSync();
							return done(`Forgot ${id} (${scope}).`);
						}
					}
					return done(`No lesson with id ${id}.`);
				}

				default:
					return done(`Unknown action: ${(params as { action?: string }).action}`);
			}
		},
	});

	function dedupeIntoGlobal(target: Instinct, projectStore: InstinctFile, removedId: string): void {
		target.hits += 1;
		target.confidence = Math.min(CONFIDENCE_MAX, +(target.confidence + CONFIDENCE_BUMP).toFixed(2));
		projectStore.instincts = projectStore.instincts.filter((i) => i.id !== removedId); // …and drop the duplicate
		void saveStore(storePath(root, "global"), syncGlobal);
	}

	// ── Human-facing command ────────────────────────────────────────────────

	pi.registerCommand("learn", {
		description: "Show stored lessons (project + global) and the store path",
		handler: async (_args, ctx) => {
			root = learningRoot();
			cwd = (ctx as unknown as { sessionManager?: { getCwd?(): string } }).sessionManager?.getCwd?.() ?? process.cwd();
			await refreshSync();
			const p = syncProject.instincts;
			const g = syncGlobal.instincts;
			if (p.length === 0 && g.length === 0) {
				ctx.ui.notify(`No lessons stored yet.\nstore: ${root}`, "info");
				return;
			}
			const fmt = (i: Instinct) => `${i.id} [${i.kind}] hits=${i.hits} — ${truncate(i.text, 120)}`;
			ctx.ui.notify(`project (${p.length})\n${p.map(fmt).join("\n") || "(none)"}\nglobal (${g.length})\n${g.map(fmt).join("\n") || "(none)"}`, "info");
		},
	});
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text?: unknown }).text ?? "") : "")).join(" ");
	}
	return "";
}
