/**
 * Optional-infra registry — the ONE place pi-context names a backend endpoint.
 *
 * Why this exists: pi-context (the context-management extension layer) used to
 * hard-code llama-swap / llama-embed / llama-rerank URLs and ports in seven
 * different files. That made three things impossible at once:
 *
 *   1. Installing pi-context without the serving stack (llama-infra), the RAG
 *      overlay (pi-rag) or the Plasma tray (llamaswap-tray) — the code assumed
 *      those processes existed at fixed ports.
 *   2. Re-pointing the stack (port change, remote host, second GPU) without a
 *      code edit + reload.
 *   3. Knowing which capabilities are merely *optional*. Dedup embeddings,
 *      relevance vectors, thinking summarisation and LLM session summaries all
 *      degrade to nothing when their endpoint is absent — but nothing in the
 *      code said "absent" is a supported state.
 *
 * Contract (docs/SPLIT-PLAN.md §3): llama-infra owns the endpoint/port/unit
 * facts and publishes them as `stack.env`. Every other project reads them.
 * pi-context NEVER imports another project's code — the interface is env vars.
 *
 * Resolution order (first hit wins), per key:
 *   1. explicit user config value          (config.json → dedup.url, …)   ← user intent
 *   2. process env                         (PI_INFRA_EMBED_URL, …)         ← operator / launcher
 *   3. stack.env file                      (llama-infra's published facts) ← infra install
 *   4. built-in default (this file)                                        ← standalone install
 *
 * Step 4 is what makes "install pi-context with no infra at all" work: the
 * defaults are real loopback addresses, and every consumer treats an
 * unreachable endpoint as "capability off" (fail-safe no-op + backoff), which
 * the code already does for dedup/relevance/thinking-interceptor.
 *
 * Opt-out: `PI_CONTEXT_NO_INFRA=1` (or `PI_INFRA=off`) makes every endpoint
 * resolve to `""` (capability disabled) regardless of stack.env or defaults.
 * Use it to prove pi-context is genuinely standalone, to run pi against a
 * hosted provider with zero local processes, or to debug without sidecars.
 * An *explicit* user config value still wins over the opt-out — if you typed a
 * URL into config.json you mean it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ─── Keys ───────────────────────────────────────────────────────────────────

/** String-valued endpoint keys. Numeric/port keys are in PORT_KEYS below. */
export type InfraKey =
	| "chatUrl" // OpenAI-compatible base (llama-swap control plane + proxy)
	| "chatHealthUrl" // health probe for the swap proxy
	| "chatCompletionsUrl" // chat/completions endpoint (session summaries)
	| "embedUrl" // embeddings sidecar (dedup + relevance vectors) — pi-rag's serving dep
	| "rerankUrl" // rerank sidecar (RAG ranking + extractive summarisation)
	| "summaryUrl" // abstractive summariser (optional tier; may legitimately not exist)
	| "tokenizeUrl"; // exact token counting (optional; "" = off → heuristic estimate)

/** Numeric keys: the llama-swap port layout change-context probes. */
export type InfraPortKey = "proxyPort" | "startPort" | "standbyPort" | "probePortCount";

const ENV_NAMES: Record<InfraKey, string> = {
	chatUrl: "PI_INFRA_CHAT_URL",
	chatHealthUrl: "PI_INFRA_CHAT_HEALTH_URL",
	chatCompletionsUrl: "PI_INFRA_CHAT_COMPLETIONS_URL",
	embedUrl: "PI_INFRA_EMBED_URL",
	rerankUrl: "PI_INFRA_RERANK_URL",
	summaryUrl: "PI_INFRA_SUMMARY_URL",
	tokenizeUrl: "PI_INFRA_TOKENIZE_URL",
};

const PORT_ENV_NAMES: Record<InfraPortKey, string> = {
	proxyPort: "PI_INFRA_PROXY_PORT",
	startPort: "PI_INFRA_START_PORT",
	standbyPort: "PI_INFRA_STANDBY_PORT",
	probePortCount: "PI_INFRA_PROBE_PORT_COUNT",
};

/**
 * Built-in defaults = this stack's historical hard-coded values, so behaviour
 * is byte-for-byte unchanged for an existing install. They are loopback
 * addresses; nothing here reaches the network unless a server is listening.
 *
 * `summaryUrl` points at a decommissioned unit on purpose — see
 * context-budget/config.ts (thinkingInterceptor shipped with
 * engine:"extractive", the dedicated 3B summarizer was removed because its
 * boot-time CUDA context blocked suspend). The key exists so the tier can be
 * re-enabled by config/env without a code change; the default is never used
 * unless someone opts the abstractive engine back in.
 */
export const INFRA_DEFAULTS: Record<InfraKey, string> = {
	chatUrl: "http://127.0.0.1:8080/v1",
	chatHealthUrl: "http://127.0.0.1:8080/health",
	chatCompletionsUrl: "http://127.0.0.1:8080/v1/chat/completions",
	embedUrl: "http://127.0.0.1:8082/v1/embeddings",
	rerankUrl: "http://127.0.0.1:8083/rerank",
	summaryUrl: "http://127.0.0.1:8084/v1/chat/completions",
	// Deliberately OFF by default (server-agnostic seam): llama.cpp mainline
	// serves POST /tokenize on the chat backend, but the swap proxy does not
	// forward it and Strata's wrapper does not implement it — so no URL is
	// assumed. An install whose backend does expose it (direct llama-server,
	// vLLM /tokenize) sets PI_INFRA_TOKENIZE_URL and context-budget swaps its
	// chars/4 pre-request estimate for exact counts; empty = heuristic.
	tokenizeUrl: "",
};

/** startPort 5810 / standby 5804 match llama-infra's config.yaml + llama-cpp.service. */
export const INFRA_PORT_DEFAULTS: Record<InfraPortKey, number> = {
	proxyPort: 8080,
	startPort: 5810,
	standbyPort: 5804,
	probePortCount: 16,
};

/**
 * Opt-out switches. NOTE the opposite polarity — they are not interchangeable:
 *   PI_CONTEXT_NO_INFRA=1|true|yes|on   → opted out (a negated flag)
 *   PI_CONTEXT_NO_INFRA=0|false|off     → opted IN (explicit, beats PI_INFRA)
 *   PI_INFRA=off|none                   → opted out (a mode name)
 *   PI_INFRA=local|full                 → opted in
 */
export const NO_INFRA_ENV = "PI_CONTEXT_NO_INFRA";
export const INFRA_MODE_ENV = "PI_INFRA";

// ─── stack.env reader (mtime-cached, injectable for tests) ──────────────────

export interface StackEnvIo {
	existsSync: (p: string) => boolean;
	statSync: (p: string) => { mtimeMs: number };
	readFileSync: (p: string, enc: "utf8") => string;
}

const nodeIo: StackEnvIo = fs as unknown as StackEnvIo;

/** Candidate stack.env locations, in priority order. */
export function stackEnvCandidates(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
	const out: string[] = [];
	const direct = (env.PI_INFRA_STACK_ENV ?? "").trim();
	if (direct) out.push(direct);
	const xdg = (env.XDG_CONFIG_HOME ?? "").trim();
	const base = xdg || path.join(home, ".config");
	out.push(path.join(base, "llama_infra", "stack.env"));
	out.push(path.join(base, "pi_stack", "stack.env")); // pre-split path, still honoured
	return out;
}

/**
 * Parse `KEY=value` lines: '#' comments, blank lines, `export ` prefix, optional
 * quotes. `${VAR}` / `$VAR` references are expanded file-locally (a two-pass
 * walk, so declaration order does not matter; an unknown name expands to ""),
 * which lets stack.env state a port once and derive every URL from it.
 */
export function parseStackEnv(text: string): Record<string, string> {
	const raw: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (!m) continue;
		let value = m[2].trim();
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
			(value.startsWith("'") && value.endsWith("'") && value.length > 1)
		) {
			value = value.slice(1, -1);
		} else {
			const hash = value.indexOf(" #"); // trailing comment on an unquoted value
			if (hash >= 0) value = value.slice(0, hash).trim();
		}
		raw[m[1]] = value;
	}
	return expand(raw);
}

/** `${VAR}` / `$VAR` expansion against the map itself (self-referential). */
function expand(vars: Record<string, string>): Record<string, string> {
	const re = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(vars)) {
		out[k] = v.replace(re, (_all, name: string) => vars[name] ?? "");
	}
	return out;
}

type CacheEntry = { key: string; vars: Record<string, string> };
let stackEnvCache: CacheEntry | null = null;

/**
 * Read + merge the stack.env candidates. mtime-cached (stat per call, read only
 * when the winning path or its mtime changed) so a port change mid-session is
 * picked up without a restart, while costing ~one stat() per resolve.
 */
export function readStackEnv(
	env: NodeJS.ProcessEnv = process.env,
	io: StackEnvIo = nodeIo,
	home = os.homedir(),
): Record<string, string> {
	let key = "";
	for (const p of stackEnvCandidates(env, home)) {
		try {
			if (io.existsSync(p)) key += `${p}@${io.statSync(p).mtimeMs};`;
		} catch {
			/* unreadable candidate — skip, never throw */
		}
	}
	if (key === "") {
		stackEnvCache = null;
		return {};
	}
	if (stackEnvCache && stackEnvCache.key === key) return stackEnvCache.vars;
	const vars: Record<string, string> = {};
	for (const p of stackEnvCandidates(env, home)) {
		try {
			if (!io.existsSync(p)) continue;
			// Precedence is DESCENDING in candidate order: the explicit
			// PI_INFRA_STACK_ENV pointer beats the canonical
			// ~/.config/llama_infra/stack.env, which beats the pre-split
			// ~/.config/pi_stack/stack.env. A lower-precedence file may only ADD keys
			// the higher ones never declared — it must never override them.
			// Object.assign() here did the opposite, so a stale legacy file left over
			// from before the split silently defeated the canonical contract file that
			// llama-infra owns — i.e. the compat fallback became the winner.
			for (const [k, v] of Object.entries(parseStackEnv(io.readFileSync(p, "utf8")))) {
				if (!(k in vars)) vars[k] = v;
			}
		} catch {
			/* malformed/unreadable file — ignore; pi-context must still boot */
		}
	}
	stackEnvCache = { key, vars };
	return vars;
}

/** Drop the mtime cache (tests / explicit reload). */
export function clearStackEnvCache(): void {
	stackEnvCache = null;
}

// ─── Resolution ─────────────────────────────────────────────────────────────

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);
const norm = (v: string | undefined) => (v ?? "").trim().toLowerCase();

/**
 * True when the whole optional-infra layer is opted out of. The negated flag
 * wins outright when given explicitly (`PI_CONTEXT_NO_INFRA=off` forces opt-IN
 * even if PI_INFRA=off), otherwise the mode name decides.
 */
export function infraOptedOut(env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = norm(env[NO_INFRA_ENV]);
	if (TRUTHY.has(flag)) return true;
	if (FALSY.has(flag)) return false;
	const mode = norm(env[INFRA_MODE_ENV]);
	return mode === "off" || mode === "none";
}

/**
 * Resolve one endpoint key. `userValue` is the config.json override (highest
 * precedence, and survives the opt-out). Returns `""` when the capability is
 * disabled — callers MUST treat `""` as "off", not as a URL.
 */
export function infraEndpoint(
	key: InfraKey,
	userValue?: string,
	env: NodeJS.ProcessEnv = process.env,
	stackEnv: Record<string, string> = readStackEnv(env),
): string {
	const user = (userValue ?? "").trim();
	if (user) return user;
	if (infraOptedOut(env)) return "";
	const fromEnv = (env[ENV_NAMES[key]] ?? "").trim();
	if (fromEnv) return fromEnv;
	// Presence, not truthiness, decides the stack.env layer. llama-infra owns that
	// file, and it DECOMMISSIONS a tier by declaring the key empty — e.g.
	// `PI_INFRA_SUMMARY_URL=` means "the abstractive summarizer is off, port 8084
	// is nobody's". A truthiness test treated that declaration as "unset" and fell
	// through to INFRA_DEFAULTS, so the interceptor dialled a dead :8084 and burned
	// a timeout on every thinking block instead of going straight to extractive.
	// An empty contract value is an explicit OFF; only an ABSENT key is "no opinion".
	const name = ENV_NAMES[key];
	if (name in stackEnv) {
		const declared = (stackEnv[name] ?? "").trim();
		return declared === "" ? "" : declared;
	}
	return INFRA_DEFAULTS[key];
}

/** Resolve one port key. `null` = no infra to probe (opt-out / blank override). */
export function infraPort(key: InfraPortKey, env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): number | null {
	if (infraOptedOut(env)) return null;
	const raw = (env[PORT_ENV_NAMES[key]] ?? stackEnv[PORT_ENV_NAMES[key]] ?? "").trim();
	const parsed = raw === "" ? INFRA_PORT_DEFAULTS[key] : Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
		console.warn(`optional-infra: ignoring ${PORT_ENV_NAMES[key]}=${raw} (not a port) — using ${INFRA_PORT_DEFAULTS[key]}`);
		return INFRA_PORT_DEFAULTS[key];
	}
	return parsed;
}

/**
 * Every endpoint at once, with `""` for disabled ones. Handy for status lines,
 * /infra output and tests.
 */
export function infraEndpoints(env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): Record<InfraKey, string> {
	const out = {} as Record<InfraKey, string>;
	for (const key of Object.keys(INFRA_DEFAULTS) as InfraKey[]) out[key] = infraEndpoint(key, undefined, env, stackEnv);
	return out;
}

/**
 * Ports a probe sweep must SKIP — they belong to other services (S1 fix).
 * `startPort` is deliberately NOT here: it is the window anchor, and excluding
 * it would make slot 0 unprobeable (the sweep would silently start at +1).
 */
export function infraReservedPorts(env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): number[] {
	const ports: number[] = [];
	for (const key of ["proxyPort", "standbyPort"] as InfraPortKey[]) {
		const p = infraPort(key, env, stackEnv);
		if (p !== null) ports.push(p);
	}
	for (const url of Object.values(infraEndpoints(env, stackEnv))) {
		if (!url) continue;
		try {
			const parsed = Number(new URL(url).port);
			if (Number.isInteger(parsed) && parsed > 0) ports.push(parsed);
		} catch {
			/* not a URL — ignore */
		}
	}
	// Extra ports the operator declares as theirs (e.g. vllm 5812, extra slots).
	const extra = (env.PI_INFRA_RESERVED_PORTS ?? stackEnv.PI_INFRA_RESERVED_PORTS ?? "").trim();
	for (const part of extra.split(/[,\s]+/)) {
		const n = Number(part);
		if (Number.isInteger(n) && n > 0) ports.push(n);
	}
	return [...new Set(ports)];
}

/**
 * Host the local serving stack listens on (`PI_INFRA_HOST`). Derived from the
 * chat URL when not given, so a remote-host stack.env re-points everything
 * without naming a second host literal. Loopback by default.
 */
export function infraHost(env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): string {
	const raw = (env.PI_INFRA_HOST ?? stackEnv.PI_INFRA_HOST ?? "").trim();
	if (raw) return raw;
	const chat = infraEndpoint("chatUrl", undefined, env, stackEnv);
	if (chat) {
		try {
			const h = new URL(chat).hostname;
			if (h) return h;
		} catch {
			/* malformed chat URL — fall through to loopback */
		}
	}
	return "127.0.0.1";
}

/** Dial an upstream (behind-llama-swap) llama-server instance by port. */
export function infraUpstreamUrl(port: number, env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): string {
	return `http://${infraHost(env, stackEnv)}:${port}`;
}

/**
 * Port window for the change-context KV-cache probe.
 *
 * Old behaviour: start at 5800 and scan 16 ports. That is wrong twice over —
 * llama-swap's startPort is 5810 here, so the window pointed at ports that hold
 * nothing, and (had it overlapped) it could have attached the KV manifest to the
 * :5804 standby llama-server instead of the swapped-in model. Both fixed: window
 * starts at the contract's startPort and skips reserved ports.
 */
export function infraPortWindow(env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): { startPort: number; ports: number[]; reserved: number[] } | null {
	const start = infraPort("startPort", env, stackEnv);
	if (start === null) return null;
	const count = infraPort("probePortCount", env, stackEnv) ?? INFRA_PORT_DEFAULTS.probePortCount;
	const reserved = infraReservedPorts(env, stackEnv);
	const ports: number[] = [];
	for (let p = start; p < start + count && p <= 65535; p++) {
		if (!reserved.includes(p)) ports.push(p);
	}
	return { startPort: start, ports, reserved };
}

/**
 * One-line snapshot for footers/status output ("embed :8082 · rerank :8083 · off").
 * `stackEnv` is injectable for the same reason as infraEndpoint's: without it a
 * test on a machine that HAS a stack.env could never exercise the defaults path.
 */
export function infraSummary(env: NodeJS.ProcessEnv = process.env, stackEnv: Record<string, string> = readStackEnv(env)): string {
	if (infraOptedOut(env)) return "infra: opted out (PI_CONTEXT_NO_INFRA)";
	const eps = infraEndpoints(env, stackEnv);
	const host = (u: string) => {
		if (!u) return "off";
		try {
			const x = new URL(u);
			return `${x.host}${x.pathname === "/" ? "" : x.pathname}`;
		} catch {
			return u;
		}
	};
	const file = stackEnvCandidates(env)[0] && Object.keys(stackEnv).length ? `stack.env:${Object.keys(stackEnv).length}k` : "defaults";
	return `chat ${host(eps.chatUrl)} · embed ${host(eps.embedUrl)} · rerank ${host(eps.rerankUrl)} · summary ${host(eps.summaryUrl)} (${file})`;
}
