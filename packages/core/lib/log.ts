/**
 * Shared opt-in log sink — live observation ONLY.
 *
 * No-op by default. Enable with PI_STACK_CB_LOG=1 to append every
 * [context-budget] / [budget-manager] / [janitor] / [dedup] / [kernel]
 * message to <tmpdir>/pi-stack.log with ISO timestamps, so a long session's
 * state transitions, layer activations, floor-bound entry, auto-compact
 * firings and kernel lifecycle events can be tailed in real time:
 *
 *   env PI_STACK_CB_LOG=1 pi        # any shell incl. fish
 *   tail -f <tmpdir>/pi-stack.log   # /tmp on POSIX, %TEMP% on Windows
 *
 * The env gate is deliberate: any message that is NOT gated here would be
 * emitted to console.* and therefore surfaced into the model's input
 * (the agent's "input section"), polluting the token stream with debug
 * noise. Keeping the sink opt-in means these diagnostics stay out of
 * context unless the operator explicitly asks to see them.
 *
 * Full removal path unchanged: mv log.ts.bak-nosink log.ts
 */

import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

const SINK_ENABLED = process.env.PI_STACK_CB_LOG === "1";
// os.tmpdir() — /tmp on POSIX, %TEMP% on Windows (where "/tmp" does not exist).
const LOG_FILE = join(os.tmpdir(), "pi-stack.log");

function append(level: string, msg?: unknown): void {
	if (!SINK_ENABLED || msg === undefined) return;
	try {
		fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${level}] ${String(msg)}\n`);
	} catch {
		// Never let observability break the extension.
	}
}

// Callers may pass extra values after the message (console-style); they are
// space-joined into one sink line. Single-arg calls behave exactly as before.
const fmt = (...parts: unknown[]): unknown => {
	const present = parts.filter((v) => v !== undefined);
	return present.length === 0 ? undefined : present.map(String).join(" ");
};

export const log = {
	info: (m?: unknown, ...rest: unknown[]): void => append("info", fmt(m, ...rest)),
	warn: (m?: unknown, ...rest: unknown[]): void => append("warn", fmt(m, ...rest)),
	error: (m?: unknown, ...rest: unknown[]): void => append("err ", fmt(m, ...rest)),
};
