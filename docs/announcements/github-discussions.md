# Built on Pi: pi-stack — a virtual-memory runtime that turns pi into a reliable development stack for small-context local models

I built a companion stack on top of pi that makes small-context local models viable for hours-long coding sessions. Everything ships as pi extensions (loaded via the package.json extensions manifest) plus a thin install layer: no forks, no core changes.

**Daily driver.** This stack is what I use for all my own work — a local Qwen4.0-35B-A3 on Strata 0.2.29. Sessions run 8+ hours (ave 150 tok/s), and a single session's total tokens can exceed 30 million — that's the regime where the failure mode below stops being theoretical.

**Core idea:** the context window is an L1 cache. Task state, progress, tool results, kernel data, and session memory live outside the prompt and page in on demand; recall is deterministic, not LLM-summarized. This attacks the failure mode every local-model user hits: after a few compactions the model is summarizing summaries of summaries, contradicting itself, and re-reading files it already read.

**What's included** (16 features; the load-bearing ones):

- Progress Buffer + `recall`: ~30-token compaction-surviving state buffer, exact-match search into archived turns
- Context-budget manager + payload recording: wire-level token accounting and per-request growth deltas
- Persistent IPython kernel (iKernel) + kernel context store: state survives between turns and across compaction
- Session summariser + learning loop: cross-session memory, failures recorded as lessons
- `.skills` manifest: per-project skill curation (my ~260-skill registry measures ~76K tokens if injected wholesale; ~99% of the system prompt)
- Source-analysis tools: map first, slice reads; huge files cost only the slice examined
- `web_search` / `web_fetch`: keyless out of the box, SSRF-guarded by default

**Server-agnostic:** any OpenAI-compatible endpoint works (llama.cpp/llama-swap, Ollama, vLLM, LM Studio, or cloud); optional features degrade gracefully without a local backend.

**Limits:** Linux + systemd-user + NVIDIA validated; Windows 11 validated, macOS untested. Apache-2.0, zero telemetry.

Repo: https://github.com/touay001/pi-stack · Live site + demos: https://touay001.github.io/pi-stack-site/

**Question for the pi folks:** which of these feel like they belong upstream in pi itself (the session summariser and payload recorder felt closest to core), and which are better kept stack-local? Happy to split any extension out if useful.