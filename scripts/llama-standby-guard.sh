#!/usr/bin/env bash
# llama-standby-guard — ExecStartPre for llama-cpp.service (standby :5804).
#
# Mirror of llama-handoff: llama-handoff stops THIS service before a llama-swap
# model spawns; this guard unloads llama-swap's resident models before the
# standby starts. Without it, starting the standby while llama-swap holds a
# model cudaMalloc-OOMs and the unit drops to failed after ~2 s.
#
# No-op when llama-swap is down or idle (curl fails → skip straight to start).
if curl -s -m 5 -X POST http://127.0.0.1:8080/api/models/unload >/dev/null 2>&1; then
    # wait (≤25 s) for the graceful unload (llama-swap unloadTimeout: 15) to
    # drain /running — SIGTERM + VRAM release take a few seconds
    for _ in $(seq 1 25); do
        [ "$(curl -s -m 2 http://127.0.0.1:8080/running 2>/dev/null)" = '{"running":[]}' ] && break
        sleep 1
    done
fi
sleep 1   # let the NVIDIA driver finish releasing VRAM
exit 0
