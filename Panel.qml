import QtQuick
import QtQuick.Controls
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "FocusNowModel.js" as Model

// Bar button and settings panel. The service owns the behavior; this panel is
// only a view over ~/.config/omarchy/focus-now.json.
Panel {
  id: root
  moduleName: "zumico.focus-now"
  ipcTarget: "focus-now.panel"

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  readonly property var service: bar && bar.shell ? bar.shell.serviceFor("zumico.focus-now") : null
  readonly property var cfg: service ? service.config : Model.normalizeConfig({})
  readonly property bool enabled: !!(service && service.config && service.config.enabled)
  property string activeTab: "expansion"
  // The ColorRow the picker overlay is editing, or null when closed.
  property var pickerRow: null
  function openColorPicker(row) { pickerRow = row }
  function commitPicker(value) {
    var v = Model.normalizeColor(value, "")
    if (v && pickerRow) {
      pickerRow.committed(v)
      if (root.service) root.service.recordColorHistory(v)
    }
    pickerRow = null
  }
  // Workspaces tab: which workspace's settings block is showing. Picked via
  // the chips; falls back to the first row when the name isn't in the model.
  property string activeWs: "1"
  readonly property var activeWsRow: {
    var rows = service ? service.workspaceRows : []
    for (var i = 0; i < rows.length; i++)
      if (rows[i].name === activeWs) return rows[i]
    return rows.length ? rows[0] : null
  }

  function percent(value) {
    return Commons.I18n.formatNumber(Math.round(Number(value) * 100)) + "%"
  }

  // Nerd Font glyph per expansion mode; the disabled state is carried by
  // dimming, not a different glyph.
  readonly property string modeGlyph: {
    if (cfg.expandMode === "fullscreen") return "󰊓"
    if (cfg.expandMode === "near") return "󰋱"
    return "󰋲"
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.modeGlyph
    dimmed: !root.enabled
    tooltipText: root.enabled ? strings.t("bar.tooltipOn") : strings.t("bar.tooltipOff")
    onPressed: function(b) {
      if (b === Qt.RightButton) { if (root.service) root.service.setEnabled(!root.enabled) }
      else root.toggle()
    }
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(root.activeTab === "behavior" ? 920 : 470))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight)

    content: PanelKeyCatcher {
      anchors.fill: parent
      implicitHeight: column.implicitHeight
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }

      Column {
        id: column
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        spacing: Style.space(14)

        Item {
          width: parent.width
          implicitHeight: Math.max(heroIcon.implicitHeight, heroLabels.implicitHeight, heroSwitch.implicitHeight)

          PlainText {
            id: heroIcon
            text: root.modeGlyph
            opacity: root.enabled ? 1.0 : 0.45
            font.pixelSize: Style.font.display
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
          }

          Column {
            id: heroLabels
            anchors.left: heroIcon.right
            anchors.leftMargin: Style.space(14)
            anchors.right: heroActions.left
            anchors.rightMargin: Style.space(10)
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(2)

            PlainText {
              text: strings.t("title")
              font.pixelSize: Style.font.title
              font.bold: true
              elide: Text.ElideRight
              width: parent.width
            }
            PlainText {
              visible: !root.enabled
              width: parent.width
              text: strings.t("status.off").toUpperCase()
              color: Qt.darker(root.bar.foreground, 1.4)
              font.pixelSize: Style.font.caption
              font.bold: true
              font.letterSpacing: 1.2
              wrapMode: Text.WordWrap
            }
            PlainText {
              visible: root.enabled && root.cfg.expandMode === "off"
              width: parent.width
              text: strings.t("hint.expansionOff")
              color: Qt.darker(root.bar.foreground, 1.4)
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }
          }

          Row {
            id: heroActions
            anchors.right: heroSwitch.left
            anchors.rightMargin: Style.space(10)
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(6)

            Button {
              text: strings.t("backup.import")
              tooltipText: strings.t("backup.import.hint")
              foreground: root.bar.foreground
              accent: Commons.Color.accent
              fontFamily: root.bar.fontFamily
              anchors.verticalCenter: parent.verticalCenter
              onClicked: if (root.service) root.service.importDialog()
            }
            Button {
              text: strings.t("backup.export")
              tooltipText: strings.t("backup.export.hint")
              foreground: root.bar.foreground
              accent: Commons.Color.accent
              fontFamily: root.bar.fontFamily
              anchors.verticalCenter: parent.verticalCenter
              onClicked: if (root.service) root.service.exportDialog()
            }
          }

          ToggleSwitch {
            id: heroSwitch
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            foreground: root.bar.foreground
            checked: root.enabled
            onToggled: if (root.service) root.service.setEnabled(!root.enabled)
          }
        }

        PanelSeparator { foreground: root.bar.foreground }

        ButtonGroup {
          id: tabs
          anchors.horizontalCenter: parent.horizontalCenter
          foreground: root.bar.foreground
          options: [
            { value: "expansion", label: strings.t("tab.expansion") },
            { value: "behavior", label: strings.t("section.behavior") },
            { value: "groups", label: strings.t("tab.groups") },
            { value: "workspaces", label: strings.t("tab.workspaces") }
          ]
          value: root.activeTab
          onChanged: function(v) { root.activeTab = v }
        }

        PanelSeparator { foreground: root.bar.foreground }

        Column {
          visible: root.activeTab === "expansion"
          width: parent.width
          spacing: Style.space(10)

          ButtonGroup {
            anchors.horizontalCenter: parent.horizontalCenter
            foreground: root.bar.foreground
            options: [
              { value: "off", label: strings.t("mode.off") },
              { value: "near", label: strings.t("behavior.near") },
              { value: "fullscreen", label: strings.t("behavior.fullscreen") }
            ]
            value: root.cfg.expandMode
            onChanged: function(v) { if (root.service) root.service.setMode(v) }
          }

          Label {
            width: parent.width
            wrapMode: Text.WordWrap
            text: root.cfg.expandMode === "near" ? strings.t("behavior.near.hint")
                : root.cfg.expandMode === "fullscreen" ? strings.t("behavior.fullscreen.hint")
                : strings.t("behavior.off.hint")
          }

          StepperRow {
            visible: root.cfg.expandMode === "near"
            label: strings.t("row.collapseSize")
            hint: strings.t("row.collapseSize.hint")
            value: root.cfg.collapseSize + " px"
            onDecrease: if (root.service) root.service.stepCollapseSize(-1)
            onIncrease: if (root.service) root.service.stepCollapseSize(1)
          }

          ToggleRow {
            visible: root.cfg.expandMode === "fullscreen"
            label: strings.t("behavior.sticky")
            hint: strings.t("behavior.sticky.hint")
            checked: root.cfg.stickyFullscreen
            onSwitched: if (root.service) root.service.setStickyFullscreen(!root.cfg.stickyFullscreen)
          }

          StepperRow {
            visible: root.cfg.expandMode === "fullscreen"
            label: strings.t("row.fullscreenDelay")
            hint: strings.t("row.fullscreenDelay.hint")
            value: root.cfg.fullscreenDelay + " ms"
            onDecrease: if (root.service) root.service.stepFullscreenDelay(-1)
            onIncrease: if (root.service) root.service.stepFullscreenDelay(1)
          }

          PanelSeparator { foreground: root.bar.foreground }

          PanelSectionHeader {
            text: strings.t("section.floatingSize")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          StepperRow {
            label: strings.t("row.width")
            hint: strings.t("row.width.hint")
            value: root.percent(root.cfg.widthMultiplier)
            onDecrease: if (root.service) root.service.stepWidth(-1)
            onIncrease: if (root.service) root.service.stepWidth(1)
          }

          StepperRow {
            label: strings.t("row.height")
            hint: strings.t("row.height.hint")
            value: root.percent(root.cfg.heightMultiplier)
            onDecrease: if (root.service) root.service.stepHeight(-1)
            onIncrease: if (root.service) root.service.stepHeight(1)
          }

          Label {
            width: parent.width
            wrapMode: Text.WordWrap
            text: strings.t("hint.multipliers")
          }
        }

        // The behavior tab has outgrown the screen-height cap, so it lays
        // out in two side-by-side columns and the panel widens for it.
        // An invisible Row latches its implicitHeight from the last layout
        // pass (computed while its columns were narrow and wrapped tall),
        // which then inflates the card height on the next visible tab. Wrap
        // it in an Item — implicitHeight is read-only on Row — bound to the
        // live max column height instead of the positioner's stale value.
        Item {
          visible: root.activeTab === "behavior"
          width: parent.width
          implicitHeight: Math.max(behLeft.implicitHeight, behRight.implicitHeight)

        Row {
          anchors.fill: parent
          spacing: Style.space(24)

          Column {
          id: behLeft
          width: (parent.width - Style.space(24) * 2 - 1) / 2
          spacing: Style.space(10)

          StepperRow {
            label: strings.t("row.hoverDelay")
            hint: strings.t("row.hoverDelay.hint")
            value: root.cfg.hoverDelay + " ms"
            onDecrease: if (root.service) root.service.stepHoverDelay(-1)
            onIncrease: if (root.service) root.service.stepHoverDelay(1)
          }

          ToggleRow {
            visible: root.cfg.hoverFocus
            label: strings.t("behavior.refocus")
            hint: strings.t("behavior.refocus.hint")
            checked: root.cfg.mouseRefocus
            onSwitched: if (root.service) root.service.setMouseRefocus(!root.cfg.mouseRefocus)
          }

          PanelSeparator { foreground: root.bar.foreground }

          PanelSectionHeader {
            text: strings.t("section.animation")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          ToggleRow {
            label: strings.t("behavior.animate")
            hint: strings.t("behavior.animate.hint")
            checked: root.cfg.animate
            onSwitched: if (root.service) root.service.setAnimate(!root.cfg.animate)
          }

          StepperRow {
            visible: root.cfg.animate
            label: strings.t("row.animateSpeed")
            hint: strings.t("row.animateSpeed.hint")
            value: root.cfg.animateSpeed > 0 ? root.cfg.animateSpeed + " ms" : strings.t("value.default")
            onDecrease: if (root.service) root.service.stepAnimateSpeed(-1)
            onIncrease: if (root.service) root.service.stepAnimateSpeed(1)
          }

          PanelSeparator { foreground: root.bar.foreground }

          PanelSectionHeader {
            text: strings.t("section.popup")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          ToggleRow {
            label: strings.t("behavior.popup")
            hint: strings.t("behavior.popup.hint")
            checked: root.cfg.popup.onOpen
            onSwitched: if (root.service) root.service.setPopupOnOpen(!root.cfg.popup.onOpen)
          }

          ColorRow {
            label: strings.t("behavior.popcolor")
            hint: strings.t("behavior.popcolor.hint")
            colorValue: root.cfg.popup.color !== "" ? root.cfg.popup.color : "#00000000"
            onCommitted: function(v) { if (root.service) root.service.setPopupColor(v) }
          }
          }

          // Vertical counterpart of PanelSeparator (which only draws
          // horizontally) — same 1px alpha-on-foreground rule.
          Rectangle {
            width: 1
            height: parent.height
            color: Qt.rgba(root.bar.foreground.r, root.bar.foreground.g, root.bar.foreground.b, 0.12)
          }

          Column {
          id: behRight
          width: (parent.width - Style.space(24) * 2 - 1) / 2
          spacing: Style.space(10)

          PanelSectionHeader {
            text: strings.t("section.blur")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          ToggleRow {
            label: strings.t("blur.enable")
            hint: strings.t("blur.enable.hint")
            checked: root.cfg.blur.enabled
            onSwitched: if (root.service) root.service.setBlurEnabled(!root.cfg.blur.enabled)
          }

          StepperRow {
            visible: root.cfg.blur.enabled
            label: strings.t("blur.size")
            hint: strings.t("blur.size.hint")
            value: root.cfg.blur.size + " px"
            onDecrease: if (root.service) root.service.stepBlurSize(-1)
            onIncrease: if (root.service) root.service.stepBlurSize(1)
          }

          StepperRow {
            visible: root.cfg.blur.enabled
            label: strings.t("blur.passes")
            hint: strings.t("blur.passes.hint")
            value: String(root.cfg.blur.passes)
            onDecrease: if (root.service) root.service.stepBlurPasses(-1)
            onIncrease: if (root.service) root.service.stepBlurPasses(1)
          }

          PanelSeparator { foreground: root.bar.foreground }

          PanelSectionHeader {
            text: strings.t("section.transparency")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          ToggleRow {
            label: strings.t("transparency.enable")
            hint: strings.t("transparency.enable.hint")
            checked: root.cfg.transparency.enabled
            onSwitched: if (root.service) root.service.setTransparencyEnabled(!root.cfg.transparency.enabled)
          }

          StepperRow {
            visible: root.cfg.transparency.enabled
            label: strings.t("transparency.opacity")
            hint: strings.t("transparency.opacity.hint")
            value: root.cfg.transparency.opacity + " %"
            onDecrease: if (root.service) root.service.stepTransparencyOpacity(-1)
            onIncrease: if (root.service) root.service.stepTransparencyOpacity(1)
          }
          }
        }
        }

        Column {
          visible: root.activeTab === "groups"
          width: parent.width
          spacing: Style.space(10)

          ToggleRow {
            label: strings.t("group.enable")
            hint: strings.t("group.enable.hint")
            checked: root.cfg.groups.enabled
            onSwitched: if (root.service) root.service.setGroupsEnabled(!root.cfg.groups.enabled)
          }

          Column {
            visible: root.cfg.groups.enabled
            width: parent.width
            spacing: Style.space(10)

            PanelSectionHeader {
              text: strings.t("group.orientation")
              foreground: root.bar.foreground
              fontFamily: root.bar.fontFamily
            }

            ButtonGroup {
              anchors.horizontalCenter: parent.horizontalCenter
              foreground: root.bar.foreground
              options: [
                { value: "horizontal", label: strings.t("group.horizontal") },
                { value: "vertical", label: strings.t("group.vertical") }
              ]
              value: root.cfg.groups.orientation
              onChanged: function(v) { if (root.service) root.service.setGroupsOrientation(v) }
            }

            PanelSectionHeader {
              text: strings.t("group.position")
              foreground: root.bar.foreground
              fontFamily: root.bar.fontFamily
            }

            Dropdown {
              width: parent.width
              options: [
                { value: "top", label: strings.t("group.position.top") },
                { value: "bottom", label: strings.t("group.position.bottom") },
                { value: "left", label: strings.t("group.position.left") },
                { value: "right", label: strings.t("group.position.right") }
              ]
              value: root.cfg.groups.position
              foreground: root.bar.foreground
              fontFamily: root.bar.fontFamily
              onChanged: function(v) { if (root.service) root.service.setGroupsPosition(v) }
            }

            StepperRow {
              label: strings.t("group.height")
              hint: strings.t("group.height.hint")
              value: root.cfg.groups.height + " px"
              onDecrease: if (root.service) root.service.stepGroupsHeight(-1)
              onIncrease: if (root.service) root.service.stepGroupsHeight(1)
            }

            PanelSectionHeader {
              text: strings.t("group.tabColors")
              foreground: root.bar.foreground
              fontFamily: root.bar.fontFamily
            }

            ColorRow {
              label: strings.t("group.activeText")
              colorValue: root.cfg.groups.activeText
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("activeText", v) }
            }
            ColorRow {
              label: strings.t("group.activeBackground")
              colorValue: root.cfg.groups.activeBackground
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("activeBackground", v) }
            }
            ColorRow {
              label: strings.t("group.inactiveText")
              colorValue: root.cfg.groups.inactiveText
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("inactiveText", v) }
            }
            ColorRow {
              label: strings.t("group.inactiveBackground")
              colorValue: root.cfg.groups.inactiveBackground
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("inactiveBackground", v) }
            }

            PanelSectionHeader {
              text: strings.t("group.borderColors")
              foreground: root.bar.foreground
              fontFamily: root.bar.fontFamily
            }

            ColorRow {
              label: strings.t("group.borderActive")
              hint: strings.t("group.borderActive.hint")
              colorValue: root.cfg.groups.borderActive
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("borderActive", v) }
            }
            ColorRow {
              label: strings.t("group.borderInactive")
              colorValue: root.cfg.groups.borderInactive
              onCommitted: function(v) { if (root.service) root.service.setGroupsColor("borderInactive", v) }
            }
          }
        }

        Column {
          visible: root.activeTab === "workspaces"
          width: parent.width
          spacing: Style.space(10)

          Label {
            width: parent.width
            text: strings.t("ws.desc")
            wrapMode: Text.WordWrap
            horizontalAlignment: Text.AlignHCenter
          }

          // Picker strips + a single settings block — only the selected
          // workspace's controls render, so the tab's height never grows
          // with the number of enabled presets (hyprmoncfg-style chips).
          PanelSectionHeader {
            width: parent.width
            horizontalAlignment: Text.AlignHCenter
            text: strings.t("tab.workspaces")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          Row {
            id: wsPicker
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Style.space(7)

            Repeater {
              model: root.service ? root.service.workspaceRows.filter(function(r) { return !r.special }) : []

              delegate: Button {
                text: modelData.name
                selected: !!root.activeWsRow && modelData.name === root.activeWsRow.name
                bordered: true
                opacity: modelData.enabled || selected ? 1.0 : 0.5
                foreground: root.bar.foreground
                onClicked: root.activeWs = modelData.name
              }
            }
          }

          PanelSectionHeader {
            width: parent.width
            horizontalAlignment: Text.AlignHCenter
            text: strings.t("ws.special")
            foreground: root.bar.foreground
            fontFamily: root.bar.fontFamily
          }

          Row {
            id: wsSpecialPicker
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Style.space(7)

            Repeater {
              model: root.service ? root.service.workspaceRows.filter(function(r) { return r.special }) : []

              delegate: Button {
                text: String(modelData.name).replace("special:", "")
                selected: !!root.activeWsRow && modelData.name === root.activeWsRow.name
                bordered: true
                opacity: modelData.enabled || selected ? 1.0 : 0.5
                foreground: root.bar.foreground
                onClicked: root.activeWs = modelData.name
              }
            }
          }

          PanelSeparator { foreground: root.bar.foreground }

          WorkspaceRow {
            visible: !!root.activeWsRow
            wsName: root.activeWsRow ? root.activeWsRow.name : ""
            presetOn: root.activeWsRow ? root.activeWsRow.enabled : false
            base: root.activeWsRow ? root.activeWsRow.base : "dwindle"
            mode: root.activeWsRow ? root.activeWsRow.mode : "mix"
            floatW: root.activeWsRow ? (root.activeWsRow.floatW || 0.85) : 0.85
            floatH: root.activeWsRow ? (root.activeWsRow.floatH || 0.85) : 0.85
          }
        }
      }
  // Shared color-picker overlay: a ColorRow's swatch opens it. Palette and
  // saved-slot clicks commit and close; the value field at the top right
  // accepts a hex literal too. Saved slots show the ten most recently
  // committed colors (config.colorHistory).
  Rectangle {
    id: pickerBackdrop
    anchors.fill: parent
    visible: root.pickerRow !== null
    z: 100
    color: Qt.rgba(0, 0, 0, 0.45)

    MouseArea { anchors.fill: parent; onClicked: root.pickerRow = null }

    Rectangle {
      id: pickerCard
      anchors.centerIn: parent
      width: Math.min(parent.width - Style.space(20), Style.space(360))
      height: pickerCol.implicitHeight + Style.space(20)
      radius: Style.cornerRadius
      color: Commons.Color.popups.background
      border.width: Style.normalBorderWidth
      border.color: Commons.Color.popups.border

      // Swallow clicks so they don't fall through to the backdrop close.
      MouseArea { anchors.fill: parent }

      Column {
        id: pickerCol
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.margins: Style.space(10)
        spacing: Style.space(8)

        Item {
          width: parent.width
          height: Math.max(pickerTitle.implicitHeight, pickerField.implicitHeight)

          PlainText {
            id: pickerTitle
            anchors.left: parent.left
            anchors.right: pickerField.left
            anchors.rightMargin: Style.space(8)
            anchors.verticalCenter: parent.verticalCenter
            text: root.pickerRow ? root.pickerRow.label : ""
            elide: Text.ElideRight
          }

          TextField {
            id: pickerField
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            width: Style.space(110)
            color: root.bar.foreground
            text: root.pickerRow ? root.pickerRow.colorValue : ""
            onAccepted: root.commitPicker(text)
            Binding on text {
              value: root.pickerRow ? root.pickerRow.colorValue : ""
              when: !pickerField.activeFocus
            }
          }
        }

        Grid {
          id: paletteGrid
          columns: 6
          spacing: Style.space(4)
          width: parent.width

          Repeater {
            model: [
              "#f5c211", "#e5a50a", "#f57c00", "#d35400", "#c01c28", "#e01b24",
              "#f66151", "#ff7800", "#33d17a", "#26a269", "#2ec27e", "#57e389",
              "#3584e4", "#1c71d8", "#3aa0ff", "#62a0ea", "#9141ac", "#c061cb",
              "#ffffff", "#deddda", "#9a9996", "#77767b", "#000000", "#00000055"
            ]

            delegate: Rectangle {
              required property string modelData
              width: (paletteGrid.width - (paletteGrid.columns - 1) * paletteGrid.spacing) / paletteGrid.columns
              height: width
              radius: Style.cornerRadius
              color: modelData
              border.width: 1
              border.color: paletteSwatch.containsMouse ? root.bar.foreground : Qt.rgba(1, 1, 1, 0.15)

              MouseArea {
                id: paletteSwatch
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.commitPicker(modelData)
              }
            }
          }
        }

        Row {
          id: savedRow
          spacing: Style.space(4)
          width: parent.width

          Repeater {
            model: 10

            delegate: Rectangle {
              required property int index
              readonly property string savedColor:
                (root.cfg.colorHistory && root.cfg.colorHistory[index]) || ""
              width: (savedRow.width - 9 * savedRow.spacing) / 10
              height: width
              radius: Style.cornerRadius
              color: savedColor !== "" ? savedColor : Qt.rgba(1, 1, 1, 0.06)
              border.width: 1
              border.color: savedColor !== ""
                ? (savedHover.containsMouse ? root.bar.foreground : Qt.rgba(1, 1, 1, 0.15))
                : Qt.rgba(1, 1, 1, 0.08)

              MouseArea {
                id: savedHover
                anchors.fill: parent
                hoverEnabled: savedColor !== ""
                enabled: savedColor !== ""
                cursorShape: Qt.PointingHandCursor
                onClicked: if (savedColor !== "") root.commitPicker(savedColor)
              }
            }
          }
        }
      }
    }
  }
    }
  }

  component PlainText: Text {
    textFormat: Text.PlainText
    color: root.bar.foreground
    font.family: root.bar.fontFamily
    font.pixelSize: Style.font.bodySmall
  }

  component Label: PlainText {
    opacity: 0.6
  }

  // One workspace's layout preset. The toggle enables the preset; the base
  // chips pick the omarchy layout (Tiling keeps dwindle, Scrolling and
  // Floating hand the workspace to the omarchy modes), and under Tiling the
  // second group picks the flat overlay — Mix keeps dwindle with expansion,
  // Columns/Rows claim the workspace for the lua layouts. The overlay chips
  // are dimmed and inert under Scrolling/Floating.
  component WorkspaceRow: Item {
    id: wsRow
    property string wsName: ""
    property bool presetOn: false
    property string base: "dwindle"
    property string mode: "mix"
    property real floatW: 0.85
    property real floatH: 0.85

    width: parent ? parent.width : 0
    implicitHeight: wsCol.implicitHeight

    Column {
      id: wsCol
      width: parent.width
      spacing: Style.space(6)

      Row {
        anchors.horizontalCenter: parent.horizontalCenter
        height: Math.max(wsLabel.implicitHeight, wsToggle.implicitHeight)
        spacing: Style.space(14)

        PlainText {
          id: wsLabel
          anchors.verticalCenter: parent.verticalCenter
          text: wsRow.wsName
          elide: Text.ElideRight
        }

        ToggleSwitch {
          id: wsToggle
          anchors.verticalCenter: parent.verticalCenter
          foreground: root.bar.foreground
          checked: wsRow.presetOn
          onToggled: if (root.service) root.service.setWorkspacePreset(wsRow.wsName, !wsRow.presetOn)
        }
      }

      ButtonGroup {
        visible: wsRow.presetOn
        anchors.horizontalCenter: parent.horizontalCenter
        foreground: root.bar.foreground
        focusable: wsRow.presetOn
        options: [
          { value: "dwindle", label: strings.t("ws.tiling") },
          { value: "scrolling", label: strings.t("ws.scrolling") },
          { value: "floating", label: strings.t("ws.floating") }
        ]
        value: wsRow.base
        onChanged: function(v) { if (root.service) root.service.setWorkspaceBase(wsRow.wsName, v) }
      }

      ButtonGroup {
        visible: wsRow.presetOn
        anchors.horizontalCenter: parent.horizontalCenter
        foreground: root.bar.foreground
        focusable: wsRow.presetOn && wsRow.base === "dwindle"
        opacity: wsRow.base === "dwindle" ? 1.0 : 0.35
        options: [
          { value: "mix", label: strings.t("ws.mix") },
          { value: "columns", label: strings.t("ws.columns") },
          { value: "rows", label: strings.t("ws.rows") }
        ]
        value: wsRow.mode
        onChanged: function(v) {
          if (root.service && wsRow.base === "dwindle")
            root.service.setWorkspaceLayout(wsRow.wsName, v)
        }
      }

      // Floating expansion share for this workspace — only meaningful when
      // the base hands the workspace to omarchy floating mode. Unset fields
      // fall back to the global multipliers.
      Column {
        visible: wsRow.presetOn && wsRow.base === "floating"
        width: parent.width
        spacing: Style.space(6)

        PanelSectionHeader {
          text: strings.t("ws.floating.section")
          foreground: root.bar.foreground
          fontFamily: root.bar.fontFamily
        }

        StepperRow {
          label: strings.t("row.width")
          value: root.percent(wsRow.floatW)
          onDecrease: if (root.service) root.service.stepWorkspaceFloat(wsRow.wsName, "width", -1)
          onIncrease: if (root.service) root.service.stepWorkspaceFloat(wsRow.wsName, "width", 1)
        }

        StepperRow {
          label: strings.t("row.height")
          value: root.percent(wsRow.floatH)
          onDecrease: if (root.service) root.service.stepWorkspaceFloat(wsRow.wsName, "height", -1)
          onIncrease: if (root.service) root.service.stepWorkspaceFloat(wsRow.wsName, "height", 1)
        }

        Label {
          width: parent.width
          wrapMode: Text.WordWrap
          text: strings.t("ws.floating.hint")
        }
      }
    }
  }

  component ToggleRow: Item {
    id: row
    property string label: ""
    property string hint: ""
    property bool checked: false
    signal switched()

    width: parent ? parent.width : 0
    implicitHeight: Math.max(labels.implicitHeight, toggle.implicitHeight)

    Column {
      id: labels
      anchors.left: parent.left
      anchors.right: toggle.left
      anchors.rightMargin: Style.space(10)
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.space(2)

      PlainText { width: parent.width; text: row.label; elide: Text.ElideRight }
      Label { width: parent.width; text: row.hint; wrapMode: Text.WordWrap }
    }

    ToggleSwitch {
      id: toggle
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      foreground: root.bar.foreground
      checked: row.checked
      onToggled: row.switched()
    }
  }

  component StepperRow: Item {
    id: stepper
    property string label: ""
    property string value: ""
    property string hint: ""
    signal decrease()
    signal increase()

    width: parent ? parent.width : 0
    implicitHeight: Math.max(labels.implicitHeight, plus.implicitHeight)

    Column {
      id: labels
      anchors.left: parent.left
      anchors.right: minus.left
      anchors.rightMargin: Style.space(10)
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.space(2)

      PlainText { width: parent.width; text: stepper.label; elide: Text.ElideRight }
      Label { width: parent.width; text: stepper.hint; wrapMode: Text.WordWrap; visible: stepper.hint !== "" }
    }
    Button {
      id: plus
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      width: Style.space(34)
      text: "+"
      fontSize: Style.font.bodySmall
      foreground: root.bar.foreground
      fontFamily: root.bar.fontFamily
      verticalPadding: Style.spacing.controlPaddingY
      bordered: true
      onClicked: stepper.increase()
    }
    PlainText {
      anchors.right: plus.left
      anchors.rightMargin: Style.space(6)
      anchors.verticalCenter: parent.verticalCenter
      width: Style.space(70)
      horizontalAlignment: Text.AlignHCenter
      text: stepper.value
    }
    Button {
      id: minus
      anchors.right: plus.left
      anchors.rightMargin: Style.space(82)
      anchors.verticalCenter: parent.verticalCenter
      width: Style.space(34)
      text: "−"
      fontSize: Style.font.bodySmall
      foreground: root.bar.foreground
      fontFamily: root.bar.fontFamily
      verticalPadding: Style.spacing.controlPaddingY
      bordered: true
      onClicked: stepper.decrease()
    }
  }

  // A labeled hex-color field ("#rrggbb" or "#aarrggbb") with a live swatch.
  // Tapping the swatch opens the shared picker overlay (palette + saved
  // slots + value field) instead of an inline text field.
  component ColorRow: Item {
    id: colorRow
    property string label: ""
    property string hint: ""
    property string colorValue: "#ffffff"
    signal committed(string value)

    width: parent ? parent.width : 0
    implicitHeight: Math.max(labels.implicitHeight, swatch.implicitHeight)

    Column {
      id: labels
      anchors.left: parent.left
      anchors.right: swatch.left
      anchors.rightMargin: Style.space(10)
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.space(2)

      PlainText { width: parent.width; text: colorRow.label; elide: Text.ElideRight }
      Label { width: parent.width; text: colorRow.hint; wrapMode: Text.WordWrap; visible: colorRow.hint !== "" }
    }

    Rectangle {
      id: swatch
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      width: Style.space(26)
      height: width
      radius: Style.cornerRadius
      color: Model.normalizeColor(colorRow.colorValue, "#00000000")
      border.width: 1
      border.color: swatchHover.containsMouse ? root.bar.foreground : Qt.darker(root.bar.foreground, 1.6)
      opacity: 0.9

      MouseArea {
        id: swatchHover
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: root.openColorPicker(colorRow)
      }
    }
  }

}
