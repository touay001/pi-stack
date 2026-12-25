# Repo graph (one command)

Build a structural graph of the whole repo in a single pass — every
`git ls-files` entry read exactly once by Python, no chunking, no LLM
summarisation. The graph lives in the persistent IPython kernel
(`_ctxstore_repo_graph`); individual files are still read on demand with
`read_file_chunk`, pointed at by the graph.

The preferred entry point is the **`/create-graph`** skill (selected via
`.skills`), which runs build + load + verify and reports freshness. The
manual procedure below is what the skill executes.

## Build + load

```bash
# Prints a summary and writes the full graph to .cache/repo-graph.json
python3 scripts/repo-graph.py
```

Then load it into the kernel with `context_store save` (name `repo_graph`):

```python
import importlib.util, os
_spec = importlib.util.spec_from_file_location(
    "repo_graph", os.path.join(os.getcwd(), "scripts/repo-graph.py"))
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)
_ctxstore_repo_graph = _mod.build_graph(".")
```

Re-run both whenever the tree changes — the graph is a snapshot, not a live
index. (The CLI alone is enough if you only want the JSON file; `--out ''`
disables the write.)

## Verify + freshness

After loading, run one sanity query — `meta` plus a known lookup, e.g.
`g["symbols"].get("evaluateGate")` — and report freshness in one line:
`meta["built_at"]`, file/symbol/edge counts, and `git rev-parse --short HEAD`.
Never claim the graph is current without saying when and where it was built.
A kernel restart wipes the kernel copy; the on-disk JSON alone is not enough.

## Routing (which tool for which question)

Codified in the repo-root `AGENTS.md`:

- **Structural** — "where is X defined?", "what imports Y?", "which tests
  cover Z?", blast radius: query `_ctxstore_repo_graph` via
  `context_store query`, summaries only. **Preflight:** `context_store list`
  must show `repo_graph`; if missing, or the tree changed since
  `meta["built_at"]`, rebuild via `/create-graph` first.
- **Behaviour** — "how does X work?": `read_file_chunk` on the `file:line`
  the graph points at. Never answer behaviour from the graph, and never
  `read_file_chunk`-scan the repo when a graph query suffices.

## What the graph contains

```json
{
  "meta":    { "root", "built_at", "file_count", "symbol_count",
               "edge_count", "skipped" },
  "files":   { "<path>": { "kind", "lines", "bytes", "sha256",
                           "symbols": [{ "name", "kind", "line" }],
                           "headings"?: [...],   // .md only
                           "keys"?: [...] } },   // .json only
  "symbols": { "<name>": [{ "file", "kind", "line" }] },
  "edges":   [{ "from", "to", "kind" }]
}
```

- **Nodes** are files. `sha256` is a 12-char prefix so staleness is visible
  at a glance.
- **Symbols** are regex-extracted declarations (`function`, `class`,
  `interface`, `type`, `enum`, `const`/`let`/`var`, plus `export { … }`
  lists) from TS/JS files, with comments blanked first. The inverted
  `symbols` index answers "where is X defined?" in one lookup.
- **Edges** (`imports` / `tests` / `links`):
  - `imports`: relative `import`/`export … from`/`require()`/dynamic
    `import()` resolved against the tracked set, including TS sources
    importing `.js` specifiers for `.ts` files. Bare specifiers (packages)
    get no edge.
  - `tests`: any import edge whose source is a `*.test.*` / `*.spec.*` file.
  - `links`: Markdown `[text](path.md)` links resolved against the tracked
    set.
  - Edges are deduplicated on `(from, to, kind)`.

## Querying (kernel-side, `context_store query`)

```python
g = _ctxstore_repo_graph
g["symbols"]["evaluateGate"]                       # where defined
[e for e in g["edges"] if e["from"] == "path/to/file.ts"]   # its imports
[e for e in g["edges"] if e["kind"] == "tests" and e["to"] == "path/to/file.ts"]
[e["from"] for e in g["edges"] if e["to"] == "path/to/file.ts"]  # importers
```

Keep queries to summaries (counts, hits, paths) — pulling whole nodes back
into context defeats the point.

## Measured (this repo, 2026-12-25)

| | Graph | `read_file_chunk` scan |
|---|---|---|
| Build | 0.33 s (one Python pass; ~300-byte summary enters context, JSON stays on disk) | — |
| Structural query | 1 `context_store query`, 97–167 bytes returned, ~0.01–0.03 ms | up to 48 KB per call, chunk stays in context |
| Repo-wide structural scan | 1 query (done at build time) | 141 calls, 1.52 MB injected |

The saving is calls *and* context: the graph lives in the kernel, not the
conversation. Behaviour questions still cost one chunk read per file — the
graph only tells you which slice to read.

## Caveats

- **Structural, not semantic.** Regex-level extraction: it finds
  declarations and imports, not call sites, type flow, or re-export chains
  beyond one hop. Treat it as a map, not ground truth for behaviour.
- **Skipped by design:** binaries/images, `package-lock.json`, and
  `*.jsonl` ledger files (listed under `meta.skipped`).
- **Snapshot.** Rebuild after edits; there is no watch mode.
- `.cache/repo-graph.json` is a generated artifact and is git-ignored.
