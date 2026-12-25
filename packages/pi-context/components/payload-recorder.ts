/**
 * Payload recorder — opt-in wire-level recording of provider requests.
 *
 * Hooks before_provider_request (fires once per provider request, after the
 * payload is built). When enabled, dumps the full payload to
 * $XDG_STATE_HOME/pi-stack/recordings/req-NNN.json for post-hoc analysis
 * via the payload_growth tool (growth-analyze.ts).
 *
 * Design notes:
 * - OFF by default; /payload-record toggles. The flag persists to a file so
 *   a recording session survives restarts instead of silently resetting.
 * - Handler returns undefined — recording is a side effect; it must never
 *   mutate the payload.
 * - Sync write per request: fine at llama-swap request rates for a debug
 *   tool; queue+flush on session_shutdown only if it ever gets noisy.
 * - Prunes to the newest MAX_FILES so a forgotten "on" can't fill the disk.
 * - Lives OUTSIDE the repo (XDG state, same home as the iKernel venv).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_FILES = 200;

export function recordingDir(): string {
	const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(base, "pi-stack", "recordings");
}
const flagFile = () => join(recordingDir(), "record.flag");

export function isRecording(): boolean {
	try {
		return readFileSync(flagFile(), "utf8").trim() === "on";
	} catch {
		return false;
	}
}

export function listRecordings(): string[] {
	const dir = recordingDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => /^req-\d+\.json$/.test(f))
		.sort();
}

function nextNum(): number {
	return listRecordings().reduce((m, f) => Math.max(m, parseInt(f.slice(4, 8), 10) || 0), 0) + 1;
}

function prune(dir: string): void {
	const files = listRecordings();
	for (const f of files.slice(0, Math.max(0, files.length - MAX_FILES))) {
		rmSync(join(dir, f), { force: true });
	}
}

export function payloadRecorder(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (event, ctx) => {
		if (!isRecording()) return; // undefined = payload unchanged
		const dir = recordingDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700); // tighten a dir created before this fix
		const num = String(nextNum()).padStart(4, "0");
		writeFileSync(
			join(dir, `req-${num}.json`),
			JSON.stringify(
				{
					ts: new Date().toISOString(),
					sessionId: ctx.sessionManager.getSessionId(),
					model: ctx.model?.id ?? "?",
					payload: event.payload,
				},
				null,
				1,
		),
		{ mode: 0o600 }, // full provider payloads may contain prompts/secrets
	);
		prune(dir);
	});

	pi.registerCommand("payload-record", {
		description: "Toggle wire-level payload recording (post-hoc token analysis)",
		handler: async (_args, ctx) => {
			const dir = recordingDir();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			chmodSync(dir, 0o700);
			if (isRecording()) {
				rmSync(flagFile(), { force: true });
				ctx.ui.notify(`payload recording OFF (${listRecordings().length} files in ${dir})`, "info");
			} else {
				writeFileSync(flagFile(), "on", { mode: 0o600 });
				ctx.ui.notify(`payload recording ON → ${dir}`, "info");
			}
		},
	});
}
