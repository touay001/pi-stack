/**
 * Pi extension: `/cc` command to manage llama-server slot persistence.
 *
 * Motivation: When working across multiple topics, switching back to an
 * interrupted conversation normally requires re-prompting everything (slow
 * prefill). With llama-swap + llama-server's --slot-save-path enabled, we
 * can save KV cache state to RAM and restore it instantly (~ms vs seconds).
 *
 * Semantics: Single-slot model (slot_id=0). User provides labels to name
 * saves. Workflow combines save+clear into one action ("change context"),
 * then later restores when needed.
 *
 * Storage layout:
 *   /dev/shm/kv_cache/<label>.bin     ← actual slot data (managed by llama-server)
 *   ~/.pi/data/cc-manifest.json       ← local index of known labels
 *   ~/.pi/data/cc-sessions.json       ← per-label pi session tags (sidecar, best effort)
 *
 * Commands registered:
 *   /cc <label>              Save current slot + clear (alias: switch); inside a live
 *                            pi process the save is tagged with this session's id,
 *                            project path and pending step titles (progress mirror)
 *   /cc list                 Show all saved contexts with sizes
 *   /cc restore <label>      Restore previously saved slot state
 *   /cc resume <label>       Restore + re-inject the saved task context into a live pi
 *                            session (KV prefill back AND pending steps visible again)
 *   /cc suggest              Rank saved slots by relevance (recency/project/pending/habit)
 *
 * Integration note: this is the mid-session capture point for KV persistence. It must
 * be run while work is in flight — at process exit llama-server has already lost slot
 * state, so nothing can be saved from a shutdown hook.
 *
 * Guard: refuses to run while agent is streaming.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { infraPortWindow, infraUpstreamUrl } from "@pi-context/core/lib/optional-infra.js";
import {
  rankSlots,
  shouldSuggest,
  formatSuggestion,
  formatRankedLine,
  type SlotMeta,
} from "./kv-attention.js";

// --- Configuration defaults ---

// Endpoint facts come from lib/optional-infra.ts (env PI_INFRA_* → llama-infra's
// stack.env → built-in defaults). The old hard-coded `LLAMA_SWAP_PROXY_PORT =
// 8080` was never read by anything and is gone; the KV probe window used to
// start at a guessed 5800, which is wrong twice over on this stack —
// llama-swap's startPort is 5810, and a window that overlaps a standby
// llama-server attaches the KV manifest to the WRONG process.
const SLOT_ID = 0;
const SAVE_DIR = "/dev/shm/kv_cache";
/** Absolute (homedir-expanded) — a literal "~" would resolve against cwd, not $HOME. */
const MANIFEST_FILE = path.join(os.homedir(), ".pi", "data", "cc-manifest.json");
/** Probe timeout ms per candidate port. */
const PROBE_TIMEOUT_MS = 800;
/** Warn if any single cache exceeds this size (~1GB). */
const LARGE_CACHE_THRESHOLD_BYTES = 1e9;

// --- Helpers ---



interface ManifestEntry {
  label: string;
  timestamp: number;
  sizeBytes?: number;
}

type Manifest = Record<string, ManifestEntry>;

async function loadManifest(): Promise<Manifest> {
  const manifestPath = path.resolve(MANIFEST_FILE);
  try {
    const raw = await fs.readFile(manifestPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveManifest(manifest: Manifest): Promise<void> {
  const manifestPath = path.dirname(path.resolve(MANIFEST_FILE));
  await fs.mkdir(manifestPath, { recursive: true });
  await fs.writeFile(
    path.resolve(MANIFEST_FILE),
    JSON.stringify(manifest, null, 2),
  );
}

function sanitizeLabel(label: string): string | null {
  // Reject empty, whitespace-only, or names with problematic chars
  if (!label || !label.trim()) return null;
  if (/[\s\/\\:*?"<>|]/.test(label)) return null;
  return label.trim();
}

/** Get size of a specific cached slot file, returns bytes or -1 on error. */
async function getCachedSizeBytes(label: string): Promise<number> {
  try {
    const stat = await fs.stat(path.join(SAVE_DIR, `${label}.bin`));
    return stat.size;
  } catch {
    return -1;
  }
}

/** Format bytes into human-readable form (KB, MB, GB). */
function formatBytes(bytes: number): string {
  if (bytes <= 0) return "unknown";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// --- pi-stack integration: session tagging + resume injection ---
// Best effort only — every failure degrades to the original standalone behaviour.
// Identity is captured from event contexts (same pattern as session-summariser),
// because command-handler ctx shape does not reliably expose it.

const CC_SESSIONS_FILE = path.join(os.homedir(), ".pi", "data", "cc-sessions.json");

interface SessionTag {
  label: string;
  timestamp: number;
  cwd?: string;
  session_id?: string;
  pending_steps?: string[];
  /** KV attention manager: how many times this slot has been restored. */
  restore_count?: number;
  /** KV attention manager: last restore time (ms epoch). */
  last_restored?: number;
}
type SessionTags = Record<string, SessionTag>;

let liveCwd = "";
let liveSessionId = "";
let liveSessionFile = "";
/** One-shot block queued by `/cc resume` — consumed on the next context emission. */
let ccInjectionBlock: string | null = null;

function captureIdentity(ctx: { cwd?: string; sessionManager?: unknown }): void {
  const sm = ctx.sessionManager as
    | { getCwd?(): string | undefined; getSessionId?(): string | undefined; getSessionFile?(): string | undefined }
    | undefined;
  if (ctx.cwd && typeof ctx.cwd === "string") liveCwd = ctx.cwd;
  else if (typeof sm?.getCwd === "function" && sm.getCwd()) liveCwd = String(sm.getCwd());
  const id = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  if (id) liveSessionId = String(id);
  const f = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  if (f) liveSessionFile = String(f);
}

async function loadSessionTags(): Promise<SessionTags> {
  try { return JSON.parse(await fs.readFile(CC_SESSIONS_FILE, "utf-8")); } catch { return {}; }
}

async function saveSessionTag(tag: SessionTag): Promise<void> {
  await fs.mkdir(path.dirname(CC_SESSIONS_FILE), { recursive: true });
  const tags = await loadSessionTags();
  tags[tag.label] = tag;
  // Hygiene: keep the newest 100 labels.
  const keys = Object.keys(tags).sort((a, b) => (tags[b].timestamp ?? 0) - (tags[a].timestamp ?? 0));
  for (const k of keys.slice(100)) delete tags[k];
  await fs.writeFile(CC_SESSIONS_FILE, JSON.stringify(tags, null, 2), "utf-8");
}

// --- KV attention manager: join manifest + tags, track restores ---

/** Join the manifest and session tags into SlotMeta[] for relevance ranking. */
async function buildSlotMetas(): Promise<{ manifest: Manifest; tags: SessionTags; metas: SlotMeta[] }> {
  const manifest = await loadManifest();
  const tags = await loadSessionTags();
  const metas: SlotMeta[] = Object.keys(manifest).map((label) => {
    const tag = tags[label];
    return {
      label,
      timestamp: manifest[label].timestamp,
      cwd: tag?.cwd,
      pendingSteps: tag?.pending_steps?.length ?? 0,
      restoreCount: tag?.restore_count ?? 0,
      lastRestored: tag?.last_restored,
    };
  });
  return { manifest, tags, metas };
}

/** KV attention manager: record that a slot was just restored (habit signal). */
async function recordRestore(label: string): Promise<void> {
  try {
    const tags = await loadSessionTags();
    const tag = tags[label];
    if (!tag) return; // standalone save with no tag — nothing to track
    tag.restore_count = (tag.restore_count ?? 0) + 1;
    tag.last_restored = Date.now();
    await fs.writeFile(CC_SESSIONS_FILE, JSON.stringify(tags, null, 2), "utf-8");
  } catch { /* best effort */ }
}

/** Pending (non-done) step titles from a progress mirror file; [] when absent/corrupt. */
async function pendingStepTitles(mirrorPath: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(mirrorPath, "utf-8")) as { steps?: unknown };
    if (!Array.isArray(parsed.steps)) return [];
    return (parsed.steps as Array<{ title?: unknown; status?: unknown }>)
      .filter((s) => s && typeof s.title === "string" && s.status !== "done")
      .slice(0, 5)
      .map((s) => String(s.title));
  } catch { return []; }
}

/** Build the re-injected task-context block for `/cc resume`. */
function buildResumeBlock(tag: SessionTag): string {
  const lines = [
    `## /cc — restored context "${tag.label}"`,
    `- Saved: ${new Date(tag.timestamp).toLocaleString()} · project: \`${tag.cwd ?? "(unknown)"}\``,
  ];
  if (tag.session_id) lines.push(`- Original session id: \`${tag.session_id}\``);
  const pending = tag.pending_steps ?? [];
  if (pending.length > 0) {
    lines.push(`- In-flight steps when saved (${pending.length}):`);
    for (const t of pending) lines.push(`  • ${t}`);
  } else {
    lines.push("- No in-flight progress steps were recorded at save time.");
  }
  return lines.join("\n");
}

/**
 * Probe whether slot-persistence endpoints are reachable on any listening
 * llama-server instance behind llama-swap. Returns null when nothing answers,
 * otherwise the discovered URL prefix.
 *
 * Used only internally here; callers that want KV-cache manipulation can use
 * it directly. Most callers just care about "does it work?" -> bool.
 */
async function findLiveBackend(): Promise<string | null> {
  // Resolved per call, not cached at module load: the registry re-reads
  // stack.env on mtime change, so a port change mid-session is picked up
  // without restarting pi.
  const PROBE = infraPortWindow();
  // No infra at all (PI_CONTEXT_NO_INFRA / no llama-swap) -> nothing to probe.
  // Return null quietly: /cc degrades to "no KV persistence available" instead
  // of scanning 16 dead ports and printing a scary warning.
  if (!PROBE) {
    console.warn("[cc] optional-infra disabled — KV slot persistence unavailable.");
    return null;
  }
  for (const p of PROBE.ports) {
    const base = infraUpstreamUrl(p);
    try {
      const r = await fetch(`${base}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (r.ok || (r.status >= 200 && r.status < 500)) {
        return base;
      }
    } catch {
      // closed/unreachable -> next candidate
    }
  }
  console.warn(
    `[cc] No responsive llama-server found on ports ${PROBE.ports.join(",")} (reserved/skipped: ${PROBE.reserved.join(",")}).`,
  );
  return null;
}

/**
 * Dispatch a slot-level mutation against the live backend.
 *
 * Per tools/server/server-context.cpp:
 *   POST /slots/<id>?action=<verb>
 *   Body: { filename: <label>.bin }  ← required for save/restore
 *         {}                         ← acceptable for erase
 *   Verbs: save | restore | erase
 */
async function dispatchSlotAction(
  action: "save" | "erase" | "restore",
  labelForFilename?: string,
): Promise<{ ok: boolean; detail?: string }> {
  const base = await findLiveBackend();
  if (!base) {
    return { ok: false, detail: "No live llama-server detected on any port." };
  }
  const url = `${base}/slots/${SLOT_ID}?action=${encodeURIComponent(action)}`;
  let body: Record<string, unknown>;
  if (action === "erase") {
    body = {};
  } else {
    const fn = `${sanitizeLabel(labelForFilename ?? "unnamed")}.bin`;
    body = { filename: fn };
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text().catch(() => "");
    if (res.ok && !text.includes('"error"')) {
      return { ok: true, detail: text.slice(0, 200) };
    }
    return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}` };
  } catch (e) {
    return { ok: false, detail: `Request failed: ${(e as Error).message}` };
  }
}

// --- Command handlers ---

async function handleSave(ctx: ExtensionCommandContext, args: string[]): Promise<void> {
  const [rawLabel] = args;
  const label = sanitizeLabel(rawLabel ?? "");

  if (!label) {
    ctx.ui.notify(
      'Usage: /cc <label>\n' +
        'Example: /cc research-paper\n' +
        '(No spaces/special chars allowed)',
      "warning",
    );
    return;
  }

  // Step 1: Persist current KV state via llama-server's native endpoint.
  const saved = await dispatchSlotAction("save", label);
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save slot\n${saved.detail}`, "error");
    return;
  }

  // Step 2: Erase live slot so prefill starts fresh next conversation.
  const erased = await dispatchSlotAction("erase");
  if (!erased.ok) {
    ctx.ui.notify(`Saved but failed to clear slot:\n${erased.detail}`, "warning");
    return;
  }

  // Step 3: Confirm file landed on disk before updating manifest.
  const sizeBytes = await getCachedSizeBytes(label);
  let sizeMsg = "";
  if (sizeBytes >= 0) {
    sizeMsg = ` (${formatBytes(sizeBytes)})`;
    if (sizeBytes > LARGE_CACHE_THRESHOLD_BYTES) {
      console.warn(
        `[cc] Cache for "${label}" is ${formatBytes(sizeBytes)} — consider using smaller context windows.`,
      );
    }
  }

  // Step 4: Index the new entry locally.
  const manifest = await loadManifest();
  manifest[label] = { label, timestamp: Date.now(), sizeBytes };
  await saveManifest(manifest);

  let taggedMsg = "";
  try {
    // pi-stack integration: tag this save with the live session's task state so
    // `/cc resume <label>` can re-inject it later. Standalone use → no captured
    // identity, skipped silently.
    if (liveSessionFile) {
      const pendingSteps = await pendingStepTitles(`${liveSessionFile}.progress.json`);
      await saveSessionTag({
        label,
        timestamp: Date.now(),
        cwd: liveCwd || process.cwd(),
        session_id: liveSessionId || undefined,
        pending_steps: pendingSteps,
      });
      taggedMsg = " · tagged for resume";
    }
  } catch { /* tagging is best effort — standalone use unaffected */ }

  ctx.ui.notify(
    `Saved "${label}"${sizeMsg} — slot cleared${taggedMsg}`,
    "info",
  );
}

async function handleList(ctx: ExtensionCommandContext): Promise<void> {
  const { manifest, metas } = await buildSlotMetas();
  const entries = Object.entries(manifest);

  if (entries.length === 0) {
    ctx.ui.notify("No saved contexts yet. Use `/cc <label>` first.");
    return;
  }

  const ranked = rankSlots(metas, liveCwd || process.cwd());
  const totalBytes = entries.reduce((sum, [, e]) => sum + (e.sizeBytes ?? 0), 0);
  const lines = ranked.map((slot, i) => {
    const sizeBytes = manifest[slot.label]?.sizeBytes;
    const sizeStr = sizeBytes != null ? formatBytes(sizeBytes) : "?";
    const pct = String(Math.round(slot.score * 100)).padStart(3);
    const star = i === 0 ? "★" : " ";
    return `  ${star} ${slot.label.padEnd(24)} ${pct}% ${sizeStr.padStart(8)}  ${slot.reasons.join(" · ")}`;
  });

  ctx.ui.notify(
    [
      `Saved contexts (${entries.length}) — ranked by relevance:`,
      ...lines,
      `Total: ${formatBytes(totalBytes)}`,
    ].join("\n"),
    "info",
  );
}

async function handleRestore(ctx: ExtensionCommandContext, args: string[], inject = false): Promise<void> {
  const [rawLabel] = args;
  const label = sanitizeLabel(rawLabel ?? "");

  if (!label) {
    ctx.ui.notify('Usage: /cc restore <label>', "warning");
    return;
  }

  const manifest = await loadManifest();
  if (!(label in manifest)) {
    ctx.ui.notify(
      `Unknown label "${label}". Run \`/cc list\` to see available saves.`,
      "warning",
    );
    return;
  }

  const restored = await dispatchSlotAction("restore", label);
  if (!restored.ok) {
    ctx.ui.notify(
      `Failed to restore "${label}": ${restored.detail}`,
      "error",
    );
    return;
  }

  // KV attention manager: track this restore so future rankings know the slot matters.
  await recordRestore(label);

  // /cc resume: queue the saved task context for one-shot injection next turn.
  if (inject) {
    try {
      const tag = (await loadSessionTags())[label];
      if (tag) ccInjectionBlock = buildResumeBlock(tag);
    } catch { /* no tags — plain restore */ }
  }

  ctx.ui.notify(
    inject && ccInjectionBlock
      ? `Restored "${label}" from KV cache + task context queued for next turn`
      : `Restored "${label}" from KV cache`,
    "info",
  );
}

async function handleSuggest(ctx: ExtensionCommandContext): Promise<void> {
  const { metas } = await buildSlotMetas();
  if (metas.length === 0) {
    ctx.ui.notify("No saved contexts yet. Use `/cc <label>` first.");
    return;
  }
  const ranked = rankSlots(metas, liveCwd || process.cwd());
  const lines = ranked.map((slot, i) => formatRankedLine(slot, i));
  ctx.ui.notify(
    [`Relevance ranking (cwd: ${liveCwd || process.cwd()}):`, ...lines].join("\n"),
    "info",
  );
}

// --- Plugin entry point ---

export function changeContext(pi: ExtensionAPI): void {
  // Capture live session identity from event contexts (same pattern as
  // session-summariser) — used by the save-time tagging below.
  pi.on("session_start", async (_event, ctx) => {
    captureIdentity(ctx);
    ccInjectionBlock = null;
    // KV attention manager: surface a waiting slot from this project, if any.
    // Silent unless the top slot is same-project AND carries in-flight work.
    try {
      const { metas } = await buildSlotMetas();
      const ranked = rankSlots(metas, liveCwd || process.cwd());
      if (shouldSuggest(ranked[0], metas)) {
        ctx.ui.notify(formatSuggestion(ranked[0]), "info");
      }
    } catch { /* never break session start over a suggestion */ }
  });

  // One-shot injection for `/cc resume`: on the next context emission after a restore,
  // insert the saved task-context block (namespaced customType so we don't collide
  // with other extensions).
  pi.on("context", async (event) => {
    if (!ccInjectionBlock) return; // not our turn — leave the stream untouched
    const block = ccInjectionBlock;
    ccInjectionBlock = null; // one-shot: consumed on first emit after /cc resume
    try {
      const cleaned = event.messages.filter((m) => (m as { customType?: string }).customType !== "pi-stack.cc_context");
      cleaned.push({ role: "custom", customType: "pi-stack.cc_context", content: block, display: false, timestamp: Date.now() });
      return { messages: cleaned };
    } catch {
      return; // never break context emission over cc
    }
  });

  pi.registerCommand("cc", {
    description:
      "Change context — save/restore KV slots, ranked by relevance (requires llama-swap)",
    handler: async (_args, ctx) => {
      // Guard against interrupting streaming work
      if (!ctx.isIdle()) {
        ctx.ui.notify(
          "Agent is busy — press Esc then retry /cc",
          "warning",
        );
        return;
      }

      // Known subcommands vs. bare labels.
      // A bare label (/cc math) must NOT match any subcommand name,
      // otherwise users lose the ability to save under names like
      // "list", "restore", etc. We check membership explicitly.
      const KNOWN_SUBCOMMANDS = new Set(["switch", "list", "restore", "resume", "suggest"]);
      const tokens = (_args ?? "").trim().split(/\s+/);
      const head = tokens[0]?.toLowerCase();

      if (!head || !KNOWN_SUBCOMMANDS.has(head)) {
        // Bare label path: pass everything as one label string.
        await handleSave(ctx, [_args.trim()]);
        return;
      }

      switch (head) {
        case "switch":
          await handleSave(ctx, tokens.slice(1));
          break;
        case "list":
          await handleList(ctx);
          break;
        case "restore":
          await handleRestore(ctx, tokens.slice(1));
          break;
        case "resume":
          // Restore KV state AND re-inject the saved task context (progress steps).
          await handleRestore(ctx, tokens.slice(1), true);
          break;
        case "suggest":
          await handleSuggest(ctx);
          break;
      }
    },
  });
}
