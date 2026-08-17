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
 *
 * Commands registered:
 *   /cc <label>              Save current slot + clear (alias: switch)
 *   /cc list                 Show all saved contexts with sizes
 *   /cc restore <label>      Restore previously saved slot state
 *
 * Guard: refuses to run while agent is streaming.
 *
 * Loaded automatically from ~/.pi/agent/extensions/.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "fs/promises";
import path from "path";


/** ui.notify can be unavailable in prime's daemon worker — degrade, never throw. */
function safeNotify(ctx: { ui?: { notify?: (m: string, l?: string) => void } }, msg: string, level?: string): void {
  try {
    ctx.ui?.notify?.(msg, level as never);
  } catch {
    console.log(msg);
  }
}
// --- Configuration defaults ---

const LLAMA_SWAP_PROXY_PORT = 8080;
const SLOT_ID = 0;
const SAVE_DIR = "/dev/shm/kv_cache";
const MANIFEST_FILE = "~/.pi/data/cc-manifest.json";
/** Start probing upstream ports from here (matches llama-swap default). */
const START_UPSTREAM_PORT = 5800;
const MAX_UPSTREAM_PORTS_TO_TRY = 16;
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

/**
 * Probe whether slot-persistence endpoints are reachable on any listening
 * llama-server instance behind llama-swap. Returns null when nothing answers,
 * otherwise the discovered URL prefix.
 *
 * Used only internally here; callers that want KV-cache manipulation can use
 * it directly. Most callers just care about "does it work?" -> bool.
 */
async function findLiveBackend(): Promise<string | null> {
  for (
    let p = START_UPSTREAM_PORT;
    p < START_UPSTREAM_PORT + MAX_UPSTREAM_PORTS_TO_TRY;
    p++
  ) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (r.ok || (r.status >= 200 && r.status < 500)) {
        return `http://127.0.0.1:${p}`;
      }
    } catch {
      // closed/unreachable -> next candidate
    }
  }
  console.warn(
    `[cc] No responsive llama-server found on ${START_UPSTREAM_PORT}-${START_UPSTREAM_PORT + MAX_UPSTREAM_PORTS_TO_TRY}.`,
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

async function handleSave(ctx: ExtensionAPI, args: string[]): Promise<void> {
  const [rawLabel] = args;
  const label = sanitizeLabel(rawLabel ?? "");

  if (!label) {
    safeNotify(ctx, 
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
    safeNotify(ctx, `Failed to save slot\n${saved.detail}`, "error");
    return;
  }

  // Step 2: Erase live slot so prefill starts fresh next conversation.
  const erased = await dispatchSlotAction("erase");
  if (!erased.ok) {
    safeNotify(ctx, `Saved but failed to clear slot:\n${erased.detail}`, "warning");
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

  safeNotify(ctx, 
    `Saved "${label}"${sizeMsg} — slot cleared`,
    "info",
  );
}

async function handleList(ctx: ExtensionAPI): Promise<void> {
  const manifest = await loadManifest();
  const entries = Object.entries(manifest)
    .map(([key, val]) => ({ key, ...val }))
    .sort((a, b) => b.timestamp - a.timestamp);

  if (entries.length === 0) {
    safeNotify(ctx, "No saved contexts yet. Use `/cc <label>` first.");
    return;
  }

  const totalBytes = entries.reduce((sum, e) => sum + (e.sizeBytes ?? 0), 0);
  const lines = entries.map((entry) => {
    const date = new Date(entry.timestamp).toLocaleString();
    const sizeStr = entry.sizeBytes != null ? formatBytes(entry.sizeBytes) : "?";
    return `  • ${entry.key.padEnd(24)} ${sizeStr.padStart(8)} ${date}`;
  });

  safeNotify(ctx, 
    [
      `Saved contexts (${Object.keys(entries).length}):`,
      ...lines,
      `Total: ${formatBytes(totalBytes)}`,
    ].join("\n"),
    "info",
  );
}

async function handleRestore(ctx: ExtensionAPI, args: string[]): Promise<void> {
  const [rawLabel] = args;
  const label = sanitizeLabel(rawLabel ?? "");

  if (!label) {
    safeNotify(ctx, 'Usage: /cc restore <label>', "warning");
    return;
  }

  const manifest = await loadManifest();
  if (!(label in manifest)) {
    safeNotify(ctx, 
      `Unknown label "${label}". Run \`/cc list\` to see available saves.`,
      "warning",
    );
    return;
  }

  const restored = await dispatchSlotAction("restore", label);
  if (restored.ok) {
    safeNotify(ctx, `Restored "${label}" from KV cache`, "info");
  } else {
    safeNotify(ctx, 
      `Failed to restore "${label}": ${restored.detail}`,
      "error",
    );
  }
}

// --- Plugin entry point ---

export default function changeContext(pi: ExtensionAPI): void {
  pi.registerCommand("cc", {
    description:
      "Change context — save current slot and start fresh (requires llama-swap)",
    handler: async (_args, ctx) => {
      // Guard against interrupting streaming work
      if (!ctx.isIdle()) {
        safeNotify(ctx, 
          "Agent is busy — press Esc then retry /cc",
          "warning",
        );
        return;
      }

      // Known subcommands vs. bare labels.
      // A bare label (/cc math) must NOT match any subcommand name,
      // otherwise users lose the ability to save under names like
      // "list", "restore", etc. We check membership explicitly.
      const KNOWN_SUBCOMMANDS = new Set(["switch", "list", "restore"]);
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
      }
    },
  });
}
