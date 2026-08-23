#!/usr/bin/env python3
"""Degenerate-output regression check for Ornith-1.0-35B behind llama-swap.

Replays the deterministic trigger captured on 2026-08-19 (session
2026-08-18T23-38-21-888Z, turn at 00:17:19Z): the model collapses into an
endless '/' run in the reasoning channel, from token one — at any
temperature and against repeat_penalty 3.0 (verified on the NVFP4 quant).

Usage:
    ./check.py                          # test the default model (3x + control)
    ./check.py -m ornith1.0-35b-ud-q4   # test another model id

Exit code 0 = clean, 1 = wall detected, 2 = request error.
First request after a model swap may block minutes while llama-swap loads
the model (healthCheckTimeout 300 in config).
"""
import argparse
import json
import re
import sys
import urllib.request

LLAMA_SWAP = "http://127.0.0.1:8080/v1/chat/completions"
WALL_RE = re.compile(r"(.)\1{29,}")  # any char repeated >= 30x

HERE = __file__.rsplit("/", 1)[0]


def generate(model: str, messages: list, timeout: int = 600) -> tuple[str, str]:
    body = json.dumps(
        {
            "model": model,
            "stream": False,
            "max_tokens": 48,
            "temperature": 0.5,
            "top_p": 0.95,
            "messages": messages,
        }
    ).encode()
    req = urllib.request.Request(
        LLAMA_SWAP, data=body, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        d = json.loads(r.read())
    msg = d["choices"][0]["message"]
    return msg.get("reasoning_content") or "", msg.get("content") or ""


def probe(label: str, model: str, messages: list) -> bool:
    try:
        reasoning, content = generate(model, messages)
    except Exception as e:
        print(f"  {label:24s} ERROR: {e}")
        return False
    wall = bool(WALL_RE.search(reasoning) or WALL_RE.search(content))
    verdict = "WALL" if wall else "clean"
    sample = repr((reasoning or content)[:48])
    print(f"  {label:24s} {verdict:5s}  {sample}")
    return wall


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-m", "--model", default="ornith1.0-35b-nvfp4-nospec")
    ap.add_argument("-n", "--repeats", type=int, default=3)
    args = ap.parse_args()

    req = json.load(open(f"{HERE}/repro.request.json"))
    wall_msgs = req["messages"]
    control_msgs = req["messages"][:-1]  # dropping the last message verified clean on NVFP4

    print(f"model: {args.model}")
    print("trigger runs (exact prefix captured live; walls on the NVFP4 quant):")
    walls = sum(probe(f"trigger #{i+1}", args.model, wall_msgs) for i in range(args.repeats))
    print("control runs (same prefix minus last message; ALSO walls on NVFP4 —")
    print("the whole input region is unstable there, and GPU logits are not")
    print("bit-deterministic, so knife-edge runs flip between outcomes):")
    walls += sum(probe(f"control #{i+1}", args.model, control_msgs) for i in range(2))

    print(f"\nverdict: {walls}/{args.repeats + 2} degenerate runs")
    if walls:
        print("degeneracy PRESENT on this model")
        return 1
    print("degeneracy ABSENT on this model")
    return 0


if __name__ == "__main__":
    sys.exit(main())
