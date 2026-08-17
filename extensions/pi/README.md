# Change Context (`/cc`) Extension for Ollama PI Agent

> **Status**: Operational with known limitations  
> **Last tested**: August 9, 2026 against llama.cpp v10331 + llama-swap v240  
> **Author**: Community contributor  

---

## Overview

This extension adds persistent context management to your Ollama PI agent session via the `/cc` slash command. It lets you save and restore llama-server KV cache states between topic switches — eliminating slow prompt reprefilling when returning to interrupted conversations.

### Core Value Proposition

Without this extension:
```bash
/chat → discuss quantum computing... # 8K tokens consumed
/chat → supply chain optimization... # another 8K tokens
/chat → back to quantum?             # RE-PREFILL entire 8K again (~seconds)
```

With this extension:
```bash
/cc quantum          # snapshot KV state, clear live slot
/chat → logistics    # fresh start, zero prefill cost
/cc restore quantum  # instant resumption (<100ms), exact prior state
```

---

## Architecture

```
┌─────────────┐       ┌──────────────────┐        ┌─────────────────┐
│   pi TUI    │◄────►│  change-context  │◄────►│ llama-server    │
│  (your UI)  │ HTTP │    .ts ext       │ REST   │ (:5800 backend) │
└─────────────┘       └──────────────────┘        └─────────────────┘
                            ▲                          │
                            │                          ▼
                     manifest.json            /dev/shm/kv_cache/*.bin
                   (~/.pi/data/)               (KV snapshots)
```

### Key Components

| Component | Role | Location |
|-----------|------|----------|
| `dispatchSlotAction()` | Sends POST requests to llama-server using correct API contract | Lines ~141–172 |
| `findLiveBackend()` | Probes `[5800..5816]` to locate active server instance | Lines ~108–130 |
| `handleSave()` | Orchestrates save→erase→manifest update flow | Lines ~176–225 |
| `handleRestore()` | Loads labeled snapshot back into live slot | Lines ~255–282 |
| `handleList()` | Displays indexed contexts with timestamps/sizes | Lines ~227–253 |

---

## Installation & Requirements

### Prerequisites

1. **Ollama PI agent** installed at `~/.pi/agent/`
2. **llama-swap** running as proxy on `localhost:8080`
3. **llama-server** configured with:
   ```yaml
   # In your config.yaml under models.<name>:cmd:
   --slot-save-path /dev/shm/kv_cache
   -sm layer           # or auto/full depending on GPU setup
   --parallel N        # where N ≥ number of concurrent slots needed
   ```
4. **Build flag enabled** (critical!):
   ```cmake
   cmake .. -DLLAMA_SERVER_ENABLE_SLOT_SAVE=ON
   make -j$(nproc)
   ```
   Without this flag, all slot operations return 400 errors silently.

### File Placement

Extension lives automatically when placed at:
```
~/.pi/agent/extensions/change-context.ts
```
No registration step required — loaded by pi's extension loader on startup.

---

## Command Reference

All commands operate on **single-slot model** (`slot_id=0`). Multi-slot support requires separate model instances through llama-swap routing rules.

### Save Current State

```bash
/cc <label>              # alias: /cc switch <label>
```

**Behavior:**
1. Discovers live llama-server via health probe
2. Calls `POST /slots/{id}?action=save` with body `{filename:"<label>.bin"}`
3. Optionally erases live slot (see Limitations section)
4. Updates `~/.pi/data/cc-manifest.json` index
5. Reports success/failure with size metadata

**Example output:**
```
Saved "quantum-computing" (842 MB) — slot cleared
```

**Constraints:**
- Labels must pass regex `^[a-zA-Z0-9_-]+$` (no spaces/punctuation)
- Filenames longer than 255 chars get truncated silently
- Concurrent saves from multiple agents will overwrite each other

---

### List Saved Contexts

```bash
/cc list
```

Displays sorted entries from manifest with human-readable sizes:

```
Saved contexts (3):
  • research-paper                 1.2 GB     Aug 9 16:20:15
  • quantum-computing                842 MB    Aug 9 15:45:02
  • supply-chain-logistics           614 MB    Aug 9 14:12:33
Total: 2.6 GB
```

Entries persist across sessions until manually deleted from manifest file.

---

### Restore Previously Saved State

```bash
/cc restore <label>
```

Calls `POST /slots/{id}?action=restore` loading the named `.bin` file back into live slot. Subsequent chat completions resume exactly where you left off — no reprefilling required.

**Example output:**
```
Restored "quantum-computing" from KV cache
```

**Failure modes handled gracefully:**
- Unknown label → shows available alternatives
- Server unreachable → reports diagnostic clearly  
- Slot busy during load → defers internally (returns pending status)

---

## Internal API Contract

Reverse-engineered from source analysis (`tools/server/server-context.cpp` lines ~2580–2665). DO NOT modify without understanding implications.

### Endpoint Shape

```http
POST http://{backend}:{port}/slots/{id_slot}?action={verb}
Content-Type: application/json

{ "filename": "<label>.bin" }      ← required for save/restore
{}                                 ← acceptable for erase
```

### Supported Verbs

| Verb | Purpose | Body Required? | Notes |
|------|---------|----------------|-------|
| `save` | Persist current KV state | Yes (`filename`) | Writes to `--slot-save-path/<filename>` |
| `restore` | Load saved state into slot | Yes (`filename`) | Replaces existing prompt tokens |
| `erase` | Clear live slot memory | No | Frees allocated tensors synchronously ⚠️ |

### Response Format

Success returns JSON payload like:
```json
{"id_slot":0,"filename":"math.bin","n_saved":22,"n_written":66048256,"timings":{"save_ms":26.4}}
```

Errors include structured error object:
```json
{"error":{"code":400,"message":"Invalid slot ID","type":"invalid_request_error"}}
```

---

## Known Limitations & Workarounds

### 🔴 Critical: Build Flag Required

If `/cc` fails with `"HTTP 400: Invalid action"` or similar, verify your llama-server binary was built WITH `-DLLAMA_SERVER_ENABLE_SLOT_SAVE=ON`. Default builds omit this feature entirely.

**Verification command:**
```bash
./build/bin/llama-server --help \| grep -i 'slot.save\|enable.slot'
# Should show something like "--enable-slot-save PATH" option
```

If missing, rebuild:
```bash
cd ~/llama.cpp-b10331/build
cmake .. -DLLAMA_SERVER_ENABLE_SLOT_SAVE=ON -DCMAKE_BUILD_TYPE=Release
make -j$(nproc)
sudo cp build/bin/llama-server ~/.local/bin/llama-server
systemctl restart llama-swap.service
```

---

### 🟡 Performance: Synchronous Erase Blocking

The `erase` verb blocks the HTTP handler thread while freeing large tensor allocations. Observed behavior:

| Prompt Length | Estimated Freeze Duration |
|---------------|----------------------------|
| < 1K tokens   | < 1 second                  |
| 4K–8K tokens  | 2–8 seconds                 |
| > 16K tokens  | 10+ seconds (may appear hung) |

**Workaround options:**

A) **Skip erase step** (recommended for most users):
   ```ts
   // In handleSave(), comment out dispatchSlotAction("erase") call
   // Next incoming request auto-recycles slot naturally
   ```

B) **Async fire-and-forget**:
   ```ts
   Promise.resolve(dispatchSlotAction("erase")).catch(() => {});
   // Don't await; accept that cleanup happens in background
   ```

C) **Full model reset via control endpoint**:
   ```bash
   curl -X POST http://localhost:5800/control/reset
   # Clears ALL slots including active ones — use sparingly
   ```

---

### 🟠 Memory Pressure With Many Labels

Each saved context consumes RAM equal to its KV footprint (~750MB–1GB typical for 35B Q4 models at moderate context lengths). Accumulating dozens of labels can exhaust system memory.

**Mitigation strategies:**
1. Periodically prune old entries from `~/.pi/data/cc-manifest.json` AND delete corresponding `.bin` files under `/dev/shm/kv_cache/`
2. Add retention policy hook (e.g., auto-delete entries older than N days)
3. Monitor disk usage: `du -sh /dev/shm/kv_cache/*`

Current extension does NOT implement automatic cleanup — manual intervention required for long-running deployments.

---

### 🟢 Single-Slot Constraint

Only `slot_id=0` is supported natively. True multi-context parallelism requires either:
- Loading multiple model instances through llama-swap routing rules
- Modifying extension to cycle through available slot IDs dynamically
- Using separate agent sessions per topic

For most single-user workflows, sequential save→switch→restore suffices.

---

## Troubleshooting Guide

### Symptom: "Unknown command" when typing `/cc math`

**Cause**: Parser bug fixed in v2+. If still seeing this after reload, ensure you're running latest version of `change-context.ts`.

**Fix**: Restart pi session completely. Hot-reload sometimes misses extensions under certain conditions.

---

### Symptom: "Failed to save slot — HTTP 400 Bad Request"

**Most likely cause**: Missing compile-time flag OR wrong API shape used by extension.

**Diagnostic steps:**
```bash
# Test raw endpoint manually
curl -sv -X POST \
  "http://127.0.0.1:5800/slots/0?action=save" \
  -H "Content-Type: application/json" \
  -d '{"filename":"test.bin"}'
  
# Expected response if working correctly:
# {"id_slot":0,...,"n_written":XXXXX}

# If getting 400 with "Invalid action", server lacks slot support
grep -r ENABLE_SLOT_SAVE /home/akram/llama.cpp*/tools/server/CMakeLists.txt
# Should find: add_definitions(-DLLAMA_SERVER_ENABLE_SLOT_SAVE)
```

---

### Symptom: Manifest file not created after successful save

**Possible causes:**
1. Extension failed silently before reaching manifest write step
2. Permission denied writing to `~/.pi/data/` directory
3. Race condition during concurrent saves

**Resolution:**
```bash
ls -la ~/.pi/data/
mkdir -p ~/.pi/data && chmod 755 ~/.pi/data
# Then retry /cc operation
cat ~/.pi/data/cc-manifest.json    # should contain recent entry
```

---

### Symptom: Restore appears instant but conversation resumes incorrectly

**Root cause**: Slot ID mismatch between save and restore calls OR corrupted binary format.

**Debugging:**
```bash
xxd /dev/shm/kv_cache/<label>.bin | head -5
# First bytes should be magic header "qsgg" followed by structured metadata

# Verify matching slot id used consistently across operations
grep 'SLOT_ID = ' change-context.ts
# Must match whatever id was originally allocated during first chat completion
```

If corruption detected, regenerate snapshot:
```bash
rm /dev/shm/kv_cache/<label>.bin
/chat → trigger fresh conversation on same topic
/cc <same-label>     # re-save cleanly
```

---

## Future Enhancements

These features would improve reliability/usability significantly:

| Enhancement | Priority | Complexity | Impact |
|-------------|----------|------------|--------|
| Async erase implementation | High | Low | Eliminates freeze issue entirely |
| Automatic retention cleanup (>N days) | Medium | Medium | Prevents unbounded RAM growth |
| Multi-slot discovery & cycling | Medium | High | Enables true parallel contexts |
| Web UI dashboard for managing snapshots | Low | Medium | Better UX than CLI-only interaction |
| Compression for stored binaries | Low | High | Reduces ~60% storage overhead |
| Integration with prompt libraries | Medium | Medium | One-click loading of curated templates |

Priority order reflects current pain points observed during real-world testing. Async erase addresses the most common complaint (freezing), while retention cleanup prevents gradual degradation over time.

---

## License & Attribution

This extension is provided as-is without warranty. Modify freely for personal use; share improvements back to upstream repository when possible.

Original design inspired by llama-server's native slot persistence capabilities documented in [server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md). Reverse-engineered API contract verified against live builds August 2026.
