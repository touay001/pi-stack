/**
 * State gates — evidence-based `tool_call` blocks over durable task state.
 *
 * Phase A (mirror-only): when `gates.enabled`, blocks `progress start` /
 * `progress complete` whose `depends_on` steps are not yet `done` in the
 * disk mirror (`<sessionFile>.progress.json`). The pure decision lives in
 * state-gates-core.ts; this wrapper only loads config, reads the mirror
 * (via progress-buffer's single-owner path helpers), and translates the
 * verdict into `{ block, reason }`.
 *
 * Fail-open by design: no session file (--no-session), missing/corrupt
 * mirror, or any read error → allow. Never throws into the tool-call path.
 * Off by default (`gates.enabled: false`) until verified live.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./context-budget/config.js";
import { readProgressMirror } from "./progress-buffer.js";
import { DEFAULT_GATES, evaluateGate, type GatesConfig } from "./state-gates-core.js";

let cached: GatesConfig | null = null;

/** Lazily load + cache the gates section; any failure falls back to defaults (disabled). */
function gatesConfig(): GatesConfig {
	if (cached) return cached;
	try {
		const g = loadConfig().gates;
		cached = {
			enabled: g?.enabled === true,
			rules: Array.isArray(g?.rules) && g.rules.length > 0 ? g.rules : [...DEFAULT_GATES.rules],
		};
	} catch {
		cached = { ...DEFAULT_GATES, rules: [...DEFAULT_GATES.rules] };
	}
	return cached;
}

export function stateGates(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		try {
			const config = gatesConfig();
			if (!config.enabled) return;
			if (event.toolName !== "progress") return;
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) return; // --no-session: no mirror evidence
			const mirror = await readProgressMirror(sessionFile);
			if (!mirror) return; // missing/corrupt mirror → no evidence → allow
			const verdict = evaluateGate(event.toolName, event.input, mirror, config.rules);
			if (verdict.block) return { block: true, reason: verdict.reason };
		} catch {
			// Gates must never break a tool call on their own failure.
			return;
		}
	});
}
