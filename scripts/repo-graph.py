#!/usr/bin/env python3
"""Build a kernel-resident repo graph in ONE pass — no chunking.

Reads every `git ls-files` entry exactly once (Python open, not
read_file_chunk), extracts structure, and returns a JSON-able dict:

    {
      "meta":    {root, built_at, file_count, symbol_count, edge_count, skipped},
      "files":   {path: {kind, lines, bytes, sha256, symbols: [...],
                         headings?: [...], keys?: [...]}},   # TS/MD/JSON only
      "symbols": {name: [{file, kind, line}]},             # inverted index
      "edges":   [{from, to, kind}]   # imports | tests | links
    }

Usage:
    python3 scripts/repo-graph.py [--root .] [--out .cache/repo-graph.json]

The CLI prints a compact summary and (by default) writes the full graph to
`--out` for inspection. To load it into the persistent IPython kernel, use
`context_store save` with:

    import importlib.util, json
    spec = importlib.util.spec_from_file_location("repo_graph", "scripts/repo-graph.py")
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    _ctxstore_repo_graph = m.build_graph(".")

After that, query with `context_store query` (e.g. symbol lookups, import
edges) and use `read_file_chunk` only for the individual files the graph
points at. Re-run the command whenever the tree changes — the graph is a
snapshot, not a live index.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import os
import re
import subprocess
import sys

SKIP_BASENAMES = {"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"}
SKIP_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".svg", ".woff",
    ".woff2", ".ttf", ".mp3", ".mp4", ".jsonl", ".zip", ".gz",
}

# --- TS/JS extraction (structural, regex-level; not a full parser) ----------

IMPORT_RE = re.compile(
    r"""(?:import\s+(?:[^'"]*?\sfrom\s+)?|export\s+(?:\*|\{[^}]*\})\s+from\s+|require\s*\(|import\s*\()
    ['"]([^'"]+)['"]""",
    re.VERBOSE,
)
DECL_RE = re.compile(
    r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?"
    r"(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
EXPORT_LIST_RE = re.compile(r"^export\s*\{([^}]+)\}", re.MULTILINE)
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$", re.MULTILINE)
MD_LINK_RE = re.compile(r"\[[^\]]*\]\(([^)#\s]+)(?:#[^)]*)?\)")

TS_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}


def _strip_ts_comments(text: str) -> str:
    """Blank out // and /* */ comments (line-preserving) so DECL_RE does not
    pick up commented-out declarations. String literals are not honoured —
    acceptable for a structural index, not a compiler."""
    out, i, n, state = [], 0, len(text), None
    while i < n:
        c = text[i]
        if state == "line":
            if c == "\n":
                state, out = None, out + ["\n"]
            else:
                out.append(" ")
            i += 1
        elif state == "block":
            if text[i : i + 2] == "*/":
                out += [" ", " "]
                i, state = i + 2, None
            else:
                out.append("\n" if c == "\n" else " ")
                i += 1
        elif text[i : i + 2] == "//":
            state, out, i = "line", out + [" ", " "], i + 2
        elif text[i : i + 2] == "/*":
            state, out, i = "block", out + [" ", " "], i + 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _resolve_import(from_file: str, spec: str, tracked: set[str]) -> str | None:
    """Resolve a relative import specifier against the tracked set."""
    if not spec.startswith("."):
        return None  # bare specifier: external package, no file edge
    base = os.path.normpath(os.path.join(os.path.dirname(from_file), spec))
    # TS sources import with a .js specifier for a .ts file (Node ESM style):
    # strip a trailing JS extension before trying source variants.
    stem = re.sub(r"\.(?:js|jsx|mjs|cjs)$", "", base)
    candidates = [base, stem, stem + ".ts", stem + ".tsx", stem + ".js", stem + ".jsx",
                  stem + ".mjs", stem + ".cjs", os.path.join(stem, "index.ts"),
                  os.path.join(stem, "index.tsx"), os.path.join(stem, "index.js")]
    for cand in candidates:
        if cand in tracked:
            return cand
    return None


def _extract_ts(path: str, text: str, tracked: set[str]) -> tuple[list[dict], list[dict]]:
    stripped = _strip_ts_comments(text)
    symbols = []
    for m in DECL_RE.finditer(stripped):
        decl = re.search(r"(function|class|interface|type|enum|const|let|var)\s+\w+", stripped[m.start():])
        symbols.append({
            "name": m.group(1),
            "kind": decl.group(1) if decl else "declaration",
            "line": stripped.count("\n", 0, m.start()) + 1,
        })
    for m in EXPORT_LIST_RE.finditer(stripped):
        for part in m.group(1).split(","):
            name = part.strip().split(" as ")[-1].strip().strip("'\"")
            if name:
                symbols.append({"name": name, "kind": "export", "line": stripped.count("\n", 0, m.start()) + 1})
    edges = []
    for m in IMPORT_RE.finditer(stripped):
        target = _resolve_import(path, m.group(1), tracked)
        if target:
            edges.append({"from": path, "to": target,
                          "kind": "tests" if path.endswith((".test.ts", ".test.tsx", ".spec.ts")) else "imports"})
    return symbols, edges


def _extract_md(path: str, text: str, tracked: set[str]) -> tuple[list[dict], list[dict], list[str]]:
    headings = [{"level": len(m.group(1)), "text": m.group(2), "line": text.count("\n", 0, m.start()) + 1}
                for m in HEADING_RE.finditer(text)]
    edges = []
    for m in MD_LINK_RE.finditer(text):
        target = os.path.normpath(os.path.join(os.path.dirname(path), m.group(1)))
        if target in tracked:
            edges.append({"from": path, "to": target, "kind": "links"})
    return headings, edges, []


def build_graph(root: str = ".") -> dict:
    root = os.path.abspath(root)
    listing = subprocess.run(["git", "-C", root, "ls-files", "-z"], capture_output=True,
                             check=True).stdout.decode()
    paths = sorted(p for p in listing.split("\0") if p)
    tracked = set(paths)
    files, symbols_index, edges, skipped = {}, {}, [], []

    for rel in paths:
        if os.path.basename(rel) in SKIP_BASENAMES or os.path.splitext(rel)[1].lower() in SKIP_EXTS:
            skipped.append(rel)
            continue
        full = os.path.join(root, rel)
        try:
            data = open(full, "rb").read()
            text = data.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            skipped.append(rel)
            continue
        ext = os.path.splitext(rel)[1].lower()
        node = {"kind": ext.lstrip("."), "lines": text.count("\n") + 1,
                "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()[:12]}
        if ext in TS_EXTS:
            syms, es = _extract_ts(rel, text, tracked)
            node["symbols"] = syms
            edges += es
        elif ext == ".md":
            headings, es, _ = _extract_md(rel, text, tracked)
            node["headings"] = headings
            edges += es
        elif ext == ".json":
            try:
                parsed = json.loads(text)
                node["keys"] = list(parsed) if isinstance(parsed, dict) else [type(parsed).__name__]
            except json.JSONDecodeError:
                node["keys"] = []
        files[rel] = node
        for s in node.get("symbols", []):
            symbols_index.setdefault(s["name"], []).append(
                {"file": rel, "kind": s["kind"], "line": s["line"]})

    # Dedupe: one file may import the same target several times (e.g. a
    # test helper re-importing after vi.resetModules()).
    edges = sorted({(e["from"], e["to"], e["kind"]): e for e in edges}.values(),
                   key=lambda e: (e["from"], e["to"], e["kind"]))
    return {
        "meta": {"root": root,
                 "built_at": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds"),
                 "file_count": len(files), "symbol_count": sum(len(v) for v in symbols_index.values()),
                 "edge_count": len(edges), "skipped": skipped},
        "files": files,
        "symbols": symbols_index,
        "edges": edges,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build a repo graph (nodes=files, edges=imports/tests/links).")
    ap.add_argument("--root", default=".", help="repo root (default: cwd)")
    ap.add_argument("--out", default=".cache/repo-graph.json", help="write full graph JSON here ('' disables)")
    args = ap.parse_args(argv)
    graph = build_graph(args.root)
    if args.out:
        out_path = os.path.join(os.path.abspath(args.root), args.out)
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as fh:
            json.dump(graph, fh, indent=1, sort_keys=True)
    print(json.dumps({"meta": graph["meta"], "out": args.out or None}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
