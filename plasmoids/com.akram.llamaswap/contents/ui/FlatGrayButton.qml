/*
 * FlatGrayButton — the llama-swap widget's single button style.
 * Theme-aware gray, borderless, subtle hover-lighter/press-darker shading,
 * 40% opacity when disabled, centered icon+label. Used for Load, Unload,
 * Confirm and Cancel alike (user-spec look & feel).
 */

import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as QQC2
import org.kde.kirigami as Kirigami

QQC2.Button {
    id: btn
    readonly property color flatColor: Kirigami.Theme.alternateBackgroundColor
    implicitHeight: Kirigami.Units.gridUnit * 1.7
    leftPadding: Kirigami.Units.gridUnit * 1.2
    rightPadding: Kirigami.Units.gridUnit * 1.2
    font.pixelSize: Kirigami.Units.gridUnit * 0.8
    spacing: Kirigami.Units.smallSpacing
    opacity: enabled ? 1.0 : 0.4
    background: Rectangle {
        radius: Kirigami.Units.smallSpacing
        border.width: 0
        color: !btn.enabled ? btn.flatColor
            : btn.pressed ? Qt.darker(btn.flatColor, 1.25)
            : btn.hovered ? Qt.lighter(btn.flatColor, 1.18)
            : btn.flatColor
        Behavior on color { ColorAnimation { duration: 100 } }
    }
    contentItem: RowLayout {
        spacing: btn.spacing
        Kirigami.Icon {
            visible: !!btn.icon.name
            source: btn.icon.name
            implicitWidth: Kirigami.Units.iconSizes.small
            implicitHeight: implicitWidth
        }
        QQC2.Label {
            text: btn.text
            font: btn.font
            color: Kirigami.Theme.textColor
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignVCenter
            Layout.fillWidth: true
        }
    }
}
