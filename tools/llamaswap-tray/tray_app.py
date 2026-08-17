#!/usr/bin/env python3
"""Main entry-point script — system tray manager + GUI widgets."""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any

try:
    from PyQt6.QtCore import Qt, QTimer
    from PyQt6.QtGui import QAction, QColor, QFont, QIcon, QPainter, QPixmap, QPalette
    from PyQt6.QtWidgets import (
        QApplication,
        QDialog,
        QHBoxLayout,
        QLabel,
        QLineEdit,
        QMainWindow,
        QMessageBox,
        QPushButton,
        QSizePolicy,
        QSpinBox,
        QVBoxLayout,
        QWidget,
    )
except ImportError:
    print("ERROR: PyQt6 required — install via pip install PyQt6")
    sys.exit(1)

from api_client import ApiError, LlamaSwapClient, ModelsResponse, ModelState
from notifier import get_notifier


# ── Logging ───────────────────────────────────────────────────────────

def configure_logging(verbose: bool = False) -> None:
    """Configure root logger with colorized console handler."""
    level = logging.DEBUG if verbose else logging.INFO
    fmt = "%(asctime)s %(levelname)-5s %(message)s"
    try:
        import termcolor
        class _ColorFormatter(logging.Formatter):
            COLORS = {logging.DEBUG: "cyan", logging.INFO: "green",
                      logging.WARNING: "yellow", logging.ERROR: "red"}
            def format(self, record):
                msg = super().format(record)
                c = self.COLORS.get(record.levelno, "")
                return termcolor.colored(msg, c) if c else msg
        h = logging.StreamHandler()
        h.setFormatter(_ColorFormatter(fmt))
    except Exception:
        h = logging.StreamHandler()
        h.setFormatter(logging.Formatter(fmt))
    logging.getLogger().setLevel(level)
    logging.getLogger().addHandler(h)


# ════════════════════════════════════════════════════════════════════════
#  Settings Panel
# ════════════════════════════════════════════════════════════════════════

class SettingsPanel(QDialog):
    """Modal dialog for configuring server connection and display preferences."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Settings")
        self.setMinimumWidth(400)
        self._build_ui()

    def _build_ui(self) -> None:
        layout = QVBoxLayout(self)

        # Server section
        srv_label = QLabel("Server:")
        srv_label.setFont(QFont("sans-serif", 9, QFont.Weight.Bold))
        layout.addWidget(srv_label)

        url_row = QHBoxLayout()
        self.server_url_input = QLineEdit()
        self.server_url_input.setText(os.environ.get("LLAMASWAP_URL", "http://127.0.0.1"))
        self.port_spinbox = QSpinBox()
        self.port_spinbox.setRange(1, 65535)
        self.port_spinbox.setValue(int(os.environ.get("LLAMASWAP_PORT", "8080")))
        url_row.addWidget(self.server_url_input)
        url_row.addWidget(self.port_spinbox)
        layout.addLayout(url_row)

        layout.addSpacing(12)

        # Model selection
        model_label = QLabel("Default Model:")
        model_label.setFont(QFont("sans-serif", 9, QFont.Weight.Bold))
        layout.addWidget(model_label)

        self.model_combo = QWidget()
        combo_layout = QHBoxLayout(self.model_combo)
        self.default_model_name_edit = QLineEdit()
        self.default_model_name_edit.setPlaceholderText("e.g., llama.cpp-cpu-q8_0.gguf")
        self.default_model_size_spin = QSpinBox()
        self.default_model_size_spin.setRange(1, 100)
        self.default_model_size_spin.setValue(8)
        self.default_model_size_spin.setSuffix(" GB")
        combo_layout.addWidget(self.default_model_name_edit)
        combo_layout.addWidget(self.default_model_size_spin)
        layout.addWidget(self.model_combo)

        layout.addStretch()

        btn_row = QHBoxLayout()
        save_btn = QPushButton("Save")
        cancel_btn = QPushButton("Cancel")
        save_btn.clicked.connect(self.accept)
        cancel_btn.clicked.connect(self.reject)
        btn_row.addStretch()
        btn_row.addWidget(save_btn)
        btn_row.addWidget(cancel_btn)
        layout.addLayout(btn_row)

    def get_values(self) -> dict[str, str | int]:
        return {
            "server": self.server_url_input.text(),
            "port": self.port_spinbox.value(),
            "model_name": self.default_model_name_edit.text(),
            "model_size_gb": self.default_model_size_spin.value(),
        }


# ════════════════════════════════════════════════════════════════════════
#  Status Display Widget
# ════════════════════════════════════════════════════════════════════════

class StatusWidget(QWidget):
    """Compact status indicator showing GPU utilization and temperature."""

    temp_changed = Qt.Signal(float)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setFixedHeight(22)
        self.cpu_usage = 0.0
        self.gpu_temp = 0.0
        self._update_display()

    def update_status(self, cpu_pct: float, gpu_temp_c: float) -> None:
        self.cpu_usage = min(cpu_pct, 100.0)
        self.gpu_temp = max(gpu_temp_c, 0.0)
        if abs(self.gpu_temp - self.prev_gpu_temp) > 1.0 or not hasattr(self, 'prev_gpu_temp'):
            self.temp_changed.emit(self.gpu_temp)
            self.prev_gpu_temp = self.gpu_temp
        QTimer.singleShot(100, lambda: self.update())

    def paintEvent(self, event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = self.rect()

        # CPU usage bar (left portion)
        cpu_width = int(rect.width() * (self.cpu_usage / 100.0))
        cpu_color = QColor(60, 130, 246) if self.cpu_usage < 70 else QColor(234, 88, 12)
        painter.fillRect(0, 0, cpu_width, rect.height(), cpu_color)

        # Temperature overlay on right side
        temp_ratio = max((self.gpu_temp - 40.0) / 60.0, 0.0)
        temp_color = QColor.fromRgbF(temp_ratio, 0.8 - temp_ratio * 0.5, 0.2, 0.7)
        painter.fillRect(cpu_width, 0, rect.width() - cpu_width, rect.height(), temp_color)

        # Text labels
        font = QFont("monospace", 9)
        painter.setFont(font)
        text_rect = QRectF(0, 0, rect.width(), rect.height())
        painter.drawText(text_rect, Qt.AlignmentFlag.AlignCenter, f"CPU:{int(self.cpu_usage)}% T:{int(self.gpu_temp)}C")


# ════════════════════════════════════════════════════════════════════════
#  Main Window
# ════════════════════════════════════════════════════════════════════════

class MainWindow(QMainWindow):
    """Main application window managing models list and actions."""

    def __init__(self, client: LlamaSwapClient, notifier=None):
        super().__init__()
        self.client = client
        self.notifier = notifier
        self.setWindowTitle("LlamaSwap Manager")
        self.setMinimumSize(600, 400)
        self.models = []
        self.selected_idx = -1
        self.refresh_action_triggered = False
        self._build_ui()
        self.load_models()

    def _build_ui(self) -> None:
        central_widget = QWidget()
        setCentralWidget(central_widget)
        main_layout = QVBoxLayout(central_widget)

        title_label = QLabel("Available Models:")
        title_font = QFont("sans-serif", 12, QFont.Weight.Bold)
        title_label.setFont(title_font)
        main_layout.addWidget(title_label)

        spacer_item = QSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        spacer_item.changeSize(QSizePolicy.Policy.Expanding, 5)

        model_list_widget = QListWidget()
        model_list_widget.itemDoubleClicked.connect(self.on_model_double_clicked)
        main_layout.addWidget(model_list_widget)

        action_buttons = [
            ("Unload Selected", self.unload_selected),
            ("Load Default Model", self.load_default),
            ("Refresh List", self.refresh_list),
            ("Settings...", self.open_settings),
            ("Exit", self.close_app),
        ]

        for label_text, handler in action_buttons:
            btn = QPushButton(label_text)
            btn.clicked.connect(handler)
            main_layout.addWidget(btn)

        self.status_bar = self.statusBar()
        self.status_bar.showMessage("Ready — connect to server via Settings.")

    def load_models(self) -> None:
        try:
            response = self.client.get_models()
            self.models = response.data if isinstance(response, ModelsResponse) else response
            self.refresh_list()
        except ApiError as e:
            logging.error(f"Failed to fetch models: {e}")
            self.status_bar.showMessage(f"Connection failed: {str(e)[:50]}")

    def refresh_list(self) -> None:
        try:
            response = self.client.get_models()
            new_models = response.data if isinstance(response, ModelsResponse) else response
            self.models = new_models
            self.populate_model_list(new_models)
            self.status_bar.showMessage(f"Updated at {datetime.now().strftime('%H:%M')}")
        except ApiError as e:
            logging.warning(f"Refresh error: {e}")
            self.status_bar.showMessage(f"Update failed: {str(e)[:50]}")

    def populate_model_list(self, models_data: list[dict]) -> None:
        from PyQt6.QtWidgets import QListWidget
        list_widget = QListWidget()
        list_widget.clear()
        for m in models_data:
            name = m.get('id', 'unknown')
            size_gb = round(m.get('size', 0) / 1e9, 2)
            status = m.get('state', {}).get('running', False)
            item_text = f"{name} ({size_gb:.2f} GB) {'●' if status else '○'}"
            list_widget.addItem(item_text)
        return list_widget

    def unload_selected(self) -> None:
        idx = self.model_list.currentRow()
        if idx == -1 or not self.models:
            QMessageBox.warning(self, "Warning", "No model selected!")
            return
        model_id = self.models[idx].get('id', '')
        reply = QMessageBox.question(
            self, "Confirm Unload",
            f"Unload '{model_id}'?\nThis will free VRAM/RAM.",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        if reply != QMessageBox.StandardButton.Yes:
            return
        try:
            self.client.unloadModel(model_id)
            QTimer.singleShot(1500, lambda: self.refresh_list())
            self.status_bar.showMessage(f"Unloaded {model_id}")
        except Exception as exc:
            QMessageBox.critical(self, "Error", str(exc))

    def load_default(self) -> None:
        settings = SettingsPanel()
        if settings.exec() != QDialog.DialogCode.Accepted:
            return
        values = settings.get_values()
        default_name = values['model_name']
        if not default_name.strip():
            QMessageBox.information(self, "Info", "Please specify a default model first.")
            return
        try:
            self.client.loadModel(default_name)
            self.status_bar.showMessage(f"Loading {default_name}...")
        except Exception as exc:
            QMessageBox.critical(self, "Error", str(exc))

    def open_settings(self) -> None:
        dialog = SettingsPanel(parent=self)
        result = dialog.exec()
        if result == QDialog.DialogCode.Accepted:
            values = dialog.get_values()
            os.environ["LLAMASWAP_URL"] = values['server']
            os.environ["LLAMASWAP_PORT"] = str(values['port'])
            self.status_bar.showMessage("Settings updated. Refresh required.")

    def close_app(self) -> None:
        reply = QMessageBox.question(
            self, "Confirm Exit",
            "Close LlamaSwap Manager?",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        if reply == QMessageBox.StandardButton.Yes:
            QApplication.quit()


# ════════════════════════════════════════════════════════════════════════
#  System Tray Icon
# ════════════════════════════════════════════════════════════════════════

class TrayIcon(QSystemTrayIcon):
    """Minimal tray icon with context menu actions."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setToolTip("LlamaSwap Manager")
        self._build_menu()
        self.show()

    def _build_menu(self) -> None:
        menu = QMenu()
        show_action = QAction("Show Window", menu)
        show_action.triggered.connect(lambda: self.parent().showNormal())
        menu.addAction(show_action)

        quit_action = QAction("Quit", menu)
        quit_action.triggered.connect(QApplication.quit)
        menu.addAction(quit_action)
        self.setContextMenu(menu)


# ════════════════════════════════════════════════════════════════════════
#  Main Entry Point
# ════════════════════════════════════════════════════════════════════════

def main() -> int:
    parser = argparse.ArgumentParser(description="LlamaSwap system tray manager")
    parser.add_argument("--verbose", action="store_true", help="Enable debug logging")
    args = parser.parse_args()
    configure_logging(args.verbose)

    server_url = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1")
    port_str = os.environ.get("LLAMASWAP_PORT", "8080")
    client = LlamaSwapClient(server=server_url, port=int(port_str))

    app = QApplication(sys.argv)
    window = MainWindow(client)
    tray = TrayIcon(window)
    sys.exit(app.exec())


if __name__ == "__main__":
    raise SystemExit(main())
