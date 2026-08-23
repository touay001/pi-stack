# Pi-Agent Context Management Architecture

**Status:** Draft v0.1 · **Date:** 2026-04-18  
**Owner:** @akram · **Reviewers:** @pranav, @dheeraj  

---

## 1. Problem Statement

### 1.1 What is broken today?

Pi runs as a long-lived conversational agent. Its LLM context window fills up through three competing pressures:

| Pressure | Source | Impact |
|----------|--------|--------|
| **Conversation length** | Chat turns accumulate summaries + memories | Linear growth per turn |
| **Tool output bloat** | Code reads, file diffs, search results, JSON dumps | Spikes of thousands of tokens per call |
| **Memory & skill loading** | Every memory/skill injection adds ~50–200 tokens | Fixed overhead that compounds over time |

When context approaches capacity, the system currently hits hard limits — either truncating conversation history (losing recency), dropping older memories (losing relevance), or failing outright. This creates **context starvation**: important recent information gets evicted while stale data persists.

### 1.2 Why does this matter specifically for Pi?

- Pi agents run **extended sessions** (hours/days), not short task completions.
- Users expect **continuity** — the agent remembers what was discussed yesterday.
- Tool-heavy workflows (code review, debugging, research) produce **bursty token consumption**.
- The current heuristic-based approach (summarize old messages, drop least-recently-used memories) is **fragile**: it doesn't predict *when* context will fill, so responses are reactive rather than proactive.

---

## 2. Design Goals & Constraints

### 2.1 Goals (in priority order)

1. **Predictive awareness** — Know how many tokens remain before each request reaches the model.
2. **Graceful degradation** — When approaching limits, reduce input size intelligently rather than truncating abruptly.
3. **Preserve relevance** — Keep high-signal content (recent turns, active memories) over low-signal content (old summaries, unused skills).
4. **Transparent fallback chain** — Multiple mitigation layers activate in sequence, from subtle to drastic.
5. **Zero silent failures** — If we must degrade quality, the user knows why.

### 2.2 Hard constraints

- Must work within the existing Plasma extension framework (`IExtension`, `beforeRequest`, `afterResponse`).
- Cannot modify the core model inference pipeline directly.
- Token counting must be accurate across all supported models (OpenAI, Anthropic, local Ollama, etc.).
- Fallbacks must be reversible — once context opens up again, return to normal behavior immediately.

---

## 3. Solution Options Evaluated

We considered four architectural approaches. Here's why we selected Option C.

### Option A: Reactive Summarization (Current Approach)

**How it works:** After each response, summarize oldest N conversation turns and replace them with a condensed summary. Drop least-recently-accessed memories when count exceeds threshold.

**Pros:**
- Simple to implement; matches existing patterns.
- Low computational overhead.

**Cons:**
- **Reactive, not predictive.** Only triggers after damage is done (truncation/failure).
- Summary quality degrades over multiple rounds ("telephone game").
- No mechanism to decide *what* to summarize vs. *how much*.
- Doesn't handle bursty tool outputs well.

**Verdict:** Insufficient for extended sessions with unpredictable load.

---

### Option B: External Context Store (Vector DB / RAG)

**How it works:** Offload historical conversations and memories into a vector database. On each request, retrieve top-K relevant chunks via semantic similarity instead of injecting everything.

**Pros:**
- Scales independently of context window.
- Semantic retrieval preserves relevance regardless of age.

**Cons:**
- Requires persistent storage layer (ChromaDB/Qdrant/Pinecone).
- Retrieval latency adds delay to every interaction (~100–500ms).
- Embedding quality depends on chunking strategy and embedding model choice.
- Loses exact-quote fidelity (semantic match ≠ verbatim recall).
- Significant infrastructure complexity for marginal gain on typical session lengths (< 50 turns).

**Verdict:** Over-engineered for current use cases. Good future direction but not the right first step.

---

### Option C: Predictive Budget Manager with Multi-Layer Fallback Chain ✅ Selected

**How it works:** A dedicated manager component tracks available context budget in real-time. Before every model request, it evaluates remaining tokens and applies an ordered cascade of lightweight mitigations — from reducing summarization verbosity down to switching to a smaller model. Each layer activates only if needed.

**Pros:**
- **Proactive** — prevents overflow before it happens.
- **Composable** — each fallback layer is independent and testable.
- **Transparent** — can log which layer activated and why.
- **Low overhead** — no external dependencies beyond the kernel itself.
- **Incrementally adoptable** — Layer 1 alone provides immediate value.

**Cons:**
- Heuristic thresholds require tuning per-model/per-session.
- Smaller-fallback model may have reduced capability.
- Doesn't solve long-term archival (still need RAG eventually).

**Verdict:** Best balance of immediacy, simplicity, and extensibility. We select this as Phase 1, with RAG (Option B) as a planned Phase 3 follow-up.

---

### Option D: Session Splitting (Multiple Agent Instances)

**How it works:** Partition a long session into sub-sessions managed by separate agent instances. Hand off state between instances via structured handoff protocols.

**Pros:**
- Eliminates context growth entirely by design.
- Clean isolation between topics/phases.

**Cons:**
- Breaks conversational continuity (user loses thread).
- Complex state serialization and reconciliation.
- Substantial UX friction during handoffs.
- Not suitable for fluid, multi-topic conversations.

**Verdict:** Too disruptive for Pi's conversational paradigm. Reserve for explicit "start new topic" commands.

---

### Emergent Insight: Kernel-Persistent Hybrid Offload (Post-Evaluation Refinement)

During deeper analysis following the option evaluation, a complementary architectural pattern emerged that exploits the persistent IPython kernel runtime already available within Pi's execution environment. Rather than treating compaction as purely lossy summarization, we can preserve high-fidelity knowledge directly in named kernel variables where it remains resident in RAM across all subsequent turns — effectively converting the runtime itself into a lightweight structured context store without external dependencies.

#### Conceptual Model

Instead of compressing away historical context, the agent pre-captures important objects early in the session lifecycle:

```python
# During initialization or low-pressure moments:
cached_memories = parse_all_active_memory_entries()          # stays in RAM indefinitely
critical_conversations = extract_structured_chat_segments()  # filtered high-signal blocks
project_structure_map = build_full_file_tree_cache()         # one-time lookup structure
```

These cached objects never enter the active LLM prompt unless explicitly retrieved. When stale-but-needed information surfaces later, Python queries over the kernel-resident data provide instant access:

```python
# Later — retrieve relevant memory by keyword filter
relevant_items = [m for m in cached_memories if 'docker' in str(m).lower()]

# Or use the built-in recall mechanism for transcript search
past_discussion = await recall("context management decision")
```

Crucially, this doesn't replace Option C — it augments it. The predictive budget manager still governs *what gets injected into each request*, while the kernel-offload layer provides high-fidelity source material behind the scenes.

#### Architectural Diagram

```
┌────────────────────────┐     ┌──────────────────────────────┐
│   Persistent Kernel    │◀────│ Current Turn Prompt Buffer   │
│   Variables            │     │                              │
│                        │     │  - Recent messages           │
│  • loaded_memories     │     │  - Active task instructions  │
│  • key_conversations   │     │  - Minimal skill references  │
│  • file_trees_cached   │     └──────────────▲───────────────┘
│  • project_metadata    │                    │
└───────────┬────────────┘                    │
            │                                 │ New incoming request triggers
            ▼                                 │ budget check → apply Layer 1-4
       Recall / Python queries                │ mitigations proactively;
                                              │ pull from cache when needed
```

#### Advantages Over Pure Compaction Approaches

| Dimension | Traditional Compaction | Kernel-Persistent Hybrid |
|-----------|----------------------|--------------------------|
| **Data fidelity** | Summaries degrade through repeated re-prompting rounds; exact quotes lost | Original text preserved verbatim inside kernel variables |
| **Latency cost** | Summary regeneration adds ~50–200ms per turn | Near-zero overhead — direct RAM reads (~microseconds) |
| **External dependencies** | None beyond tokenizer logic | Same — no vector DB, ChromaDB, Qdrant required |
| **Implementation complexity** | Medium — cascade orchestration + tier estimation | Low-medium — naming conventions + query helpers |
| **Transparency/logging** | Built-in activation logging at each fallback level | Implicit unless explicit audit trail added |
| **Scalability ceiling** | No hard cap until model downgrade kicks in | RAM pressure grows linearly with cached object count |

#### Strengths Relative To Other Options

🎯 **Preserves exact-quote fidelity** — unlike summary-based compaction which suffers progressive degradation (the "telephone game" problem documented under Option A).

⏱️ **Zero added latency** — unlike RAG/vector stores adding 100–500ms round-trip delay on every interaction.

♻️ **Leverages existing infrastructure** — Pi's IPython kernel already provides cross-turn persistence natively; nothing additional to provision or maintain.

🔍 **Flexible retrieval patterns** — regex filters, structural lookups, multi-key joins all possible via standard Python operations against stored variables.

💡 **Incrementally adoptable** — begin simply (cache just file trees & memories), add sophistication progressively as real-world bottlenecks surface.

#### Tradeoffs and Constraints

📦 **Memory pressure scales linearly** — every cached object consumes RAM continuously until manually cleared/reset; eventual ceiling hits harder than token-budget approaches do.

🔄 **No automatic relevance scoring baked in** — must decide upfront what enters kernel vars versus staying only in context window; requires deliberate curation rather than semantic auto-retrieval.

🛑 **Hard physical limit reached sooner** — won't scale infinitely like pure Option-C does; practical bound is bounded by host machine available memory.

#### Recommended Placement Within Existing Plan

This hybrid pattern slots naturally between Phase 1 and Phase 2 of the selected architecture roadmap:

| Timeline | Component | Notes |
|----------|-----------|-------|
| **Phase 1** | Core Budget Manager + Layers 1–3 | Keep original scope unchanged |
| **+ Concurrent** | `KernelContextStore` module | Pre-load critical objects during init/low-pressure windows |
| **Phase 2** | Layers 4–5 + Observability | Add dashboard showing both budget state AND cache hit rates |
| **Future Phase 3** | RAG integration point | Defer external vector store since kernel offload covers most needs today |

By deferring RAG investment we gain two benefits: lower immediate complexity/cost, plus clearer signal about whether full-scale semantic retrieval actually becomes necessary once baseline caching proves sufficient.

---

## 4. Selected Architecture: Predictive Budget Manager

### 4.1 High-Level Components

```
┌─────────────────────────────────────────────────┐
│                  User Request                   │
└──────────────────────┬──────────────────────────┘
                       ▼
┌─────────────────────────────────────────────────┐
│           IExtension.beforeRequest              │
│         (existing hook point)                   │
└──────────────────────┬──────────────────────────┘
                       ▼
┌─────────────────────────────────────────────────┐
│     ContextBudgetManager (new component)        │
│                                                 │
│  ┌────────────┐  ┌──────────┐  ┌──────────────┐ │
│  │TokenCounter│  │Estimator │  │FallbackChain │ │
│  └────────────┘  └──────────┘  └──────────────┘ │
└──────────────────────┬──────────────────────────┘
                       ▼
            [Modified Request → Model]
                       ▲
                       │
            [Adjusted Input]
```

Three internal subsystems:

| Component | Responsibility |
|-----------|---------------|
| `ContextBudgetManager` | Top-level coordinator. Owns the budget ledger (`used`, `available`, `capacity`). Calls estimator and fallback chain at appropriate times. |
| `TokenEstimator` | Estimates token counts without full encoding where possible (character heuristics + learned ratios), falls back to actual counting for critical decisions. Tracks per-source breakdown. |
| `FallbackChain` | Ordered list of mitigation actions. Evaluates sequentially; returns the first action that brings estimated input within budget. |

### 4.2 Data Flow

#### Pre-request flow (before every LLM call):

```
1. Estimate total input tokens = conversation_history + system_prompt + tools_schema + user_message + active_memories
2. Compare against (model_context_window - safety_margin)
3. If over budget → apply FallbackChain until under budget
4. Apply chosen modification(s) to request payload
5. Pass modified request to model
6. Record actual output tokens after response arrives
7. Update budget ledger
```

#### Post-response flow (after each LLM reply):

```
1. Receive actual usage from model provider
2. Add output_tokens to used counter
3. Trigger proactive compression if approaching threshold (e.g., >80%)
4. Log metrics for observability
```

### 4.3 The Fallback Chain (Ordered Mitigations)

Each layer is evaluated left-to-right. Only the **first sufficient** layer is applied per request cycle. Layers are cumulative across requests (once compressed, stay compressed until budget recovers).

| # | Layer Name | Action | Reversibility | Granularity |
|---|-----------|--------|---------------|-------------|
| 1 | **Compression Mode** | Reduce summary verbosity from verbose→concise→bullet (progressively shorter summaries of old turns) | Reversible when budget >90% free | Per-turn granularity |
| 2 | **Memory Pruning** | Remove oldest/least-recently-accessed memories below priority threshold | Reversible on next memory refresh | Memory-level |
| 3 | **Tool Output Truncation** | For code reads / diffs / JSON outputs: send only file paths or line ranges instead of full content | N/A (stateless per-call decision) | Per-tool-call |
| 4 | **Conversation History Rollup** | Replace last-N detailed turns with single-line abstract ("discussed auth middleware") | Partially reversible (abstract preserved) | Turn-group level |
| 5 | **Model Downgrade** | Switch inference to smaller/faster model (e.g., GPT-4o-mini, Claude Haiku, local Llama) while keeping same prompt | Fully reversible when budget recovers | Whole-session switch |

### 4.4 Token Estimation Strategy

We use a tiered estimation approach balancing accuracy vs. speed:

```
Tier 3 — Full Counting (most accurate, slowest ~10ms)
    Use actual tokenizer (tiktoken/tokenizers.js) 
    When: Critical budget decisions, final validation
    
Tier 2 — Character Heuristic (fast, ~0.1ms, ±15% error)
    Formula: chars × ratio (ratio varies by model family)
    OpenAI gpt-*: 1 char ≈ 0.25–0.30 tokens
    Anthropic claude-*: 1 char ≈ 0.30–0.35 tokens  
    Local llama-*: 1 char ≈ 0.35–0.45 tokens
    When: Quick pre-checks before committing to Tier 3

Tier 1 — Categorical Bucketing (instant, coarse)
    Classify sources into buckets: "small" (<1K), "medium" (1–5K), "large" (>5K)
    Assign conservative estimates per bucket
    When: Initial pass through all sources, deciding which need Tier 2/3
```

The manager starts with Tier 1 categorization, promotes suspicious sources to Tier 2, and does Tier 3 counting only for the final sum. This avoids paying full tokenizer cost on every request.

### 4.5 Budget Ledger State Machine

```
                    ┌──────────────────┐
   normal operation │                  │  approaching limit
   enters here ───► │   NORMAL         ├──────────────────────►
                    │   (budget < 80%) │                      │
                    └──────────────────┘                      │
                                                              ▼
                   ◄───────────────────                     ┌──────────────────┐
   recovered       │                                        │   WARNING        │
   above 90%       │   warning mode                         │   (80-95%)       │
                   └──────────────────┘                     └──────────────────┘
                                                               │
                                                               ▼
                                                      ┌──────────────────┐
                                                      │   CRITICAL       │
                                                      │   (>95%)         │
                                                      └──────────────────┘
```

State transitions trigger specific behaviors:

| State | Threshold | Behavior |
|-------|-----------|----------|
| **NORMAL** | Used < 80% capacity | No intervention. Standard summarization. |
| **WARNING** | 80% ≤ Used < 95% | Activate Compression Mode (Layer 1). Begin pruning low-priority memories. Log warning metric. |
| **CRITICAL** | Used ≥ 95% | Cascade through remaining layers (2–5) as needed. Model downgrade may activate. Alert user via status indicator. |

### 4.6 Integration Points

#### Extension API (`IExtension`)

```typescript
interface IContextBudgetManager {
  /** Called before each model request */
  beforeRequest(request: ModelRequest): ModifiedRequest;
  
  /** Called after receiving response */
  afterResponse(response: ModelResponse, usage: UsageInfo): void;
  
  /** Query current state (for UI/status display) */
  getStatus(): BudgetStatus;
}
```

The existing `beforeRequest` hook becomes the integration point. The ContextBudgetManager plugs in as an extension that wraps this lifecycle.

#### Kernel Integration

Within `kernel/index.ts`, the new component integrates at two points:

1. **Before dispatch:** Intercepts outgoing requests, applies fallback modifications.
2. **After receive:** Captures token usage stats from responses, updates ledger.

Current kernel structure supports this cleanly since it already has `beforeRequest`/`afterResponse` hooks and maintains conversation history internally.

---

## 5. Implementation Phases

### Phase 1: Core Budget Manager + Layers 1–3 (Estimated: 1 week)

**Deliverables:**
- [ ] `TokenCounter` service with multi-model support
- [ ] `TokenEstimator` with three-tier strategy
- [ ] `ContextBudgetManager` coordinator with state machine
- [ ] Layer 1: Multi-level compression summaries
- [ ] Layer 2: Memory priority & pruning logic
- [ ] Layer 3: Tool output size tracking + truncation policy
- [ ] Basic observability metrics (tokens used, layer activations, state transitions)

**Success criteria:**
- No context overflow failures observed during testing
- >80% of sessions stay within NORMAL/WARNING states without manual intervention
- Zero performance regression on standard (non-bursty) workflows

### Phase 2: Layers 4–5 + Observability (Estimated: 1 week)

**Deliverables:**
- [ ] Layer 4: Conversation rollup abstraction
- [ ] Layer 5: Model downgrade orchestration (with provider config)
- [ ] Dashboard/metrics view showing budget utilization over time
- [ ] User-visible status indicator ("compressing context", "using smaller model")
- [ ] Configuration surface for tuning thresholds per-user/per-model

**Success criteria:**
- Graceful handling of extreme burst scenarios (e.g., loading a 50KB file mid-conversation)
- User can see and understand why quality changed
- Configurable thresholds allow power users to tune behavior

### Phase 3: Proactive Intelligence (Future)

**Deliverables:**
- [ ] Predictive estimation: forecast next-N-turns token consumption based on recent patterns
- [ ] Adaptive threshold adjustment: learn optimal compression points per session type
- [ ] RAG integration point: offload cold memories to vector store when budget is tight
- [ ] Cross-session continuity: compressed summaries persist across restarts

**Success criteria:**
- Session-wide prediction accuracy >70% (within ±30% of actual)
- Cold memory retrieval latency <200ms via RAG backfill

---

## 6. Key Design Decisions & Rationale

| Decision | Choice | Reasoning |
|----------|--------|-----------|
| Fallback activation triggers budget-based, not count-based | ✅ Use percentage-of-window rather than absolute token counts | Window sizes vary wildly between models (4K vs 128K); percentages generalize |
| Safety margin = 5% below hard limit | Prevents edge-case overflow due to estimation error | Tiered estimation has ±15% worst case; 5% buffer prevents last-token surprises |
| Fallback chain uses first-sufficient evaluation | Only one layer activates per cycle | Avoids compounding mitigations unnecessarily (don't compress AND prune AND truncate if just compressing suffices) |
| Compression is reversible | Once budget recovers above 90%, revert to verbose mode | Users notice permanent quality loss; reversibility preserves trust |
| Token estimation uses heuristic tiers | Not all sources need full tokenizer cost | Most inputs are small (<1K tokens); reserving accurate counting for critical decisions saves ~90% of encoding overhead |
| Model downgrade requires explicit provider config | Admin must pre-register acceptable fallback models | Can't silently switch providers or incur unexpected costs |
| State persists across requests | Budget manager is long-lived singleton, not per-request | Need cumulative accounting; each request's usage affects future decisions |

---

## 7. Open Questions

These require resolution before implementation begins:

1. **Fallback model selection:** Which models should be registered as acceptable downgrades? Per-provider? Cost-aware?
   - *Preliminary idea:* GPT-4o-mini → Haiku → local Llama 3.1 8B → Qwen 7B (ordered by capability)

2. **Compression summary storage format:** How do we store progressive compression levels?
   - Options: (a) Keep N versions of each turn's summary, (b) On-demand regenerating shorter summaries via re-prompting, (c) Store raw turns but prompt model to summarize differently each time

3. **Memory priority scoring:** What signals determine which memories get pruned first?
   - Signals under consideration: recency, user-access frequency, task-relevance score, emotional salience

4. **User notification UX:** When does the system tell the user vs. operate transparently?
   - Proposal: Silent through WARNING state; visible indicator at CRITICAL (Layer 5 activation). Never silent about model downgrade.

5. **Multi-extension coordination:** If another extension also modifies requests (e.g., tool result filtering), how do modifications compose?
   - Proposal: Each extension applies its own transformation in order; ContextBudgetManager runs last to verify final size.

---

## 8. Appendix A: Glossary

| Term | Definition |
|------|-----------|
| **Context window** | Maximum total tokens (input + output) a model accepts per request |
| **Budget** | Available tokens remaining in current context window after safety margin |
| **Fallback chain** | Ordered list of mitigation actions applied progressively when budget is insufficient |
| **Safety margin** | Reserved token buffer (default 5%) preventing overflow from estimation errors |
| **Tiered estimation** | Three-level approach to estimating token counts balancing speed vs. accuracy |
| **Rollup** | Replacing multiple detailed conversation turns with a single abstract line |
| **Reversible mitigation** | A fallback action that automatically undoes itself once conditions improve |

---

*This document will be updated as design decisions evolve during implementation.*
