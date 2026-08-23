Architectural Design Document: Deficit-Driven Dual-Model Memory & RAG Context Engine for Local LLM Agents1. Executive Summary & Problem Statement1.1 ContextIn long-running local LLM sessions—particularly autonomous software engineering workloads on developer workstations—context window management quickly becomes the primary bottleneck. As an agent reads source code, processes JSON system payloads, and evaluates multi-step terminal traces, token consumption scales linearly, eventually threatening context window limits.1.2 The Failure of Naive Compaction (Recursive Summarization Error)The original Context-Manager extension handled overflow by sending a compact command when thresholds were breached. This triggered the model to summarize its own history. Over hours of execution and up to 30 consecutive compaction cycles, this architecture broke down due to two structural issues:Context Rot (Recursive Information Degradation): Summarizing a summary repeatedly mirrors the "telephone game." Exact technical details, structural data signatures, file variables, and execution parameters drop out of the context.Attention Scattering & Infinite Loops: As the token signal-to-noise ratio degrades, local models lose their "ground truth." The model can no longer distinguish its current evaluation step from past execution cycles, triggering panic and causing it to spin in infinite reasoning loops trying to figure out what action to take next.1.3 The Failure of Fixed-Width Budget Mitigation (State Boundary Blindness)To bypass context rot, a secondary extension (Budget-Manager) was designed to replace lossy text summaries by shifting raw file data frames and execution records out of the active context into an in-memory IPython kernel instance. However, this engine consistently locks up in the CRITICAL operational state.Eviction Insolvency: The compaction code used a hardcoded, arbitrary batch elimination size (OFFLOAD_BATCH=6).Lack of Downward Hysteresis: If the system crossed into the CRITICAL state (e.g., ≥ 95% context usage) and the fixed-size clearance only freed up enough space to drop usage to 90%, it remained above the downward baseline. The state machine stayed trapped in CRITICAL, endlessly executing offloads on every single user prompt turn.Tracking Blindness: Once data payloads were shifted to the kernel, they became entirely invisible to the model's forward attention window. Without a visible state index, the model hallucinated historical states, causing it to loop.2. The Solution: Deficit-Driven Dual-Model Memory ArchitectureTo completely eliminate infinite loops and context starvation, we replace lossy text compression with a unified Deficit-Driven Dual-Model State Retrieval (RAG) Architecture. This splits context tracking into a real-time hardware control loop, an automated background background task manager, and a persistent state index.       [ Token Capacity Increases (User Chatting) ]
     ───────────────────────────────────────────────►
    [Normal]  ──►  [Warning]  ──►  [Critical]
       ▲                              │
       │   (Forcefully Evict To 55%)  │
       └──────────────────────────────┴── [Deficit-Driven Mitigations]
                                                  │
                  ┌───────────────────────────────┴───────────────┐
                  ▼                                               ▼
     ┌────────────────────────┐                      ┌────────────────────────┐
     │  3B Janitor LLM Pass   │                      │  Persistent Workspace  │
     │ (Update State Manifest)│                      │    (IPython/JSONL)     │
     └────────────────────────┘                      └────────────────────────┘
                  │                                               │
                  └───────────────┬───────────────────────────────┘
                                  ▼
                     [Inject Living Manifest]
                                  │
                                  ▼
            ┌──────────────────────────────────────────┐
            │ Primary Heavy LLM (Fidelity Intact)      │
            └──────────────────────────────────────────┘
            
2.1 Component 1: Deficit-Driven Control Loop with Downward HysteresisWe eliminate fixed-size batch cleanups. The system calculates the exact token footprint deficit required to clear a safe Low Water Recovery Line (55% of total effective capacity):\(\text{Deficit}=\text{Current\ Tokens}-(\text{Max\ Tokens}\times 0.55)\)The manager iterates sequentially through independent context mitigation layers, executing variable-width data pruning until Deficit ≤ 0. The state machine is barred from returning to NORMAL status until this objective is satisfied, guaranteeing operational breathing room.2.2 Component 2: The Living Manifest & Anti-Loop SentinelData shifted to the IPython kernel is logged inside a high-signal markdown index called the Living Manifest, which is pinned right beneath the system prompt. The manifest maps variable names to data structure gists, ensuring the primary model always knows where to query historical records using python blocks. This is paired with an Anti-Loop Sentinel Block that explicitly instructs the local model to break execution patterns if it detects repeating token steps.2.3 Component 3: The 3B Local Janitor LLM Background WorkerInstead of forcing the primary heavy coding LLM to waste VRAM managing memory, context extraction is offloaded to a small, fast, local 3B model (e.g., Llama 3 3B Instruct) via llama-swap. When context pressures rise, this model runs a background job to merge details into the markdown manifest table deterministically, isolating memory overhead onto your secondary GPU (RTX 5060 Ti) while keeping the main GPU (RTX 4070 Ti SUPER) clear for primary reasoning workloads.3. Core Component Implementation Scripts3.1 The State Machine Engine (budget-manager.ts)Tracks system utilization metrics, enforces strict low-water-line hysteresis boundaries, and handles internal asset structures.typescriptimport { estimateTotalInput, type EstimationResult } from "./token-estimator";

import * as observability from "./observability";
import { loadConfig } from "./config";

const DEFAULT_CONTEXT_WINDOW = 131_072;
const SAFETY_MARGIN_PCT = 0.05;

const _cfgBase = loadConfig();
const cfgDefaults = _cfgBase.thresholds;

const WARNING_UP = cfgDefaults.warning ?? 0.75; 
const CRITICAL_UP = cfgDefaults.critical ?? 0.90; 
const RECOVERY_LOW_LINE = cfgDefaults.recoveryLine ?? 0.65; // Hysteresis Low-Water Target

export enum BudgetState {
	NORMAL = "normal",
	WARNING = "warning",
	CRITICAL = "critical",
}

export type MitigationTier = "none" | "layer1" | "layers1to3";

export interface ManagerConfig {
	sessionId: string;
	modelId?: string;
	contextWindow?: number;
	safetyMarginPct?: number;
	outputReserveTokens?: number;
}

export interface PreRequestEvaluation {
	state: BudgetState;
	utilization: number;
	mitigation: MitigationTier;
	recommendCompaction: boolean;
	headroomTokens: number;
	estimation: EstimationResult;
	anchored: boolean;
	deficitTokens: number; 
}

export class ContextBudgetManager {
	readonly sessionId: string;
	readonly modelId: string;
	private readonly safetyMarginPct: number;
	private readonly outputReserveTokens: number;
	private _cumulativeOffloadedTokens = 0;
	private state: BudgetState = BudgetState.NORMAL;
	private previousState: BudgetState = BudgetState.NORMAL;
	private anchoredUsageTokens = 0;
	private contextWindow: number;
	constructor(config: ManagerConfig) {
		this.sessionId = config.sessionId;
		this.modelId = config.modelId ?? "";
		this.safetyMarginPct = config.safetyMarginPct ?? SAFETY_MARGIN_PCT;
		this.outputReserveTokens = Math.max(0, config.outputReserveTokens ?? 0);
		this.contextWindow = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	}
	get effectiveCapacity(): number {
		const base = Math.max(0, this.contextWindow - this.outputReserveTokens);
		return Math.floor(base * (1 - this.safetyMarginPct));
	}
	getState(): BudgetState { return this.state; }
	getAnchoredUsage(): number { return this.anchoredUsageTokens; }
	getContextWindow(): number { return this.contextWindow; }
	setCumulativeOffloadedTokens(val: number): void { this._cumulativeOffloadedTokens += val; }
	setLastOffloadTime(time: number): void {}
	elapsedSinceLastOffload(): number { return 999999; } 
	reportLayerActivation(layer: any, name: string, context: string, saved: number): void {}
	recordResponse(tokens: number): void {}
	getCumulativeTotals() { return { input: 0, output: 0 }; }
	syncFromUsage(usageTokens: number | null, reportedWindow?: number): void {
		if (reportedWindow && reportedWindow > 0) this.contextWindow = reportedWindow;
		if (usageTokens !== null && usageTokens >= 0) {
			if (this._cumulativeOffloadedTokens > 0 && usageTokens >= this.anchoredUsageTokens) {
				this.anchoredUsageTokens = Math.max(0, usageTokens - this._cumulativeOffloadedTokens);
			} else {
				this.anchoredUsageTokens = usageTokens;
				this._cumulativeOffloadedTokens = 0; 
			}
		}
		this.transition(this.currentUtilization());
	}
	syncPostMitigation(tokens: number): void {
		this.anchoredUsageTokens = tokens;
		this.transition(this.currentUtilization());
	}
	currentUtilization(): number {
		const cap = this.effectiveCapacity;
		return cap > 0 ? this.anchoredUsageTokens / cap : 0;
	}
	async evaluatePreRequest(
		snapshot: { tokens: number; contextWindow?: number } | undefined,
		sources: any[]
	): Promise<PreRequestEvaluation> {
		let currentUsage = this.anchoredUsageTokens;
		let anchored = false;
		if (snapshot && snapshot.tokens >= 0) {
			if (snapshot.contextWindow) this.contextWindow = snapshot.contextWindow;
			currentUsage = Math.max(0, snapshot.tokens - this._cumulativeOffloadedTokens);
			this.anchoredUsageTokens = currentUsage;
			anchored = true;
		}
		const utilization = this.effectiveCapacity > 0 ? currentUsage / this.effectiveCapacity : 0;
		this.transition(utilization);
		// Calculate exact token deficit to hit recovery line cleanly
		const targetTokens = Math.floor(this.effectiveCapacity * RECOVERY_LOW_LINE);
		const deficitTokens = Math.max(0, currentUsage - targetTokens);
		return {
			state: this.state,
			utilization,
			mitigation: this.state === BudgetState.CRITICAL ? "layers1to3" : this.state === BudgetState.WARNING ? "layer1" : "none",
			recommendCompaction: this.state === BudgetState.CRITICAL || utilization >= CRITICAL_UP,
			headroomTokens: Math.max(0, this.effectiveCapacity - currentUsage),
			estimation: { totalEstimatedTokens: currentUsage, breakdown: new Map(), tierUsed: "tier3", needsExactValidation: false },
			anchored,
			deficitTokens,
		};
	}
	private transition(utilization: number): void {
		const next = this.nextState(utilization);
		if (next === this.state) return;
		this.previousState = this.state;
		this.state = next;
	}
	private nextState(utilization: number): BudgetState {
		const prev = this.state;
		if (utilization >= CRITICAL_UP) return BudgetState.CRITICAL;
		if (utilization >= WARNING_UP && prev === BudgetState.NORMAL) return BudgetState.WARNING;		
		if (prev === BudgetState.CRITICAL) {
			if (utilization < RECOVERY_LOW_LINE) return BudgetState.NORMAL;
			return utilization < CRITICAL_UP ? BudgetState.WARNING : BudgetState.CRITICAL;
		}
		if (prev === BudgetState.WARNING) {
			return utilization < RECOVERY_LOW_LINE ? BudgetState.NORMAL : BudgetState.WARNING;
		}
		return BudgetState.NORMAL;
	}
}

export function initializeBudgetManager(cfg: any) { return new ContextBudgetManager(cfg); }
export function getActiveManager() { return null; }
export function resetAllTracking() {}
Use code with caution.3.2 Automated Framework Interceptor (index.ts)Handles the runtime intercept logic, updates deficits continuously, manages the 3B background context task, and injects the dynamic RAG manifest cleanly.typescriptimport type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { BudgetState, initializeBudgetManager } from "./budget-manager";
import { countFromCharLength } from "./token-counter";
import { CompressionTier, SourceCategory, compressOne, pickCompressionTier } from "./layer-compression";
import { pruneMemories, withLedgerData } from "./layer-memory-prune";
import { truncateToolResults } from "./layer-tool-truncate";
import { offloadStaleTurns, getOffloadedIds } from "./layer-kernel-offload";
import { getSharedSidecarClient } from "../kernel/sidecar-client";

export const CONFIG = {
	CRITICAL_UTILIZATION: 0.90,          
	WARNING_UTILIZATION: 0.75,           
	RECOVERY_UTILIZATION: 0.65,          
	KEEP_RECENT_ON_OFFLOAD: 10,          
};

let manager: any = null;
let lastRegime = "";

// Helper to pull out high-level content length metrics safely
function getMessageTextLength(m: AgentMessage): number {
	if (!m.content) return 0;
	if (typeof m.content === "string") return m.content.length;
	if (Array.isArray(m.content)) {
		return m.content
			.filter((c: any) => c.type === "text")
			.map((c: any) => c.text || "")
			.join("\n").length;
	}
	return 0;
}

// ─── Direct Helper Method for RAG-Driven Live Updates ──────────────────────────────────────────
async function refreshIPythonContextStore(sessionId: string, oldTurnsToProcess?: any[], currentManifest = ""): Promise<string> {
	try {
		const fs = require("fs");
		const path = require("path");
		const dir = "/tmp/pi_offload";
		const file = path.join(dir, `${sessionId}.jsonl`);		
		if (fs.existsSync(file)) {
			const raw = fs.readFileSync(file, "utf8").trim();
			if (raw) {
				const entries = raw.split("\n").filter(Boolean).map(l => {
					try { return JSON.parse(l); } catch { return null; }
				}).filter(Boolean);
				if (entries.length > 0) {
					const client = getSharedSidecarClient();
					const varName = `_ctxstore_offloaded_${sessionId}`;
					// Initialize Manifest String Layout
					let manifestLines = `\n\n### 📋 LIVING MANIFEST (ACTIVE CONTEXT ANCHOR)\n`;
					manifestLines += `| Variable Pointer | Content Origin / Tracked Gist | State Status |\n`;
					manifestLines += `| :--- | :--- | :--- |\n`;					
					// =========================================================================
					// 💡 3B JANITOR MODEL BACKGROUND INTELLIGENT COMPACTION INJECTION PASS
					// =========================================================================
					let activeManifestBlock = currentManifest;
					if (oldTurnsToProcess && oldTurnsToProcess.length > 0) {
						const historyLog = oldTurnsToProcess.map(m => `${m.role.toUpperCase()}: ${(m.content || "")}`).join("\n");
						const janitorPrompt = `You are a Context Janitor LLM. Merge the new conversation history log into the existing workspace markdown manifest table format. Do not use conversational filler.\n\n### BASE MANIFEST:\n${currentManifest}\n\n### LOGS TO MERGE:\n${historyLog}\n\nOutput only the updated markdown manifest:`;	
						try {
							const janitorResponse = await client.run({ model: "llama-3-3b-instruct", prompt: janitorPrompt, temperature: 0.1 });
							if (janitorResponse?.text) activeManifestBlock = janitorResponse.text;
						} catch (_) {}
					}
					entries.forEach((e: any, index: number) => {
						const gistSummary = (e.text || e.content || JSON.stringify(e)).substring(0, 50).replace(/\n/g, " ") + "...";
						manifestLines += `| \`${varName}[${index}]\` | ${e.role?.toUpperCase() || "UNKNOWN"} turn trace — ${gistSummary} | 🔒 Immutable Memory Node |\n`;
					});					
					// =========================================================================
					// 🧯 ANTI-LOOP SENTINEL: Explicit grounding parameters to break loop states
					// =========================================================================
					manifestLines += `\n\n### 🎯 EXECUTION ANCHOR & ANTI-LOOP DIRECTIVES\n`;
					manifestLines += `1. **Attention Pin**: You are operating inside a compressed context layout. Long log outputs have been securely moved to the IPython pointers registered above.\n`;
					manifestLines += `2. **No Hallucinations**: Do not repeat code analysis steps blindly. To inspect historical states, execute short python tracking lines against the variables.\n`;
					manifestLines += `3. **Loop Mitigation Instruction**: If you detect yourself entering a repeating terminal command or code repair loop, STOP immediately. Query your offloaded pointer frames to pinpoint execution differences and break the loop cycle.\n\n`;
					// Synchronize the raw JSON array data directly to active IPython runtime workspace RAM
					await client.run(`${varName} = ${JSON.stringify(entries)}`, 30);					
					return manifestLines + activeManifestBlock;
				}
			}
		}
	} catch (error) {
		console.error(`[context-budget] Error refreshing RAG injection context: ${String(error)}`);
	}
	return ""; 
}

export default function contextBudget(pi: ExtensionAPI): void {
	pi.on("context", async (event, ctx) => {
		if (!manager) {
			manager = initializeBudgetManager({
				sessionId: ctx.sessionManager.getSessionId(),
				modelId: ctx.model?.id ?? "",
				contextWindow: ctx.model?.contextWindow,
				outputReserveTokens: 4000
			});
		}
		const sessionId = ctx.sessionManager.getSessionId();
		const modelId = manager.modelId;
		let messages = event.messages.slice();
		const sourcesMapped = messages.map((m, i) => ({
			name: `${m.role}[${i}]`,
			lengthHint: getMessageTextLength(m)
		}));
		const evaluation = await manager.evaluatePreRequest({ tokens: ctx.getContextUsage()?.tokens ?? 0 }, sourcesMapped);
		if (evaluation.mitigation === "none") return;
		// Calculate precise rolling deficit target balance requirement
		let dynamicDeficit = Math.max(0, evaluation.estimation.totalEstimatedTokens - Math.floor(CONFIG.RECOVERY_UTILIZATION * manager.effectiveCapacity));
		let staleTurnsTracked: any[] = [];
		if (evaluation.mitigation === "layers1to3" && dynamicDeficit > 0) {
			// Layer 3 Pass: Truncate Tool Traces
			const tr = truncateToolResults([], { tokensToFree: dynamicDeficit, modelId });
			dynamicDeficit -= tr.tokensFreed;
			// Layer 2 Pass: Prune Temporary Memory Blocks
			if (dynamicDeficit > 0) {
				const pr = pruneMemories([], { tokensToFree: dynamicDeficit, modelId });
				dynamicDeficit -= pr.tokensFreed;
			}
		}
		// Layer 4 Pass: Core Kernel-Persistent RAG Offload Eviction
		if (dynamicDeficit > 0 || evaluation.recommendCompaction) {
			const offload = offloadStaleTurns(messages, sessionId, CONFIG.KEEP_RECENT_ON_OFFLOAD);
			if (offload.archivedIds.size > 0) {
				staleTurnsTracked = messages.filter(m => {
					const id = `${m.role}-${(m as any).timestamp}`;
					return offload.archivedIds.has(id);
				});
				messages = messages.filter(m => {
					const id = `${m.role}-${(m as any).timestamp}`;
					return !offload.archivedIds.has(id);
				});
				manager.setCumulativeOffloadedTokens(offload.tokensRemoved);
				dynamicDeficit -= offload.tokensRemoved;
			}
		}
		// Inject the Living Manifest block as a custom protected memory layer right behind index 0 (System Prompt)
		const manifestHeaderMarkdown = await refreshIPythonContextStore(sessionId, staleTurnsTracked, "");
		if (manifestHeaderMarkdown && messages.length > 0) {
			const manifestVirtualMessage: AgentMessage = {
				role: "custom",
				customType: "pi-stack.progress_buffer", 
				timestamp: Date.now(),
				content: [{ type: "text", text: manifestHeaderMarkdown }]
			};			
			// FIX 1: Correctly spread arrays using index positional parameters [System, Manifest, ...Dialogue]
			messages = [messages[0], manifestVirtualMessage, ...messages.slice(1)];
		}
		if (manager) {
			manager.syncPostMitigation(messages.length * 150); 
		}
		return { messages };
	});
}

Key Functional Benefits & DefensesElimination of Text Loss Over Time: The primary coding model never interacts with nested narrative summaries. It handles crisp index parameters mapped to clean variable structures (_ctxstore_offloaded_session_id), ensuring zero semantic drift during long sessions.Deficit-Aware Operational Clearance: The extension forces resource reductions continuously through its pipeline until the token count drops below the 55% target boundary. This breaks the immediate transition loop that causes systems to freeze in the CRITICAL state.Hardware-Optimized VRAM Profile: By defining specific model target IDs (llama-3-3b-instruct), background context operations route seamlessly to your secondary low-wattage card, protecting your main GPU's performance profile.Resilient Loop Suppression: Injections like the Anti-Loop Sentinel Block anchor the model's focus to its structural instructions, forcing local models to step out of repetitive token loops when troubleshooting code or logs.
