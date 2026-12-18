# Built on Pi: pi-stack — a virtual-memory runtime that turns pi into a reliable development stack for small-context local models

I built a self-hosted stack around pi that keeps local coding agents working across hours-long sessions. Sharing it here because it's all pi extensions plus a thin runtime layer, and because anyone running local models will recognize the failure mode.

**Daily driver.** This stack is what I use for all my own work — a local Qwen4.0-35B-A3 on Strata 0.2.29. Sessions run 8+ hours (ave 150 tok/s), and a single session's total tokens can exceed 30 million — that's the regime where the failure mode below stops being theoretical.

**The problem.** Local models with small contexts lose the thread after a few compactions: the model summarizes its own summaries, forgets decisions, re-reads files it already read, re-runs commands it already ran, and eventually derails. Compaction doesn't just cost context — it kills the thing that keeps the agent coherent.

**The approach.** Treat the context window as an L1 cache. Task state, progress, tool data, kernel variables, and session memory live *outside* the prompt (persistent IPython kernel + offload ledger + session JSONL) and are paged back in on demand. Recall is deterministic lookup, not LLM summarization.

What's in the box (16 features; highlights):

- **Progress Buffer + `recall`** — a ~30-token state buffer that survives compaction, plus exact-match search back into archived turns.
- **Context-budget manager + payload recording** — wire-level token accounting, per-request growth deltas, before you pay for the leak.
- **iKernel + context store** — persistent IPython (variables survive between turns) with cached large objects queryable by name.
- **Session summariser + learning loop** — cross-session memory; failures get recorded as lessons, not forgotten.
- **`.skills` manifest** — per-project skill curation from a global registry. For scale: injecting *all* skills from my ~260-skill registry measured ~76K tokens, ~99% of the system prompt. Curation, not hoisting, is the only sane answer.
- **Source-analysis tools** — map the tree first, then bounded line-range slices; a 2 GB file costs context only for the slice examined.
- **`web_search` / `web_fetch`** — keyless out of the box, with SSRF guarding on by default (a model-supplied URL against a local stack is a control-plane primitive).

**Server-agnostic.** The only requirement is an OpenAI-compatible endpoint: llama.cpp/llama-swap, Ollama, vLLM, LM Studio, or a cloud provider. Optional features degrade gracefully when no local backend is present.

**Current limits:** Linux + systemd-user + NVIDIA validated; Windows 11 validated, macOS untested. Apache-2.0, zero telemetry, one install script.

Repo: https://github.com/touay001/pi-stack
Live site + demo videos: https://touay001.github.io/pi-stack-site/

Feedback welcome, especially from anyone running pi against local models. I'm curious which extensions you'd want as first-class pi features and which should stay stack-local.