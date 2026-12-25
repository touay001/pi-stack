## UIGraph

If your change adds or changes API endpoints, database schemas, calls to other services, or a flow shown in a diagram, read `.uigraph/AGENTS.md` and follow it.

## Repo graph routing

- **Structural** ("where is X defined", "what imports Y", "which tests cover Z", blast radius): query `_ctxstore_repo_graph` via `context_store query` — summaries only, never dump the graph into context.
- **Preflight:** `context_store list` must show `repo_graph`. If missing, or the tree changed since `meta["built_at"]`, rebuild first via `/create-graph`.
- **Behaviour** ("how does X work?"): `read_file_chunk` on the `file:line` the graph points at. Never answer behaviour from the graph, and never `read_file_chunk`-scan the repo when a graph query suffices.