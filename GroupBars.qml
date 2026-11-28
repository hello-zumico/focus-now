import QtQuick
import Quickshell
import Quickshell.Wayland

// Group-tab overlay: one click-through surface per screen draws a tab strip
// on the configured edge of each group's slot — the member title centered,
// or the desktop-entry app name and icon when the window reports no title.
// The native groupbar stays enabled but invisible (transparent colors, no
// titles, zero indicators): on top it reserves the band on every layout and
// its hit-testing still switches members on click; on other edges the lua
// layouts inset the client the same amount and stock layouts fall back to
// the strip overlaying the client edge.
Variants {
  id: root

  // Model.groupBars output from the service and the normalized groups config.
  property var bars: []
  property var groups: ({})

  readonly property string position: groups.position === "bottom"
    || groups.position === "left" || groups.position === "right" ? groups.position : "top"
  readonly property bool vertical: groups.orientation === "vertical"
  readonly property bool sideBar: position === "left" || position === "right"
  readonly property real tabHeight: Math.max(16, Math.min(48, Number(groups.height) || 26))

  function desktopEntryFor(klass) {
    var k = String(klass || "")
    if (!k) return null
    var entry = DesktopEntries.byId(k) || DesktopEntries.byId(k.toLowerCase())
    if (entry) return entry
    var kl = k.toLowerCase()
    var vals = DesktopEntries.applications.values || []
    for (var i = 0; i < vals.length; i++) {
      var id = String(vals[i].id || "").toLowerCase()
      if (id === kl || id.split(".").pop() === kl) return vals[i]
    }
    return null
  }

  function memberLabel(member) {
    var title = String(member.title || "")
    if (title.length) return title
    var entry = desktopEntryFor(member.klass)
    if (entry && entry.name) return entry.name
    return String(member.klass || "?")
  }

  function memberIcon(member) {
    var entry = desktopEntryFor(member.klass)
    var icon = entry && entry.icon ? String(entry.icon) : ""
    if (icon.indexOf("/") === 0) return "file://" + icon
    var path = Quickshell.iconPath(icon || "application-x-executable", true)
    if (path.length) return path
    return Quickshell.iconPath("application-x-executable", true)
  }

  // The strip rectangle for a group. `outside` means the layout reserved
  // real space next to the client (native extents on top, a place-box inset
  // on lua layouts); otherwise the strip draws inside the client edge.
  function bandRect(bar, memberCount) {
    var thick = root.vertical ? tabHeight * memberCount : tabHeight
    switch (root.position) {
    case "bottom":
      return bar.outside ? [bar.x, bar.y + bar.h + 3, bar.w, thick]
                         : [bar.x, bar.y + bar.h - thick, bar.w, thick]
    case "left":
      return bar.outside ? [bar.x - thick - 3, bar.y, thick, bar.h]
                         : [bar.x, bar.y, thick, bar.h]
    case "right":
      return bar.outside ? [bar.x + bar.w + 3, bar.y, thick, bar.h]
                         : [bar.x + bar.w - thick, bar.y, thick, bar.h]
    default:
      return bar.outside ? [bar.x, bar.y - thick - 3, bar.w, thick]
                         : [bar.x, bar.y, thick, bar.h]
    }
  }

  model: Quickshell.screens

  delegate: PanelWindow {
    id: window

    required property var modelData

    readonly property var localBars: (root.bars || []).filter(function(bar) {
      return bar.monitorName === window.modelData.name
    })

    screen: modelData
    visible: root.groups.enabled !== false && localBars.length > 0
    anchors { top: true; left: true; right: true; bottom: true }
    color: "transparent"
    exclusionMode: ExclusionMode.Ignore
    WlrLayershell.namespace: "focus-now-groups"
    WlrLayershell.layer: WlrLayer.Overlay
    WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
    // Visual-only surface: empty input region so clicks fall through to the
    // windows below (native tab hit-testing still switches members on top).
    mask: Region {}

    Repeater {
      model: window.localBars

      delegate: Item {
        id: strip

        required property var modelData
        readonly property var bar: modelData
        readonly property int memberCount: Math.max(1, bar.members.length)
        readonly property var rect: root.bandRect(bar, memberCount)

        x: rect[0]
        y: rect[1]
        width: rect[2]
        height: rect[3]

        // Members tile along the strip's long axis in horizontal mode —
        // side by side on top/bottom, stacked on left/right — and along the
        // short axis in vertical mode, each tile one tabHeight thick.
        Flow {
          anchors.fill: parent
          flow: ((root.position === "top" || root.position === "bottom") !== root.vertical)
            ? Flow.LeftToRight : Flow.TopToBottom

          Repeater {
            model: strip.bar.members

            delegate: Rectangle {
              id: tile

              required property var modelData
              required property int index
              readonly property bool longAxisX:
                (root.position === "top" || root.position === "bottom") !== root.vertical

              width: root.sideBar
                ? (root.vertical ? root.tabHeight : strip.width)
                : (root.vertical ? strip.width : strip.width / strip.memberCount)
              height: root.sideBar
                ? (root.vertical ? strip.height : strip.height / strip.memberCount)
                : (root.vertical ? root.tabHeight : strip.height)
              color: modelData.active
                ? (root.groups.activeBackground || "#3aa0ff66")
                : (root.groups.inactiveBackground || "#00000055")

              // Icon + centered title. On left/right the whole row rotates
              // so the title reads along the strip (bottom-up on the left,
              // top-down on the right).
              Item {
                anchors.centerIn: parent
                width: root.sideBar ? parent.height : parent.width
                height: root.sideBar ? parent.width : parent.height
                rotation: root.sideBar ? (root.position === "left" ? -90 : 90) : 0

                Image {
                  id: icon
                  anchors.left: parent.left
                  anchors.leftMargin: 6
                  anchors.verticalCenter: parent.verticalCenter
                  width: parent.height - 12
                  height: width
                  source: root.memberIcon(modelData)
                  fillMode: Image.PreserveAspectFit
                  smooth: true
                  asynchronous: true
                }

                Text {
                  anchors.left: icon.right
                  anchors.leftMargin: 5
                  anchors.right: parent.right
                  anchors.rightMargin: 6
                  anchors.verticalCenter: parent.verticalCenter
                  text: root.memberLabel(modelData)
                  elide: Text.ElideRight
                  horizontalAlignment: Text.AlignHCenter
                  color: modelData.active
                    ? (root.groups.activeText || "#ffffff")
                    : (root.groups.inactiveText || "#ffffff")
                  font.pixelSize: Math.min(12, root.tabHeight - 8)
                }
              }

              Rectangle {
                visible: tile.longAxisX && index > 0
                anchors.left: parent.left
                width: 1
                height: parent.height
                color: Qt.rgba(1, 1, 1, 0.08)
              }

              Rectangle {
                visible: !tile.longAxisX && index > 0
                anchors.top: parent.top
                width: parent.width
                height: 1
                color: Qt.rgba(1, 1, 1, 0.08)
              }
            }
          }
        }
      }
    }
  }
}
