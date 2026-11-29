const test = require("node:test")
const assert = require("node:assert/strict")
const M = require("../FocusNowModel.js")

function win(address, x, y, w, h, extra = {}) {
  return {
    address,
    class: "app",
    title: address,
    at: [x, y],
    size: [w, h],
    workspace: { id: 1, name: "1" },
    floating: false,
    pinned: false,
    mapped: true,
    monitor: 0,
    fullscreen: 0,
    fullscreenClient: 0,
    ...extra
  }
}

function meta(w) {
  return M.windowMeta(w)
}

function clientMap(...windows) {
  const out = {}
  for (const w of windows) out[w.address] = meta(w)
  return out
}

test("config normalization covers every supported option", () => {
  const normalized = M.normalizeConfig({
    enabled: false,
    hoverFocus: false,
    expandMode: "fullscreen",
    widthMultiplier: 0.86,
    heightMultiplier: "bad",
    collapseSize: "74.6",
    hoverDelay: "250.6",
    fullscreenDelay: "4500.4",
    includeFloating: 1,
    stickyFullscreen: 1,
    columns: {
      "2": { enabled: true, open: "vertical" },
      "special:scratchpad": { enabled: true },
      "bad-entry": "nope",
      "": { enabled: true }
    },
    nodePath: "relative/node",
    hyprctlPath: "/usr/bin/hyprctl",
    timeoutPath: "/usr/bin/timeout"
  })
  assert.equal(normalized.enabled, false)
  assert.equal(normalized.hoverFocus, false)
  assert.equal(normalized.expandMode, "fullscreen")
  assert.equal(normalized.widthMultiplier, 0.85)
  assert.equal(normalized.heightMultiplier, 0.85)
  assert.equal(normalized.collapseSize, 75)
  assert.equal(normalized.hoverDelay, 251)
  assert.equal(normalized.fullscreenDelay, 4500)
  assert.equal(normalized.includeFloating, true)
  assert.equal(normalized.stickyFullscreen, true)
  assert.deepEqual(normalized.bins, {
    node: "",
    hyprctl: "/usr/bin/hyprctl",
    timeout: "/usr/bin/timeout"
  })
  assert.deepEqual(normalized.columns, {
    "2": { enabled: true, open: "vertical", base: "dwindle", mode: "columns" },
    "special:scratchpad": { enabled: true, open: "horizontal", base: "dwindle", mode: "columns" }
  })
})

test("fullscreen delay clamps to the 1s floor so the release hold cannot loop", () => {
  assert.equal(M.normalizeFullscreenDelay(0), 1000)
  assert.equal(M.normalizeFullscreenDelay(250), 1000)
  assert.equal(M.normalizeFullscreenDelay(999), 1000)
  assert.equal(M.normalizeFullscreenDelay(1500.4), 1500)
  assert.equal(M.normalizeFullscreenDelay(99999), 60000)
  assert.equal(M.normalizeFullscreenDelay("bad"), 5000)
  assert.equal(M.stepFullscreenDelay(1000, -1), 1000)
  assert.equal(M.stepFullscreenDelay(1000, 1), 1500)
})

test("collapse size clamps to safe bounds and steps cleanly from the 57px default", () => {
  assert.equal(M.normalizeCollapseSize(undefined), 57)
  assert.equal(M.normalizeCollapseSize("bad"), 57)
  assert.equal(M.normalizeCollapseSize(10), 32)
  assert.equal(M.normalizeCollapseSize(999), 300)
  assert.equal(M.normalizeCollapseSize(80.4), 80)
  assert.equal(M.stepCollapseSize(57, -1), 52)
  assert.equal(M.stepCollapseSize(57, 1), 62)
  assert.equal(M.stepCollapseSize(32, -1), 32)
  assert.equal(M.stepCollapseSize(300, 1), 300)
})

test("window and client parsing tolerates Hyprland variants and malformed input", () => {
  const parsed = M.parseClients(JSON.stringify([
    { address: "a", initialClass: "initial", workspace: { name: "special:scratchpad" }, at: [1, 2], size: [3, 4], fullscreenClient: 1, tags: ["tag"] },
    { address: "" },
    null
  ]))
  assert.equal(parsed.a.cls, "initial")
  assert.equal(parsed.a.workspaceId, "special:scratchpad")
  assert.equal(parsed.a.fullscreen, false)
  assert.deepEqual(parsed.a.tags, ["tag"])
  assert.equal(Object.keys(parsed).length, 1)
  assert.deepEqual(M.parseClients("not json"), {})
  assert.equal(M.parseActiveWindow("not json"), null)
})

test("monitor parsing applies scale and reserved work-area edges", () => {
  const monitors = M.parseMonitors(JSON.stringify([
    { id: 0, x: 100, y: 50, width: 2000, height: 1200, scale: 2, reserved: [20, 40, 60, 80], focused: true },
    { id: 1, x: 0, y: 0, width: 100, height: 100, scale: 0, reserved: [] }
  ]))
  assert.deepEqual(monitors[0].wa, { x: 120, y: 90, w: 920, h: 480 })
  assert.deepEqual(monitors[1].wa, { x: 0, y: 0, w: 100, h: 100 })
  assert.deepEqual(M.parseMonitors("bad"), {})
})

test("workspace windows exclude unrelated and unmanaged clients", () => {
  const focused = win("focused", 0, 40, 500, 760)
  const same = win("same", 500, 40, 500, 760)
  const otherWorkspace = win("other-ws", 0, 40, 500, 760, { workspace: { id: 2, name: "2" } })
  const otherMonitor = win("other-monitor", 0, 40, 500, 760, { monitor: 1 })
  const floating = win("float", 0, 40, 500, 760, { floating: true })
  const popped = win("popped", 0, 40, 500, 760, { floating: true, tags: ["pop"] })
  // A tiled pop tag is stale (the restore untag already ran or never will):
  // the window stays actionable so a leftover tag cannot hide it forever.
  const stalePop = win("stalepop", 500, 40, 500, 760, { tags: ["pop"] })
  const pinned = win("pinned", 0, 40, 500, 760, { pinned: true })
  const unmapped = win("unmapped", 0, 40, 500, 760, { mapped: false })
  const zero = win("zero", 0, 40, 0, 760)
  const clients = clientMap(focused, same, otherWorkspace, otherMonitor, floating, popped, stalePop, pinned, unmapped, zero)
  assert.equal(M.isActionable(clients.popped, true), false)
  assert.equal(M.isActionable(clients.stalepop, true), true)
  assert.deepEqual(
    M.workspaceWindows(clients, clients.focused, false).map(w => w.address).sort(),
    ["focused", "same", "stalepop"]
  )
  assert.deepEqual(
    M.workspaceWindows(clients, clients.focused, true).map(w => w.address).sort(),
    ["float", "focused", "same", "stalepop"]
  )
})

test("strip clustering only merges ranges that overlap past the boundary threshold", () => {
  const a = meta(win("a", 0, 0, 100, 100))
  const overlapping = meta(win("overlapping", 75, 0, 100, 100))
  const separate = meta(win("separate", 200, 0, 100, 100))
  const strips = M.clusterStrips([a, overlapping, separate], "x")
  assert.equal(strips.length, 2)
  assert.deepEqual(strips[0].windows.map(w => w.address), ["a", "overlapping"])
  assert.deepEqual(strips[1].windows.map(w => w.address), ["separate"])
})

test("multi-monitor windows do not share layout targets", () => {
  const focused = win("focused", 0, 40, 500, 760)
  const sameMonitor = win("same-monitor", 500, 40, 500, 760)
  const otherMonitor = win("other-monitor", 0, 40, 500, 760, { monitor: 1 })
  const clients = clientMap(focused, sameMonitor, otherMonitor)
  const monitors = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1000, height: 800, scale: 1, reserved: [0, 40, 0, 0], focused: true },
    { id: 1, x: 1000, y: 0, width: 1000, height: 800, scale: 1, reserved: [0, 40, 0, 0] }
  ]))
  const targets = M.layoutTargets(clients.focused, clients, monitors, { widthMultiplier: 0.8, heightMultiplier: 0.8, includeFloating: false })
  assert.equal(targets.focused.w, 800)
  assert.equal(targets["same-monitor"].w, 200)
  assert.equal(targets["other-monitor"], undefined)
})

test("same-size and target completion use explicit tolerances", () => {
  assert.equal(M.sameSize({ w: 100, h: 100 }, { w: 104, h: 96 }), true)
  assert.equal(M.sameSize({ w: 100, h: 100 }, { w: 105, h: 100 }), false)
  assert.equal(M.targetReached({ w: 800, h: 600 }, { w: 830, h: 630 }), true)
  assert.equal(M.targetReached({ w: 800, h: 600 }, { w: 833, h: 600 }), false)
  assert.equal(M.targetReached({ w: 800, h: 600 }, { w: 0, h: 630 }), true)
  assert.equal(M.targetReached({ w: 800, h: 600 }, null), false)
})

test("floating targets need a monitor work area and obey the minimum size", () => {
  const focused = meta(win("float", 0, 0, 100, 100, { floating: true }))
  const monitors = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 100, height: 90, scale: 1, reserved: [0, 10, 0, 10], focused: true }
  ]))
  const target = M.floatingTarget(focused, monitors, { widthMultiplier: 0.5, heightMultiplier: 0.5 })
  assert.equal(target.w, 57)
  assert.equal(target.h, 57)
  assert.equal(M.floatingTarget(focused, {}, { widthMultiplier: 0.5, heightMultiplier: 0.5 }), null)
})

test("floating placement clamps to the work area while keeping the pointer inside", () => {
  const focused = meta(win("float", 900, 650, 200, 100, { floating: true }))
  const target = { wa: { x: 0, y: 40, w: 1000, h: 760 }, w: 850, h: 646 }
  const placement = M.floatingPlacement(focused, target, { x: 950, y: 700 })
  assert.deepEqual(placement, { x: 150, y: 154, w: 850, h: 646 })
  const outside = M.floatingPlacement(focused, target, { x: 1200, y: 700 })
  assert.deepEqual(outside, { x: 150, y: 154, w: 850, h: 646 })
  assert.equal(M.floatingPlacement(focused, null, { x: 0, y: 0 }), null)
})

test("point-in-window accounts for titlebar insets and border margins", () => {
  const focused = meta(win("float", 100, 100, 200, 100))
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 150 }, 0, 0), true)
  assert.equal(M.pointInsideWindow(focused, { x: 101, y: 150 }, 0, 2), false)
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 120 }, 30, 0), false)
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 132 }, 30, 0), true)
})

test("managed floating state round-trips and rejects malformed modes", () => {
  const focused = meta(win("float", 100.4, 200.6, 300.5, 400.5, { floating: true }))
  const mode = M.managedFloatingMode(focused)
  assert.equal(mode, "floating:100:201:301:401")
  assert.deepEqual(M.parseManagedFloating(mode), { x: 100, y: 201, w: 301, h: 401 })
  assert.equal(M.parseManagedFloating("floating:1:2:3"), null)
  assert.equal(M.parseManagedFloating("maximized"), null)
  assert.equal(M.parseManagedFloating("floating:a:2:3:4"), null)
})

test("compositor command generators carry the intended operation", () => {
  assert.match(M.resizeCommand("a", -10, 20, false), /address:a/)
  assert.match(M.resizeCommand("a", -10, 20, false), /x = -10, y = 20, relative = false/)
  const batch = M.resizeEval([
    { address: "a", dx: 10, dy: 0 },
    { address: "b", dx: 0, dy: -10 }
  ])
  assert.match(batch, /address:a/)
  assert.match(batch, /address:b/)
  assert.match(M.floatingResizeEval("a", { x: 1, y: 2, w: 3, h: 4 }), /bring_to_top/)
  assert.match(M.restoreFloatingEval("a", { x: 1, y: 2, w: 3, h: 4 }), /x = 3, y = 4, relative = false/)
  assert.match(M.mouseConfigEval(0, false), /follow_mouse = 0, mouse_refocus = false/)
})

test("fullscreen cleanup commands distinguish target and other windows", () => {
  const clearTarget = M.clearManagedFullscreenEval("a", "fullscreen")
  assert.match(clearTarget, /c\.address == "a"/)
  assert.match(clearTarget, /w\.fullscreen == 2/)
  assert.match(clearTarget, /internal = 0, client = 0/)
  const clearOthers = M.clearOtherFullscreenEval("a")
  assert.match(clearOthers, /other\.address ~= target\.address/)
  assert.match(clearOthers, /other\.fullscreen ~= 0 and other\.fullscreen_client == 1/)
})

test("unknown managed fullscreen modes are never treated as owned", () => {
  const managed = meta(win("a", 0, 0, 100, 100, { fullscreen: 1, fullscreenClient: 1 }))
  assert.equal(M.isManagedFullscreen(managed, "a", "unknown"), false)
  assert.equal(M.managedFullscreenApplies(managed, "a", "unknown", "near", true), false)
  assert.doesNotMatch(M.managedOwnedCondition("unknown"), /fullscreen == /)
})

test("generated evals emit balanced lua blocks", () => {
  // A missing `end` once made clearOtherFullscreenEval unparseable — the
  // eval threw, the apply caught nothing until emit time, and fullscreen
  // mode silently never expanded (the service kept retrying every second).
  const balance = source => {
    let opens = 0
    for (const token of String(source).match(/\b(if|for|while|function)\b|\bthen\b|\bdo\b|\bend\b/g) || []) {
      if (token === "then" || token === "do" || token === "function") opens++
      else if (token === "end") opens--
      // bare if/for/while are counted by their then/do — skip the keyword
    }
    return opens
  }
  const rect = { x: 0, y: 40, w: 1000, h: 760 }
  assert.equal(balance(M.clearManagedFullscreenEval("a", "fullscreen")), 0)
  assert.equal(balance(M.clearManagedFullscreenEval("a", "maximized")), 0)
  assert.equal(balance(M.clearManagedFullscreenEval("a", "unknown")), 0)
  assert.equal(balance(M.clearOtherFullscreenEval("a")), 0)
  assert.equal(balance(M.clearAllManagedFullscreenEval()), 0)
  assert.equal(balance(M.setManagedCoverEval("a", rect, "focus-now-fs")), 0)
  assert.equal(balance(M.setManagedFullscreenEval("a", rect)), 0)
  assert.equal(balance(M.setManagedMaximizedEval("a", rect)), 0)
})

test("active floating workspace detection checks tags and saved layout modes", () => {
  const code = M.activeWorkspaceFloatsEval()
  assert.match(code, /omarchy-floating-workspace/)
  assert.match(code, /workspace-layouts/)
  assert.match(code, /mode%s\*=%s\*"floating"/)
  assert.match(code, /default%s\*=%s\*"floating"/)
})

test("group normalization covers colors, orientation, and height bounds", () => {
  const normalized = M.normalizeGroups({
    orientation: "sideways",
    height: "12.6",
    borderActive: "rgb(F5C211)",
    borderInactive: "#8A6D00CC",
    activeText: "junk",
    activeBackground: "rgba(3AA0FF66)",
    inactiveText: "#ZZZ",
    inactiveBackground: "#ABCDEF"
  })
  assert.equal(normalized.enabled, true)
  assert.equal(normalized.orientation, "horizontal")
  assert.equal(normalized.height, 16)
  assert.equal(normalized.borderActive, "#f5c211")
  assert.equal(normalized.borderInactive, "#8a6d00cc")
  assert.equal(normalized.activeText, "#ffffffff")
  assert.equal(normalized.activeBackground, "#3aa0ff66")
  assert.equal(normalized.inactiveText, "#ffffffff")
  assert.equal(normalized.inactiveBackground, "#abcdef")
  const vertical = M.normalizeGroups({ orientation: "vertical", height: 99, enabled: false })
  assert.equal(vertical.enabled, false)
  assert.equal(vertical.orientation, "vertical")
  assert.equal(vertical.height, 48)
  // Strip position: one of the four edges, anything else falls back to top.
  assert.equal(M.normalizeGroups({ position: "bottom" }).position, "bottom")
  assert.equal(M.normalizeGroups({ position: "left" }).position, "left")
  assert.equal(M.normalizeGroups({ position: "right" }).position, "right")
  assert.equal(M.normalizeGroups({ position: "middle" }).position, "top")
  assert.equal(M.normalizeGroups({}).position, "top")
  // Color history: ten normalized slots, duplicates collapse, junk drops.
  const hist = M.normalizeColorHistory(["#F5C211", "junk", "#f5c211", "#abcdef", null])
  assert.deepEqual(hist, ["#f5c211", "#abcdef"])
  assert.equal(M.normalizeColorHistory("nope").length, 0)
  const many = []
  for (let i = 0; i < 15; i++) many.push("#" + String(i).padStart(6, "0"))
  assert.equal(M.normalizeColorHistory(many).length, 10)
})

test("group border colors convert to Hyprland rgb/rgba forms", () => {
  assert.equal(M.toHlColor("#f5c211"), "rgb(f5c211)")
  assert.equal(M.toHlColor("#f5c211cc"), "rgba(f5c211cc)")
  assert.equal(M.toHlColor("rgb(ABCDEF)"), "rgb(abcdef)")
})

test("group bars mark the visible member and stay monitor-local", () => {
  const mons = M.parseMonitors(JSON.stringify([
    { id: 0, name: "eDP-1", x: 0, y: 0, width: 1000, height: 800, scale: 1,
      activeWorkspace: { name: "1" }, specialWorkspace: { name: "" } }
  ]))
  const clients = [
    win("a", 10, 40, 900, 700, { class: "solo", title: "" }),
    win("b", 10, 40, 900, 700, { class: "one", title: "One", grouped: ["a", "b"], visible: true }),
    win("c", 10, 40, 900, 700, { class: "two", title: "", grouped: ["a", "b"], visible: false }),
    win("d", 500, 40, 400, 300, { class: "hidden-ws", grouped: ["d", "e"], visible: true,
      workspace: { id: 9, name: "9" } })
  ]
  // Group member addresses come from the grouped array; "a" is b/c's group
  // member "a"? Keep addresses consistent: a is solo, b and c form the group.
  clients[1].grouped = ["b", "c"]
  clients[2].grouped = ["b", "c"]
  clients[3].grouped = ["d", "e"]
  const bars = M.groupBars(clients, mons, "top", { "1": "lua:tree" })
  assert.equal(bars.length, 1)
  const bar = bars[0]
  assert.equal(bar.monitorName, "eDP-1")
  assert.equal(bar.x, 10)
  assert.equal(bar.y, 40)
  assert.equal(bar.w, 900)
  assert.equal(bar.h, 700)
  assert.equal(bar.ws, "1")
  // `outside` — real strip space: native extents always reserve top; off-top
  // edges only on the lua layouts that inset the client.
  assert.equal(bar.outside, true)
  assert.equal(M.groupBars(clients, mons, "bottom", { "1": "lua:tree" })[0].outside, true)
  assert.equal(M.groupBars(clients, mons, "left", { "1": "lua:columns" })[0].outside, true)
  assert.equal(M.groupBars(clients, mons, "left", { "1": "dwindle" })[0].outside, false)
  assert.equal(M.groupBars(clients, mons, "bottom", {})[0].outside, false)
  assert.equal(M.groupBars(clients, mons, "top", { "1": "dwindle" })[0].outside, true)
  assert.deepEqual(bar.members.map(m => m.address), ["b", "c"])
  assert.deepEqual(bar.members.map(m => m.active), [true, false])
  assert.deepEqual(bar.members.map(m => m.title), ["One", ""])
  assert.deepEqual(bar.members.map(m => m.klass), ["one", "two"])
})

test("group bars skip non-visible workspaces and malformed groups", () => {
  const mons = M.parseMonitors(JSON.stringify([
    { id: 0, name: "eDP-1", x: 0, y: 0, width: 1000, height: 800, scale: 1,
      activeWorkspace: { name: "1" } }
  ]))
  const hidden = win("h", 0, 0, 100, 100, { grouped: ["h", "i"], visible: true,
    workspace: { id: 2, name: "2" } })
  const unmapped = win("u", 0, 0, 100, 100, { grouped: ["u", "v"], visible: true, mapped: false })
  assert.deepEqual(M.groupBars([hidden, unmapped], mons), [])
  assert.deepEqual(M.groupBars("nope", mons), [])
  assert.deepEqual(M.groupBars([hidden], null), [])
})

test("popup normalization defaults off and normalizes the pop border color", () => {
  assert.deepEqual(M.normalizePopup(undefined), { onOpen: false, color: "" })
  assert.deepEqual(M.normalizePopup({}), { onOpen: false, color: "" })
  assert.deepEqual(M.normalizePopup("nope"), { onOpen: false, color: "" })
  // Explicit true only — an absent or false field tiles popup opens.
  assert.deepEqual(M.normalizePopup({ onOpen: false }), { onOpen: false, color: "" })
  assert.deepEqual(M.normalizePopup({ onOpen: true }), { onOpen: true, color: "" })
  assert.deepEqual(M.normalizePopup({ color: "#FF5555" }), { onOpen: false, color: "#ff5555" })
  assert.deepEqual(M.normalizePopup({ color: "rgba(33ccff80)" }), { onOpen: false, color: "#33ccff80" })
  assert.deepEqual(M.normalizePopup({ color: "red" }), { onOpen: false, color: "" })
  // normalizeConfig always returns the section so the panel can bind to it.
  assert.deepEqual(M.normalizeConfig({}).popup, { onOpen: false, color: "" })
  assert.deepEqual(M.normalizeConfig({ popup: { onOpen: true, color: "#ff5555" } }).popup,
    { onOpen: true, color: "#ff5555" })
})

test("blur normalization defaults off and clamps size/passes", () => {
  assert.deepEqual(M.normalizeBlur(undefined), { enabled: false, size: 8, passes: 1 })
  assert.deepEqual(M.normalizeBlur("nope"), { enabled: false, size: 8, passes: 1 })
  assert.deepEqual(M.normalizeBlur({ enabled: true, size: 24, passes: 3 }),
    { enabled: true, size: 24, passes: 3 })
  assert.deepEqual(M.normalizeBlur({ enabled: true, size: 500, passes: 0 }),
    { enabled: true, size: 100, passes: 1 })
  assert.deepEqual(M.normalizeConfig({}).blur, { enabled: false, size: 8, passes: 1 })
  assert.equal(M.stepBlurSize(8, 1), 10)
  assert.equal(M.stepBlurSize(1, -1), 1)
  assert.equal(M.stepBlurPasses(8, 1), 8)
  assert.equal(M.stepBlurPasses(1, -1), 1)
})

test("transparency normalization defaults off and clamps opacity percent", () => {
  assert.deepEqual(M.normalizeTransparency(undefined), { enabled: false, opacity: 80 })
  assert.deepEqual(M.normalizeTransparency("nope"), { enabled: false, opacity: 80 })
  assert.deepEqual(M.normalizeTransparency({ enabled: true, opacity: 65 }),
    { enabled: true, opacity: 65 })
  assert.deepEqual(M.normalizeTransparency({ enabled: true, opacity: 0 }),
    { enabled: true, opacity: 10 })
  assert.deepEqual(M.normalizeTransparency({ enabled: true, opacity: 140 }),
    { enabled: true, opacity: 100 })
  assert.deepEqual(M.normalizeConfig({}).transparency, { enabled: false, opacity: 80 })
  assert.equal(M.stepTransparencyOpacity(80, 1), 85)
  assert.equal(M.stepTransparencyOpacity(10, -1), 10)
  assert.equal(M.stepTransparencyOpacity(100, 1), 100)
})

test("per-workspace floating multipliers override the globals per field", () => {
  const cols = M.normalizeColumns({
    "2": { enabled: true, base: "floating", floating: { widthMultiplier: 0.6 } },
    "3": { enabled: true, base: "dwindle" }
  })
  assert.deepEqual(cols["2"].floating, { widthMultiplier: 0.6 })
  assert.equal("floating" in cols["3"], false)

  const cfg = { widthMultiplier: 0.85, heightMultiplier: 0.9, columns: cols }
  assert.deepEqual(M.floatingMultipliers("2", cfg), { widthMultiplier: 0.6, heightMultiplier: 0.9 })
  assert.deepEqual(M.floatingMultipliers("3", cfg), { widthMultiplier: 0.85, heightMultiplier: 0.9 })
  assert.deepEqual(M.floatingMultipliers("missing", cfg), { widthMultiplier: 0.85, heightMultiplier: 0.9 })
  assert.deepEqual(M.floatingMultipliers("", cfg), { widthMultiplier: 0.85, heightMultiplier: 0.9 })
})

test("floatingTarget applies the workspace share when one is configured", () => {
  const focused = meta(win("float", 950, 700, 80, 40, { floating: true }))
  const monitors = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1000, height: 800, scale: 1, reserved: [0, 0, 0, 0], focused: true }
  ]))
  const cfg = {
    widthMultiplier: 0.85, heightMultiplier: 0.85,
    columns: M.normalizeColumns({ "1": { enabled: true, base: "floating", floating: { widthMultiplier: 0.5, heightMultiplier: 0.25 } } })
  }
  const per = M.floatingTarget(focused, monitors, cfg, "1")
  assert.deepEqual({ w: per.w, h: per.h }, { w: 500, h: 200 })
  const fallback = M.floatingTarget(focused, monitors, cfg, "9")
  assert.deepEqual({ w: fallback.w, h: fallback.h }, { w: 850, h: 680 })
})
