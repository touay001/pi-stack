# Changelog

All notable changes to pi-stack are recorded here.

## Unreleased

### State gates and security hardening

- **State gates, Phase A** (`1d90096`): mirror-only, off by default. Blocks `progress` `start`/`complete` when dependencies are unmet, via a new `state-gates` component and a pure `evaluateGate` core. `readProgressMirror` and `mirrorPathForSessionFile` are now exported from `progress-buffer`; gates are configured in the context-budget config.
- **State gates, Phase B** (`c58829f`): opt-in `evidence` rule (blocks completing an in-progress step with no successful `tool_result` since its start, derived from the session branch) and `artifact` rule (restricts `edit`/`write` to declared artifacts while a step is in progress). Both fail open on missing anchors or evidence. Default rules are unchanged (`["deps"]`); gates stay off by default.
- **Gates test coverage** (`370840e`): 31 new tests — wrapper tests against the real `readProgressMirror`, core edge cases (empty steps, self-dependencies, duplicate/non-finite ids, multiple in-progress steps), and perf guardrails (observed medians: disabled 0.000 ms, deps 0.142 ms, artifact 0.072 ms, evidence worst case 0.112 ms).
- **Security hardening** (`1d90096`): cap the DuckDuckGo body read, `0700`/`0600` payload recordings, drop `eval` from `install.sh`'s `run()`, redact secret-like environment values from sidecar snapshots, and git-ignore `.env*`, SQLite/DB artifacts, and reply-to-pi drafts.

### Repo graph

- **One-command repo graph** (`ebd7acc`): `scripts/repo-graph.py` reads every `git ls-files` entry once and builds a structural graph (file nodes with sha256/symbols/headings, inverted symbol index, deduplicated imports/tests/links edges). Output goes to `.cache/repo-graph.json` or loads into the kernel as `_ctxstore_repo_graph`. Documented in `docs/repo-graph.md`.
- **`/create-graph` skill** (`51276d0`): builds the graph and loads it into the kernel in one procedure, with freshness verification.
- **Routing rule** (`b738752`, `ea7bfeb`): structural questions query `_ctxstore_repo_graph`; behaviour questions use `read_file_chunk` on the file:line the graph points at. Measured: 0.33 s build, 97–167-byte graph queries vs. a 1.52 MB scan without the graph.

### Progress buffer

- **`verify` action** (`53558eb`): a best-effort `verify(id)` that `stat()`s recorded artifact paths relative to the session `cwd` and records an optional `verification` record (`present | missing | none | unchecked`, `checkedAt`, `missing`) on the step. It never changes the reported status and never blocks `complete`; the record is cleared when a new artifact is recorded or a done step is reopened. `mirrorAgeMs` and `isMirrorStale` are exported so readers can derive freshness from `updatedAt` (last mutation, no heartbeat). Old mirrors without `verification` remain valid.
