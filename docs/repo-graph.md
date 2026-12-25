# Repo graph (one command)

Build a structural graph of the whole repo in a single pass — every
`git ls-files` entry read exactly once by Python, no chunking, no LLM
summarisation. The graph lives in the persistent IPython kernel
(`_ctxstore_repo_graph`); individual files are still read on demand with
`read_file_chunk`, pointed at by the graph.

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

## Caveats

- **Structural, not semantic.** Regex-level extraction: it finds
  declarations and imports, not call sites, type flow, or re-export chains
  beyond one hop. Treat it as a map, not ground truth for behaviour.
- **Skipped by design:** binaries/images, `package-lock.json`, and
  `*.jsonl` ledger files (listed under `meta.skipped`).
- **Snapshot.** Rebuild after edits; there is no watch mode.
- `.cache/repo-graph.json` is a generated artifact and is git-ignored.
