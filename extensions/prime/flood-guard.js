// Flood Guard Extension
// Prevents recursive sub-agent flooding by enforcing circuit breakers
// Activated automatically when "loop_detection": true in ~/.prime/agent/config.json

export const FLOOD_GUARD_CONFIG = {
  maxRlmDepth: 3,
  maxConsecutiveIdenticalCalls: 2,
  maxToolCallsPerTurn: 10,
};

/** Pure predicate used by both the extension layer AND the daemon supervisor. */
export function shouldBlockSpawn(currentDepth) {
  return typeof currentDepth === 'number' && currentDepth >= FLOOD_GUARD_CONFIG.maxRlmDepth;
}

const FLOOD_GUARD_EXTENSION_ID = "flood-guard";
const TOOL_CALL_EVENT = "tool_call";
const TURN_END_EVENT = "turn_end";
const AGENT_START_EVENT = "agent_start";

let activeConfig = null;
let recentTools = [];
let currentTurnIndex = 0;
let maxRlmDepth = 3;
let consecutiveLimit = 2;
let toolCallsThisTurn = 0;

function safeInt(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  return fallback;
}

function hashArgs(args) {
  try {
    const str = JSON.stringify(sortKeys(args));
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h = ((h << 5) - h + ch) | 0;
    }
    return h.toString(36);
  } catch {
    return String(args);
  }
}

function sortKeys(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(sortKeys);
  const out = {};
  for (const k of Object.keys(obj).sort()) {
    out[k] = sortKeys(obj[k]);
  }
  return out;
}

/** @internal – kept private to the extension runtime. */
function detectConsecutivePattern(n) {
  if (recentTools.length < n) return false;
  const slice = recentTools.slice(-n);
  const ref = slice[0];
  return slice.every(a => a.toolName === ref.toolName && a.argsHash === ref.argsHash);
}

async function getAgentDepth(ctx) {
  // Try reading RLM_DEPTH env var set by session-manager
  const envDepth = process.env.RLM_DEPTH;
  if (envDepth !== undefined && /^\d+$/.test(envDepth)) {
    return parseInt(envDepth, 10);
  }
  // Fall back to inspecting parentSession header if available
  try {
    const sm = ctx.sessionManager;
    if (sm.getHeader) {
      const header = sm.getHeader();
      if (header?.rlmDepth !== undefined) return header.rlmDepth;
    }
  } catch {}
  return 0;
}

export default async function floodGuard(pi) {
  pi.events.on(TOOL_CALL_EVENT, async (event, ctx) => {
    const toolName = event.toolName;

    // Only enforce guards on delegation-related tools
    const isDelegationTool = ["spawn", "rlm_spawn", "sub_agent"].includes(toolName);
    const isRecursiveSpawn = toolName.startsWith("spawn");

    if (!isDelegationTool && !isRecursiveSpawn) return;

    const depth = await getAgentDepth(ctx);

    // Circuit breaker #1: Depth limit
    if (depth >= maxRlmDepth) {
      console.error(`[FLOOD GUARD] Blocked ${toolName}: nesting depth ${depth} reached maximum allowed (${maxRlmDepth})`);
      return { block: true, reason: `[FLOOD GUARD] Spawn blocked at depth ${depth}. Maximum allowed: ${maxRlmDepth}. Write findings to file instead.` };
    }

    // Track this call for diversity checks
    const argsHash = hashArgs(event.input ?? event.args ?? {});
    recentTools.push({ toolName, argsHash });
    if (recentTools.length > 20) recentTools.shift();

    // Circuit breaker #2: Consecutive identical calls
    if (detectConsecutivePattern(consecutiveLimit)) {
      console.error(`[FLOOD GUARD] Blocked ${toolName}: repeated ${consecutiveLimit} times identically`);
      return { block: true, reason: `[FLOOD GUARD] Repeated action detected. Switch approach or write results to file.` };
    }

    // Circuit breaker #3: Per-turn budget
    toolCallsThisTurn++;
    if (toolCallsThisTurn > 10) {
      console.warn(`[FLOOD GUARD WARNING] Tool call count ${toolCallsThisTurn}/10 in current turn`);
    }
  });

  pi.events.on(TURN_END_EVENT, async (event, ctx) => {
    // Reset per-turn counters between turns
    toolCallsThisTurn = 0;
    currentTurnIndex = event.turnIndex;
  });

  pi.events.on(AGENT_START_EVENT, async () => {
    // Reload config from user settings each agent start
    try {
      const fs = require('fs');
      const cfgPath = '/home/akram/.prime/agent/config.json';
      if (fs.existsSync(cfgPath)) {
        const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        activeConfig = raw.loop_detection ? {
          maxRlmDepth: safeInt(raw.flood_guard_max_depth, 3),
          consecutiveLimit: safeInt(raw.flood_guard_consecutive_limit, 2),
        } : null;

        if (activeConfig) {
          maxRlmDepth = activeConfig.maxRlmDepth;
          consecutiveLimit = activeConfig.consecutiveLimit;
          console.log(`[FLOOD GUARD] Activated: maxDepth=${maxRlmDepth}, consecutiveLimit=${consecutiveLimit}`);
        } else {
          console.log("[FLOOD GUARD] Disabled: loop_detection not enabled in config.");
        }
      }
    } catch (err) {
      console.error(`[FLOOD GUARD] Config load error:`, err.message);
    }
  });
}
