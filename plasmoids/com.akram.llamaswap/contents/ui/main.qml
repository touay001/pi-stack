/*
 * llama-swap Control — Plasma 6 system-tray applet.
 *
 * Behaviour (user spec):
 *   • Clicking any option minimises the widget back into the system tray.
 *   • Two actions:
 *       – Unload: unloads the resident model and frees VRAM (GET /unload)
 *       – Load …: lists loadable models; selecting one loads it
 *         (POST /v1/chat/completions with max_tokens 1 — llama-swap has no
 *          dedicated load endpoint, a 1-token request IS the loader; the
 *          model then stays resident because globalTTL is 0)
 *   • EVERY action requires confirmation. Cancel performs NO action against
 *     llama-swap and minimises the widget.
 *
 * Structure: one popup with a small page state machine (main / confirm /
 * model list / confirm) instead of Dialog objects — dialogs are fragile
 * inside tray applets, and a page swap gives the same confirmation UX.
 *
 * Polls /v1/models every 5 s; any status other than "unloaded" counts as
 * resident (llama-swap reports "loaded" for a ready model).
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

    Plasmoid.icon: "cpu"

    // ALWAYS ActiveStatus: this is a control surface, not a passive status
    // indicator — status-driven visibility made the icon jump between the
    // tray row and the hidden-icons ("^") popup whenever no model was
    // resident, which read as "the widget disappearing". Override per-entry
    // ("Always shown / Always hidden / Shown when relevant") still possible
    // from the tray entry's own config.
    Plasmoid.status: PlasmaCore.Types.ActiveStatus


    // ── popup ───────────────────────────────────────────────────────────
    fullRepresentation: ColumnLayout {
        id: popup
        Layout.minimumWidth: Kirigami.Units.gridUnit * 20
        Layout.minimumHeight: Kirigami.Units.gridUnit * 9
        Layout.margins: Kirigami.Units.smallSpacing
        spacing: Kirigami.Units.smallSpacing

        // header (always visible)
        RowLayout {
            Layout.fillWidth: true
            Kirigami.Icon {
                source: "cpu"
                implicitWidth: Kirigami.Units.iconSizes.medium
                implicitHeight: Kirigami.Units.iconSizes.medium
            }
            Kirigami.Heading { text: "llama-swap"; level: 3 }
            Item { Layout.fillWidth: true }
            QQC2.BusyIndicator {
                implicitWidth: Kirigami.Units.iconSizes.smallMedium
                implicitHeight: implicitWidth
                running: root.busy
                visible: root.busy
            }
        }

        QQC2.Label {
            text: root.loadedModel !== ""
                ? root.loadedModel + (root.modelStatus && root.modelStatus !== "loaded" && root.modelStatus !== "running" ? "  (" + root.modelStatus + ")" : "")
                : qsTr("no model loaded")
            font.bold: root.loadedModel !== ""
            elide: Text.ElideMiddle
            Layout.fillWidth: true
        }

        QQC2.Label {
            text: root.serviceState
            color: Kirigami.Theme.disabledTextColor
            elide: Text.ElideRight
            Layout.fillWidth: true
        }

        Kirigami.Separator { Layout.fillWidth: true }

        // ── page: main ──────────────────────────────────────────────────
        ColumnLayout {
            visible: root.page === "main"
            Layout.fillWidth: true
            spacing: Kirigami.Units.smallSpacing

            QQC2.Button {
                Layout.fillWidth: true
                icon.name: "edit-clear-all"
                text: qsTr("Unload")
                enabled: root.loadedModel !== "" && !root.busy
                onClicked: root.page = "confirmUnload"
            }

            QQC2.Button {
                Layout.fillWidth: true
                icon.name: "list-add"
                text: qsTr("Load …")
                enabled: !root.busy
                onClicked: {
                    root.refresh();
                    root.page = "loadModel";
                }
            }
        }

        // ── page: confirmUnload ─────────────────────────────────────────
        ColumnLayout {
            visible: root.page === "confirmUnload"
            Layout.fillWidth: true
            spacing: Kirigami.Units.smallSpacing

            QQC2.Label {
                text: qsTr("Unload '%1' and free VRAM?").arg(root.loadedModel)
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                QQC2.Button {
                    Layout.fillWidth: true
                    text: qsTr("Confirm")
                    icon.name: "dialog-ok-apply"
                    onClicked: root.confirmedUnload()
                }
                QQC2.Button {
                    Layout.fillWidth: true
                    text: qsTr("Cancel")
                    icon.name: "dialog-cancel"
                    onClicked: root.minimizeToTray()
                }
            }
        }

        // ── page: loadModel (list) ──────────────────────────────────────
        ColumnLayout {
            visible: root.page === "loadModel"
            Layout.fillWidth: true
            Layout.fillHeight: true
            spacing: Kirigami.Units.smallSpacing

            QQC2.Label {
                text: qsTr("Select a model to load:")
                color: Kirigami.Theme.disabledTextColor
            }

            ListView {
                id: modelList
                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                model: root.allModelIds
                delegate: QQC2.ItemDelegate {
                    width: modelList.width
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

            QQC2.Button {
                Layout.fillWidth: true
                text: qsTr("Cancel")
                icon.name: "dialog-cancel"
                onClicked: root.minimizeToTray()
            }
        }

        // ── page: confirmLoad ───────────────────────────────────────────
        ColumnLayout {
            visible: root.page === "confirmLoad"
            Layout.fillWidth: true
            spacing: Kirigami.Units.smallSpacing

            QQC2.Label {
                text: root.loadedModel !== ""
                    ? qsTr("Load '%1'?\nThis unloads '%2' first.").arg(root.pendingLoadId).arg(root.loadedModel)
                    : qsTr("Load '%1'?").arg(root.pendingLoadId)
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                QQC2.Button {
                    Layout.fillWidth: true
                    text: qsTr("Confirm")
                    icon.name: "dialog-ok-apply"
                    onClicked: root.confirmedLoad()
                }
                QQC2.Button {
                    Layout.fillWidth: true
                    text: qsTr("Cancel")
                    icon.name: "dialog-cancel"
                    onClicked: root.minimizeToTray()
                }
            }
        }
    }
}
