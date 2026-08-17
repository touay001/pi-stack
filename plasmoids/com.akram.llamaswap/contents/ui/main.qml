/*
 * llama-swap Control — Plasma 6 system-tray applet.
 *
 * Behaviour (user spec):
 *   • Clicking any option minimises the widget back into the system tray.
 *   • Two actions: Unload (frees VRAM) and Load … (list → select → load via
 *     a 1-token chat completion; llama-swap has no load endpoint).
 *   • EVERY action requires confirmation; Cancel is a strict no-op.
 *     Confirm and Cancel both minimise the widget.
 *
 * Look & feel (user spec): one message area above the buttons; ALL buttons
 * (Load / Unload / Confirm / Cancel) share the same flat gray style via the
 * inline FlatGrayButton component — theme-aware gray, no border, subtle
 * hover/press shading.
 *
 * Polls /v1/models every 5 s; llama-swap reports "loaded" for a ready model.
 * ALWAYS ActiveStatus: a control surface must sit predictably in the tray
 * row, not jump to the hidden-icons popup when idle.
 */

import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as QQC2

import org.kde.plasma.core as PlasmaCore
import org.kde.plasma.plasmoid
import org.kde.kirigami as Kirigami

PlasmoidItem {
    id: root

    // QML XMLHttpRequest in plasmoids has no same-origin restriction
    readonly property string baseUrl: "http://127.0.0.1:8080"

    // ── state ───────────────────────────────────────────────────────────
    property var allModelIds: []
    property string loadedModel: ""
    property string modelStatus: ""
    property string serviceState: "connecting…"
    property bool busy: false

    // popup page machine: "main" | "confirmUnload" | "loadModel" | "confirmLoad"
    property string page: "main"
    property string pendingLoadId: ""

    // message area text (per page)
    readonly property string messageTitle: {
        if (page === "confirmUnload")
            return qsTr("Unload '%1' and free VRAM?").arg(loadedModel);
        if (page === "loadModel")
            return qsTr("Select a model to load:");
        if (page === "confirmLoad")
            return loadedModel !== ""
                ? qsTr("Load '%1'? This unloads '%2' first.").arg(pendingLoadId).arg(loadedModel)
                ? qsTr("Load '%1'? This unloads '%2' first.", "\n").arg(pendingLoadId).arg(loadedModel)
                : qsTr("Load '%1'?").arg(pendingLoadId);

        return loadedModel !== "" ? loadedModel : qsTr("no model loaded");
    }
    readonly property string messageDetail: {
        if (page !== "main")
            return "";
        return loadedModel !== "" && modelStatus && modelStatus !== "loaded" && modelStatus !== "running"
            ? modelStatus
            : serviceState;
    }

    // ── data ────────────────────────────────────────────────────────────
    function refresh() {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", baseUrl + "/v1/models");
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status !== 200) {
                serviceState = "llama-swap unreachable";
                loadedModel = "";
                modelStatus = "";
                return;
            }
            try {
                const models = JSON.parse(xhr.responseText).data;
                const ids = [];
                let id = "", status = "";
                for (let i = 0; i < models.length; i++) {
                    ids.push(models[i].id);
                    const v = models[i].status && models[i].status.value;
                    if (v && v !== "unloaded") { id = models[i].id; status = v; }
                }
                allModelIds = ids;
                loadedModel = id;
                modelStatus = status;
                serviceState = !id
                    ? qsTr("no model loaded")
                    : (status === "loaded" || status === "running"
                        ? qsTr("model resident")
                        ? qsTr("Model Resident")
                        : qsTr("model %1").arg(status));
            } catch (e) {
                serviceState = qsTr("unexpected response");
            }
        };
        xhr.send();
    }

    function unloadModel() {
        busy = true;
        serviceState = qsTr("Unloading…");
        const xhr = new XMLHttpRequest();
        xhr.open("GET", baseUrl + "/unload");
        xhr.timeout = 30000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            busy = false;
            refresh();
        };
        xhr.send();
    }

    function loadModel(modelId) {
        if (!modelId) return;
        busy = true;
        serviceState = qsTr("Loading '%1' …").arg(modelId);
        const xhr = new XMLHttpRequest();
        xhr.open("POST", baseUrl + "/v1/chat/completions");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 600000; // 35B loads take minutes; poll shows progress
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            busy = false;
            refresh();
        };
        xhr.send(JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 1
        }));
    }

    // ── page-machine helpers ────────────────────────────────────────────
    // Every exit path (confirm OR cancel) minimises to tray and resets.
    function minimizeToTray() {
        page = "main";
        pendingLoadId = "";
        root.expanded = false;
    }

    function confirmedUnload() {
        unloadModel();
        minimizeToTray();
    }

    function confirmedLoad() {
        const id = pendingLoadId;
        minimizeToTray();
        loadModel(id);
    }

    Component.onCompleted: {
        refresh();
        plasmoid.setAction("unload", qsTr("Unload model"), "edit-clear-all");
        _pollGpuTimer.start();
    }

    // context-menu action (convention: action_<name>) — still confirmed in-popup
    function action_unload() {
        page = "confirmUnload";
        root.expanded = true;
    }

    Timer {
        interval: 5000
        running: true
        repeat: true
        onTriggered: root.refresh()
    }

    Plasmoid.icon: "app://com.akram.llamaswap/llama-swap.png"

    // ALWAYS ActiveStatus — control surface, not status indicator (see header)
    Plasmoid.status: PlasmaCore.Types.ActiveStatus

    // ── popup: header / MESSAGE AREA / (model list) / BUTTON ROW ────────
    fullRepresentation: ColumnLayout {
        id: popup
        Layout.minimumWidth: Kirigami.Units.gridUnit * 20
        Layout.minimumHeight: Kirigami.Units.gridUnit * 8
        Layout.margins: Kirigami.Units.smallSpacing
        spacing: Kirigami.Units.smallSpacing

        // header
        RowLayout {
            Layout.fillWidth: true
            Kirigami.Icon {
                source: "app://com.akram.llamaswap/llama-swap.png"
                implicitWidth: Kirigami.Units.iconSizes.smallMedium
                implicitHeight: implicitWidth
            }
            Kirigami.Heading { text: "llama-swap"; level: 4 }
            Item { Layout.fillWidth: true }
            QQC2.BusyIndicator {
                implicitWidth: Kirigami.Units.iconSizes.smallMedium
                implicitHeight: implicitWidth
                running: root.busy
                visible: root.busy
            }
        }

        // ── spacer between icon/title and message ──────────────────────
        Item {
            implicitHeight: Kirigami.Units.gridUnit * 1.8
            Layout.fillWidth: true
        }

        // ── message area (borderless; title + detail + description) ─────
        ColumnLayout {
            Layout.fillWidth: true
            Layout.leftMargin: Kirigami.Units.largeSpacing
            Layout.rightMargin: Kirigami.Units.largeSpacing
            spacing: Kirigami.Units.smallSpacing / 2

            QQC2.Label {
                text: root.messageTitle
                font.bold: true
                font.pixelSize: Kirigami.Units.gridUnit * 0.85
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            QQC2.Label {
                visible: text !== ""
                text: root.messageDetail
                color: Kirigami.Theme.disabledTextColor
                font.pixelSize: Kirigami.Units.gridUnit * 0.75
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            QQC2.Label {
                text: qsTr("Load or unload the llama.cpp model server to control GPU memory.")
                color: Kirigami.Theme.disabledTextColor
                opacity: 0.7
                font.pixelSize: Kirigami.Units.gridUnit * 0.7
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
        }

        // ── model list (Load page only) ─────────────────────────────────
        ListView {
            visible: root.page === "loadModel"
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumHeight: Kirigami.Units.gridUnit * 6
            clip: true
            model: root.allModelIds
            delegate: QQC2.ItemDelegate {
                width: ListView.view.width
                highlighted: root.loadedModel === modelData
                contentItem: RowLayout {
                    Kirigami.Icon {
                        source: root.loadedModel === modelData ? "object-locked" : "package-install"
                        implicitWidth: Kirigami.Units.iconSizes.small
                        implicitHeight: implicitWidth
                    }
                    QQC2.Label {
                        text: modelData
                        elide: Text.ElideMiddle
                        Layout.fillWidth: true
                    }
                }
                onClicked: {
                    root.pendingLoadId = modelData;
                    root.page = "confirmLoad";
                }
            }
            QQC2.BusyIndicator {
                anchors.centerIn: parent
                running: root.allModelIds.length === 0
                visible: running
            }
        }

        Item { Layout.fillHeight: visible; visible: root.page !== "loadModel" }

        // ── floating button row (centered; offset from sides and bottom) ─
        Item {
        Layout.fillWidth: true
        Layout.bottomMargin: Kirigami.Units.largeSpacing * 2
        implicitHeight: btnRow.implicitHeight

        RowLayout {
            id: btnRow
            anchors.horizontalCenter: parent.horizontalCenter
            width: Math.min(implicitWidth, parent.width - Kirigami.Units.gridUnit * 2)
            spacing: Kirigami.Units.smallSpacing

            // main page: [Unload] [Load …]
            FlatGrayButton {
                visible: root.page === "main"
                icon.name: "edit-clear-all"
                text: qsTr("Unload")
                enabled: root.loadedModel !== "" && !root.busy
                onClicked: root.page = "confirmUnload"
            }
            FlatGrayButton {
                visible: root.page === "main"
                icon.name: "list-add"
                text: qsTr("Load …")
                enabled: !root.busy
                onClicked: {
                    root.refresh();
                    root.page = "loadModel";
                }
            }

            // confirm pages: [Cancel] [Confirm]
            FlatGrayButton {
                visible: root.page === "confirmUnload" || root.page === "confirmLoad"
                icon.name: "dialog-cancel"
                text: qsTr("Cancel")
                onClicked: root.minimizeToTray()
            }
            FlatGrayButton {
                visible: root.page === "confirmUnload"
                icon.name: "edit-clear-all"
                text: qsTr("Confirm")
                onClicked: root.confirmedUnload()
            }
            FlatGrayButton {
                visible: root.page === "confirmLoad"
                icon.name: "dialog-ok-apply"
                text: qsTr("Confirm")
                onClicked: root.confirmedLoad()
            }

            // load page: [Cancel] full width
            FlatGrayButton {
                visible: root.page === "loadModel"
                icon.name: "dialog-cancel"
                text: qsTr("Cancel")
                onClicked: root.minimizeToTray()
            }
        }
        } // floating wrapper
    }
}
