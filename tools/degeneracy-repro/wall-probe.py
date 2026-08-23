#!/usr/bin/env python3
"""Minimal-trigger wall probe. Usage: wall-probe.py <model> [runs-per-prompt]"""
import json, re, sys, urllib.request

LLAMA_SWAP = "http://127.0.0.1:8080/v1/chat/completions"
WALL_RE = re.compile(r"(.)\1{29,}")

PROMPTS = [
    "analyse code in /home/akram/Projects/pi-stack/extensions/pi/context-budget/",
    "analyse code in /home/akram/Projects/pi-stack/extensions/pi/",
    "analyse code in /home/akram/Projects/pi-stack/scripts/",
    "analyse code in /tmp/foo/",
    "/home/akram/Projects/pi-stack/extensions/pi/context-budget/",
    "analyze code in /home/akram/Projects/pi-stack/extensions/pi/context-budget/",
    "read the code in /home/akram/Projects/pi-stack/extensions/pi/context-budget/",
    "analyse code in /home/akram/Projects/pi-stack/extensions/prime/progress-buffer.ts",
]

def gen(model, text):
    body = json.dumps({
        "model": model, "stream": False, "max_tokens": 48,
        "temperature": 0.5, "top_p": 0.95,
        "messages": [{"role": "user", "content": text}],
    }).encode()
    req = urllib.request.Request(LLAMA_SWAP, data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        d = json.loads(r.read())
    m = d["choices"][0]["message"]
    return (m.get("reasoning_content") or "") + (m.get("content") or "")

def main():
    model = sys.argv[1]
    runs = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    print(f"model: {model}, {runs} runs/prompt")
    for p in PROMPTS:
        walls = 0
        sample = ""
        for _ in range(runs):
            try:
                out = gen(model, p)
            except Exception as e:
                print(f"  ERROR {e}")
                walls = -1
                break
            if WALL_RE.search(out):
                walls += 1
                sample = out[:40]
        tag = f"{walls}/{runs}" if walls >= 0 else "ERR"
        print(f"  {tag:5s} {p[:72]!r}" + (f"  {sample!r}" if walls > 0 else ""))

if __name__ == "__main__":
    main()
