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
import org.kde.plasma.plasma5support as Plasma5Support

PlasmoidItem {
    id: root

    // QML XMLHttpRequest in plasmoids has no same-origin restriction
    readonly property string baseUrl: "http://127.0.0.1:8080"

    // llama-swap.png ships at package root; resolve relative to this file
    // (contents/ui/main.qml). Qt.resolvedUrl survives symlink installs too.
    readonly property url iconUrl: Qt.resolvedUrl("../../llama-swap.png")
    readonly property url gpuIconUrl: Qt.resolvedUrl("../../gpu.svg")

    // ── GPU telemetry via nvidia-smi CSV polling ────────────────────────
    readonly property int gpuCount: gpus.length
    property var gpus: []

    // Plasma5Support.DataSource has no source/arguments properties; the
    // "executable" engine takes the whole command line as the source name.
    // NB: "current_clocks.gr" is not a valid nvidia-smi field; only the
    // fields the cards actually render are queried.
    readonly property string nvmlCmd:
        "nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits"

    Plasma5Support.DataSource {
        id: nvmlSource
        engine: "executable"
        connectedSources: []

        // one-shot per connectSource: consume stdout, disconnect, re-poll later
        onNewData: (sourceName, data) => {
            nvmlSource.disconnectSource(sourceName)
            const rows = (data["stdout"] || "").split("\n")
                .filter(function (l) { return l.trim().length > 0 })
            if (rows.length > 0)
                root.gpuTimedOut = false;
            root.gpus = rows.map(function (row) {
                // CSV order: name, memTotal(MB), memUsed(MB), util%, tempC
                const c = row.split(",").map(function (s) { return s.trim() })
                // "NVIDIA GeForce RTX 4070 Ti SUPER" → "RTX 4070 Ti S"
                const name = (c[0] || "Unknown GPU")
                    .replace(/^NVIDIA\s+GeForce\s+/i, "")
                    .replace(/\bSUPER\b/i, "S")
                return {
                    name: name,
                    utilPct: parseInt(c[3], 10) || 0,
                    memUsedMb: Math.round(parseFloat(c[2]) || 0),
                    memTotalMb: Math.round(parseFloat(c[1]) || 0),
                    tempC: parseFloat(c[4]) || 0
                }
            })
        }
    }

    function refreshGpu() {
        if (nvmlSource.connectedSources.length === 0)
            nvmlSource.connectSource(nvmlCmd)
    }


    // ── state ───────────────────────────────────────────────────────────
    property var allModelIds: []
    property string loadedModel: ""
    property string modelStatus: ""
    property string serviceState: "connecting…"
    property bool busy: false
    // seconds elapsed in the current load/unload action (shown next to spinner)
    property int busySecs: 0
    // set once if no GPU telemetry ever arrives — placeholder then stops spinning
    property bool gpuTimedOut: false
    // true when /v1/models answered 200 (service up, even with no model)
    property bool serviceUp: false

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
                ? qsTr("Load '%1'? This unloads '%2' first.", "\n").arg(pendingLoadId).arg(loadedModel)
                : qsTr("Load '%1'?").arg(pendingLoadId);

        // main page: status line in bold, the model name sits below it (swapped)
        return loadedModel !== "" ? serviceState : qsTr("no model loaded");
    }
    readonly property string messageDetail: {
        if (page !== "main")
            return "";
        // gray detail line now carries the model name itself
        return loadedModel;
    }

    // ── data ────────────────────────────────────────────────────────────
    function refresh() {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", baseUrl + "/v1/models");
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            if (xhr.status !== 200) {
                serviceState = "llama-swap unreachable";
                serviceUp = false;
                loadedModel = "";
                modelStatus = "";
                return;
            }
            serviceUp = true;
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
                        ? qsTr("Model Resident")
                        : qsTr("model %1").arg(status));
            } catch (e) {
                serviceState = qsTr("unexpected response");
            }
        };
        xhr.send();
    }

    // tray notification — notify-send ships with kde-cli-tools on Plasma hosts;
    // degrades silently to status-line-only where it's absent
    function notify(title, text) {
        const q = function (s) { return "'" + String(s).replace(/'/g, "'\\''") + "'" };
        Plasma5Support.SystemService.execute("notify-send " + q(title) + " " + q(text));
    }

    // m:ss for the busy counter (6:04)
    function fmtBusy(s) {
        return qsTr("%1:%2").arg(Math.floor(s / 60)).arg(String(s % 60).padStart(2, "0"));
    }

    // non-2xx (status 0 = timeout): surface the error in the status line and as a
    // tray notification; do NOT refresh() — that would immediately overwrite it
    function actionFailed(actionText, modelId, xhr) {
        const why = xhr.status ? qsTr("HTTP %1").arg(xhr.status) : qsTr("timed out");
        serviceState = (actionText + " ") + qsTr("failed (%1)").arg(why);
        notify(qsTr("llama-swap: action failed"),
               (modelId ? modelId + " — " : "") + why);
    }

    function unloadModel() {
        busy = true;
        serviceState = qsTr("Unloading…");
        busySecs = 0;
        busyTimer.restart();
        const xhr = new XMLHttpRequest();
        xhr.open("GET", baseUrl + "/unload");
        xhr.timeout = 30000;
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            busy = false;
            busyTimer.stop();
            if (xhr.status >= 200 && xhr.status < 300) {
                notify(qsTr("llama-swap: model unloaded"), loadedModel || "");
                refresh();
            } else {
                actionFailed(qsTr("Unload"), loadedModel, xhr);
            }
        };
        xhr.send();
    }

    function loadModel(modelId) {
        if (!modelId) return;
        busy = true;
        serviceState = qsTr("Loading '%1' …").arg(modelId);
        busySecs = 0;
        busyTimer.restart();
        const xhr = new XMLHttpRequest();
        xhr.open("POST", baseUrl + "/v1/chat/completions");
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.timeout = 600000; // 35B loads take minutes; poll shows progress
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== XMLHttpRequest.DONE) return;
            busy = false;
            busyTimer.stop();
            if (xhr.status >= 200 && xhr.status < 300) {
                notify(qsTr("llama-swap: model loaded"), modelId);
                refresh();
            } else {
                actionFailed(qsTr("Load of '%1'").arg(modelId), modelId, xhr);
            }
        };
        xhr.send(JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 1
        }));
    }

    // ── systemd user-unit control (llama-swap.service) ──────────────────
    // user unit → "systemctl --user" needs no polkit prompt
    Plasma5Support.DataSource {
        id: svcSource
        engine: "executable"
        connectedSources: []
        onNewData: (sourceName, data) => svcSource.disconnectSource(sourceName)
    }

    // re-poll shortly after an action so the status text feels live
    Timer {
        id: servicePoll
        interval: 2000
        onTriggered: root.refresh()
    }

    // counts up while a load/unload is in flight (shown as m:ss by the spinner)
    Timer {
        id: busyTimer
        interval: 1000
        repeat: true
        onTriggered: root.busySecs++
    }

    // one-shot grace period after opening: if nvidia-smi still hasn't delivered a
    // single GPU row, the placeholder stops pretending it's working
    Timer {
        id: gpuTimeoutTimer
        interval: 10000
        running: true
        onTriggered: { if (root.gpuCount === 0) root.gpuTimedOut = true }
    }

    // shared user-systemd control for both services (llama-swap proxy and the
    // llama.cpp server) — same executable-DataSource pattern, parameterised by unit
    function systemctl(action, label, unitName) {
        serviceState = qsTr("%1 %2 …").arg(label).arg(unitName)
        svcSource.connectSource("systemctl --user " + action + " " + unitName)
        servicePoll.restart()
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
        root.refreshGpu();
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
        onTriggered: {
            root.refresh();
            root.refreshGpu();
        }
    }

    Plasmoid.icon: root.iconUrl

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

            // llama-swap icon doubles as the service-control dropdown
            QQC2.ToolButton {
                icon.source: root.iconUrl
                icon.width: Kirigami.Units.iconSizes.smallMedium
                icon.height: Kirigami.Units.iconSizes.smallMedium
                display: QQC2.AbstractButton.IconOnly
                text: qsTr("llama-swap service control")
                QQC2.ToolTip.visible: hovered
                QQC2.ToolTip.text: qsTr("llama-swap service control")

                onClicked: serviceMenu.popup()

                QQC2.Menu {
                    id: serviceMenu

                    QQC2.MenuItem {
                        icon.name: "media-playback-start"
                        text: qsTr("Start llama-swap service")
                        enabled: !root.serviceUp
                        onTriggered: root.systemctl("start", qsTr("Starting"), "llama-swap.service")
                    }
                    QQC2.MenuItem {
                        icon.name: "system-reboot"
                        text: qsTr("Restart llama-swap service")
                        enabled: root.serviceUp
                        onTriggered: root.systemctl("restart", qsTr("Restarting"), "llama-swap.service")
                    }
                    QQC2.MenuItem {
                        icon.name: "media-playback-stop"
                        text: qsTr("Stop llama-swap service")
                        enabled: root.serviceUp
                        onTriggered: root.systemctl("stop", qsTr("Stopping"), "llama-swap.service")
                    }

                    QQC2.MenuSeparator {}

                    // ── the llama.cpp server itself (unit created in ~/.config/systemd/user) ──
                    QQC2.MenuItem {
                        icon.name: "media-playback-start"
                        text: qsTr("Start llama-cpp service")
                        onTriggered: root.systemctl("start", qsTr("Starting"), "llama-cpp.service")
                    }
                    QQC2.MenuItem {
                        icon.name: "system-reboot"
                        text: qsTr("Restart llama-cpp service")
                        onTriggered: root.systemctl("restart", qsTr("Restarting"), "llama-cpp.service")
                    }
                    QQC2.MenuItem {
                        icon.name: "media-playback-stop"
                        text: qsTr("Stop llama-cpp service")
                        onTriggered: root.systemctl("stop", qsTr("Stopping"), "llama-cpp.service")
                    }
                }
            }
            // title + one-line caption (was a stray label under the model name)
            ColumnLayout {
                spacing: 0
                Layout.alignment: Qt.AlignTop | Qt.AlignLeft

                Kirigami.Heading { text: "llama-swap"; level: 4 }
                QQC2.Label {
                    text: qsTr("Load or unload the llama.cpp model server to control GPU memory.")
                    color: Kirigami.Theme.disabledTextColor
                    opacity: 0.75
                    font.pixelSize: Kirigami.Units.gridUnit * 0.65
                }
            }
            Item { Layout.fillWidth: true }
            QQC2.BusyIndicator {
                implicitWidth: Kirigami.Units.iconSizes.smallMedium
                implicitHeight: implicitWidth
                running: root.busy
                visible: root.busy
            }
            // elapsed time for the in-flight action (35B loads take minutes)
            QQC2.Label {
                text: root.busy ? root.fmtBusy(root.busySecs) : ""
                visible: root.busy && text !== ""
                color: Kirigami.Theme.disabledTextColor
                font.pixelSize: Kirigami.Units.gridUnit * 0.75
            }
        }

        // ── spacer between icon/title and model name (one line trimmed) ──
        Item {
            implicitHeight: Kirigami.Units.gridUnit * 0.8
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
        }

        // ── dynamic GPU telemetry cards ─────────────────────────────────
        // Hidden on the Load page so the model list never overlaps them
        // (the popup height is fixed; unclipped cells would spill into it).
        GridView {
            visible: root.gpus.length > 0 && root.page !== "loadModel"
            model: root.gpus
            Layout.fillWidth: true
            // never let the layout squeeze one row below its actual cell height —
            // that was clipping the cards' bottom edge
            Layout.minimumHeight: cellHeight + Kirigami.Units.smallSpacing * 2
            Layout.maximumHeight: Math.max(cellHeight,
                                           Kirigami.Units.gridUnit * 8.6)
            clip: true
            // Two equal cards per row tiling the full widget width; each card's
            // height follows a fixed aspect of its own width, so both dimensions
            // scale together as the widget is resized.
            // extra breathing room between the message area and the cards row
            Layout.topMargin: Kirigami.Units.smallSpacing * 1.5
            readonly property real cardAspect: 1.9
            cellWidth: Math.max(0, (width - Kirigami.Units.smallSpacing) / 2)
            cellHeight: cellWidth / cardAspect
            highlightMoveDuration: 0
            flickableDirection: Flickable.VerticalFlick

            QQC2.ScrollBar.vertical: QQC2.ScrollBar {
                policy: QQC2.ScrollBar.AsNeeded
            }

            delegate: Kirigami.Card {
                // in a delegate "parent" is the contentItem, not the view —
                // use the GridView.view attached properties instead
                width: GridView.view ? GridView.view.cellWidth : Kirigami.Units.gridUnit * 9
                height: GridView.view ? GridView.view.cellHeight
                                      : Kirigami.Units.gridUnit * (9 / 1.9)
                hoverEnabled: false

                ColumnLayout {
                    anchors.fill: parent
                    anchors.leftMargin: Kirigami.Units.smallSpacing
                    anchors.rightMargin: Kirigami.Units.smallSpacing
                    anchors.topMargin: Kirigami.Units.smallSpacing / 2
                    anchors.bottomMargin: Kirigami.Units.smallSpacing / 2
                    spacing: Kirigami.Units.smallSpacing / 3

                    // icon sits inline with the name — no standalone row above it,
                    // so there's one less line of space before the model/GPU name
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: Kirigami.Units.smallSpacing / 2

                        Kirigami.Icon {
                            source: root.gpuIconUrl
                            implicitWidth: Kirigami.Units.gridUnit * 1.5
                            implicitHeight: implicitWidth
                        }
                        QQC2.Label {
                            text: modelData.name
                            elide: Text.ElideRight
                            font.pixelSize: Kirigami.Units.gridUnit * 0.7
                            color: Kirigami.Theme.disabledTextColor
                            Layout.fillWidth: true
                        }
                        QQC2.Label {
                            text: qsTr("%1%").arg(modelData.utilPct.toFixed(0))
                            font.bold: true
                            font.pixelSize: Kirigami.Units.gridUnit * 0.7
                            // utilization readout: blue → orange (≥60%) → red (≥80%)
                            color: modelData.utilPct >= 80 ? "#ef4444"
                                   : modelData.utilPct >= 60 ? "#f59e0b"
                                   : "#3b82f6"
                        }
                    }
                    Rectangle {
                        Layout.fillWidth: true
                        Layout.preferredHeight: Kirigami.Units.smallSpacing / 2
                        radius: height / 2
                        color: Kirigami.Theme.alternateBackgroundColor

                        Rectangle {
                            height: parent.height; radius: parent.radius
                            width: Math.max(height, parent.width * Math.min(1, modelData.memUsedMb / Math.max(1, modelData.memTotalMb)))
                            // this line is the temperature indicator — blue cool,
                            // amber warm, red hot (independent of utilization)
                            color: modelData.tempC < 55 ? "#3b82f6"
                                   : modelData.tempC < 65 ? "#f59e0b"
                                   : "#ef4444"
                        }
                    }
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: Kirigami.Units.smallSpacing / 2
                        QQC2.Label {
                            text: qsTr("VRAM %1/%2 GB").arg((modelData.memUsedMb/1024).toFixed(1)).arg((modelData.memTotalMb/1024).toFixed(0))
                            font.pixelSize: Kirigami.Units.gridUnit * 0.6
                            color: Kirigami.Theme.disabledTextColor
                            Layout.fillWidth: true
                        }
                        QQC2.Label {
                            text: qsTr("%1°C").arg(Math.round(modelData.tempC).toString())
                            font.pixelSize: Kirigami.Units.gridUnit * 0.6
                            color: modelData.tempC < 55 ? "#3b82f6" : modelData.tempC < 65 ? "#f59e0b" : "#ef4444"
                        }
                    }
                }
            }
        }

        // placeholder while the first nvidia-smi read is still in flight —
        // spinner until both GPU cards are ready to render
        Item {
            Layout.fillWidth: true
            implicitHeight: Kirigami.Units.gridUnit * 2.5
            visible: root.gpus.length === 0 && root.page !== "loadModel"

            RowLayout {
                anchors.centerIn: parent
                spacing: Kirigami.Units.smallSpacing / 2

                QQC2.BusyIndicator {
                    implicitWidth: Kirigami.Units.gridUnit * 1.5
                    implicitHeight: implicitWidth
                    running: !root.gpuTimedOut
                    visible: !root.gpuTimedOut
                }
                QQC2.Label {
                    text: root.gpuTimedOut ? qsTr("No GPU telemetry available")
                                           : qsTr("Reading GPU telemetry…")
                    color: Kirigami.Theme.disabledTextColor
                    font.pixelSize: Kirigami.Units.gridUnit * 0.7
                }
            }
        }

        // spacer for the Load page, where the model list takes over this slot
        Item {
            Layout.fillHeight: visible
            visible: root.page === "loadModel"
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
