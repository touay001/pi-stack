#!/usr/bin/env python3
"""Pi-shaped workload stress test: multi-turn, large code context, long generations.

Reproduces the live-session shape that produced 'CUDA error: an illegal
memory access' crashes and permanent '/'-wall bricking (2026-08-21).

Usage: stress-probe.py <model> [turns]
Exit code 0 = all turns clean, 1 = wall or crash detected.
"""
import glob, json, re, sys, urllib.request, urllib.error

LLAMA_SWAP = "http://127.0.0.1:8080/v1/chat/completions"
WALL_RE = re.compile(r"(.)\1{29,}")
CODE_DIR = "/home/akram/Projects/pi-stack/extensions/pi/context-budget"
PAYLOAD_CAP = 60000  # chars ≈ 15k tokens

FOLLOWUPS = [
    "Which components form the budget state machine, and what are its transitions?",
    "Analyze the token estimation tiers and their accuracy tradeoffs.",
    "What happens at CRITICAL budget state? Trace the exact call chain.",
    "Review the ledger anchoring logic for edge cases.",
    "Summarize the extension entry points and hook wiring.",
    "Now re-examine the layer fallback chain for correctness.",
]

def load_payload():
    parts = []
    for f in sorted(glob.glob(f"{CODE_DIR}/*.ts")):
        parts.append(f"=== {f} ===\n{open(f).read()}")
    text = "\n\n".join(parts)
    return text[:PAYLOAD_CAP]

def gen(model, messages, mt=1024):
    body = json.dumps({
        "model": model, "stream": False, "max_tokens": mt,
        "temperature": 0.5, "top_p": 0.95, "messages": messages,
    }).encode()
    req = urllib.request.Request(LLAMA_SWAP, data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        d = json.loads(r.read())
    m = d["choices"][0]["message"]
    return (m.get("reasoning_content") or ""), (m.get("content") or "")

def main():
    model = sys.argv[1]
    turns = int(sys.argv[2]) if len(sys.argv) > 2 else 6
    payload = load_payload()
    print(f"model: {model} | payload: {len(payload)} chars | turns: {turns}")
    messages = [{
        "role": "user",
        "content": ("Here is the source of a context budget manager extension "
                    "(TypeScript, pi agent runtime):\n\n" + payload +
                    "\n\nAnalyze its architecture in detail."),
    }]
    bad = False
    for t in range(turns):
        if t > 0:
            messages.append({"role": "user", "content": FOLLOWUPS[(t - 1) % len(FOLLOWUPS)]})
        ctx = sum(len(m["content"]) for m in messages)
        try:
            reasoning, content = gen(model, messages)
        except Exception as e:
            print(f"  turn {t+1}: CRASH/ERROR after ~{ctx//4} tok ctx: {e}")
            bad = True
            break
        out = reasoning + content
        w = WALL_RE.search(out)
        if w:
            print(f"  turn {t+1}: WALL ({w.group(1)!r} x{len(w.group(0))}) "
                  f"r={len(reasoning)} c={len(content)} ctx~{ctx//4}tok")
            bad = True
            break
        print(f"  turn {t+1}: clean  r={len(reasoning)} c={len(content)} ctx~{ctx//4}tok")
        messages.append({"role": "assistant", "content": content or reasoning[:500]})
    print("verdict:", "FAIL (wall/crash)" if bad else "PASS (all turns clean)")
    return 1 if bad else 0

if __name__ == "__main__":
    sys.exit(main())
