# llama-swap Tray Manager

A lightweight PyQt6 system-tray application that wraps [llama-swap](https://github.com/Mozilla-Ocho/llama-swap)'s HTTP control API into a visual model-management UI.

## TL;DR Quick Start

```bash
cd tools/llamaswap-tray
pip install -r requirements.txt    # PyQt6 + python-dbus + coloredlogs
./tray_app.py                      # defaults → http://127.0.0.1:8080
```

Make sure `llama-swap` is running (`systemctl --user status llama-swap`) first.

## Features

- System tray icon with connected/disconnected/busy states
- Click any unloaded model → auto-unloads currently loaded one(s), loads target
- Idle Unload button → free ALL VRAM manually (with confirmation dialog)
- Auto-refresh timer polls `/v1/models` every N seconds (configurable via settings.json)
- KDE Plasma toast notifications via python-dbus → fallback to subprocess notify-send
- Settings persist across sessions in ~/.config/pi-stack/settings.json
- Light/dark/auto themes respecting Kvantum/system palette
- Keyboard shortcut Ctrl+Shift+M toggles window visibility
- Double-click tray icon toggles hidden/minimized/restored
- Graceful shutdown stops timers cleanly before exit

## Architecture

```
tray_app.py          ← entry-point script + QApplication init + main logic classes
notifier.py          ← KDE plasma toast abstraction layer
api_client.py        ← urllib-based llama-swap HTTP wrapper
settings.json        ← user preferences (~/.config/pi-stack/)
```

Single consolidated module keeps concerns separated without fragmenting into many small files. Lightweight footprint while maintaining clean separation.

## Requirements

| Package | Required? | Purpose |
|---|---|---|
| **PyQt6** | Yes | Qt UI framework (system tray, dialogs, widgets) |
| python-dbus | Optional | Native KDE Plasma toast notifications; falls back to `notify-send` |
| coloredlogs | Optional | Colored console logs; falls back to plain `logging` formatter |

Pin dependencies:
```bash
pip freeze > requirements.txt
```

Distro-package alternatives:
```bash
pacman -S pyqt6 python-dbus     # Arch / CachyOS
apt   install python3-pyqt6      # Debian / Ubuntu
dnf   install python3-PyQt6      # Fedora / RHEL
zypper install libQt6Widgets6   # openSUSE
```

## Usage

### Direct execution
```bash
cd tools/llamaswap-tray
./tray_app.py                     # defaults: http://127.0.0.1:8080
./tray_app.py --verbose           # debug-level logs
./tray_app.py --theme dark        # force dark mode
./tray_app.py --server http://my-rig.local --port 9000
```

### Environment variables
```bash
export LLAMA_SWAP_SERVER=http://127.0.0.1
export LLAMA_SWAP_PORT=8080
./tray_app.py
```

### As daemon service
```bash
nohup ./tray_app.py > /dev/null 2>&1 &
```

### With systemd unit template
Use bundled systemd generator script:
```bash
python generate_systemd_unit.py --user
systemctl --user enable llamaswap-tray.service
systemctl --user start llamaswap-tray.service
```

## Configuration

Settings persist at `~/.config/pi-stack/settings.json`:

```json
{
  "server": "http://127.0.0.1",
  "port": 8080,
  "theme": "auto",                // auto | light | dark
  "refresh_interval_ms": 5000,    // 1000–60000
  "verbose": false,
  "daemon_mode": false
}
```

Edit or delete this file to reset to defaults.

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| Ctrl+Shift+M | Toggle main-window visibility |
| F5 | Force refresh from server |
| Alt+F4 | Quit application |

## How It Works

The tray app polls `/v1/models` from llama-swap every N seconds (default 5 s) and builds two lists:

| List | Source | Action |
|---|---|---|
| Loaded models | Models currently resident in VRAM | Clicking another unloaded model triggers auto-unload + load cycle |
| Unloaded models | Known weights not currently loaded | Double-click loads immediately |

All requests go through `api_client.py`'s thin urllib wrapper — no third-party HTTP library needed.

Notifications use `python-dbus` when KDE Plasma is available, falling back to `notify-send` subprocess calls otherwise.

## Systemd Unit Generator

Bundled script creates a ready-to-install `--user` service:

```bash
python generate_systemd_unit.py --user
# Outputs ~/.config/systemd/user/llamaswap-tray.service
systemctl --user enable llamaswap-tray.service
systemctl --user start llamaswap-tray.service
```

Customize via flags:
```bash
python generate_systemd_unit.py --user --port 9000 --server my-rig.local --verbose
```

## Requirements

Start llama-server in another terminal before launching this tool:
```bash
llama-server -m models/Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf \
             --port 8080 --ctx-size 4096
```

The tray app will discover all loaded/unloaded models automatically.

## Changelog

| Version | Notes |
|---|---|
| 0.1.0 | Initial release — core tray icon, model list, idle unload, toast notifications |

## Development

- All source lives under this directory; no build step required.
- Run tests manually by launching each module independently:
  ```bash
  python api_client.py          # Smoke-test the HTTP wrapper
  python notifier.py            # Test notification path
  ./tray_app.py                 # Full GUI session
  ```
- Logs are written to stderr at INFO level by default; pass `--verbose` for DEBUG-level detail including raw JSON responses from llama-swap.

## License

Same license as pi-stack parent project. See root `LICENSE` file.

## Contributing

Bug reports and patches welcome — see the main repo's contribution guidelines.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Server unreachable" banner | llama-swap isn't responding on the configured host/port | Start it: `systemctl --user start llama-swap`; verify port matches `settings.json` |
| No toast notifications | Neither dbus nor notify-send available | Install one: `pacman -S python-dbus` or `pacman -S libnotify` |
| Blank/black window after theme switch | Stale cached palette state | Delete `~/.config/pi-stack/settings.json`, restart |
| Tray icon missing on Wayland/KDE | Session lacks DBus activation entry | Ensure unit generator ran and systemd user services aren't masked |
| Crash on startup | Missing dependency or incompatible Qt version | Run with `--verbose`, check Python ≥ 3.10, PyQt6 ≥ 6.5
