/**
 * Pi extension: Session Summariser — cross-session, session-level memory.
 *
 * The gap this closes (vs the rest of pi-stack): recall / budget.recall serve
 * THIS session; learning-loop stores rule-level lessons ("always run tsc").
 * Nothing recorded "what state did last Tuesday's session end in". This is the
 * maps layer: one small JSON per closed session under
 *   $XDG_STATE_HOME/pi_stack/session_summaries/<project-hash>/<date>-<session>.json
 * so a new session can prime itself from its predecessor before touching any
 * raw transcript terrain. Full blueprint: docs/Session-Summariser-Extension.md.
 *
 *   write    — `session_shutdown` (quit / reload / resume / fork): deterministic
 *              core from the progress-buffer disk mirror + offload-ledger stats.
 *              No LLM in this path; corrupt/missing inputs never break shutdown.
 *   prime    — on every context emission, inject the previous session's closing
 *              state as an ephemeral custom message (display:false) — same
 *              mechanism as [TASK STATE] / [LEARNED]. Self-summaries are skipped.
 *   recall   — `sessions` tool: list / show / search (deterministic keyword tier;
 *              the semantic tier is opt-in via pi-knowledge over this directory).
 *
 * Pure logic lives in session-summaries-core.ts (dependency-free, unit-tested);
 * this file only wires it to the extension API. House style: type-only pi import;
 * hand-written JSON schema object (no runtime typebox import).
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildSummary, defaultSummariesRoot, ledgerStats, loadMirror, loadSummariesForProject,
	extractTaskState, projectDir, renderBootstrap, renderSummaryLine, safeSessionKey, saveSummary,
	searchSummaries, summaryFileName,
	type SessionSummary,
	buildLlmPrompt, parseLlmResponse, DEFAULT_LLMSUMMARY_ENDPOINT,
	type LlmSummaryResult,
} from "./session-summaries-core.js";
import { infraEndpoint } from "@pi-context/core/lib/optional-infra.js";
import { configFilePath } from "@pi-context/core/lib/config-paths.js";

export function sessionSummariser(pi: ExtensionAPI): void {
	let root = "";
	let cwd = "";
	let sessionId = "";
	let sessionFile = "";
	/** Snapshot taken at session_start — the "previous" state this session primes from. */
	let cachedLatest: SessionSummary | null = null;
	let cachePromise: Promise<void> | null = null;
	/** Session ids already summarised — both hooks may fire, write once per id. */
	const writtenFor = new Set<string>();

	// pi's AgentToolResult requires `details`; this tool has no renderer, so it stays
	// an open bag that callers can annotate with what they did.
	const done = (
		text: string,
		details: Record<string, unknown> = {},
	): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } => ({
		content: [{ type: "text", text }],
		details,
	});

	async function refreshCache(): Promise<void> {
		try {
			if (!root) root = defaultSummariesRoot();
			const all = await loadSummariesForProject(root, cwd);
			cachedLatest = all.length > 0 ? all[all.length - 1] : null; // sorted oldest→newest
		} catch {
			cachedLatest = null; // never break context emission over a bad store
		}
	}

	function ensureCached(): Promise<void> {
		if (!cachePromise) cachePromise = refreshCache(); // one disk read per session, not per LLM call
		return cachePromise;
	}

	/** Ledger filename parity with context-budget's layer-kernel-offload.safeSessionKey. */
	function budgetLedgerKey(id: string): string {
		const sanitized = String(id ?? "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
		if (!sanitized) return "session";
		if (sanitized.length <= 30) return sanitized;
		const hash = crypto.createHash("sha1").update(String(id)).digest("hex").slice(0, 8);
		return `${sanitized.slice(0, 21)}_${hash}`; // ≤ 30 chars
	}

	/** KV contexts (/cc) tagged for this project — one priming line, "" when none. */
	function renderCcAvailability(projectCwd: string): string {
		try {
			const home = process.env.HOME || process.env.USERPROFILE || "";
			if (!home || !projectCwd) return "";
			const tags = JSON.parse(readFileSync(path.join(home, ".pi", "data", "cc-sessions.json"), "utf8")) as Record<string, { timestamp?: number; cwd?: string; pending_steps?: unknown }>;
			const entries = Object.entries(tags)
				.filter(([, t]) => t && typeof t.cwd === "string" && t.cwd === projectCwd)
				.sort((a, b) => (b[1].timestamp ?? 0) - (a[1].timestamp ?? 0))
				.slice(0, 3);
			if (entries.length === 0) return "";
			const list = entries.map(([label, t]) => {
				const n = Array.isArray(t.pending_steps) ? t.pending_steps.length : 0;
				return `${label}${n > 0 ? ` (${n} step${n > 1 ? "s" : ""} in flight)` : ""}`;
			}).join(", ");
			return `• KV contexts saved for this project — restore with /cc resume <label>: ${list}`;
		} catch { return ""; } // missing/corrupt → no line, never break priming
	}

	function captureCtx(ctx: { cwd?: string; sessionManager?: unknown }): void {
		const sm = ctx.sessionManager as { getCwd?(): string | undefined; getSessionId?(): string | undefined; getSessionFile?(): string | undefined } | undefined;
		cwd = (ctx.cwd && typeof ctx.cwd === "string" ? ctx.cwd : sm?.getCwd?.()) || cwd || process.cwd();
		sessionId = String(sm?.getSessionId?.() ?? sessionId);
		sessionFile = sm?.getSessionFile?.() ?? sessionFile;
	}

	// ── Lifecycle: capture identity, write the summary on shutdown ───────────

	pi.on("session_start", (_event, ctx) => {
		root = defaultSummariesRoot();
		captureCtx(ctx);
		cachedLatest = null;
		cachePromise = ensureCached(); // async — don't block startup on disk
	});

	// ── Optional LLM executive summary (Phase 3, config-gated) ───────────────
	// Config: ~/.config/pi_context/config.json → sessionSummaries.{llmSummary,llmEndpoint,llmModel,llmTimeoutMs}

	interface LlmConfig {
		enabled: boolean;
		endpoint: string;
		model?: string;
		timeoutMs: number;
	}

	function loadLlmSummaryConfig(): LlmConfig {
		// Endpoint is a fact owned by lib/optional-infra.ts, not a policy knob:
		// config.json's sessionSummaries.llmEndpoint is the user tier, then
		// PI_INFRA_CHAT_COMPLETIONS_URL, then llama-infra's stack.env, then the
		// default. An empty result means "no local summariser in this install"
		// (standalone pi-context / PI_CONTEXT_NO_INFRA) → the LLM tier is skipped.
		const cfg: LlmConfig = { enabled: false, endpoint: "", timeoutMs: 30_000 };
		let userEndpoint = "";
		try {
			// Was a fifth private re-derivation of "where is A's config.json" (it built
			// the XDG base itself and hard-coded the directory). lib/config-paths.ts owns
			// that name, and a fifth owner is exactly how a §S3 namespace move strands a
			// reader on a file nothing reads anymore.
			const p = configFilePath("config.json");
			if (!p) return cfg;
			const raw = JSON.parse(readFileSync(p, "utf8")) as {
				sessionSummaries?: Record<string, unknown>;
			};
			const s = raw.sessionSummaries;
			if (s && typeof s === "object") {
				cfg.enabled = s.llmSummary === true;
				if (typeof s.llmEndpoint === "string" && s.llmEndpoint) userEndpoint = s.llmEndpoint;
				if (typeof s.llmModel === "string" && s.llmModel) cfg.model = s.llmModel;
				if (typeof s.llmTimeoutMs === "number" && Number.isFinite(s.llmTimeoutMs) && s.llmTimeoutMs > 0)
					cfg.timeoutMs = Math.min(Math.round(s.llmTimeoutMs), 120_000);
			}
		} catch {
			/* no config / malformed → LLM summary stays off */
		}
		cfg.endpoint = infraEndpoint("chatCompletionsUrl", userEndpoint);
		return cfg;
	}

	/** Multi-model swap servers need an explicit model id — pick the one currently loaded. */
	async function detectLoadedModel(endpoint: string): Promise<string | undefined> {
		try {
			const modelsUrl = endpoint.replace(/\/+$/, "").replace(/\/chat\/completions$/, "") + "/models";
			const res = await fetch(modelsUrl, { signal: AbortSignal.timeout(5_000) });
			if (!res.ok) return undefined;
			const json = (await res.json()) as { data?: { id: string; status?: { value?: string } }[] };
			return json.data?.find((m) => m.status?.value === "loaded")?.id ?? json.data?.[0]?.id;
		} catch {
			return undefined;
		}
	}

	/** Single prompt to the local OpenAI-compatible endpoint; ANY failure → null (graceful skip). */
	async function summariseWithLlm(summary: SessionSummary, opts?: { force?: boolean }): Promise<LlmSummaryResult | null> {
		const cfg = loadLlmSummaryConfig();
		if (!opts?.force && !cfg.enabled) return null;
		// No endpoint resolved → nothing to dial. Skip quietly rather than paying
		// a failed fetch + a "no local model loaded" error every session close.
		if (!cfg.endpoint) return null;
		try {
			const model = cfg.model ?? (await detectLoadedModel(cfg.endpoint));
			if (!model) {
				console.error("[session-summariser] LLM summary skipped: no local model loaded");
				return null;
			}
			const body: Record<string, unknown> = {
				model,
				messages: [{ role: "user", content: buildLlmPrompt(summary) }],
				temperature: 0.2,
				max_tokens: 400,
			};
			const res = await fetch(cfg.endpoint, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(cfg.timeoutMs),
			});
			if (!res.ok) {
				console.error(`[session-summariser] LLM summary skipped (HTTP ${res.status})`);
				return null;
			}
			const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
			const content = json.choices?.[0]?.message?.content ?? "";
			const result = parseLlmResponse(content);
			if (!result) console.error("[session-summariser] LLM summary skipped: response was not usable (deterministic core written)");
			return result;
		} catch (err) {
			console.error(`[session-summariser] LLM summary skipped: ${String(err)}`);
			return null;
		}
	}

	async function writeShutdownSummary(): Promise<void> {
		if (!root) root = defaultSummariesRoot();
		const id = sessionId || safeSessionKey(String(Date.now())); // never write junk-keyed files
		if (writtenFor.has(id)) return;
		const file = sessionFile;
		const mirror = file ? await loadMirror(file) : null; // missing/corrupt → empty core, still worth writing
		const ledgerPath = path.join(path.dirname(root), "offload", `${budgetLedgerKey(id)}.jsonl`);
		const summary = await buildSummary({
			sessionId: id,
			cwd,
			sessionFile: file || "(unknown)",
			mirrorSteps: mirror?.steps ?? [],
			ledgerPath, // best effort — undefined when no offload happened this session
		});
		const llm = await summariseWithLlm(summary); // null when disabled or on any failure
		if (llm) {
			if (llm.executive_summary) summary.executive_summary = llm.executive_summary;
			if (llm.key_decisions?.length) summary.key_decisions = llm.key_decisions;
		}
		await saveSummary(root, cwd, summary);
		writtenFor.add(id);
	}

	// Primary writer. Fires on quit / reload / resume / fork and is AWAITED before
	// teardown in TUI mode.
	pi.on("session_shutdown", async (_event, ctx) => {
		try {
			captureCtx(ctx);
			await writeShutdownSummary();
		} catch {
			// a summariser must never break shutdown — the session's real work is already done
		}
	});

	// Belt-and-braces (kernel/index.ts pattern): non-interactive `pi -p` runs can exit
	// without firing session_shutdown, so mirror the write on process exit with sync IO.
	// The summary is <10 KB — a synchronous tmp+rename at teardown is safe. If the async
	// path already wrote this id, writtenFor makes this a no-op.
	process.on("exit", () => {
		try {
			if (!root) root = defaultSummariesRoot();
			const id = sessionId || "";
			if (!id || writtenFor.has(id)) return;
			writtenFor.add(id);

			let mirrorSteps: Array<{ id: number; title: string; notes?: string; status: "pending" | "in_progress" | "done"; artifacts?: string[] }> = [];
			if (sessionFile) {
				try {
					const parsedMirror = JSON.parse(readFileSync(`${sessionFile}.progress.json`, "utf8")) as { steps?: unknown };
					if (Array.isArray(parsedMirror.steps)) {
						mirrorSteps = (parsedMirror.steps as typeof mirrorSteps).filter(
						(s) => s && typeof s.id === "number" && typeof s.title === "string",
					);
				}
				} catch {
					/* no mirror — empty core */
				}
			}

			let offloadStats: { ledger_entries: number; bytes: number } | undefined;
			try {
				const ledgerPath = path.join(path.dirname(root), "offload", `${budgetLedgerKey(id)}.jsonl`);
				const st = statSync(ledgerPath); // throws when absent → skipped
				offloadStats = {
					ledger_entries: readFileSync(ledgerPath, "utf8").split("\n").filter((l) => l.trim().length > 0).length,
					bytes: st.size,
				};
			} catch {
				/* no offload this session */
			}

			const projectCwd = cwd || process.cwd();
			const summary: SessionSummary = {
				version: 1,
				session_id: id,
				project_path: projectCwd,
				ended_at: new Date().toISOString(),
				task_state: extractTaskState(mirrorSteps), // pure — safe at exit time
				offload_stats: offloadStats,
				session_file: sessionFile || "(unknown)",
			};

			const dir = projectDir(root, projectCwd);
			mkdirSync(dir, { recursive: true });
			const target = path.join(dir, summaryFileName(summary.ended_at, id));
			writeFileSync(`${target}.tmp`, JSON.stringify(summary, null, 2), "utf8");
			renameSync(`${target}.tmp`, target); // atomic on POSIX
		} catch {
			/* exit-time writes are best effort — never let the summariser take pi down with it */
		}
	});

	// ── Prime: inject the previous session's closing state ───────────────────

	pi.on("context", async (event) => {
		try {
			await ensureCached();
		} catch {
			return; // never break context emission over the summariser
		}
		const s = cachedLatest;
		if (!s || s.session_id === sessionId) return; // nothing to prime, or it's our own summary

		let block: string | null = null;
		try {
			block = renderBootstrap(s);
		} catch {
			return;
		}
		if (!block) return;

		// Append available /cc KV contexts for this project ("" when none).
		try {
			const ccLine = renderCcAvailability(cwd);
			if (ccLine) block += `\n${ccLine}`;
		} catch { /* never break priming over cc tags */ }

		// Defensive strip + ephemeral custom message (namespaced so a foreign
		// extension using bare "session_summariser" is not stomped). display:false
		// keeps it out of the TUI transcript; emitContext clones, so this never accumulates.
		const cleaned = event.messages.filter((m) => (m as { customType?: string }).customType !== "pi-stack.session_summariser");
		cleaned.push({
			role: "custom",
			customType: "pi-stack.session_summariser",
			content: block,
			display: false,
			timestamp: Date.now(),
		});
		return { messages: cleaned };
	});

	// ── The `sessions` tool: list / show / search past sessions ──────────────

	pi.registerTool({
		name: "sessions",
		label: "Sessions",
		description:
			"Cross-session memory of PAST sessions in this project. list recent session summaries, show one in full " +
			"(ref = 'latest', a YYYY-MM-DD date prefix, or an id substring), or keyword-search them (all=true to span projects). " +
			"The previous session's closing state is auto-injected as [PREV SESSION]; use this tool for anything older.",
		promptSnippet:
			"When the user references past work in this project ('what did we do last time', 'where did that refactor end'), " +
			"call sessions list/search BEFORE re-reading transcripts. Full fidelity lives at each summary's session_file path.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["list", "show", "search"], description: "Operation to perform" },
				ref: { type: "string", description: "For show: 'latest' (default), a YYYY-MM-DD prefix, or an id substring." },
				query: { type: "string", description: "For search: query terms." },
				all: { type: "boolean", description: "For search: span all projects instead of just this one (optional)." },
			},
			required: ["action"],
		} as const,

		execute: async (_toolCallId, params) => {
			if (!root) root = defaultSummariesRoot();
			try {
				switch (params.action) {
					case "list": {
						const all = await loadSummariesForProject(root, cwd);
						if (all.length === 0) return done("No prior sessions recorded for this project yet.");
						return done(
							`${all.length} session summary${all.length === 1 ? "" : "ies"} — newest last:\n` +
								all.slice(-10).map((s) => renderSummaryLine(s)).join("\n"),
						);
					}

					case "show": {
						const all = await loadSummariesForProject(root, cwd);
						if (all.length === 0) return done("No prior sessions recorded for this project yet.");
						const ref = (params.ref ?? "latest").trim().toLowerCase();
						let pick: SessionSummary | undefined;
						if (ref === "latest") pick = all[all.length - 1];
						else {
							// newest match wins: date-prefix on ended_at, else id substring
							pick = [...all].reverse()
								.find((s) => s.ended_at.startsWith(ref) || safeSessionKey(s.session_id).includes(ref));
						}
						if (!pick) return done(`No summary matches "${params.ref}".`);
						const t = pick.task_state;
						return done(
							[
								renderSummaryLine(pick),
								pick.executive_summary ? `summary: ${pick.executive_summary}` : "",
								...(pick.key_decisions ?? []).map((d) => `decision: ${d}`),
								t.done.length > 0 ? `done: ${t.done.map((d) => d.title).join("; ")}` : "done: (none)",
								t.open.length > 0
									? t.open.map((o) => `open #${o.id} [${o.status}]: ${o.title}${o.notes ? ` — ${o.notes}` : ""}`).join("\n")
									: "open: (none)",
								t.artifacts.length > 0 ? `artifacts: ${t.artifacts.join(", ")}` : "",
								pick.offload_stats ? `offloaded: ${pick.offload_stats.ledger_entries} entries / ${Math.round(pick.offload_stats.bytes / 1024)} KB` : "",
								`session_file: ${pick.session_file}`,
							]
								.filter(Boolean)
								.join("\n"),
						);
					}

					case "search": {
						const q = (params.query ?? "").trim();
						if (!q) return done("sessions search needs `query` — the terms to look for.");
						const hits = await searchSummaries(root, q, params.all ? undefined : cwd);
						if (hits.length === 0) {
							return done(`No summaries match "${q}"${params.all ? "" : " in this project"} (try all=true).`);
						}
						return done(
							hits.slice(0, 8).map((h) => `${String(h.score)} · ${renderSummaryLine(h.summary)}`).join("\n"),
						);
					}

					default:
						return done(`Unknown action "${params.action}" — use list / show / search.`);
				}
			} catch (err) {
				return done(`sessions failed: ${String(err)}`); // tool errors surface as text, not crashes
			}
		},
	});

	// ── /summarise-session — on-demand mid-session snapshot ──────────────────

	pi.registerCommand("summarise-session", {
		description: "Write this session's summary now; --llm forces an LLM executive summary once",
		handler: async (args, ctx) => {
			try {
				if (!root) root = defaultSummariesRoot();
				captureCtx(ctx);
				const id = sessionId || safeSessionKey(String(Date.now()));
				const file = sessionFile;
				const mirror = file ? await loadMirror(file) : null;
				const ledgerPath = path.join(path.dirname(root), "offload", `${budgetLedgerKey(id)}.jsonl`);
				const summary = await buildSummary({
					sessionId: id,
					cwd,
					sessionFile: file || "(unknown)",
					mirrorSteps: mirror?.steps ?? [],
					ledgerPath,
				});
				const forceLlm = String(args ?? "").includes("--llm");
				const llm = await summariseWithLlm(summary, { force: forceLlm }); // null when disabled/failed
				if (llm) {
					if (llm.executive_summary) summary.executive_summary = llm.executive_summary;
					if (llm.key_decisions?.length) summary.key_decisions = llm.key_decisions;
				}
				const p = await saveSummary(root, cwd, summary);
				ctx.ui.notify(`Session summarised${llm ? " (+ LLM)" : forceLlm ? " (LLM skipped/failed — deterministic core written)" : ""} → ${p}`, llm || !forceLlm ? "info" : "warning");
			} catch (err) {
				ctx.ui.notify(`summarise-session failed: ${String(err)}`, "error");
			}
		},
	});
}
