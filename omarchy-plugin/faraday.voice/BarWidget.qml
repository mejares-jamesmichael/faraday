import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "faraday.voice"

  property bool speaking: false
  property bool muted: false
  property bool popupOpen: false
  property int selectedIndex: 0
  property bool cursorActive: false

  function close() { popupOpen = false }

  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property color barForeground: bar ? bar.barForeground : Commons.Color.foreground
  readonly property color accent: Commons.Color.accent
  readonly property color dim: Qt.darker(foreground, 1.55)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family
  readonly property color hoverFill: bar ? Style.hoverFillFor(bar.foreground, accent) : "transparent"
  readonly property color selectedFill: bar ? Style.selectedFillFor(bar.foreground, accent) : "transparent"

  readonly property string statePath: Quickshell.env("HOME") + "/.cache/faraday/state.json"
  readonly property string ctlBin: Quickshell.env("HOME") + "/.local/bin/faraday-ctl"

  readonly property string statusIcon: muted ? "󰖁" : (speaking ? "󰕾" : "\uf336")
  readonly property string statusLabel: muted ? "Muted" : (speaking ? "Speaking" : "Idle")

  readonly property var actions: [
    { id: "stop", icon: "󰓛", label: "Stop speaking", hint: speaking ? "Active" : "" },
    { id: "mute", icon: muted ? "󰕾" : "󰖁", label: muted ? "Unmute voice" : "Mute voice", hint: muted ? "On" : "Off" },
    { id: "clipboard", icon: "󰅌", label: "Read clipboard", hint: "" },
    { id: "quake", icon: "󰆍", label: "Quake console", hint: "Super + ~" },
    { id: "test", icon: "󰐊", label: "Test voice", hint: "" }
  ]

  function parseState(raw) {
    if (!raw || raw.trim() === "") return
    try {
      var data = JSON.parse(raw)
      root.speaking = data.speaking === true
      root.muted = data.muted === true
    } catch (e) {}
  }

  function runCtl(arg, closeAfter) {
    if (closeAfter) root.popupOpen = false
    if (root.bar) {
      root.bar.run("'" + root.ctlBin + "' " + arg)
    }
  }

  function activateAction(actionId) {
    if (actionId === "stop") runCtl("stop", false)
    else if (actionId === "mute") runCtl("toggle-mute", false)
    else if (actionId === "clipboard") runCtl("read-clipboard", true)
    else if (actionId === "quake") runCtl("quake", true)
    else if (actionId === "test") runCtl("test", false)
  }

  onPopupOpenChanged: {
    if (popupOpen) {
      stateFile.reload()
      selectedIndex = 0
      cursorActive = false
    }
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  FileView {
    id: stateFile
    path: root.statePath
    watchChanges: true
    onFileChanged: reload()
    onLoaded: root.parseState(text())
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.statusIcon
    foreground: root.muted ? root.dim : root.barForeground
    active: root.speaking
    activeColor: root.accent
    slotSize: Style.bar.iconSlot
    tooltipText: "Faraday: " + root.statusLabel
    onPressed: function(b) {
      if (b === Qt.RightButton) root.runCtl("toggle-mute", false)
      else if (b === Qt.MiddleButton) root.runCtl("stop", false)
      else root.popupOpen = !root.popupOpen
    }
  }

  SequentialAnimation {
    running: root.speaking && !Style.reduceMotion
    loops: Animation.Infinite
    onRunningChanged: if (!running) button.opacity = 1.0
    NumberAnimation { target: button; property: "opacity"; to: 0.45; duration: Style.duration(550); easing.type: Easing.OutCubic }
    NumberAnimation { target: button; property: "opacity"; to: 1.0; duration: Style.duration(550); easing.type: Easing.OutCubic }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.popupOpen
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(260))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight)

    content: PanelKeyCatcher {
      anchors.fill: parent
      implicitHeight: column.implicitHeight

      onMoveRequested: function(dx, dy) {
        if (!root.cursorActive) { root.cursorActive = true; return }
        if (dy !== 0) {
          root.selectedIndex = Math.max(0, Math.min(root.actions.length - 1, root.selectedIndex + dy))
        }
      }
      onActivateRequested: {
        if (root.selectedIndex >= 0 && root.selectedIndex < root.actions.length) {
          root.activateAction(root.actions[root.selectedIndex].id)
        }
      }
      onCloseRequested: root.close()

      Column {
        id: column
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        spacing: Style.space(8)

        // Header
        Item {
          width: parent.width
          implicitHeight: headerRow.implicitHeight + Style.space(4)

          Row {
            id: headerRow
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(8)

            Text {
              textFormat: Text.PlainText
              text: root.statusIcon
              color: root.speaking ? root.accent : (root.muted ? root.dim : root.foreground)
              font.family: root.fontFamily
              font.pixelSize: Style.font.title
              anchors.verticalCenter: parent.verticalCenter
            }

            Text {
              textFormat: Text.PlainText
              text: "Faraday"
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.body
              font.bold: true
              anchors.verticalCenter: parent.verticalCenter
            }
          }

          Text {
            textFormat: Text.PlainText
            text: root.statusLabel
            color: root.speaking ? root.accent : root.dim
            font.family: root.fontFamily
            font.pixelSize: Style.font.bodySmall
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
          }
        }

        Rectangle {
          width: parent.width
          height: 1
          color: Qt.rgba(root.foreground.r, root.foreground.g, root.foreground.b, 0.12)
        }

        // Action rows
        Repeater {
          model: root.actions

          Rectangle {
            id: actionRow
            required property var modelData
            required property int index

            width: column.width
            height: Style.space(34)
            radius: Style.space(6)
            color: {
              if (root.cursorActive && root.selectedIndex === index) return root.selectedFill
              if (rowMouse.containsMouse) return root.hoverFill
              return "transparent"
            }

            Behavior on color { ColorAnimation { duration: Style.duration(120) } }

            Row {
              anchors.left: parent.left
              anchors.leftMargin: Style.space(8)
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.space(10)

              Text {
                textFormat: Text.PlainText
                text: actionRow.modelData.icon
                color: actionRow.modelData.id === "stop" && root.speaking ? root.accent : root.foreground
                font.family: root.fontFamily
                font.pixelSize: Style.font.body
                anchors.verticalCenter: parent.verticalCenter
              }

              Text {
                textFormat: Text.PlainText
                text: actionRow.modelData.label
                color: root.foreground
                font.family: root.fontFamily
                font.pixelSize: Style.font.body
                anchors.verticalCenter: parent.verticalCenter
              }
            }

            Text {
              visible: actionRow.modelData.hint !== ""
              textFormat: Text.PlainText
              text: actionRow.modelData.hint
              color: actionRow.modelData.id === "stop" && root.speaking ? root.accent : root.dim
              font.family: root.fontFamily
              font.pixelSize: Style.font.bodySmall
              anchors.right: parent.right
              anchors.rightMargin: Style.space(8)
              anchors.verticalCenter: parent.verticalCenter
            }

            MouseArea {
              id: rowMouse
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onEntered: {
                root.selectedIndex = actionRow.index
                root.cursorActive = false
              }
              onClicked: root.activateAction(actionRow.modelData.id)
            }
          }
        }
      }
    }
  }
}
