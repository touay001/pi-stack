#!/usr/bin/env python3
"""KDE Plasma toast notifications via python-dbus / notify-send fallback."""

from __future__ import annotations


class PlasmaNotifier:
    """Send non-blocking desktop popups through org.kde.plasmainstallableupdates."""

    def __init__(self) -> None:
        self._proxy = None
        try:
            import dbus
            bus = dbus.SessionBus()
            obj = bus.get_object(
                "org.kde.plasmainstallableupdates",
                "/StatusNotifierManager",
            )
            self._proxy = dbus.Interface(obj, "org.kde.StatusNotifierItem")
        except Exception:
            pass  # will fall back to notify-send

    def show(self, title: str, text: str, urgency: int = 1) -> bool:
        """urgency: 0=low, 1=normal, 2=critical."""
        if self._proxy is not None:
            try:
                self._proxy.ShowNotification(title, "", text, [], {}, 3000)
                return True
            except Exception:
                self._proxy = None  # retry fallback path next time

        # Fallback: notify-send binary (works on most DEs including Plasma)
        import subprocess
        try:
            subprocess.run(
                ["notify-send", "--hint=int:urgency:" + str(urgency), title, text],
                check=True, capture_output=True, timeout=2,
            )
            return True
        except FileNotFoundError:
            return False
        except Exception:
            return False


_notifier_cache: PlasmaNotifier | None = None


def get_notifier() -> PlasmaNotifier:
    global _notifier_cache
    if _notifier_cache is None:
        _notifier_cache = PlasmaNotifier()
    return _notifier_cache
