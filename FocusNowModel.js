// Pure Hyprland state parsing and layout planning for Focus Now. The planner
// uses rectangle intervals and axis allocations rather than remembered
// per-window base sizes.
var MULTIPLIERS = [0.25, 0.33, 0.4, 0.5, 0.6, 0.67, 0.75, 0.8, 0.85, 0.9, 0.95]
var EXPAND_MODES = ["off", "fullscreen", "near"]
var EDGE_TOLERANCE = 24
var COLLAPSE_SIZE_DEFAULT = 57
var COLLAPSE_SIZE_MIN = 32
var COLLAPSE_SIZE_MAX = 300
var COLLAPSE_SIZE_STEP = 5
var MINIMUM_SIZE = COLLAPSE_SIZE_DEFAULT
var HOVER_DELAY_DEFAULT = 120
var HOVER_DELAY_MAX = 2000
var HOVER_DELAY_STEP = 50
var FULLSCREEN_DELAY_DEFAULT = 5000
var FULLSCREEN_DELAY_MIN = 1000
var FULLSCREEN_DELAY_MAX = 60000
var FULLSCREEN_DELAY_STEP = 500
// Expansion animation duration in milliseconds; 0 keeps the compositor's
// own "windows" leaf speed untouched.
var ANIMATE_SPEED_DEFAULT = 0
var ANIMATE_SPEED_MAX = 3000
var ANIMATE_SPEED_STEP = 50

function parseJson(raw, fallback) {
  var decoded = fallback
  if (raw !== undefined && raw !== null && raw !== "") {
    try {
      decoded = JSON.parse(raw)
    } catch (error) {
      decoded = fallback
    }
  }
  return decoded === undefined ? fallback : decoded
}

function numberOr(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  var parsed = Number(value)
  if (parsed !== parsed || parsed === Infinity || parsed === -Infinity) return fallback
  return parsed
}

function clamp(value, lower, upper) {
  return value < lower ? lower : (value > upper ? upper : value)
}

function absolutePath(value) {
  var path = String(value || "").trim()
  return /^\//.test(path) ? path : ""
}

function nearestMultiplier(value, fallback) {
  var wanted = numberOr(value, fallback)
  var result = MULTIPLIERS[0]
  var distance = Math.abs(wanted - result)
  for (var i = 1; i < MULTIPLIERS.length; i++) {
    var nextDistance = Math.abs(wanted - MULTIPLIERS[i])
    if (nextDistance < distance) {
      result = MULTIPLIERS[i]
      distance = nextDistance
    }
  }
  return result
}

function stepMultiplier(value, direction) {
  var index = MULTIPLIERS.indexOf(nearestMultiplier(value, 0.85))
  return MULTIPLIERS[clamp(index + (direction < 0 ? -1 : 1), 0, MULTIPLIERS.length - 1)]
}

function normalizeHoverDelay(value) {
  return clamp(Math.round(numberOr(value, HOVER_DELAY_DEFAULT)), 0, HOVER_DELAY_MAX)
}

function stepHoverDelay(value, direction) {
  return clamp(normalizeHoverDelay(value) + (direction < 0 ? -1 : 1) * HOVER_DELAY_STEP, 0, HOVER_DELAY_MAX)
}

function normalizeFullscreenDelay(value) {
  return clamp(Math.round(numberOr(value, FULLSCREEN_DELAY_DEFAULT)), FULLSCREEN_DELAY_MIN, FULLSCREEN_DELAY_MAX)
}

function stepFullscreenDelay(value, direction) {
  return clamp(normalizeFullscreenDelay(value) + (direction < 0 ? -1 : 1) * FULLSCREEN_DELAY_STEP, FULLSCREEN_DELAY_MIN, FULLSCREEN_DELAY_MAX)
}

function normalizeAnimateSpeed(value) {
  return clamp(Math.round(numberOr(value, ANIMATE_SPEED_DEFAULT)), 0, ANIMATE_SPEED_MAX)
}

function stepAnimateSpeed(value, direction) {
  return clamp(normalizeAnimateSpeed(value) + (direction < 0 ? -1 : 1) * ANIMATE_SPEED_STEP, 0, ANIMATE_SPEED_MAX)
}

function normalizeCollapseSize(value) {
  return clamp(Math.round(numberOr(value, COLLAPSE_SIZE_DEFAULT)), COLLAPSE_SIZE_MIN, COLLAPSE_SIZE_MAX)
}

function stepCollapseSize(value, direction) {
  return clamp(normalizeCollapseSize(value) + (direction < 0 ? -1 : 1) * COLLAPSE_SIZE_STEP, COLLAPSE_SIZE_MIN, COLLAPSE_SIZE_MAX)
}

function normalizeBlurSize(value) {
  return clamp(Math.round(numberOr(value, 8)), 1, 100)
}

function stepBlurSize(value, direction) {
  return clamp(normalizeBlurSize(value) + (direction < 0 ? -1 : 1) * 2, 1, 100)
}

function normalizeBlurPasses(value) {
  return clamp(Math.round(numberOr(value, 1)), 1, 8)
}

function stepBlurPasses(value, direction) {
  return clamp(normalizeBlurPasses(value) + (direction < 0 ? -1 : 1), 1, 8)
}

// Opacity is a whole percent in config (80 = 80%); the lua setter divides
// by 100 for decoration.inactive_opacity.
function normalizeTransparencyOpacity(value) {
  return clamp(Math.round(numberOr(value, 80)), 10, 100)
}

function stepTransparencyOpacity(value, direction) {
  return clamp(normalizeTransparencyOpacity(value) + (direction < 0 ? -1 : 1) * 5, 10, 100)
}

// Per-workspace layout presets keyed by workspace name ("2",
// "special:scratchpad"). Each entry: { enabled, open:"horizontal"|"vertical",
// base:"dwindle"|"scrolling"|"floating", mode:"mix"|"columns"|"rows",
// floating:{widthMultiplier?, heightMultiplier?} }.
// `base` is the omarchy layout the workspace runs underneath; the mix/columns/
// rows overlay only applies while base is dwindle — scrolling and floating
// have no overlay. `floating` holds the per-workspace expansion share used
// when a floating window expands on that workspace; absent fields fall back
// to the global multipliers.
function normalizeColumns(source) {
  var result = {}
  if (!source || typeof source !== "object" || Array.isArray(source)) return result
  for (var name in source) {
    if (typeof name !== "string" || !name) continue
    var entry = source[name]
    if (!entry || typeof entry !== "object") continue
    var base = entry.base === "scrolling" || entry.base === "floating" ? entry.base : "dwindle"
    var fl = entry.floating && typeof entry.floating === "object" ? entry.floating : {}
    var norm = {
      enabled: !!entry.enabled,
      open: entry.open === "vertical" ? "vertical" : "horizontal",
      base: base,
      // A legacy enabled entry had no mode and meant the columns provider;
      // only an explicit "mix"/"off" opt-out leaves the overlay on dwindle.
      mode: entry.mode === "rows" || entry.mode === "columns" ? entry.mode
          : (entry.mode === "mix" || entry.mode === "off") ? "mix" : "columns"
    }
    // Only persisted fields appear — an absent floating section falls back
    // to the global multipliers at apply time.
    var floating = {}
    if (Number.isFinite(fl.widthMultiplier)) floating.widthMultiplier = nearestMultiplier(fl.widthMultiplier, 0.85)
    if (Number.isFinite(fl.heightMultiplier)) floating.heightMultiplier = nearestMultiplier(fl.heightMultiplier, 0.85)
    if (Object.keys(floating).length) norm.floating = floating
    result[name] = norm
  }
  return result
}

// The expansion share a floating window grows to on a workspace: the
// per-workspace override under columns.<ws>.floating, else the global
// multipliers.
function floatingMultipliers(wsName, cfg) {
  var entry = cfg && cfg.columns && wsName ? cfg.columns[wsName] : null
  var fl = entry && entry.floating && typeof entry.floating === "object" ? entry.floating : {}
  return {
    widthMultiplier: Number.isFinite(fl.widthMultiplier) ? fl.widthMultiplier : nearestMultiplier(cfg && cfg.widthMultiplier, 0.85),
    heightMultiplier: Number.isFinite(fl.heightMultiplier) ? fl.heightMultiplier : nearestMultiplier(cfg && cfg.heightMultiplier, 0.85)
  }
}

// Group-tab overlay options. Colors are stored as QML hex ("#rrggbb" or
// "#aarrggbb"); border colors are converted to Hyprland's rgb()/rgba()
// forms by toHlColor when the service writes the group border options.
function normalizeColor(value, fallback) {
  var s = String(value || "").trim()
  var m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(s)
    || /^rgba?\(([0-9a-fA-F]{6})([0-9a-fA-F]{2})?\)$/.exec(s)
  if (m) return "#" + m[1].toLowerCase() + (m[2] ? m[2].toLowerCase() : "")
  return fallback
}

function toHlColor(value) {
  var s = normalizeColor(value, "")
  if (!s) return String(value || "")
  return s.length === 9 ? "rgba(" + s.slice(1) + ")" : "rgb(" + s.slice(1) + ")"
}

function normalizeGroups(source) {
  var src = source && typeof source === "object" && !Array.isArray(source) ? source : {}
  var height = Math.round(numberOr(src.height, 26))
  var position = ["top", "bottom", "left", "right"].indexOf(src.position) >= 0 ? src.position : "top"
  return {
    enabled: src.enabled !== false,
    position: position,
    orientation: src.orientation === "vertical" ? "vertical" : "horizontal",
    height: Math.max(16, Math.min(48, height)),
    borderActive: normalizeColor(src.borderActive, "#f5c211"),
    borderInactive: normalizeColor(src.borderInactive, "#8a6d00"),
    activeText: normalizeColor(src.activeText, "#ffffffff"),
    activeBackground: normalizeColor(src.activeBackground, "#3aa0ff66"),
    inactiveText: normalizeColor(src.inactiveText, "#ffffffff"),
    inactiveBackground: normalizeColor(src.inactiveBackground, "#00000055")
  }
}

// Popup behavior: onOpen leaves apps' float-on-open rules alone (Steam,
// portals); off tiles windows that open floating. color marks windows the
// user popped out (+pop tag) with a distinct border via a tag-matched
// border_color window rule.
function normalizePopup(source) {
  var src = source && typeof source === "object" && !Array.isArray(source) ? source : {}
  return {
    onOpen: src.onOpen === true,
    color: normalizeColor(src.color, "")
  }
}

function normalizeBlur(source) {
  var src = source && typeof source === "object" && !Array.isArray(source) ? source : {}
  return {
    enabled: src.enabled === true,
    size: normalizeBlurSize(src.size),
    passes: normalizeBlurPasses(src.passes)
  }
}

function normalizeTransparency(source) {
  var src = source && typeof source === "object" && !Array.isArray(source) ? source : {}
  return {
    enabled: src.enabled === true,
    opacity: normalizeTransparencyOpacity(src.opacity)
  }
}

// The color picker's saved slots: at most 10 normalized colors, first-seen
// order wins on duplicates.
function normalizeColorHistory(source) {
  var out = []
  if (!Array.isArray(source)) return out
  for (var i = 0; i < source.length && out.length < 10; i++) {
    var c = normalizeColor(source[i], "")
    if (c && out.indexOf(c) < 0) out.push(c)
  }
  return out
}

// Model for the group-tab overlay: one strip per group on a workspace that
// is visible on a monitor (its active or special workspace). Members keep
// the group's own address order (the tab order the native groupbar uses);
// the member Hyprland reports as visible is the active tab. Coordinates are
// monitor-local so a screen-anchored surface can draw them unchanged.
// `position` is the strip edge (top/bottom/left/right) and `layoutByWs` maps
// workspace names to their live layout: lua layouts inset the client so the
// strip has real space (`outside`); elsewhere only top is reserved (the
// native groupbar extents) and other sides fall back to drawing inside the
// client edge.
function groupBars(clients, monitors, position, layoutByWs) {
  var bars = []
  if (!Array.isArray(clients) || !monitors || typeof monitors !== "object") return bars
  var metas = {}
  var wsOf = {}
  for (var i = 0; i < clients.length; i++) {
    var meta = windowMeta(clients[i])
    if (meta && meta.address) {
      metas[meta.address] = meta
      wsOf[meta.address] = String(meta.workspaceId)
    }
  }
  var visible = {}
  for (var id in monitors) {
    var mon = monitors[id]
    if (mon && mon.activeWorkspace) visible[mon.activeWorkspace] = true
    if (mon && mon.specialWorkspace) visible[mon.specialWorkspace] = true
  }
  var groups = {}
  for (var addr in metas) {
    var w = metas[addr]
    if (!w.groupedAddrs.length || !w.mapped) continue
    if (!visible[wsOf[addr]]) continue
    var key = w.groupedAddrs.slice().sort().join("|")
    var g = groups[key]
    if (!g) g = groups[key] = { key: key, addrs: w.groupedAddrs.slice(), metas: {}, current: null }
    g.metas[addr] = w
    if (w.visible) g.current = w
  }
  for (var k in groups) {
    var grp = groups[k]
    var owner = grp.current
    if (!owner) {
      for (var a in grp.metas) { owner = grp.metas[a]; break }
    }
    if (!owner) continue
    var mon = monitorForWindow(owner, monitors)
    var members = []
    for (i = 0; i < grp.addrs.length; i++) {
      var m = grp.metas[grp.addrs[i]]
      if (!m) continue
      members.push({
        address: m.address,
        title: m.title,
        klass: m.cls,
        active: grp.current ? m.address === grp.current.address : i === 0
      })
    }
    if (!members.length) continue
    var wsName = wsOf[owner.address]
    var layout = layoutByWs && layoutByWs[wsName] ? String(layoutByWs[wsName]) : ""
    var outside = position === "top" || String(layout).indexOf("lua:") === 0
    bars.push({
      key: k,
      ws: wsName,
      monitorId: owner.monitor,
      monitorName: mon ? mon.name : "",
      outside: outside,
      x: owner.x - (mon ? mon.x : 0),
      y: owner.y - (mon ? mon.y : 0),
      w: owner.w,
      h: owner.h,
      members: members
    })
  }
  return bars
}

function normalizeConfig(raw) {
  var source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  var expandMode = EXPAND_MODES.indexOf(source.expandMode) >= 0 ? source.expandMode : "near"
  return {
    enabled: source.enabled !== false,
    hoverFocus: source.hoverFocus !== false,
    expandMode: expandMode,
    widthMultiplier: nearestMultiplier(source.widthMultiplier, 0.85),
    heightMultiplier: nearestMultiplier(source.heightMultiplier, 0.85),
    collapseSize: normalizeCollapseSize(source.collapseSize),
    columns: normalizeColumns(source.columns),
    groups: normalizeGroups(source.groups),
    popup: normalizePopup(source.popup),
    blur: normalizeBlur(source.blur),
    transparency: normalizeTransparency(source.transparency),
    colorHistory: normalizeColorHistory(source.colorHistory),
    hoverDelay: normalizeHoverDelay(source.hoverDelay),
    fullscreenDelay: normalizeFullscreenDelay(source.fullscreenDelay),
    includeFloating: !!source.includeFloating,
    stickyFullscreen: !!source.stickyFullscreen,
    mouseRefocus: !!source.mouseRefocus,
    animate: source.animate !== false,
    animateSpeed: normalizeAnimateSpeed(source.animateSpeed),
    bins: {
      node: absolutePath(source.nodePath),
      hyprctl: absolutePath(source.hyprctlPath),
      timeout: absolutePath(source.timeoutPath)
    }
  }
}

function workspaceKey(workspace) {
  if (!workspace || typeof workspace !== "object") return workspace
  return workspace.id !== undefined ? workspace.id : workspace.name
}

function windowMeta(client) {
  if (!client || typeof client !== "object") return null
  var at = Array.isArray(client.at) ? client.at : []
  var size = Array.isArray(client.size) ? client.size : []
  var internalFullscreen = numberOr(client.fullscreen, 0)
  var clientFullscreen = numberOr(client.fullscreenClient, 0)
  return {
    address: String(client.address || ""),
    cls: String(client.class || client.initialClass || ""),
    title: String(client.title || ""),
    x: numberOr(at[0], 0),
    y: numberOr(at[1], 0),
    w: numberOr(size[0], 0),
    h: numberOr(size[1], 0),
    workspaceId: workspaceKey(client.workspace),
    floating: !!client.floating,
    fullscreenMode: internalFullscreen,
    fullscreenClientMode: clientFullscreen,
    // Only the compositor state means the window actually covers the screen;
    // fullscreenClient is what the app is told and stays set after unfullscreen.
    fullscreen: internalFullscreen > 0,
    pinned: !!client.pinned,
    mapped: client.mapped !== false,
    // Grouped windows draw a group bar inside their cell, above the client —
    // the layouts reserve it on top of the collapse floor. groupSize matters
    // because a stacked groupbar draws one strip per member.
    grouped: Array.isArray(client.grouped) ? client.grouped.length > 0 : !!client.grouped,
    groupSize: Array.isArray(client.grouped) ? client.grouped.length : (client.grouped ? 1 : 0),
    groupedAddrs: Array.isArray(client.grouped) ? client.grouped.map(String) : [],
    // Hyprland reports group members other than the current one as
    // !visible — the overlay uses it to mark the active tab.
    visible: client.visible !== false,
    monitor: numberOr(client.monitor, -1),
    tags: Array.isArray(client.tags) ? client.tags.map(String) : []
  }
}

function parseClients(raw) {
  var clients = parseJson(raw, [])
  var result = {}
  if (!Array.isArray(clients)) return result
  for (var i = 0; i < clients.length; i++) {
    var win = windowMeta(clients[i])
    if (win && win.address) result[win.address] = win
  }
  return result
}

function parseActiveWindow(raw) {
  var meta = null
  var client = parseJson(raw, null)
  if (client) meta = windowMeta(client)
  return meta
}

function monitorMeta(monitor) {
  if (!monitor || typeof monitor !== "object") return null
  var scale = numberOr(monitor.scale, 1)
  if (!(scale > 0)) scale = 1
  var reserved = Array.isArray(monitor.reserved) ? monitor.reserved : []
  var inset = {
    x1: numberOr(reserved[0], 0),
    y1: numberOr(reserved[1], 0),
    x2: numberOr(reserved[2], 0),
    y2: numberOr(reserved[3], 0)
  }
  // Monitor positions and reserved edges are in logical (post-scale) units;
  // only the pixel size needs dividing. width/height are the panel mode —
  // odd transforms (90°/270°, flipped or not) rotate the surface, so the
  // size must swap axes before scaling or every work-area computation runs
  // in the wrong orientation.
  var transform = numberOr(monitor.transform, 0)
  var rotated = transform % 2 === 1
  var pixelW = numberOr(rotated ? monitor.height : monitor.width, 0)
  var pixelH = numberOr(rotated ? monitor.width : monitor.height, 0)
  return {
    id: numberOr(monitor.id, -1),
    focused: !!monitor.focused,
    name: String(monitor.name || ""),
    x: numberOr(monitor.x, 0),
    y: numberOr(monitor.y, 0),
    w: pixelW / scale,
    h: pixelH / scale,
    activeWorkspace: String(monitor.activeWorkspace && monitor.activeWorkspace.name || ""),
    specialWorkspace: String(monitor.specialWorkspace && monitor.specialWorkspace.name || ""),
    wa: {
      x: numberOr(monitor.x, 0) + inset.x1,
      y: numberOr(monitor.y, 0) + inset.y1,
      w: pixelW / scale - inset.x1 - inset.x2,
      h: pixelH / scale - inset.y1 - inset.y2
    }
  }
}

function parseMonitors(raw) {
  var monitors = parseJson(raw, [])
  var result = {}
  if (!Array.isArray(monitors)) return result
  for (var i = 0; i < monitors.length; i++) {
    var monitor = monitorMeta(monitors[i])
    if (monitor) result[monitor.id] = monitor
  }
  return result
}

var monitorForWindow = function(win, monitors) {
  if (!win || !monitors) return null
  var id = numberOr(win.monitor, -1)
  return Object.prototype.hasOwnProperty.call(monitors, id) ? monitors[id] : null
}

function hasTag(win, wanted) {
  if (!win || !Array.isArray(win.tags)) return false
  return win.tags.indexOf(String(wanted || "")) >= 0
}

function pointInsideWindow(win, cursor, topInset, margin) {
  if (!win || !cursor) return false
  var inset = Math.max(0, numberOr(topInset, 0))
  var border = Math.max(0, numberOr(margin, 0))
  return cursor.x >= win.x + border && cursor.x < win.x + win.w - border &&
    cursor.y >= win.y + inset + border && cursor.y < win.y + win.h - border
}

function isActionable(win, includeFloating) {
  // The pop tag only marks a currently popped-out (floating) window. A tiled
  // window still carrying it has a stale tag — the restore untag either ran
  // already or never will — so it must not keep the window unexpandable.
  return !!win && !!win.address && win.mapped !== false && !win.pinned &&
    !(win.floating && hasTag(win, "pop")) && win.w > 0 && win.h > 0 &&
    (!!includeFloating || !win.floating)
}

function clientsList(byAddress) {
  return Object.getOwnPropertyNames(byAddress || {}).reduce(function(list, address) {
    list.push(byAddress[address])
    return list
  }, [])
}

function workspaceWindows(byAddress, focused, includeFloating) {
  var result = []
  for (var address in byAddress) {
    if (!Object.prototype.hasOwnProperty.call(byAddress, address)) continue
    var win = byAddress[address]
    if (!isActionable(win, includeFloating)) continue
    if (String(win.workspaceId) === String(focused.workspaceId) &&
        numberOr(win.monitor, -1) === numberOr(focused.monitor, -1)) result.push(win)
  }
  return result
}

var overlapAmount = function(a1, a2, b1, b2) {
  var lowerEdge = a1 > b1 ? a1 : b1
  var upperEdge = a2 < b2 ? a2 : b2
  return upperEdge - lowerEdge
}

function intervalFor(win, axis) {
  var lo = axis === "x" ? win.x : win.y
  var span = axis === "x" ? win.w : win.h
  // A degenerate (negative-size) window inverts its range — normalize so it
  // still overlaps the neighbors it is squeezed against instead of dropping
  // out of clustering entirely.
  return span < 0 ? [lo + span, lo] : [lo, lo + span]
}

function clusterStrips(windows, axis) {
  var visited = new Array(windows.length).fill(false)
  var strips = []
  for (var start = 0; start < windows.length; start++) {
    if (visited[start]) continue
    var queue = [start]
    var members = []
    visited[start] = true
    var left = Infinity
    var right = -Infinity
    while (queue.length) {
      var index = queue.shift()
      var win = windows[index]
      var range = intervalFor(win, axis)
      members.push(win)
      left = Math.min(left, range[0])
      right = Math.max(right, range[1])
      for (var other = 0; other < windows.length; other++) {
        if (visited[other]) continue
        var otherRange = intervalFor(windows[other], axis)
        if (overlapAmount(range[0], range[1], otherRange[0], otherRange[1]) > EDGE_TOLERANCE) {
          visited[other] = true
          queue.push(other)
        }
      }
    }
    strips.push({ a1: left, a2: right, windows: members })
  }
  strips.sort(function(a, b) { return a.a1 - b.a1 })
  return strips
}

function axisPool(focused, windows, axis) {
  var result = []
  var focusedRange = axis === "x" ? [focused.y, focused.y + focused.h] : [focused.x, focused.x + focused.w]
  for (var i = 0; i < windows.length; i++) {
    var range = intervalFor(windows[i], axis === "x" ? "y" : "x")
    // Any positive perpendicular overlap puts a window in the pool: squeezed
    // members under the edge threshold are exactly the ones that need ops.
    if (overlapAmount(focusedRange[0], focusedRange[1], range[0], range[1]) > 0) result.push(windows[i])
  }
  return result
}

function minDim(mon, axis, collapseSize) {
  return collapseSize !== undefined ? normalizeCollapseSize(collapseSize) : MINIMUM_SIZE
}

function workAreaDim(mon, axis, fallback) {
  if (!mon || !mon.wa) return fallback
  if (axis === "x") return mon.wa.w > 0 ? mon.wa.w : fallback
  return mon.wa.h > 0 ? mon.wa.h : fallback
}

function minWindowsSpan(windows, axis, minimum) {
  if (!windows || windows.length <= 1) return minimum
  var subStrips = clusterStrips(windows, axis)
  if (subStrips.length > 1) {
    var gapSum = 0
    for (var g = 1; g < subStrips.length; g++) {
      gapSum += Math.max(0, subStrips[g].a1 - subStrips[g - 1].a2)
    }
    var subTotal = gapSum
    for (var s = 0; s < subStrips.length; s++) {
      subTotal += minWindowsSpan(subStrips[s].windows, axis, minimum)
    }
    return subTotal
  }
  var perpAxis = axis === "x" ? "y" : "x"
  var bands = clusterStrips(windows, perpAxis)
  if (bands.length <= 1) return minimum
  var widest = minimum
  for (var b = 0; b < bands.length; b++) {
    widest = Math.max(widest, minWindowsSpan(bands[b].windows, axis, minimum))
  }
  return widest
}

function distributeRemaining(strips, remainder, minimums) {
  var result = Array.isArray(minimums) ? minimums.slice() : new Array(strips.length).fill(minimums)
  var minSum = result.reduce(function(sum, value) { return sum + value }, 0)
  var spare = remainder - minSum
  if (!(spare > 0)) return result
  var assigned = 0
  for (var i = 0; i < strips.length; i++) {
    var share = i === strips.length - 1 ? spare - assigned : Math.round(spare / strips.length)
    result[i] += share
    assigned += share
  }
  return result
}

function assignStripTargets(windows, axis, span, minimum, out) {
  if (!windows || !windows.length) return
  var subStrips = clusterStrips(windows, axis)
  if (subStrips.length > 1) {
    var gapSum = 0
    for (var g = 1; g < subStrips.length; g++) {
      gapSum += Math.max(0, subStrips[g].a1 - subStrips[g - 1].a2)
    }
    var subMins = subStrips.map(function(sub) { return minWindowsSpan(sub.windows, axis, minimum) })
    var subShares = distributeRemaining(subStrips, Math.max(0, span - gapSum), subMins)
    for (var s = 0; s < subStrips.length; s++) {
      assignStripTargets(subStrips[s].windows, axis, subShares[s], minimum, out)
    }
    return
  }
  var perpAxis = axis === "x" ? "y" : "x"
  var bands = clusterStrips(windows, perpAxis)
  if (bands.length > 1) {
    for (var b = 0; b < bands.length; b++) {
      assignStripTargets(bands[b].windows, axis, span, minimum, out)
    }
    return
  }
  for (var j = 0; j < windows.length; j++) {
    var address = windows[j].address
    if (!out[address]) out[address] = {}
    if (axis === "x") out[address].w = span
    else out[address].h = span
  }
}

function axisTargets(focused, windows, mon, axis, multiplier, collapseSize, release) {
  var pool = axisPool(focused, windows, axis)
  var strips = clusterStrips(pool, axis)
  if (!strips.length) return {}
  var focusedIndex = -1
  for (var i = 0; i < strips.length && focusedIndex < 0; i++) {
    if (strips[i].windows.some(function(win) { return win.address === focused.address })) focusedIndex = i
  }
  if (focusedIndex < 0) return {}

  var currentSpan = strips.reduce(function(sum, strip) { return sum + strip.a2 - strip.a1 }, 0)
  var workArea = workAreaDim(mon, axis, currentSpan)
  var minimum = minDim(mon, axis, collapseSize)
  var stripMins = strips.map(function(strip) { return minWindowsSpan(strip.windows, axis, minimum) })
  var minSum = stripMins.reduce(function(sum, value) { return sum + value }, 0)
  var focusedMin = stripMins[focusedIndex]
  var otherMins = stripMins.filter(function(_, index) { return index !== focusedIndex })
  var otherMinSum = minSum - focusedMin
  var total = strips.length === 1 ? workArea : Math.max(currentSpan, minSum)
  var share = multiplier
  var focusedTarget = strips.length === 1
    ? Math.round(total)
    : Math.round(clamp(total * share, focusedMin, Math.max(focusedMin, total - otherMinSum)))
  var shares = strips.length === 1 ? [] : distributeRemaining(
    strips.filter(function(_, index) { return index !== focusedIndex }),
    total - focusedTarget,
    otherMins
  )
  var result = {}
  var shareIndex = 0
  for (i = 0; i < strips.length; i++) {
    var target = i === focusedIndex ? focusedTarget : shares[shareIndex++]
    if (i === focusedIndex) {
      for (var j = 0; j < strips[i].windows.length; j++) {
        var address = strips[i].windows[j].address
        if (!result[address]) result[address] = {}
        if (axis === "x") result[address].w = target
        else result[address].h = target
      }
    } else {
      assignStripTargets(strips[i].windows, axis, target, minimum, result)
    }
  }
  return result
}

function mergeTargets(xTargets, yTargets) {
  var result = {}
  var address
  for (address in xTargets) result[address] = { w: xTargets[address].w, h: xTargets[address].h }
  for (address in yTargets) {
    if (!result[address]) result[address] = {}
    if (yTargets[address].w > 0) result[address].w = yTargets[address].w
    if (yTargets[address].h > 0) result[address].h = yTargets[address].h
  }
  return result
}

function layoutTargets(focused, byAddress, monitors, cfg) {
  if (!isActionable(focused, cfg.includeFloating)) return {}
  var windows = workspaceWindows(byAddress, focused, cfg.includeFloating)
  if (!windows.length) return {}
  var monitor = monitorForWindow(focused, monitors)
  return mergeTargets(
    axisTargets(focused, windows, monitor, "x", cfg.widthMultiplier, cfg.collapseSize, cfg.release),
    axisTargets(focused, windows, monitor, "y", cfg.heightMultiplier, cfg.collapseSize, cfg.release)
  )
}

function resizeDirection(index, last) {
  if (index === 0) return 1
  if (index === last) return -1
  return index % 2 === 0 ? 1 : -1
}

function largestSpanFirst(windows, axis) {
  return windows.slice().sort(function(a, b) {
    return (axis === "x" ? b.h - a.h : b.w - a.w)
  })
}

var MAX_GROW_STEP = 320
var MAX_SHRINK_STEP = 900

function stepDelta(rawChange, direction) {
  var limit = rawChange >= 0 ? MAX_GROW_STEP : MAX_SHRINK_STEP
  var capped = Math.max(-limit, Math.min(limit, rawChange))
  return capped * direction
}

function axisResizeOps(focused, windows, axis, targets) {
  var strips = clusterStrips(axisPool(focused, windows, axis), axis)
  var ops = []
  var focusedIndex = -1
  for (var i = 0; i < strips.length && focusedIndex < 0; i++) {
    if (strips[i].windows.some(function(win) { return win.address === focused.address })) focusedIndex = i
  }
  if (focusedIndex < 0) return ops

  var focusedTarget = targets[focused.address]
  if (strips.length > 1 && focusedTarget) {
    var wanted = axis === "x" ? focusedTarget.w : focusedTarget.h
    var current = axis === "x" ? focused.w : focused.h
    var delta = stepDelta((wanted || current) - current, resizeDirection(focusedIndex, strips.length - 1))
    if (Math.abs(delta) > 2) ops.push(axis === "x"
      ? { address: focused.address, dx: delta, dy: 0, candidate: 0 }
      : { address: focused.address, dx: 0, dy: delta, candidate: 0 })
  }

  var candidate = ops.length
  for (i = 0; i < strips.length; i++) {
    if (i === focusedIndex) continue
    var direction = resizeDirection(i, strips.length - 1)
    var candidates = largestSpanFirst(strips[i].windows, axis)
    for (var j = 0; j < candidates.length; j++) {
      var win = candidates[j]
      var target = targets[win.address]
      if (!target) continue
      wanted = axis === "x" ? target.w : target.h
      current = axis === "x" ? win.w : win.h
      delta = stepDelta((wanted || current) - current, direction)
      if (Math.abs(delta) <= 2) continue
      ops.push(axis === "x"
        ? { address: win.address, dx: delta, dy: 0, candidate: candidate + j }
        : { address: win.address, dx: 0, dy: delta, candidate: candidate + j })
    }
    candidate += candidates.length
  }
  return ops
}

function layoutOps(focused, byAddress, monitors, cfg) {
  var targets = layoutTargets(focused, byAddress, monitors, cfg)
  var windows = workspaceWindows(byAddress, focused, cfg.includeFloating)
  return {
    targets: targets,
    ops: axisResizeOps(focused, windows, "x", targets)
      .concat(axisResizeOps(focused, windows, "y", targets))
  }
}

function sameSize(a, b, tolerance) {
  var limit = tolerance === undefined ? 4 : tolerance
  var widthDelta = a && b ? Math.abs(a.w - b.w) : Infinity
  var heightDelta = a && b ? Math.abs(a.h - b.h) : Infinity
  return widthDelta <= limit && heightDelta <= limit
}

function targetReached(win, target, tolerance) {
  if (!win || !target) return false
  var limit = tolerance === undefined ? 32 : tolerance
  var closeEnough = function(actual, wanted) {
    return !(wanted > 0) || Math.abs(actual - wanted) <= limit
  }
  return closeEnough(win.w, target.w) && closeEnough(win.h, target.h)
}

function floatingTarget(focused, monitors, cfg, wsName) {
  var monitor = monitorForWindow(focused, monitors)
  var area = monitor && monitor.wa
  if (!focused || !area || area.w <= 0 || area.h <= 0) return null
  var minimum = minDim(monitor, "x", cfg && cfg.collapseSize)
  var mult = floatingMultipliers(wsName, cfg)
  return {
    x: area.x,
    y: area.y,
    w: Math.max(minimum, Math.round(area.w * mult.widthMultiplier)),
    h: Math.max(minimum, Math.round(area.h * mult.heightMultiplier)),
    wa: area
  }
}

function floatingPlacement(focused, target, cursor) {
  if (!focused || !target) return null
  var area = target.wa
  var minX = area.x
  var minY = area.y
  var maxX = area.x + area.w - target.w
  var maxY = area.y + area.h - target.h
  var x = clamp(focused.x, minX, maxX)
  var y = clamp(focused.y, minY, maxY)
  var pointerInside = cursor && cursor.x >= focused.x && cursor.x < focused.x + focused.w &&
    cursor.y >= focused.y && cursor.y < focused.y + focused.h
  if (pointerInside) {
    if (cursor.x < x || cursor.x >= x + target.w) x = clamp(cursor.x - target.w / 2, minX, maxX)
    if (cursor.y < y || cursor.y >= y + target.h) y = clamp(cursor.y - target.h / 2, minY, maxY)
    // The compositor may clamp the resize below target (size-constrained
    // clients) — keep the pointer inside the rect the window could actually
    // occupy, or the hover monitor reads a leave and restore/expansion
    // ping-pongs the window across the pointer boundary.
    var rw = Math.min(focused.w, target.w), rh = Math.min(focused.h, target.h)
    if (cursor.x < x) x = Math.min(cursor.x, maxX)
    if (cursor.x >= x + rw) x = Math.max(minX, Math.min(cursor.x - rw + 1, maxX))
    if (cursor.y < y) y = Math.min(cursor.y, maxY)
    if (cursor.y >= y + rh) y = Math.max(minY, Math.min(cursor.y - rh + 1, maxY))
  }
  return { x: Math.round(x), y: Math.round(y), w: target.w, h: target.h }
}

function resizeCommand(address, dx, dy, relative) {
  var parts = [
    'hl.dsp.window.resize({ window = "address:', String(address),
    '", x = ', String(Math.round(dx)),
    ', y = ', String(Math.round(dy)),
    ', relative = ', relative === false ? 'false' : 'true',
    ' })'
  ]
  return parts.join("")
}

function resizeEval(ops) {
  var commands = []
  for (var i = 0; i < ops.length; i++) {
    commands.push('hl.dispatch(' + resizeCommand(ops[i].address, ops[i].dx, ops[i].dy, ops[i].relative) + ')')
  }
  return commands.join('; ')
}

function floatingResizeEval(address, box) {
  var selector = 'window = "address:' + String(address) + '"'
  return 'hl.dispatch(hl.dsp.window.resize({ ' + selector + ', x = ' + Math.round(box.w) +
    ', y = ' + Math.round(box.h) + ', relative = false })); ' +
    'hl.dispatch(hl.dsp.window.move({ ' + selector + ', x = ' + Math.round(box.x) +
    ', y = ' + Math.round(box.y) + ', relative = false })); ' +
    'hl.dispatch(hl.dsp.window.bring_to_top({ ' + selector + ' }))'
}

function mouseConfigEval(followMouse, refocus) {
  var follow = typeof followMouse === "string" ? followMouse : String(Number(followMouse))
  // Focus dispatches (keybindings and the plugin's own focus batches) warp the
  // cursor to the window even with input.mouse_refocus off; cursor.no_warps is
  // the only switch that suppresses it. The refocus toggle means "the pointer
  // decides focus", so warps stay off unless it is enabled.
  return 'hl.config({ input = { follow_mouse = ' + follow +
    ', mouse_refocus = ' + (refocus ? 'true' : 'false') +
    ' }, cursor = { no_warps = ' + (refocus ? 'false' : 'true') + ' } })'
}

// Drift-guarded variant for the periodic re-check: re-writing follow_mouse
// re-evaluates pointer focus and emits a synthetic enter, which wakes the
// hover monitor and runs a full apply — a steady ~5s churn of GEOM emits
// and re-places. Writing only on mismatch keeps the idle pass a pure read.
function mouseConfigGuardedEval(followMouse, refocus) {
  var follow = typeof followMouse === "string" ? followMouse : String(Number(followMouse))
  var refocusLua = refocus ? 'true' : 'false'
  var warpsLua = refocus ? 'false' : 'true'
  return 'local wf = ' + follow + '; ' +
    'local inp = {}; ' +
    'if hl.get_config("input.follow_mouse") ~= wf then inp.follow_mouse = wf end; ' +
    'if hl.get_config("input.mouse_refocus") ~= ' + refocusLua + ' then inp.mouse_refocus = ' + refocusLua + ' end; ' +
    'if next(inp) then hl.config({ input = inp }) end; ' +
    'if hl.get_config("cursor.no_warps") ~= ' + warpsLua + ' then hl.config({ cursor = { no_warps = ' + warpsLua + ' } }) end'
}

function activeWorkspaceFloatsEval() {
  return 'local function active_workspace_floats() local workspace = hl.get_active_workspace(); if not workspace then return false end; for _, window in ipairs(hl.get_workspace_windows(tostring(workspace.id))) do for _, tag in ipairs(window.tags or {}) do if tag == "omarchy-floating-workspace" then return true end end end; local state_home = os.getenv("XDG_STATE_HOME"); if not state_home or state_home == "" then state_home = (os.getenv("HOME") or "") .. "/.local/state" end; local file = io.open(state_home .. "/omarchy/workspace-layouts/" .. tostring(workspace.id) .. ".lua", "r"); if file then local text = file:read("*a") or ""; file:close(); return text:match([[mode%s*=%s*"floating"]]) ~= nil end; file = io.open(state_home .. "/omarchy/workspace-layouts/default.lua", "r"); if file then local text = file:read("*a") or ""; file:close(); return text:match([[default%s*=%s*"floating"]]) ~= nil end; return false end'
}

function installHoverBridgeEval(includeFloating, refocus) {
  var appliedFollow = includeFloating ? 1 : '(active_workspace_floats() and 0 or 1)'
  return [
    'local bridge = rawget(_G, "focus_now_hover_bridge") or {}',
    'if bridge.restore_scrolling_follow_focus == nil then bridge.restore_scrolling_follow_focus = hl.get_config("scrolling.follow_focus") end',
    'hl.config({ scrolling = { follow_focus = false } })',
    'local function remove(subscription) if subscription then pcall(function() subscription:remove() end) end end',
    'remove(bridge.workspace_subscription); remove(bridge.monitor_subscription)',
    'if type(o) == "table" and bridge.workspace_mode and o.workspace_mode == bridge.wrapped_workspace_mode then o.workspace_mode = bridge.workspace_mode end',
    'bridge.workspace_subscription = nil; bridge.monitor_subscription = nil; bridge.wrapped_workspace_mode = nil',
    'bridge.workspace_mode = type(o) == "table" and o.workspace_mode or nil',
    activeWorkspaceFloatsEval(),
    // Mode switches change follow_mouse from the mode FILE, which can be
    // written or deleted after o.workspace_mode returns — a +1ms check reads
    // the stale file and sticks (e.g. 0 left over from a floating workspace).
    // Re-check shortly after each trigger, then periodically: any missed
    // transition self-heals within a few seconds instead of leaving hover
    // dead until the next event.
    'local function hover_focus_once(generation) ' +
      'if rawget(_G, "focus_now_hover_bridge") ~= bridge or bridge.timer_generation ~= generation then return end; ' +
      'local floats = active_workspace_floats(); ' +
      'local current = hl.get_config("input.follow_mouse"); ' +
      // The restore value is the user's own setting, so capture it only when
      // the live value differs from what we applied — otherwise we would
      // record our own override and uninstall it back later.
      'if current ~= bridge.applied_follow then bridge.restore_follow_mouse = floats and 0 or current end; ' +
      'bridge.restore_mouse_refocus = hl.get_config("input.mouse_refocus"); ' +
      'bridge.restore_no_warps = hl.get_config("cursor.no_warps"); ' +
      'bridge.applied_follow = ' + (includeFloating ? '1' : '(floats and 0 or 1)') + '; ' +
      mouseConfigGuardedEval(appliedFollow, refocus) + '; ' +
      'hl.timer(function() hover_focus_once(generation) end, { type = "oneshot", timeout = 5000 }) ' +
    'end',
    'bridge.timer_generation = (bridge.timer_generation or 0) + 1',
    'local hover_generation = bridge.timer_generation',
    'local function apply_hover_focus() ' +
      'hl.timer(function() hover_focus_once(hover_generation) end, { type = "oneshot", timeout = 1 }); ' +
      'hl.timer(function() hover_focus_once(hover_generation) end, { type = "oneshot", timeout = 800 }) ' +
    'end',
    'if bridge.workspace_mode then bridge.wrapped_workspace_mode = function(spec) local result = bridge.workspace_mode(spec); apply_hover_focus(); return result end; o.workspace_mode = bridge.wrapped_workspace_mode end',
    'bridge.workspace_subscription = hl.on("workspace.active", apply_hover_focus)',
    'bridge.monitor_subscription = hl.on("monitor.focused", apply_hover_focus)',
    'rawset(_G, "focus_now_hover_bridge", bridge)',
    mouseConfigEval(appliedFollow, refocus),
    // Seed the periodic re-check — it is chained off hover_focus_once, so
    // without a first run no timer is pending until the next event.
    'apply_hover_focus()'
  ].join('; ')
}

function uninstallHoverBridgeEval(followMouse, refocus) {
  return [
    'local bridge = rawget(_G, "focus_now_hover_bridge")',
    'if bridge then if bridge.workspace_subscription then pcall(function() bridge.workspace_subscription:remove() end) end; if bridge.monitor_subscription then pcall(function() bridge.monitor_subscription:remove() end) end; if type(o) == "table" and bridge.workspace_mode and o.workspace_mode == bridge.wrapped_workspace_mode then o.workspace_mode = bridge.workspace_mode end end',
    activeWorkspaceFloatsEval(),
    'local restore_follow = ' + Number(followMouse),
    // If the live value differs from what the bridge last applied, the mode
    // system re-asserted a newer baseline after our write (e.g. floating →
    // dwindle between heal ticks) — that fresh value is a better restore
    // target than a saved one captured in the old context.
    'local current_follow = hl.get_config("input.follow_mouse"); ' +
    'if bridge and tonumber(current_follow) ~= nil and tonumber(bridge.applied_follow) ~= nil and tonumber(current_follow) ~= tonumber(bridge.applied_follow) then restore_follow = tonumber(current_follow) ' +
    'elseif active_workspace_floats() then restore_follow = 0 ' +
    'elseif bridge and tonumber(bridge.restore_follow_mouse) ~= nil then restore_follow = tonumber(bridge.restore_follow_mouse) end',
    'local restore_refocus = ' + (refocus ? 'true' : 'false'),
    'if bridge and bridge.restore_mouse_refocus ~= nil then restore_refocus = bridge.restore_mouse_refocus end',
    'local restore_warps = false',
    'if bridge and bridge.restore_no_warps ~= nil then restore_warps = bridge.restore_no_warps end',
    'if bridge and bridge.restore_scrolling_follow_focus ~= nil then hl.config({ scrolling = { follow_focus = bridge.restore_scrolling_follow_focus } }) end',
    'rawset(_G, "focus_now_hover_bridge", nil)',
    'hl.config({ input = { follow_mouse = restore_follow, mouse_refocus = restore_refocus }, cursor = { no_warps = restore_warps } })'
  ].join('; ')
}


function luaString(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function installStateBridgeEval(quickshellPath, shellPath, expandEnabled, widthMultiplier, heightMultiplier) {
  var command = shellQuote(quickshellPath) + ' -p ' + shellQuote(shellPath) +
    ' ipc call focus-now refresh'
  return [
    'local bridge = rawget(_G, "focus_now_state_bridge") or {}',
    'if bridge.subscription then pcall(function() bridge.subscription:remove() end) end',
    'bridge.floating_states = {}',
    'bridge.pop_states = {}',
    'bridge.expand_enabled = ' + (expandEnabled ? 'true' : 'false'),
    'bridge.width_multiplier = ' + (Number.isFinite(widthMultiplier) ? widthMultiplier : 0.85),
    'bridge.height_multiplier = ' + (Number.isFinite(heightMultiplier) ? heightMultiplier : 0.85),
    'for _, window in ipairs(hl.get_windows()) do if window.address then bridge.floating_states[window.address] = window.floating and true or false; local popped = false; for _, t in ipairs(window.tags or {}) do if t == "pop" then popped = true end end; bridge.pop_states[window.address] = popped end end',
    // pop tags only mean "popped out" for a floating window; a tag left on a
    // tiled window is stale (a restore that died mid-flight) and would hide
    // the window from expansion forever. Sweep them, sparing in-flight
    // restores tracked by focus_now_pop_restore. NOTE: no lua comments can
    // appear in this eval — the script is one line, so `--` would eat it.
    'local restoring = rawget(_G, "focus_now_pop_restore") or {}',
    'for _, window in ipairs(hl.get_windows()) do if window.address and not window.floating then pcall(hl.dispatch, hl.dsp.window.tag({ window = window, tag = "-pop" })) end end',
    'local refresh_command = ' + luaString(command),
    'local function refresh_if_active(address)',
    'local suppress = rawget(_G, "focus_now_pop_restore"); local active = hl.get_active_window(); if (suppress and suppress[address]) or not active or active.address ~= address or active.floating then return end; hl.exec_cmd(refresh_command) end',
    'local function deferred_refresh(address, timeout)',
    'hl.timer(function() local active = hl.get_active_window(); if not active or active.address ~= address then return end; hl.exec_cmd(refresh_command) end, { timeout = timeout or 350, type = "oneshot" }) end',
    'bridge.deferred_refresh = deferred_refresh',
    'bridge.refresh_if_active = refresh_if_active',
    'bridge.subscription = hl.on("window.update_rules", function(window) if not window or not window.address then return end; local previous = bridge.floating_states[window.address]; local current = window.floating and true or false; bridge.floating_states[window.address] = current; local popped = false; for _, t in ipairs(window.tags or {}) do if t == "pop" then popped = true end end; local was_popped = bridge.pop_states[window.address] and true or false; bridge.pop_states[window.address] = popped; local active = hl.get_active_window(); local suppress = rawget(_G, "focus_now_pop_restore"); if previous == current then if popped and not was_popped and active and active.address == window.address then deferred_refresh(window.address) end; return end; if not current then pcall(hl.dispatch, hl.dsp.window.tag({ window = window, tag = "-pop" })) end; if not active or active.address ~= window.address then return end; if suppress and suppress[window.address] then deferred_refresh(window.address); return end; refresh_if_active(window.address) end)',
    'rawset(_G, "focus_now_state_bridge", bridge)'
  ].join('; ')
}

function uninstallStateBridgeEval() {
  return [
    'local bridge = rawget(_G, "focus_now_state_bridge")',
    'if bridge and bridge.subscription then pcall(function() bridge.subscription:remove() end) end',
    'rawset(_G, "focus_now_state_bridge", nil)'
  ].join('; ')
}

function managedFloatingMode(win) {
  if (!win) return ""
  return "floating:" + Math.round(win.x) + ":" + Math.round(win.y) + ":" +
    Math.round(win.w) + ":" + Math.round(win.h)
}

function parseManagedFloating(mode) {
  var parts = String(mode || "").split(":")
  if (parts.length !== 5 || parts[0] !== "floating") return null
  var rect = {
    x: numberOr(parts[1], NaN),
    y: numberOr(parts[2], NaN),
    w: numberOr(parts[3], NaN),
    h: numberOr(parts[4], NaN)
  }
  return isFinite(rect.x) && isFinite(rect.y) && isFinite(rect.w) && isFinite(rect.h) ? rect : null
}

function restoreFloatingEval(address, rect) {
  var window = 'window = "address:' + String(address) + '"'
  return 'hl.dispatch(hl.dsp.window.resize({ ' + window + ', x = ' + Math.round(rect.w) +
    ', y = ' + Math.round(rect.h) + ', relative = false })); ' +
    'hl.dispatch(hl.dsp.window.move({ ' + window + ', x = ' + Math.round(rect.x) +
    ', y = ' + Math.round(rect.y) + ', relative = false }))'
}

// "Fullscreen" and "maximized" expansion are geometric covers, not real
// compositor fullscreen: the window floats out of the layout and is moved to
// an exact rect (the whole monitor for fullscreen, the work area for
// maximized) so overlay layer surfaces — toasts, OSD, popups — keep drawing
// on top, and the fs-flag transitions that triggered compositor-side churn
// never happen. The +focus-now-fs / +focus-now-max tags own the state and
// key the border/rounding window rule.
var COVER_TAGS = { fullscreen: "focus-now-fs", maximized: "focus-now-max" }

function isManagedFullscreen(win, address, mode) {
  if (!win || String(win.address || "") !== String(address || "")) return false
  var internal = numberOr(win.fullscreenMode, 0)
  var client = numberOr(win.fullscreenClientMode, 0)
  if (mode === "maximized") return hasTag(win, COVER_TAGS.maximized) || (internal === 1 && client === 1)
  if (mode === "fullscreen") return hasTag(win, COVER_TAGS.fullscreen) || (internal === 2 && client === 1)
  return false
}

// Mode a cover-tagged window is holding. Ownership is proven by the tag
// itself — it survives shell restarts that drop service-side tracking.
// The legacy real-fs signatures are kept so windows left fs'd by an older
// version still get adopted and cleared instead of stuck.
function managedFullscreenModeOf(win) {
  if (!win) return ""
  if (hasTag(win, COVER_TAGS.fullscreen)) return "fullscreen"
  if (hasTag(win, COVER_TAGS.maximized)) return "maximized"
  var internal = numberOr(win.fullscreenMode, 0)
  if (internal === 2) return "fullscreen"
  if (internal === 1) return "maximized"
  return ""
}

function managedFullscreenApplies(win, address, mode, expandMode, onlyWorkspaceWindow) {
  if (!isManagedFullscreen(win, address, mode)) return false
  if (expandMode === "fullscreen") return mode === "fullscreen"
  if (expandMode === "near") return mode === "maximized" && !!onlyWorkspaceWindow
  return false
}

// Lua-side ownership check inside clear evals: a cover tag, or the legacy
// real-fs signature left behind by older versions.
function managedOwnedCondition(mode) {
  var cond = 'for _, t in ipairs(w.tags or {}) do ' +
    'if t == "focus-now-fs" or t == "focus-now-max" then owned = true end end'
  if (mode === "maximized") return cond + '; owned = owned or (w.fullscreen == 1 and w.fullscreen_client == 1)'
  if (mode === "fullscreen") return cond + '; owned = owned or (w.fullscreen == 2 and w.fullscreen_client == 1)'
  return cond
}

function clearManagedFullscreenEval(address, mode) {
  // Strip the tags either way so a half-cleared window never keeps claiming
  // plugin ownership. Cover windows unfloat back into their layout; stale
  // real fullscreen is released too.
  return 'local w = nil; for _, c in ipairs(hl.get_windows()) do ' +
    'if c.address == "' + String(address) + '" then w = c break end end; ' +
    'if w then local owned = false; ' + managedOwnedCondition(mode) + '; ' +
      'if owned then ' +
      'if w.fullscreen ~= 0 then hl.dispatch(hl.dsp.window.fullscreen_state({ internal = 0, client = 0, window = "address:" .. w.address })) end; ' +
      'if w.floating then hl.dispatch(hl.dsp.window.float({ window = "address:" .. w.address, action = "off" })) end end; ' +
      'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-fs" })); ' +
      'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-max" })) ' +
    'end'
}

// Withdraw cover ownership without stealing the pop: the pop script
// (omarchy-hyprland-window-pop) toggles float and pins, assuming pop-out
// targets are tiled — on a cover the toggle unfurls the float first, and
// pin/+pop land on a tiled window (pin can't even survive on a tile, so
// the signature is just pop tag + not floating). Strip the cover tags and
// re-float so the window ends as the pop the user asked for.
function stripCoverTagsEval(address) {
  return 'local w = nil; for _, c in ipairs(hl.get_windows()) do ' +
    'if c.address == "' + String(address) + '" then w = c break end end; ' +
    'if w then ' +
    'if w.fullscreen ~= 0 then hl.dispatch(hl.dsp.window.fullscreen_state({ internal = 0, client = 0, window = "address:" .. w.address })) end; ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-fs" })); ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-max" })); ' +
    'local popped = false; for _, t in ipairs(w.tags or {}) do if t == "pop" then popped = true end end; ' +
    // The heal is chained through focus_now_pop_restore: a tiled pop is a
    // failed pop-out (the script unfloated the cover, then +pop landed), so
    // we refloat and mark the address — the marker makes the bridge defer
    // its refresh until the sequence settles. An unpinned floating pop is
    // re-pinned ONLY under the marker: the pop-back sequence is
    // unpin → unfloat → -pop, and an unpinned floating pop with no marker is
    // mid-pop-back — re-pinning it resurrects the pop the user just removed.
    'local restoring = rawget(_G, "focus_now_pop_restore") or {}; rawset(_G, "focus_now_pop_restore", restoring); ' +
    'local key = "' + String(address) + '"; ' +
    'if popped then ' +
    'if not w.floating then restoring[key] = true; ' +
    'hl.dispatch(hl.dsp.window.float({ window = "address:" .. w.address, action = "on" })) ' +
    'else ' +
    'if not w.pinned and restoring[key] then hl.dispatch(hl.dsp.window.pin({ window = "address:" .. w.address })) end; ' +
    'restoring[key] = nil ' +
    'end ' +
    'else restoring[key] = nil end ' +
    'end'
}

function clearOtherFullscreenEval(address) {
  return 'local target = nil; for _, w in ipairs(hl.get_windows()) do ' +
    'if w.address == "' + String(address) + '" then target = w break end end; ' +
    'if target and target.workspace then for _, other in ipairs(hl.get_windows()) do ' +
    'if other.address ~= target.address and other.workspace and other.workspace.id == target.workspace.id then ' +
      'local owned = false; for _, t in ipairs(other.tags or {}) do ' +
      'if t == "focus-now-fs" or t == "focus-now-max" then owned = true end end; ' +
      'owned = owned or (other.fullscreen ~= 0 and other.fullscreen_client == 1); ' +
      'if owned then ' +
      // Each release is pcall'd: a dispatch throwing mid-loop (a client
      // remapping or unmapping between reads) would orphan every cover after
      // it — and abort the eval before the caller's cover emit runs.
      'if other.fullscreen ~= 0 then pcall(hl.dispatch, hl.dsp.window.fullscreen_state({ internal = 0, client = 0, window = "address:" .. other.address })) end; ' +
      'if other.floating then pcall(hl.dispatch, hl.dsp.window.float({ window = "address:" .. other.address, action = "off" })) end; ' +
      'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. other.address, tag = "-focus-now-fs" })); ' +
      'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. other.address, tag = "-focus-now-max" })) end ' +
    'end end end'
}

function clearAllManagedFullscreenEval() {
  return 'for _, w in ipairs(hl.get_windows()) do ' +
    'local owned = false; for _, t in ipairs(w.tags or {}) do ' +
    'if t == "focus-now-fs" or t == "focus-now-max" then owned = true end end; ' +
    'owned = owned or (w.fullscreen ~= 0 and w.fullscreen_client == 1); ' +
    'if owned then ' +
    'if w.fullscreen ~= 0 then pcall(hl.dispatch, hl.dsp.window.fullscreen_state({ internal = 0, client = 0, window = "address:" .. w.address })) end; ' +
    'if w.floating then pcall(hl.dispatch, hl.dsp.window.float({ window = "address:" .. w.address, action = "off" })) end; ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-fs" })); ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ window = "address:" .. w.address, tag = "-focus-now-max" })) end ' +
    'end'
}

// Float the window out of its layout and cover the given rect exactly.
function setManagedCoverEval(address, rect, tag) {
  var window = 'window = "address:' + String(address) + '"'
  return 'hl.dispatch(hl.dsp.window.fullscreen_state({ internal = 0, client = 0, ' + window + ' })); ' +
    'hl.dispatch(hl.dsp.window.float({ ' + window + ', action = "on" })); ' +
    'hl.dispatch(hl.dsp.window.move({ ' + window + ', x = ' + Math.round(rect.x) +
    ', y = ' + Math.round(rect.y) + ', relative = false })); ' +
    'hl.dispatch(hl.dsp.window.resize({ ' + window + ', x = ' + Math.round(rect.w) +
    ', y = ' + Math.round(rect.h) + ', relative = false })); ' +
    'hl.dispatch(hl.dsp.window.bring_to_top({ ' + window + ' })); ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ ' + window + ', tag = "-' +
      String(tag === COVER_TAGS.fullscreen ? COVER_TAGS.maximized : COVER_TAGS.fullscreen) + '" })); ' +
    'pcall(hl.dispatch, hl.dsp.window.tag({ ' + window + ', tag = "+' + String(tag) + '" }))'
}

// The JS-side onlyWindow check runs on a clients snapshot that can lag the
// compositor by a frame: a newly mapped sibling may be absent from it, and
// the maximize then wrongly applies to a window that is not actually alone.
// Re-count the workspace's live tiled windows inside the eval, atomically
// with the dispatch, so a stale snapshot can never trigger it.
function setManagedMaximizedEval(address, rect) {
  return 'local target = nil; for _, w in ipairs(hl.get_windows()) do ' +
    'if w.address == "' + String(address) + '" then target = w break end end; ' +
    'if target and target.workspace then ' +
      'local siblings = 0; ' +
      'for _, w in ipairs(hl.get_workspace_windows(tostring(target.workspace.id)) or {}) do ' +
        'if w.mapped ~= false and not w.floating then siblings = siblings + 1 end ' +
      'end; ' +
      'if siblings <= 1 then ' + setManagedCoverEval(address, rect, COVER_TAGS.maximized) + ' end ' +
    'end'
}

function setManagedFullscreenEval(address, rect) {
  return 'local w = nil; for _, c in ipairs(hl.get_windows()) do ' +
    'if c.address == "' + String(address) + '" then w = c break end end; ' +
    'if w then ' + setManagedCoverEval(address, rect, COVER_TAGS.fullscreen) + ' end'
}

function clearManagedWindowEval(address, mode) {
  var floating = parseManagedFloating(mode)
  return floating ? restoreFloatingEval(address, floating) : clearManagedFullscreenEval(address, mode)
}

if (typeof module !== "undefined") {
  module.exports = {
    MULTIPLIERS: MULTIPLIERS,
    EXPAND_MODES: EXPAND_MODES,
    MINIMUM_SIZE: MINIMUM_SIZE,
    parseJson: parseJson,
    numberOr: numberOr,
    nearestMultiplier: nearestMultiplier,
    stepMultiplier: stepMultiplier,
    normalizeHoverDelay: normalizeHoverDelay,
    stepHoverDelay: stepHoverDelay,
    normalizeAnimateSpeed: normalizeAnimateSpeed,
    stepAnimateSpeed: stepAnimateSpeed,
    normalizeFullscreenDelay: normalizeFullscreenDelay,
    stepFullscreenDelay: stepFullscreenDelay,
    normalizeCollapseSize: normalizeCollapseSize,
    stepCollapseSize: stepCollapseSize,
    normalizeColumns: normalizeColumns,
    normalizeGroups: normalizeGroups,
    normalizePopup: normalizePopup,
    normalizeBlur: normalizeBlur,
    normalizeBlurSize: normalizeBlurSize,
    stepBlurSize: stepBlurSize,
    normalizeBlurPasses: normalizeBlurPasses,
    stepBlurPasses: stepBlurPasses,
    normalizeTransparency: normalizeTransparency,
    normalizeTransparencyOpacity: normalizeTransparencyOpacity,
    stepTransparencyOpacity: stepTransparencyOpacity,
    normalizeColorHistory: normalizeColorHistory,
    normalizeColor: normalizeColor,
    toHlColor: toHlColor,
    groupBars: groupBars,
    normalizeConfig: normalizeConfig,
    windowMeta: windowMeta,
    parseClients: parseClients,
    parseActiveWindow: parseActiveWindow,
    parseMonitors: parseMonitors,
    monitorForWindow: monitorForWindow,
    hasTag: hasTag,
    pointInsideWindow: pointInsideWindow,
    isActionable: isActionable,
    clientsList: clientsList,
    workspaceWindows: workspaceWindows,
    overlapAmount: overlapAmount,
    clusterStrips: clusterStrips,
    minWindowsSpan: minWindowsSpan,
    axisPool: axisPool,
    axisTargets: axisTargets,
    layoutTargets: layoutTargets,
    layoutOps: layoutOps,
    sameSize: sameSize,
    targetReached: targetReached,
    floatingTarget: floatingTarget,
    floatingMultipliers: floatingMultipliers,
    floatingPlacement: floatingPlacement,
    managedFloatingMode: managedFloatingMode,
    parseManagedFloating: parseManagedFloating,
    restoreFloatingEval: restoreFloatingEval,
    resizeCommand: resizeCommand,
    resizeEval: resizeEval,
    floatingResizeEval: floatingResizeEval,
    mouseConfigEval: mouseConfigEval,
    activeWorkspaceFloatsEval: activeWorkspaceFloatsEval,
    installHoverBridgeEval: installHoverBridgeEval,
    uninstallHoverBridgeEval: uninstallHoverBridgeEval,
    installStateBridgeEval: installStateBridgeEval,
    uninstallStateBridgeEval: uninstallStateBridgeEval,
    isManagedFullscreen: isManagedFullscreen,
    managedFullscreenModeOf: managedFullscreenModeOf,
    managedFullscreenApplies: managedFullscreenApplies,
    managedOwnedCondition: managedOwnedCondition,
    setManagedCoverEval: setManagedCoverEval,
    setManagedMaximizedEval: setManagedMaximizedEval,
    clearManagedFullscreenEval: clearManagedFullscreenEval,
    clearAllManagedFullscreenEval: clearAllManagedFullscreenEval,
    clearManagedWindowEval: clearManagedWindowEval,
    clearOtherFullscreenEval: clearOtherFullscreenEval,
    stripCoverTagsEval: stripCoverTagsEval,
    setManagedFullscreenEval: setManagedFullscreenEval
  }
}
