cmake_minimum_required(VERSION 3.16)
project(com_akram_llamaswap VERSION 1.0 LANGUAGES CXX)

# ── widget content (pure-QML; nvidia-smi polled via Plasma5Support.DataSource) ──
install(FILES contents/ui/main.qml
              metadata.json
              com.akram.llamaswap.desktop
        DESTINATION plasma/applets/com.akram.llamaswap)

install(FILES ../ui/llama-swap.png
        DESTINATION plasma/applets/com.akram.llamaswap/contents/ui)

message(STATUS "=== llama-swap plasmoid ===")
message(STATUS "  Install path: plasma/applets/com.akram.llamaswap")
