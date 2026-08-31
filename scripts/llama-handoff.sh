#!/usr/bin/env bash
# llama-handoff — single-copy VRAM guard for the llama-cpp.service standby
# server (:5804, Qwen3.8-27B, ~29.5 GB across both GPUs).
#
# Prepend to EVERY llama-swap model's cmd (llama-swap joins multi-line cmd
# blocks with spaces, so the whole upstream command arrives as "$@"):
#   cmd: |
#     /home/akram/.local/bin/llama-handoff
#     env CUDA_VISIBLE_DEVICES=0,1 .../llama-server --port ${PORT} ...
#
# What it does: blocks until llama-cpp.service has exited (systemctl stop
# waits, up to the unit's TimeoutStopSec=30), giving the spawned model the
# GPUs to itself — no cudaMalloc OOM racing the standby, regardless of which
# client (bootstrap, curl, tray widget) triggered the load. Stopping an
# already-inactive unit is a fast no-op, so it is safe on every model.
#
# systemd user units get XDG_RUNTIME_DIR, so `systemctl --user` works from
# llama-swap's spawned children.
systemctl --user stop llama-cpp.service 2>/dev/null
# give the NVIDIA driver a beat to release the standby's VRAM
sleep 2
exec "$@"
