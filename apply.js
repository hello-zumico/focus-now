const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const Model = require(path.join(__dirname, "FocusNowModel.js"))

const [address, widthValue, heightValue, floatingValue, centerValue, hyprctlPath,
  priorAddress, priorMode, requestedMode, stickyValue, collapseValue,
  animateValue, animateSpeedValue, releaseValue] = process.argv.slice(2)
const requestedAddress = String(address || "")
const hyprctl = String(hyprctlPath || "/usr/bin/hyprctl")
const expandMode = String(requestedMode || "near")
const includeFloating = floatingValue === "1"
const stickyFullscreen = stickyValue === "1"
const animateLayout = animateValue !== "0"
const animateSpeedMs = Model.normalizeAnimateSpeed(animateSpeedValue)
const previousAddress = String(priorAddress || "")
const previousMode = String(priorMode || "")
// release=1: the pointer sits off every window (bar/desktop) — freeze the
// layout exactly as it is; the last focused window keeps its expansion.
const releaseLayout = releaseValue === "1"
const options = {
  widthMultiplier: Model.nearestMultiplier(Number(widthValue), 0.85),
  heightMultiplier: Model.nearestMultiplier(Number(heightValue), 0.85),
  collapseSize: Model.normalizeCollapseSize(collapseValue),
  includeFloating,
  release: releaseLayout
}

if (!requestedAddress || !hyprctl) process.exit(0)

// The service kills applies at 8s; stop looping early enough to still
// reach the final emit, which is what arms (or clears) the repair chain.
const RUN_STARTED_MS = Date.now()
const RUN_DEADLINE_MS = RUN_STARTED_MS + 6500

function call(argumentsList) {
  const result = spawnSync(hyprctl, argumentsList, { encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr || "hyprctl failed")
  return result.stdout || ""
}

function json(name) {
  return call(["-j", name])
}

function lua(source) {
  // Topology-changing dispatches invalidate every cached split tree — a
  // stale seam→controller map emits ops on the wrong side of a seam and
  // crushes windows.
  if (/movetoroot|togglesplit|movesplit|swapwindow|movewindow|splitratio/.test(source)) {
    bustTreeCache()
  }
  call(["eval", source])
}

function dispatch(source) {
  if (/movetoroot|togglesplit|movesplit|swapwindow|movewindow|splitratio/.test(source)) {
    bustTreeCache()
  }
  call(["dispatch", source])
}

// Probing and the animate=off mode mute compositor animations. The service
// wraps apply.js in `timeout`, so a kill mid-run must not leave animations
// off: restore on any exit path, including signals.
let animationsMuted = false
function restoreAnimations() {
  if (!animationsMuted) return
  animationsMuted = false
  try { lua("hl.config({ animations = { enabled = true } })") } catch (_) {}
}
function muteAnimations() {
  try {
    lua("hl.config({ animations = { enabled = false } })")
    animationsMuted = true
  } catch (_) {}
}
// The service wraps apply.js in `timeout`, so a kill mid-run can land while
// repair work is unfinished — and without a final emit the service's
// repair-retry chain never arms, leaving damage on screen with nothing
// scheduled to fix it. Emit a repair flag on any exit that skipped the
// normal emit; the retried apply re-evaluates the real state and clears the
// flag itself when nothing is left to do.
let emitted = false
let repairOnKill = false
function emitRepairOnKill() {
  if (emitted || !repairOnKill || !requestedAddress || foreignManaged) return
  emitted = true
  try {
    fs.writeSync(1, JSON.stringify({
      address: requestedAddress, managed: "", repair: true
    }) + "\n")
  } catch (_) {}
}
function cleanupOnExit() {
  restoreAnimations()
  emitRepairOnKill()
}
process.on("exit", cleanupOnExit)
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => process.exit(1))
}

function snapshot() {
  const clients = Model.parseClients(json("clients"))
  return clients || {}
}

let cachedMonitors = null
function monitors() {
  if (!cachedMonitors) cachedMonitors = Model.parseMonitors(json("monitors"))
  return cachedMonitors
}

function active() {
  const window = Model.parseActiveWindow(json("activewindow"))
  return window ? String(window.address || "") : ""
}

function workspaceRecord(target) {
  const workspaceId = target && target.workspaceId
  if (workspaceId === undefined || workspaceId === null) return null
  const workspaces = Model.parseJson(json("workspaces"), [])
  return (workspaces || []).find(candidate =>
    candidate && (candidate.id === workspaceId || candidate.name === workspaceId)) || null
}

function layoutName(clients) {
  const match = workspaceRecord(clients[requestedAddress])
  if (!match) return ""
  // The workspaces-json tiledLayout field can lag a layout switch; the live
  // workspace object's tiled_layout is authoritative.
  try {
    const result = spawnSync(hyprctl,
      ["eval", "local w = hl.get_workspace(" + JSON.stringify(String(match.name)) +
       "); error(tostring(w and w.tiled_layout))"],
      { encoding: "utf8" })
    const text = String((result.stderr || "") + (result.stdout || ""))
    const m = text.match(/\]:\d+: (\S+)/)
    if (m && m[1] !== "nil") return configLuaEngine(m[1], match)
  } catch (_) {}
  return configLuaEngine(String(match.tiledLayout || ""), match)
}

// The layout persists its slot structure (ordered member lists per slot) so
// apply can preserve stack membership instead of inferring it from
// overlapping-rect geometry, which fails when members share an exact rect.
const COLUMNS_STATE_PATH = (process.env.HOME || "") + "/.local/state/focus-now-columns.txt"
function slotStructure(wsName) {
  try {
    const text = fs.readFileSync(COLUMNS_STATE_PATH, "utf8")
    let inWs = false
    const cols = []
    for (const line of text.split("\n")) {
      const parts = line.split("\t")
      if (parts[0] === "ws") {
        inWs = parts[1] === wsName
      } else if (inWs && parts[0] === "col") {
        cols[Number(parts[1]) - 1] = (parts[2] || "").split(" ").filter(Boolean)
      }
    }
    return cols.filter(Boolean)
  } catch (_) {
    return []
  }
}

function emit(mode) {
  // A managed window can hold fullscreen state on its own workspace while an
  // apply runs elsewhere. Emitting here would overwrite the service's single
  // managed-address slot and orphan that window's tracking, so cross-workspace
  // applies stay silent and leave the tracked state untouched.
  if (foreignManaged) return
  emitted = true
  const payload = { address: requestedAddress, managed: String(mode || "") }
  if (arguments.length > 1 && arguments[1]) payload.repair = true
  process.stdout.write(JSON.stringify(payload) + "\n")
}

function emitBail() {
  // A bail is not a handled event: the service dedupes focus events on
  // lastHandledAddress, so exiting silently leaves this address "handled"
  // forever and drops every real focus event for it. The flag tells the
  // service to unmark without touching managed tracking.
  if (foreignManaged) return
  emitted = true
  process.stdout.write(JSON.stringify({ address: requestedAddress, managed: "", bail: true }) + "\n")
}

function delay(milliseconds) {
  spawnSync("/usr/bin/sleep", [String(milliseconds / 1000)], { stdio: "ignore" })
}

function titleInset(window) {
  if (!Model.hasTag(window, "omarchy-floating-workspace")) return 0
  try {
    const setting = Model.parseJson(call(["getoption", "plugin:hyprbars:bar_height", "-j"]), {})
    return Math.max(0, Number(setting.int) || 0)
  } catch (_) {
    return 0
  }
}

function cursor() {
  const position = Model.parseJson(json("cursorpos"), null)
  return position ? { x: Number(position.x), y: Number(position.y) } : null
}

function onlyWindow(clients) {
  const target = clients[requestedAddress]
  return !!target && Model.workspaceWindows(clients, target, includeFloating).length === 1
}

function restoreRectangle(targetAddress, rectangle) {
  const window = targetAddress ? snapshot()[targetAddress] : null
  if (!window || !window.floating || !rectangle) return false
  lua(Model.restoreFloatingEval(targetAddress, rectangle))
  return true
}

function restorePreviousFloating(restoreCurrent, clients) {
  const rectangle = Model.parseManagedFloating(previousMode)
  if (!rectangle || (previousAddress === requestedAddress && !restoreCurrent)) return
  // Popped windows hold their rect — a stale saved mode must not shrink a
  // pop back when focus lands elsewhere.
  const prev = previousAddress && clients ? clients[previousAddress] : null
  if (prev && Model.hasTag(prev, "pop")) return
  restoreRectangle(previousAddress, rectangle)
}

function allowManagedMode(target, clients) {
  if (!target || !target.fullscreen) return !!target
  if (expandMode === "fullscreen" &&
      Model.isManagedFullscreen(target, requestedAddress, "fullscreen")) return true
  let priorMode = previousMode
  if (!Model.isManagedFullscreen(target, previousAddress, priorMode)) {
    // Service tracking is memory-only — a shell restart drops it while the
    // window keeps its managed fs state and +focus-now-fs tag. The tag is
    // the durable ownership marker: adopt the window rather than treating
    // a plugin-set fullscreen as user-owned (which nothing would ever clear).
    priorMode = Model.hasTag(target, "focus-now-fs") ? Model.managedFullscreenModeOf(target) : ""
    if (!priorMode) return false
  }
  if (expandMode === "fullscreen" && priorMode === "fullscreen") return true
  if (Model.managedFullscreenApplies(target, requestedAddress, priorMode, expandMode, onlyWindow(clients))) return true
  // In fullscreen mode applyFullscreenMode re-sets the window right after —
  // a same-apply {0,0} clear races the {2,1} set (the compositor applies
  // queued fs dispatches unordered: the clear's client=0 and -tag can land
  // last). The set alone transitions any managed state to {2,1}.
  if (expandMode !== "fullscreen") lua(Model.clearManagedFullscreenEval(requestedAddress, priorMode))
  return true
}

function applyFullscreenMode(target) {
  const covered = target ? Model.managedFullscreenModeOf(target) : ""
  // Pop/pin is a user takeover and a hard boundary. The pop script toggles
  // float and pins, assuming pop-out targets are tiled and pop-back targets
  // are floating — covering anywhere in that cycle makes the toggle fight
  // the plugin (pop-out unfurls the cover, then pin/+pop land mid-state and
  // the window ends floating with no marker). Withdraw the cover tags —
  // never the float or pin, which the pop script owns — and leave it alone.
  if (target && (target.pinned || Model.hasTag(target, "pop") || Model.hasTag(target, "popup"))) {
    // Always run the release: it strips cover tags and self-heals partial
    // pop states (a tiled pop refloats, an unpinned pop re-pins) — the
    // service's own release probe can strip the cover tag first and leave
    // either residue behind.
    lua(Model.stripCoverTagsEval(requestedAddress))
    emit("")
    return
  }
  // An already-covered window re-covers (idempotent: same rect, tag already
  // set). An UNMANAGED float is left at the user's own rect: covering it
  // would re-tile it on clear (stealing the float), and hover-expanding it
  // produced managed-floating state that no marker identified — a float the
  // plugin secretly owned. Floats stay the user's; only tiled windows get
  // covered.
  if (target && target.floating && !covered) {
    emit("")
    return
  }
  const mon = target ? Model.monitorForWindow(target, monitors()) : null
  if (!stickyFullscreen) lua(Model.clearOtherFullscreenEval(requestedAddress))
  if (mon) lua(Model.setManagedFullscreenEval(requestedAddress, { x: mon.x, y: mon.y, w: mon.w, h: mon.h }))
  emit("fullscreen")
}

function hoveredWindow() {
  for (let attempt = 0; attempt < 13; attempt++) {
    if (active() !== requestedAddress) return null
    const window = snapshot()[requestedAddress]
    const pointer = cursor()
    const inFrame = Model.pointInsideWindow(window, pointer, 0, 2)
    const inClientArea = Model.pointInsideWindow(window, pointer, titleInset(window), 2)
    if ((attempt === 0 && inFrame) || inClientArea) return { window, pointer }
    if (attempt < 12) delay(50)
  }
  return null
}

const CONFIG_PATH = process.env.FOCUS_NOW_CONFIG ||
  (process.env.HOME || "") + "/.config/omarchy/focus-now.json"

// The bound lua provider is sticky once a workspace resolves it — the
// reported tiledLayout can name a stale engine (columns while the rule and
// config say rows). Every provider dispatches on the workspace's desired
// mode, so for lua workspaces the config's mode is the engine to emit for.
function configLuaEngine(reported, match) {
  if (reported.indexOf("lua:") !== 0 || !match) return reported
  const cfg = columnsCfg()
  const entry = cfg[match.name] || cfg[String(match.id)]
  if (!entry || entry.enabled === false || String(entry.base || "dwindle") !== "dwindle") {
    return reported
  }
  const mode = String(entry.mode || "mix")
  if (mode === "columns" || mode === "rows") return "lua:" + mode
  return "lua:tree"
}

let cachedColumnsCfg = null
function columnsCfg() {
  if (cachedColumnsCfg) return cachedColumnsCfg
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))
    cachedColumnsCfg = (cfg && typeof cfg.columns === "object" && cfg.columns) || {}
  } catch (_) {
    cachedColumnsCfg = {}
  }
  return cachedColumnsCfg
}

function floatingWorkspaceName(win) {
  const rec = workspaceRecord(win)
  return rec && rec.name ? String(rec.name) : ""
}

// Re-dispatching an already-placed window still emits window events, and
// those events schedule the next apply — a non-idempotent expand/restore
// pair bounces the window between two rects forever (~1s cadence observed
// on a size-clamped pop). Anything within a couple px counts as placed.
function placedAlready(win, rect) {
  return win && rect && Math.abs(win.x - rect.x) <= 2 && Math.abs(win.y - rect.y) <= 2 &&
    Math.abs(win.w - rect.w) <= 2 && Math.abs(win.h - rect.h) <= 2
}

function applyFloatingMode(target) {
  const hovered = hoveredWindow()
  if (!hovered) return false
  options.columns = columnsCfg()
  const area = Model.floatingTarget(hovered.window, monitors(), options, floatingWorkspaceName(hovered.window))
  const rectangle = Model.floatingPlacement(hovered.window, area, hovered.pointer)
  if (!rectangle) return false
  if (placedAlready(hovered.window, rectangle)) return true
  lua(Model.floatingResizeEval(requestedAddress, rectangle))
  return true
}

// A pop expands ONCE: the mark records the target rect and the size the
// window sat at when we first dispatched (the script's settle size). Retry
// is only earned while the window still shows that seed size — any other
// size is the user's own manual resize and must never be expanded over.
// Marks prune when the window loses the pop tag (re-pop expands fresh).
const POP_MARKS_PATH = process.env.FOCUS_NOW_POP_MARKS || "/tmp/focus-now-pop-marks.json"
function popMarks() {
  try { return JSON.parse(fs.readFileSync(POP_MARKS_PATH, "utf8")) || {} } catch (_) { return {} }
}
function savePopMarks(marks) {
  try { fs.writeFileSync(POP_MARKS_PATH, JSON.stringify(marks)) } catch (_) {}
}

// Returns { state: "dispatched"|"placed"|"kept"|false, record?: mark }.
function applyPopExpansion(current, mark) {
  options.columns = columnsCfg()
  const area = Model.floatingTarget(current, monitors(), options, floatingWorkspaceName(current))
  const rectangle = Model.floatingPlacement(current, area, cursor())
  if (!rectangle) return { state: false }
  if (mark) {
    if (placedAlready(current, rectangle)) return { state: "placed" }
    if (current.w === mark.seedW && current.h === mark.seedH && mark.tries < 3) {
      lua(Model.floatingResizeEval(requestedAddress, rectangle))
      mark.tries += 1
      return { state: "dispatched", record: mark }
    }
    return { state: "kept" }
  }
  const record = {
    x: rectangle.x, y: rectangle.y, w: rectangle.w, h: rectangle.h,
    seedW: current.w, seedH: current.h, tries: 1, ts: Date.now()
  }
  if (placedAlready(current, rectangle)) return { state: "placed", record }
  lua(Model.floatingResizeEval(requestedAddress, rectangle))
  return { state: "dispatched", record }
}

// The omarchy-hyprland-window-pop sequence (float → resize → move → center →
// pin → tag) takes ~1-2s; a resize dispatched mid-sequence can be dropped,
// leaving the window at the script's 1300x900 until the next focus event.
// Schedule one detached re-apply — the seed-size check makes it a no-op
// once the expand landed (or the user resized), and the poprecheck marker
// keeps the retry from chaining.
function schedulePopReapply() {
  if (process.argv.includes("poprecheck")) return
  const argv = process.argv.slice(2)
  argv[6] = ""
  argv[7] = ""
  argv.push("poprecheck")
  const quote = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
  const cmd = "sleep 2 && exec " + [process.execPath, process.argv[1]].concat(argv).map(quote).join(" ")
  try { lua("hl.exec_cmd(" + JSON.stringify(cmd) + ")") } catch (_) {}
}

function applyScrollingMode() {
  const clients = snapshot()
  const target = clients[requestedAddress]
  const windows = target ? Model.workspaceWindows(clients, target, includeFloating) : []
  const columns = target ? Model.clusterStrips(windows, "x") : []
  const mon = target ? Model.monitorForWindow(target, monitors()) : null
  const wa = mon && mon.wa
  let gaps = [0, 0, 0, 0]
  try {
    const gapOpt = Model.parseJson(call(["getoption", "general:gaps_out", "-j"]), null)
    if (gapOpt && typeof gapOpt.css === "string") {
      const parts = gapOpt.css.trim().split(/\s+/).map(Number)
      if (parts.length >= 4 && parts.slice(0, 4).every(n => Number.isFinite(n))) gaps = parts.slice(0, 4)
    }
  } catch (_) {}
  const areaW = wa ? wa.w - gaps[3] - gaps[1] : 0
  const collapseShare = areaW > 0 ? Math.min(0.5, Math.max(0.005, options.collapseSize / areaW)) : 0.02
  // Same contract as the tiled layouts: collapse every sibling column to
  // collapseSize, then the focused column free-fills the remainder — a fixed
  // multiplier share would leave dead space at the viewport edge, since
  // scrolling does not stretch columns to fill the monitor.
  const focusShare = columns.length > 1
    ? Math.round(Math.max(collapseShare, 1 - collapseShare * (columns.length - 1)) * 1000) / 1000
    : 1
  // colresize acts on the focused column, so each sibling is focused in turn;
  // focus returns to the target at the end.
  const ops = []
  for (const strip of columns) {
    if (strip.windows.some(w => w.address === requestedAddress)) continue
    const win = strip.windows.find(w => !w.floating)
    if (!win) continue
    ops.push(
      'hl.dispatch(hl.dsp.focus({ window = "address:' + win.address + '" }))',
      'hl.dispatch(hl.dsp.layout("colresize ' + collapseShare + '"))'
    )
  }
  ops.push(
    'hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))',
    'hl.dispatch(hl.dsp.layout("colresize ' + focusShare + '"))'
  )
  lua(
    'local target = nil; for _, w in ipairs(hl.get_windows()) do if ' +
    'w.address == "' + requestedAddress + '" then target = w break end end; ' +
    'if target and target.workspace and target.workspace.tiled_layout == "scrolling" then ' +
    ops.join('; ') + ' end'
  )
  const expanded = snapshot()[requestedAddress]
  if (expanded && wa && (expanded.x < wa.x + gaps[3] || expanded.x + expanded.w > wa.x + wa.w - gaps[1])) {
    lua('local w = hl.get_active_window(); if w and w.address == "' + requestedAddress +
      '" then hl.dispatch(hl.dsp.layout("center")) end')
  }
}

function workspaceFingerprint(clients) {
  const target = clients[requestedAddress]
  return Model.workspaceWindows(clients, target || {}, includeFloating)
    .map(window => [window.address, window.x, window.y, window.w, window.h].map(Math.round).join(":"))
    .sort()
    .join("|")
}

let foreignManaged = false
// A resize that moved a window counts as progress only when it moved toward
// the layout target; a step that pushed it further away is undone, because
// the direction a delta takes a window depends on its slot in the split tree.
function movedTowardTarget(before, after, want) {
  if (!before || !after || !want) return false
  const distance = function(win) {
    return Math.abs(win.w - (want.w > 0 ? want.w : win.w)) +
      Math.abs(win.h - (want.h > 0 ? want.h : win.h))
  }
  return distance(after) + 2 < distance(before)
}

const DAMAGE_SIZE = 24
const FLOOR_GUARD = Math.max(DAMAGE_SIZE, options.collapseSize - 9)
// An op is unsafe when it collapses a tiled window on the workspace past the
// collapse floor or into a non-positive size that corrupts the split tree.
function collateralDamage(before, after, target) {
  for (const address in after) {
    const win = after[address]
    const prev = before[address]
    if (!win || !prev || win.floating) continue
    if (String(win.workspaceId) !== String(target.workspaceId)) continue
    if (win.w < 1 || win.h < 1) return win
    if ((win.w < FLOOR_GUARD && win.w + 2 < prev.w) ||
        (win.h < FLOOR_GUARD && win.h + 2 < prev.h)) return win
  }
  return null
}

// Dwindle clamps splitRatio to [0.1, 1.9], so a large delta may move a window
// by less than requested; reversing with the full delta would overshoot toward
// the opposite clamp. Undo using the measured change on the target window.
function undoResize(operation, beforeWin, afterWin) {
  const dx = operation.dx
    ? (beforeWin && afterWin
        ? -Math.sign(operation.dx) * Math.round(Math.abs(afterWin.w - beforeWin.w))
        : -operation.dx)
    : 0
  const dy = operation.dy
    ? (beforeWin && afterWin
        ? -Math.sign(operation.dy) * Math.round(Math.abs(afterWin.h - beforeWin.h))
        : -operation.dy)
    : 0
  if (!dx && !dy) return
  try {
    lua("hl.dispatch(" + Model.resizeCommand(operation.address, dx, dy, operation.relative) + ")")
  } catch (_) {}
}

// A window collapsed to a sliver or non-positive size sits on a skewed or
// corrupted split node that resize undos cannot reach. Resetting the node's
// ratio to even repairs it; the ratio dispatch only applies to the focused
// window's parent, so each damaged window is focused and reset inside a
// single Lua batch and the target refocused at the end.
const HEAL_COOLDOWN_PATH = "/tmp/focus-now-heals.json"
const REORIENT_COOLDOWN_PATH = "/tmp/focus-now-reorients.json"
const REBUILD_COOLDOWN_PATH = "/tmp/focus-now-rebuilds.json"
const HEAL_COOLDOWN_MS = 900
// Rebuilds churn the whole workspace; rung-3+ escalation and the post-apply
// check share this much longer window so legitimate mid-convergence shapes
// are never reset.
const REBUILD_COOLDOWN_MS = 25000

function cooledRecently(path, address, ms) {
  try {
    const marks = Model.parseJson(fs.readFileSync(path, "utf8"), {}) || {}
    return !!marks[address] && Date.now() - marks[address] < (ms || HEAL_COOLDOWN_MS)
  } catch (_) {
    return false
  }
}

function markCooled(path, addresses) {
  let marks = {}
  try {
    marks = Model.parseJson(fs.readFileSync(path, "utf8"), {}) || {}
  } catch (_) {}
  try {
    const now = Date.now()
    for (const address of addresses) marks[address] = now
    fs.writeFileSync(path, JSON.stringify(marks))
  } catch (_) {}
}

const TRACE_PATH = "/tmp/focus-now-trace.log"
function trace(msg) {
  try {
    fs.appendFileSync(TRACE_PATH, new Date().toISOString().slice(11, 23) + " " + msg + "\n")
  } catch (_) {}
}

// Pin memory: the last resize target each window was dispatched per
// workspace + window set. Dwindle delivers absolute resizes through split
// ratios with clamps, so a pinned leaf often lands off target — re-pinning
// the same target every apply then rewrites a shared ratio and disturbs
// siblings, which is the oscillation. A target attempted once is attempted
// never again (until focus or the window set changes the targets): residue
// stays put, user resizes stand, and repeat applies go silent.
const PINS_PATH = "/tmp/focus-now-pins.json"
function readPins() {
  try {
    return Model.parseJson(fs.readFileSync(PINS_PATH, "utf8"), {}) || {}
  } catch (_) {
    return {}
  }
}
function writePins(all) {
  try { fs.writeFileSync(PINS_PATH, JSON.stringify(all)) } catch (_) {}
}

// Multiple apply.js invocations overlap (one per service event). Concurrent
// runs interleave dispatches and race the cooldown files — a repair pass in
// one run gets flipped back by the next run before its mark lands. Serialize
// the apply with a mkdir lock so each run sees the other's finished state.
const LOCK_PATH = "/tmp/focus-now.lock"
function acquireLock(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      fs.mkdirSync(LOCK_PATH)
      return true
    } catch (e) {
      if (e.code !== "EEXIST") return false
      try {
        if (Date.now() - fs.statSync(LOCK_PATH).mtimeMs > 30000) {
          fs.rmdirSync(LOCK_PATH)
          continue
        }
      } catch (_) { continue }
      if (Date.now() >= deadline) return false
      const until = Date.now() + 20
      while (Date.now() < until) {}
    }
  }
}
function releaseLock() {
  try { fs.rmdirSync(LOCK_PATH) } catch (_) {}
}

function healedRecently(address) {
  return cooledRecently(HEAL_COOLDOWN_PATH, address)
}

function markHealed(addresses) {
  markCooled(HEAL_COOLDOWN_PATH, addresses)
}

function damagedWindows(target, clients, except) {
  const damaged = {}
  for (const address in clients) {
    const win = clients[address]
    if (!win || win.floating || (except && except[address])) continue
    if (String(win.workspaceId) !== String(target.workspaceId)) continue
    if (win.w < DAMAGE_SIZE || win.h < DAMAGE_SIZE) damaged[address] = win
  }
  return damaged
}

// A window pushed under the damage floor is the one failure no ratio reset
// reaches — growing it back is a pure-additive repair that cannot damage
// its neighbors (they clamp at their own floors). Anything above the floor
// is the equalizer's job.
function rescueNegatives(target, clients) {
  if (!target) return false
  const ws = String(target.workspaceId)
  const damaged = []
  for (const address in clients) {
    const win = clients[address]
    if (!win || win.floating || win.address === target.address) continue
    if (String(win.workspaceId) !== ws) continue
    // Absolute resizes land exactly — a relative grow on a right/bottom
    // child can answer with a shrink and spiral into more negatives. The
    // damage floor is DAMAGE_SIZE, not FLOOR_GUARD: pins legitimately
    // deliver a few px under target through gap pads, and treating that
    // residue as damage re-shrinks the leaf every apply — a rebound.
    const nw = win.w < DAMAGE_SIZE ? options.collapseSize : 0
    const nh = win.h < DAMAGE_SIZE ? options.collapseSize : 0
    if (nw || nh) damaged.push([address, nw || win.w, nh || win.h])
  }
  if (!damaged.length) return false
  const emit = list =>
    lua(list.map(([a, w, h]) => "hl.dispatch(" + Model.resizeCommand(a, w, h, false) + ")").join("; "))
  trace("RESCUE " + damaged.map(([a, w, h]) => a.slice(-6) + " =" + w + "/" + h).join(" "))
  try {
    emit(damaged)
  } catch (_) {
    return false
  }
  // A leaf still at-or-under the floor after its absolute reset is wedged
  // under a collapsed split — no resize reaches it, and "never hidden"
  // outranks avoiding a bounded restructure. Reparent it to root, one
  // leaf per apply, throttled so a persistently unfixable tree cannot
  // turn into a shuffle loop. The budget is spec-scoped: a wedge that
  // survives a few reparents is a tree shape problem, not a leaf problem.
  if ((options._rescN || 0) > 3) return true
  const stuck = snapshot()
  for (const [a] of damaged) {
    const w = stuck[a]
    if (!w || (w.w >= DAMAGE_SIZE && w.h >= DAMAGE_SIZE)) continue
    if (cooledRecently(MOVEROOT_COOLDOWN_PATH, a, 30000)) continue
    markCooled(MOVEROOT_COOLDOWN_PATH, [a])
    trace("MOVEROOT " + a.slice(-6))
    try {
      lua('hl.dispatch(hl.dsp.focus({ window = "address:' + a + '" })); hl.dispatch(hl.dsp.layout("movetoroot")); hl.dispatch(hl.dsp.focus({ window = "address:' + target.address + '" }))')
    } catch (_) {}
    break
  }
  return true
}

function healDegenerate(target, knownClients, except) {
  if (!target) return false
  // A window that keeps re-damaging after healing is stuck on a node the
  // ratio reset cannot fix — cooldown it instead of looping heal → refocus
  // applies forever.
  const damaged = damagedWindows(target, knownClients || snapshot(), except)
  // The focused window is always healable even when it was already damaged
  // going in — the user is looking at it.
  const liveTarget = (knownClients || snapshot())[target.address]
  if (liveTarget && !liveTarget.floating &&
      (liveTarget.w < DAMAGE_SIZE || liveTarget.h < DAMAGE_SIZE)) {
    damaged[target.address] = liveTarget
  }
  let hasSliver = false
  for (const address in damaged) { hasSliver = true; break }
  if (!hasSliver) return false
  const now = knownClients ? snapshot() : (knownClients || snapshot())
  const nowDamaged = damagedWindows(target, now, except)
  const t = now[target.address]
  if (t && !t.floating && (t.w < DAMAGE_SIZE || t.h < DAMAGE_SIZE)) nowDamaged[target.address] = t
  const commands = []
  const healedAddresses = []
  for (const address in nowDamaged) {
    if (healedRecently(address)) continue
    trace("HEAL " + address.slice(-6) + " " + nowDamaged[address].w + "x" + nowDamaged[address].h)
    commands.push('hl.dispatch(hl.dsp.focus({ window = "address:' + address + '" }))')
    commands.push('hl.dispatch(hl.dsp.layout("splitratio 1 exact"))')
    healedAddresses.push(address)
  }
  if (!commands.length) return false
  commands.push('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))')
  // Mark before dispatching: a concurrent apply must see the heal attempt
  // even while this run's layout is still settling.
  markHealed(healedAddresses)
  try {
    lua(commands.join("; "))
  } catch (_) {
    return false
  }
  // Escalation: a splitratio reset does nothing for a leaf under a collapsed
  // parent split. Rotate the subtree (togglesplit) and reset again, then
  // reparent to root as the last resort — same ladder rescueNegatives uses.
  const still = damagedWindows(target, snapshot(), except)
  const stubborn = []
  for (const address in still) {
    if (healedAddresses.indexOf(address) < 0) continue
    stubborn.push(address)
  }
  if (!stubborn.length) return true
  const flipCmds = []
  for (const address of stubborn) {
    flipCmds.push('hl.dispatch(hl.dsp.focus({ window = "address:' + address + '" }))')
    flipCmds.push('hl.dispatch(hl.dsp.layout("togglesplit"))')
    flipCmds.push('hl.dispatch(hl.dsp.layout("splitratio 1 exact"))')
  }
  flipCmds.push('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))')
  try {
    lua(flipCmds.join("; "))
  } catch (_) {
    return true
  }
  const afterFlip = damagedWindows(target, snapshot(), except)
  const stuckNow = []
  for (const address in afterFlip) stuckNow.push(address)
  if (!stuckNow.length) return true
  // A leaf whose own size went negative stays poisoned through every split
  // op — reinserts and rebuilds derive its region from the broken size.
  // Floating honors exact resizes: float it, give it a sane box, re-tile.
  const floatCmds = []
  for (const address of stuckNow) {
    floatCmds.push('hl.dispatch(hl.dsp.window.float({ window = "address:' + address + '" }))')
    floatCmds.push('hl.dispatch(hl.dsp.window.resize({ window = "address:' + address +
      '", x = 640, y = 400, relative = false }))')
    floatCmds.push('hl.dispatch(hl.dsp.window.float({ window = "address:' + address + '" }))')
  }
  floatCmds.push('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))')
  try {
    lua(floatCmds.join("; "))
  } catch (_) {
    return true
  }
  const afterFloat = damagedWindows(target, snapshot(), except)
  let stillBroken = false
  for (const address in afterFloat) { stillBroken = true; break }
  if (!stillBroken) return true
  return rebuildWorkspaceTree(target, "damaged=" + Object.keys(afterFloat).map(a => a.slice(-6)).join(",")) ? 2 : true
}

const FLATTEN_COOLDOWN_PATH = "/tmp/focus-now-flatten.json"
const FLATTEN_COOLDOWN_MS = 4000

// A tree whose leaves all share one axis's outer span is a comb — every seam
// is leaf-controlled, so a wedge there is either still converging or pinned
// by an app-level minimum; flattening only reorders windows it cannot help.
function combGeom(clients, wsId) {
  const ws = []
  for (const a in clients) {
    const w = clients[a]
    if (w && !w.floating && String(w.workspaceId) === String(wsId)) ws.push(w)
  }
  if (ws.length < 3) return true
  const same = f => ws.every(w => Math.abs(f(w) - f(ws[0])) <= 14)
  return (same(w => w.x) && same(w => w.x + w.w)) ||
         (same(w => w.y) && same(w => w.y + w.h))
}

// A wedged dwindle tree where the focused window is buried under a sibling's
// region cannot be opened leaf-by-leaf — movetoroot on just the focused
// window collapses its ex-mates into degenerate nodes. Reparenting EVERY
// window to the root produces a flat comb where every seam is reachable.
function flattenWorkspaceTree(target, why, force) {
  const ws = String(target.workspaceId)
  if (!force && cooledRecently(FLATTEN_COOLDOWN_PATH, ws, FLATTEN_COOLDOWN_MS)) return false
  markCooled(FLATTEN_COOLDOWN_PATH, [ws])
  trace("FLATTEN ws" + ws + " " + why)
  const snap = snapshot()
  const cmds = []
  for (const a in snap) {
    const w = snap[a]
    if (!w || w.floating || String(w.workspaceId) !== ws) continue
    cmds.push('hl.dispatch(hl.dsp.focus({ window = "address:' + a + '" }))')
    cmds.push('hl.dispatch(hl.dsp.layout("movetoroot"))')
  }
  if (cmds.length < 4) return false
  cmds.push('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))')
  try {
    lua(cmds.join("; "))
    return true
  } catch (_) { return false }
}

// When the comb axis cannot fit every sibling's minimum share plus the
// focused window's floor, the column tail always starves one leaf into a
// hidden zero-size box — no resize reaches it, and dwindle topology
// surgery (movetoroot/togglesplit chains) just relocates the wedge: the
// root split orientation is fixed, so restructures re-columize whatever
// they move. The flat rows layout IS the band arrangement — every leaf a
// full-width strip, collapse on the height axis where the same sibling
// count fits trivially — and it owns exact geometry instead of clamped
// ratios, so collapseSize is delivered rather than approximated. This is
// the only arrangement that delivers collapseSize with zero hidden
// windows at high window counts.
function shellConfigPath() {
  try {
    const out = spawnSync("pgrep", ["-af", "quickshell"], { encoding: "utf8" }).stdout || ""
    const m = out.match(/-p\s+(\S+)/)
    if (m) return m[1]
  } catch (_) {}
  return "/usr/share/omarchy/shell"
}

// Persist mode="rows" into the workspace's config entry, the same write
// the panel's mode chip performs. Without it the service's reconcile sees
// the configured "mix"/dwindle preset and re-asserts dwindle over the
// emitted lua:rows rule.
function persistRowsMode(ws) {
  try {
    const cfgPath = CONFIG_PATH
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
    const cols = cfg.columns || (cfg.columns = {})
    const entry = cols[ws] || {}
    entry.enabled = true
    entry.base = "dwindle"
    entry.mode = "rows"
    if (!entry.open) entry.open = "vertical"
    cols[ws] = entry
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n")
  } catch (_) {}
}

function bandNormalize(target, why) {
  const ws = String(target.workspaceId)
  const rec = workspaceRecord(target)
  const wsName = rec && rec.name ? String(rec.name) : ws
  trace("BANDNORM ws" + ws + " " + why)
  // The service's own mode setter writes mode=rows into focus-now.json and
  // emits the lua:rows workspace rule under its transition hold. It is a
  // quickshell IPC, spawned through hl.exec_cmd so it stays on the eval
  // channel — a direct spawn would bypass the test harness's hyprctl mock.
  const ipc = ["qs", "-p", shellConfigPath(), "ipc", "call", "focus-now",
    "workspaceMode", wsName, "rows"]
    .map(a => "'" + String(a).replace(/'/g, "'\\''") + "'").join(" ")
  try {
    lua('hl.exec_cmd(' + JSON.stringify(ipc) + ')')
    return true
  } catch (_) {}
  try {
    lua('hl.workspace_rule({ workspace = ' + JSON.stringify(wsName) + ', layout = "lua:rows" })')
    persistRowsMode(wsName)
    return true
  } catch (_) { return false }
}

// A dwindle tree can be split into shapes the seam machinery cannot fix —
// zero-size internal nodes poison every child under them, and nested splits
// pin siblings above the collapse floor. Cycling the workspace through
// scrolling clamps every window back to a sane column width, so the dwindle
// tree it returns to is rebuilt from clean geometry. Cooldown-bound: the
// rebuild is visible churn.
function rebuildWorkspaceTree(target, why) {
  const ws = String(target.workspaceId)
  if (cooledRecently(REBUILD_COOLDOWN_PATH, ws, REBUILD_COOLDOWN_MS)) return false
  markCooled(REBUILD_COOLDOWN_PATH, [ws])
  trace("REBUILD ws" + ws + " " + why)
  try {
    lua('o.workspace_mode({ workspace = "' + ws + '", mode = "scrolling" })')
    lua('o.workspace_mode({ workspace = "' + ws + '", mode = "dwindle" })')
  } catch (_) {
    return false
  }
  return true
}

// Dwindle's ratio clamps give each nested sliver its own minimum width, so
// collapsed columns land at uneven sizes and shrinking past the floor is a
// no-op. Growth is the only direction the compositor reliably honors (it
// pulls from the wider subtree), so slivers are equalized upward toward the
// widest one. Seam sign varies with position, so both directions are tried
// per op and verified against a fresh snapshot.
function collapsedSlivers(target, clients, columns) {
  const slivers = []
  for (const address in clients) {
    const win = clients[address]
    if (!win || win.floating || win.address === target.address) continue
    if (String(win.workspaceId) !== String(target.workspaceId)) continue
    // Collect slivers below the collapse floor too — equalization itself can
    // squeeze a sibling under it, and a sub-floor sliver is a hidden window.
    if (columns) {
      if (win.h >= win.w * 3 && win.w <= 200 && win.w >= DAMAGE_SIZE) slivers.push(win)
    } else {
      if (win.w >= win.h * 3 && win.h <= 200 && win.h >= DAMAGE_SIZE) slivers.push(win)
    }
  }
  return slivers
}

// A collapsed sliver only honors the collapse size when its split node leaves
// it room: a column pinned above the floor shares a big region with the
// expanded window (the floor is a fraction of the region, not a pixel size),
// and a band squeezed under the damage threshold sits in a stack with no
// vertical room left. Either way, flipping the node moves the window to the
// axis that has capacity — oversized columns become bands at the collapse
// size, damaged bands become columns with a real floor. The focus dispatches
// refire applies that converge the reoriented windows.
// togglesplit rotates the window's parent node, which rotates the parent's
// whole sibling subtree too. When that sibling is itself a split (a nested
// pair or stack), one reorient drags every window inside it to the other
// axis — typically into a region that cannot fit them, so the next apply
// reorients them back and the whole cluster oscillates. Only a window whose
// sibling is a leaf can flip without rotating a subtree.
// Returns the node in the cached axis tree whose child is the leaf strip
// containing address — i.e. the split togglesplit would rotate. Null when
// no cached tree describes a leaf parent (unknown topology).
function leafParentNode(address, axis, addresses) {
  const cache = readTreeCache()
  const prefix = hyprctl + ":" + axis + ":"
  for (const key in cache) {
    if (key.indexOf(prefix) !== 0) continue
    const spec = key.slice(prefix.length).split(",").map(function(group) { return group.split("+") })
    let leafIdx = -1
    for (let i = 0; i < spec.length; i++) {
      if (spec[i].indexOf(address) !== -1) { leafIdx = i; break }
    }
    if (leafIdx < 0) continue
    // Stale caches from other window sets can describe the wrong parent.
    let foreign = false
    for (let i = 0; i < spec.length; i++) {
      for (let j = 0; j < spec[i].length; j++) {
        if (addresses.indexOf(spec[i][j]) === -1) { foreign = true; break }
      }
      if (foreign) break
    }
    if (foreign) continue
    const stack = [cache[key]]
    while (stack.length) {
      const node = stack.pop()
      if (!node || node.leaf !== undefined) continue
      if (node.left && node.left.leaf === leafIdx) return { node: node, left: true }
      if (node.right && node.right.leaf === leafIdx) return { node: node, left: false }
      if (node.left) stack.push(node.left)
      if (node.right) stack.push(node.right)
    }
  }
  return null
}

function siblingIsLeaf(address, axis, addresses) {
  const found = leafParentNode(address, axis, addresses)
  if (!found) return true
  const sibling = found.left ? found.node.right : found.node.left
  return sibling && sibling.leaf !== undefined
}

// A strip narrower than its members' lane minimum is structurally deficient:
// side-by-side members inside it cannot all reach the collapse floor. The
// fix is rotating a side-by-side split INSIDE the strip so those members
// stack as bands instead. The flip target is the member disjoint from the
// most others — togglesplitting it rotates the highest internal split.
// A pure vertical stack (no x-disjoint pair) shares one lane and just needs
// width, which the seam ops handle — flipping it would only scramble the
// region.
function reorientCrampedRegions(target, clients) {
  if (!target) return false
  const need = options.collapseSize
  const wsId = String(target.workspaceId)
  const windows = []
  for (const address in clients) {
    const w = clients[address]
    if (w && !w.floating && String(w.workspaceId) === wsId && w.address !== target.address) {
      windows.push(w)
    }
  }
  const x1 = w => Math.min(w.x, w.x + w.w), x2 = w => Math.max(w.x, w.x + w.w)
  const xDisjoint = (a, b) => x2(a) <= x1(b) || x2(b) <= x1(a)
  for (const strip of Model.clusterStrips(windows, "x")) {
    if (strip.windows.length < 2) continue
    const span = strip.a2 - strip.a1
    if (span >= Model.minWindowsSpan(strip.windows, "x", need)) continue
    let flip = null
    let flipCount = 0
    for (const win of strip.windows) {
      let count = 0
      for (const o of strip.windows) if (o !== win && xDisjoint(o, win)) count++
      if (count > flipCount) { flip = win; flipCount = count }
    }
    if (!flip || flip.address === target.address) continue
    if (cooledRecently(REORIENT_COOLDOWN_PATH, flip.address)) continue
    trace("CRAMPED strip " + Math.round(strip.a1) + "-" + Math.round(strip.a2) +
          " members=" + strip.windows.map(w => w.address.slice(-6)).join(",") +
          " flip=" + flip.address.slice(-6) + " " + flip.w + "x" + flip.h)
    markCooled(REORIENT_COOLDOWN_PATH, [flip.address])
    try {
      lua([
        'hl.dispatch(hl.dsp.focus({ window = "address:' + flip.address + '" }))',
        'hl.dispatch(hl.dsp.layout("togglesplit"))',
        'hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))'
      ].join("; "))
    } catch (_) {
      return false
    }
    return true
  }
  return false
}

function reorientOversizedSlivers(target, clients, preClients) {
  if (!target) return false
  const limit = options.collapseSize + 20
  const commands = []
  const reoriented = []
  const flippedParents = {}
  const addresses = []
  for (const address in clients) {
    const win = clients[address]
    if (!win || win.floating || win.address === target.address) continue
    if (String(win.workspaceId) !== String(target.workspaceId)) continue
    addresses.push(address)
  }
  for (const address in clients) {
    const win = clients[address]
    if (!win || win.floating || win.address === target.address) continue
    if (String(win.workspaceId) !== String(target.workspaceId)) continue
    if (cooledRecently(REORIENT_COOLDOWN_PATH, address)) continue
    const column = win.h >= win.w * 3
    const band = win.w >= win.h * 3
    // A window with a non-positive dimension is broken in both axes —
    // togglesplit only rotates the broken box. It needs a region-level
    // flip (reorientCrampedRegions) or a heal, not a local one.
    if (win.w <= 0 || win.h <= 0) continue
    const damaged = column ? win.w < DAMAGE_SIZE : (band && win.h < DAMAGE_SIZE)
    // An oversized sliver only proves misorientation when its size stayed
    // put through the apply: a sliver still moving is under-converged, not
    // pinned, and a flip would scramble a healthy (if plump) family.
    const pre = preClients && preClients[address]
    if (!damaged && pre && Math.abs(pre.w - win.w) + Math.abs(pre.h - win.h) > 12) continue
    const outOfRange = column ? (win.w < DAMAGE_SIZE || win.w > limit)
                              : (band && (win.h < DAMAGE_SIZE || win.h > limit))
    if (!outOfRange) continue
    // togglesplit rotates the window's immediate parent, and the parent
    // split axis is determined by how the window is separated from its
    // neighbors — not the orientation the window happens to render as.
    // A side-by-side neighbor (shared y-range, disjoint x-range) means an
    // x-split parent; a stacked neighbor means a y-split parent. A
    // band-shaped leaf under a side-by-side split flips to stacked, not
    // to a column.
    // Negative sizes invert the span arithmetic — normalize before
    // comparing so damaged windows still classify their parent split.
    const wx1 = Math.min(win.x, win.x + win.w), wx2 = Math.max(win.x, win.x + win.w)
    const wy1 = Math.min(win.y, win.y + win.h), wy2 = Math.max(win.y, win.y + win.h)
    const hasXSibling = addresses.some(a => {
      if (a === address) return false
      const o = clients[a]
      const ox1 = Math.min(o.x, o.x + o.w), ox2 = Math.max(o.x, o.x + o.w)
      const oy1 = Math.min(o.y, o.y + o.h), oy2 = Math.max(o.y, o.y + o.h)
      return oy1 < wy2 && oy2 > wy1 && (ox1 >= wx2 || ox2 <= wx1)
    })
    const hasYSibling = addresses.some(a => {
      if (a === address) return false
      const o = clients[a]
      const ox1 = Math.min(o.x, o.x + o.w), ox2 = Math.max(o.x, o.x + o.w)
      const oy1 = Math.min(o.y, o.y + o.h), oy2 = Math.max(o.y, o.y + o.h)
      return ox1 < wx2 && ox2 > wx1 && (oy1 >= wy2 || oy2 <= wy1)
    })
    const parentAxis = hasXSibling ? "x" : (hasYSibling ? "y" : null)
    // A flip is only ever a fix when the leaf's orientation mismatches its
    // parent split: a column trapped inside a stacked (y-split) region, or a
    // band trapped inside a side-by-side (x-split) one. A column under an
    // x-split or a band under a y-split is already a correctly-oriented comb
    // member — flipping it re-nests it into a shared region the seam ops can
    // no longer reach, which is exactly the wedge the repair ladder then has
    // to flatten. Wrong size alone is convergence residue, not misorientation.
    const misoriented = column ? parentAxis === "y" : (band && parentAxis === "x")
    if (!misoriented) continue
    // Two candidates sharing one parent split (a nested pair) would each
    // rotate the same node — the second flip undoes the first.
    const parent = leafParentNode(address, parentAxis, addresses)
    if (parent) {
      const parentKey = parentAxis + ":" + parent.node.lo + ":" + parent.node.hi + ":" + parent.node.seam
      if (flippedParents[parentKey]) continue
      flippedParents[parentKey] = true
      // Damaged windows flip regardless of sibling topology — a broken
      // leaf is already invisible, and rotating its subtree can only put
      // the region's spare room on the axis that lacks it. Merely
      // oversized windows stay restricted to leaf siblings.
      const sibling = parent.left ? parent.node.right : parent.node.left
      if (!damaged && !(sibling && sibling.leaf !== undefined)) continue
    }
    trace("REORIENT " + address.slice(-6) + " " + win.w + "x" + win.h +
          (column ? " col" : " band") + (damaged ? " damaged" : "") +
          " pax=" + parentAxis)
    commands.push('hl.dispatch(hl.dsp.focus({ window = "address:' + address + '" }))')
    commands.push('hl.dispatch(hl.dsp.layout("togglesplit"))')
    reoriented.push(address)
  }
  if (!commands.length) return false
  commands.push('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" }))')
  markCooled(REORIENT_COOLDOWN_PATH, reoriented)
  try {
    lua(commands.join("; "))
  } catch (_) {
    return false
  }
  return true
}

// Equalizing is intentionally gentle: one grow on the narrowest sliver, a few
// pixels at a time. Dwindle honors a resize as a seam move, and a large delta
// overshoots far past the request — squeezing the adjacent sliver under its
// floor, which then heals and re-collapses, and the two bounce. A small step
// can only steal a few pixels, so repeated applies converge instead of
// oscillating.
const SLIVER_GROW_STEP = 6

// Grow the narrowest collapsed sliver on one axis toward the widest — or
// toward the collapse size when even the widest sits below it, so a lone
// under-sized sliver still reaches the configured floor.
// A sliver's parent-split seam index under split-ratio semantics, used to
// know which strip group a resize feeds. Returns the seam index or -1.
function sliverParentSeam(address, target, clients, columns) {
  const axis = columns ? "x" : "y"
  const windows = Model.workspaceWindows(clients, target, includeFloating)
  const strips = Model.clusterStrips(Model.axisPool(target, windows, axis), axis)
  const spec = strips.map(s => s.windows.map(w => w.address))
  const idx = spec.findIndex(g => g.indexOf(address) >= 0)
  if (idx < 0) return -1
  const tree = readTreeCache()[treeCacheKey(spec, axis)]
  if (!tree) return -1
  let node = tree
  let seam = -1
  while (node && node.leaf === undefined) {
    seam = node.seam
    node = idx < node.seam ? node.left : node.right
  }
  return seam
}

function equalizeCollapsedSlivers(target) {
  if (!target) return false
  let clients = snapshot()
  let changed = false
  for (const columns of [true, false]) {
    const axis = columns ? "x" : "y"
    const resizeCmd = (address, delta) =>
      "hl.dispatch(" + Model.resizeCommand(address,
        columns ? delta : 0,
        columns ? 0 : delta, true) + ")"
    // A single nudge often lands short (ratio clamps deliver partial
    // deltas), so iterate until the spread closes or progress stops. Each
    // sliver below the goal gets one correct-signed grow in a single
    // batched eval, so an iteration costs one log line total.
    for (let iter = 0; iter < 4; iter++) {
      const slivers = collapsedSlivers(target, clients, columns)
      if (!slivers.length) break
      const sizes = slivers.map(function(w) { return columns ? w.w : w.h })
      const low = Math.min.apply(null, sizes)
      const high = Math.max.apply(null, sizes)
      const gap = high - low
      if (gap <= 1) break
      // Equalize toward the collapse floor, or the smallest sliver when
      // everything already sits above it — a fat sliver gets pulled down
      // through its seam when it can move, while thin ones grow.
      const goal = Math.max(options.collapseSize, low)
      // Equalization is per-SEAM, not per-window: a resize moves the
      // window's parent-split seam, transferring px between the two subtree
      // groups. Walking the tree outer-to-inner, each seam's move levels the
      // sliver means on its two sides — m px transferred changes a side's
      // mean by m/leafCount, so m = (meanR - meanL) / (1/nL + 1/nR). A seam
      // with slivers on only one side pushes that side toward the goal.
      const windows = Model.workspaceWindows(clients, target, includeFloating)
      const strips = Model.clusterStrips(Model.axisPool(target, windows, axis), axis)
      const spec = strips.map(s => s.windows.map(w => w.address))
      const sliverSpan = {}
      for (const sliver of slivers) {
        const idx = spec.findIndex(g => g.indexOf(sliver.address) >= 0)
        if (idx >= 0) sliverSpan[idx] = columns ? sliver.w : sliver.h
      }
      const tree = readTreeCache()[treeCacheKey(spec, axis)]
      const cmds = []
      const unknown = []
      if (tree) {
        const stats = function(n) {
          if (n.leaf !== undefined) {
            const sz = sliverSpan[n.leaf]
            return { n: sz === undefined ? 0 : 1, sum: sz || 0 }
          }
          const L = stats(n.left), R = stats(n.right)
          n.Ls = L; n.Rs = R
          return { n: L.n + R.n, sum: L.sum + R.sum }
        }
        stats(tree)
        const nodes = []
        const visit = function(n) {
          if (!n || n.leaf !== undefined) return
          nodes.push(n)
          visit(n.left)
          visit(n.right)
        }
        visit(tree)
        for (const node of nodes) {
          const L = node.Ls, R = node.Rs
          let m = 0
          if (L.n && R.n) {
            m = (R.sum / R.n - L.sum / L.n) / (1 / L.n + 1 / R.n)
          } else if (L.n) {
            m = L.n * (goal - L.sum / L.n)
          } else if (R.n) {
            m = R.n * (R.sum / R.n - goal)
          }
          m = Math.round(m)
          if (!m) continue
          // Emit on the seam's probed controller (it may live inside a
          // multi-member strip), else a direct leaf child — `resize +m`
          // moves the seam +m either way, corrected for the measured scale.
          let ctl = node.controller
          if (!ctl) {
            const leaf = node.right.leaf !== undefined ? node.right
                       : node.left.leaf !== undefined ? node.left : null
            if (!leaf || spec[leaf.leaf].length !== 1) continue
            ctl = spec[leaf.leaf][0]
          }
          const scale = node.scale || 0
          const delta = scale
            ? Math.round(m * Math.sign(scale) / Math.max(1, Math.abs(scale)))
            : m
          if (delta) cmds.push(resizeCmd(ctl, delta))
        }
      }
      for (const sliver of slivers) {
        const idx = spec.findIndex(g => g.indexOf(sliver.address) >= 0)
        if (idx < 0 || sliverSpan[idx] === undefined || tree) continue
        unknown.push({ sliver, need: goal - (columns ? sliver.w : sliver.h) })
      }
      if (cmds.length) {
        lua(cmds.join("; "))
        changed = true
        clients = snapshot()
      }
      // Slivers whose split side is unknown need the probe-and-correct
      // path: shrink first, reverse with the lost span on top if needed.
      for (const { sliver, need } of unknown) {
        if (!need) continue
        const step = Math.min(SLIVER_GROW_STEP, Math.abs(need))
        for (const sign of [Math.sign(need) || 1, -(Math.sign(need) || 1)]) {
          try {
            dispatch(Model.resizeCommand(sliver.address,
              columns ? sign * step : 0,
              columns ? 0 : sign * step, true))
          } catch (_) {
            continue
          }
          clients = snapshot()
          const after = clients[sliver.address]
          const v = after && (columns ? after.w : after.h)
          const now = columns ? sliver.w : sliver.h
          if (Math.abs(v - goal) < Math.abs(now - goal)) { changed = true; break }
          if (v !== null && ((need > 0 && v < now) || (need < 0 && v > now))) {
            try {
              dispatch(Model.resizeCommand(sliver.address,
                columns ? -sign * (step + Math.abs(now - v)) : 0,
                columns ? 0 : -sign * (step + Math.abs(now - v)), true))
              clients = snapshot()
            } catch (_) {}
            changed = true
            break
          }
        }
      }
      const afterClients = snapshot()
      const afterSizes = collapsedSlivers(target, afterClients, columns)
        .map(function(w) { return columns ? w.w : w.h })
      clients = afterClients
      if (!afterSizes.length ||
          Math.max.apply(null, afterSizes) - Math.min.apply(null, afterSizes) >= gap) break
    }
  }
  return changed
}

const TREE_CACHE_PATH = "/tmp/focus-now-trees.json"

function readTreeCache() {
  try {
    return Model.parseJson(fs.readFileSync(TREE_CACHE_PATH, "utf8"), {}) || {}
  } catch (_) {
    return {}
  }
}

function writeTreeCache(cache) {
  try {
    fs.writeFileSync(TREE_CACHE_PATH, JSON.stringify(cache))
  } catch (_) {}
}

function bustTreeCache() {
  try { fs.unlinkSync(TREE_CACHE_PATH) } catch (_) {}
}

function animationsEnabled() {
  try {
    const opt = Model.parseJson(call(["getoption", "animations:enabled", "-j"]), null)
    return !!(opt && (opt.bool === true || Number(opt.int) === 1))
  } catch (_) {
    return false
  }
}

// The last windowsMove leaf speed (ms) the plugin wrote to the compositor,
// shared with columns.lua so either side can revert it.
const ANIM_SPEED_STATE = "/tmp/focus-now-animspeed"
function animSpeedState() {
  try { return Number(fs.readFileSync(ANIM_SPEED_STATE, "utf8")) || 0 } catch (_) { return 0 }
}
function writeAnimSpeedState(value) {
  try { fs.writeFileSync(ANIM_SPEED_STATE, String(value)) } catch (_) {}
}

// animateSpeed=0 means "the compositor's own speed" — a runtime leaf override
// can only be truly removed by re-evaluating the config (re-emitting the
// parent's definition would pin the leaf instead of letting it inherit), so
// reload. hyprctl returns before the reload runs, so the apply is unaffected.
function revertWindowsMoveLeaf() {
  try { call(["reload"]); return true } catch (_) { return false }
}

function stripRep(strip, axis) {
  const sorted = strip.windows.slice().sort((a, b) => {
    const primary = axis === "x" ? b.w - a.w : b.h - a.h
    if (Math.abs(primary) > 4) return primary
    return axis === "x" ? b.h - a.h : b.w - a.w
  })
  return sorted[0]
}

function liveStripsFromSpec(spec, clients, axis) {
  const result = new Array(spec.length)
  for (let i = 0; i < spec.length; i++) {
    const windows = []
    let a1 = Infinity
    let a2 = -Infinity
    for (const addr of spec[i]) {
      const win = clients[addr]
      if (!win) return null
      windows.push(win)
      const start = axis === "x" ? win.x : win.y
      const end = start + (axis === "x" ? win.w : win.h)
      if (start < a1) a1 = start
      if (end > a2) a2 = end
    }
    if (!(a2 > a1)) return null
    result[i] = { a1, a2, windows }
  }
  return result
}

function stripsGeometry(strips, mon, axis, fixedStart, fixedEnd) {
  const k = strips.length
  if (k < 1) return null
  for (let i = 1; i < k; i++) {
    if (strips[i].a1 < strips[i - 1].a2 - 2) return null
  }
  const halfGap = k > 1 ? Math.max(0, (strips[1].a1 - strips[0].a2) / 2) : 0
  const monStart = mon && mon.wa ? (axis === "x" ? mon.wa.x : mon.wa.y) : strips[0].a1
  const outerPad = halfGap > 0 ? Math.min(2, Math.max(0, strips[0].a1 - monStart)) : 0
  const seams = new Array(k + 1)
  seams[0] = fixedStart !== undefined ? fixedStart : strips[0].a1 - outerPad
  for (let m = 1; m < k; m++) {
    seams[m] = (strips[m - 1].a2 + strips[m].a1) / 2
  }
  seams[k] = fixedEnd !== undefined ? fixedEnd : strips[k - 1].a2 + outerPad
  const pads = new Array(k)
  for (let i = 0; i < k; i++) {
    const leftPad = Math.max(0, strips[i].a1 - seams[i])
    const rightPad = Math.max(0, seams[i + 1] - strips[i].a2)
    pads[i] = leftPad + rightPad
  }
  return { seams, pads, halfGap, totalSpan: seams[k] - seams[0] }
}

function buildTreeFromProbeData(lo, hi, reps, controllerForSeam, shiftedBySeam, scaleForSeam) {
  if (lo === hi) return { leaf: lo }
  if (lo + 1 === hi) {
    return {
      lo,
      hi,
      seam: hi,
      controller: controllerForSeam[hi] || reps[lo].address,
      scale: (scaleForSeam && scaleForSeam[hi]) || 0,
      left: { leaf: lo },
      right: { leaf: hi }
    }
  }
  const candidates = []
  for (let m = lo + 1; m <= hi; m++) {
    let shiftedByOther = false
    for (let other = lo + 1; other <= hi; other++) {
      if (other === m) continue
      if (shiftedBySeam[other] && shiftedBySeam[other][m]) {
        shiftedByOther = true
        break
      }
    }
    if (!shiftedByOther) candidates.push(m)
  }
  let rootSeam = candidates.find(m => !controllerForSeam[m])
  if (rootSeam === undefined) {
    candidates.sort((a, b) => {
      const count = seam => {
        const map = shiftedBySeam[seam] || {}
        let total = 0
        for (let s = lo + 1; s <= hi; s++) if (s !== seam && map[s]) total++
        return total
      }
      return count(b) - count(a)
    })
    rootSeam = candidates[0] !== undefined ? candidates[0] : hi
  }
  return {
    lo,
    hi,
    seam: rootSeam,
    controller: controllerForSeam[rootSeam] || null,
    scale: scaleForSeam[rootSeam] || 0,
    left: buildTreeFromProbeData(lo, rootSeam - 1, reps, controllerForSeam, shiftedBySeam, scaleForSeam),
    right: buildTreeFromProbeData(rootSeam, hi, reps, controllerForSeam, shiftedBySeam, scaleForSeam)
  }
}

function treeCacheKey(spec, axis) {
  return hyprctl + ":v3:" + axis + ":" + spec.map(group => group.slice().sort().join("+")).join(",")
}

// Discovers the binary split tree over K >= 3 strips once per workspace window
// arrangement using reversible probes while animations are suppressed, then
// caches the topology so subsequent focus changes execute in a single shot.
function discoverAxisTree(strips, reps, mon, axis, muteState, forceProbe) {
  const k = strips.length
  const spec = strips.map(s => s.windows.map(w => w.address))
  if (k === 2) {
    const ctrlIdx = strips[1].windows.length < strips[0].windows.length ? 1 : 0
    return {
      lo: 0,
      hi: 1,
      seam: 1,
      controller: reps[ctrlIdx].address,
      left: { leaf: 0 },
      right: { leaf: 1 }
    }
  }
  const cache = readTreeCache()
  const key = treeCacheKey(spec, axis)
  if (!forceProbe && cache[key]) return cache[key]

  if (!muteState.checked) {
    muteState.checked = true
    muteState.wasAnimated = animationsEnabled()
    if (muteState.wasAnimated) {
      const wasMuted = animationsMuted
      muteAnimations()
      muteState.muted = animationsMuted && !wasMuted
    }
  }

  const controllerForSeam = {}
  const shiftedBySeam = {}
  const scaleForSeam = {}
  // Signed seam displacement per rep probe — a single rep can move several
  // seams (its own parent seam directly, nested ones as side-effects), so
  // recording only the biggest leaves outer seams controllerless and the
  // focused window trapped inside its region's fixed share.
  const repShift = {}
  for (let i = 0; i < k; i++) {
    const base = snapshot()
    const baseStrips = liveStripsFromSpec(spec, base, axis)
    const baseGeom = baseStrips ? stripsGeometry(baseStrips, mon, axis) : null
    if (!baseGeom) return null
    for (const sign of [1, -1]) {
      const op = {
        address: reps[i].address,
        dx: axis === "x" ? sign * 40 : 0,
        dy: axis === "y" ? sign * 40 : 0,
        relative: true
      }
      try {
        dispatch(Model.resizeCommand(op.address, op.dx, op.dy, true))
      } catch (_) {
        continue
      }
      const after = snapshot()
      undoResize(op, base[op.address], after[op.address])
      const afterStrips = liveStripsFromSpec(spec, after, axis)
      const afterGeom = afterStrips ? stripsGeometry(afterStrips, mon, axis) : null
      if (!afterGeom) continue
      let bestSeam = -1
      let bestShift = 0
      for (let m = 1; m < k; m++) {
        const shift = afterGeom.seams[m] - baseGeom.seams[m]
        if (Math.abs(shift) >= 2) {
          const prev = repShift[m] && repShift[m][i]
          if (!prev || Math.abs(shift) > Math.abs(prev.shift))
            (repShift[m] = repShift[m] || {})[i] = { shift, sign }
        }
        if (Math.abs(shift) > bestShift) {
          bestShift = Math.abs(shift)
          bestSeam = m
        }
      }
      // Both signs are probed: dwindle grows a window on one border and
      // shrinks it on the other, so +40 and -40 move different seams —
      // a seam only reachable via shrink (like a subtree's outer edge)
      // would otherwise stay controllerless.
      if (bestSeam > 0 && bestShift >= 2) {
        if (!shiftedBySeam[bestSeam]) shiftedBySeam[bestSeam] = {}
        for (let m = 1; m < k; m++) {
          if (m !== bestSeam && Math.abs(afterGeom.seams[m] - baseGeom.seams[m]) >= 1.2) {
            shiftedBySeam[bestSeam][m] = true
          }
        }
      }
    }
  }
  // Each movable seam gets the rep that displaced it most, with the signed
  // seam-pixels per resize-pixel that probe measured — a controller on the
  // seam's right moves it the opposite way, and dwindle's ratio mapping is
  // rarely 1:1. Emitting ops without this inverts deltas.
  for (const m in repShift) {
    let bestRep = -1
    let bestAbs = 0
    for (const i in repShift[m]) {
      const v = Math.abs(repShift[m][i].shift)
      if (v > bestAbs) { bestAbs = v; bestRep = Number(i) }
    }
    if (bestRep < 0) continue
    controllerForSeam[m] = reps[bestRep].address
    scaleForSeam[m] = repShift[m][bestRep].shift / (repShift[m][bestRep].sign * 40)
  }
  if (!Object.keys(controllerForSeam).length) return null
  const tree = buildTreeFromProbeData(0, k - 1, reps, controllerForSeam, shiftedBySeam, scaleForSeam)
  cache[key] = tree
  writeTreeCache(cache)
  return tree
}

function buildAxisEntry(strips, mon, axis, muteState, forceProbe) {
  const reps = strips.map(s => stripRep(s, axis))
  const spec = strips.map(s => s.windows.map(w => w.address))
  const tree = discoverAxisTree(strips, reps, mon, axis, muteState, forceProbe)
  if (!tree) return null
  const subEntries = {}
  const perpAxis = axis === "x" ? "y" : "x"
  for (let i = 0; i < strips.length; i++) {
    if (strips[i].windows.length <= 1) continue
    if (strips[i].windows.some(w => w.address === requestedAddress)) continue
    const bands = Model.clusterStrips(strips[i].windows, perpAxis)
    const list = []
    // Members stacked on the perpendicular axis need seam ops too: the
    // top-level entry on that axis only pools windows overlapping the
    // focused window, so a sibling region's interior stack would otherwise
    // get no ops and a hogging leaf could squeeze its neighbors off-screen.
    if (bands.length >= 2) {
      const perpEntry = buildAxisEntry(bands, mon, perpAxis, muteState, forceProbe)
      if (perpEntry) list.push(perpEntry)
    }
    for (const band of bands) {
      const subStrips = Model.clusterStrips(band.windows, axis)
      if (subStrips.length < 2) continue
      const subEntry = buildAxisEntry(subStrips, mon, axis, muteState, forceProbe)
      if (subEntry) list.push(subEntry)
    }
    if (list.length) subEntries[i] = list
  }
  return { axis, spec, reps, tree, subEntries }
}

function commandsForAxisEntry(entry, clients, mon, targets, fixedStart, fixedEnd, overrideSpan) {
  const { axis, spec, reps, tree, subEntries } = entry
  const strips = liveStripsFromSpec(spec, clients, axis)
  if (!strips) return null
  const geom = stripsGeometry(strips, mon, axis, fixedStart, fixedEnd)
  if (!geom || !(geom.totalSpan > 0)) return null
  const focusedIdx = overrideSpan !== undefined
    ? -1
    : strips.findIndex(s => s.windows.some(w => w.address === requestedAddress))
  // A top-level axis whose strips don't contain the focused window means the
  // spec was built from a mid-transition snapshot (e.g. right after
  // movetoroot remaps windows) — emitting would distribute the whole span
  // among siblings and expand a random one. Bail; the next pass re-probes.
  if (overrideSpan === undefined && focusedIdx < 0) return null
  const minClient = options.collapseSize
  const baseMins = strips.map(s => Model.minWindowsSpan(s.windows, axis, minClient))
  const stripMins = strips.map((s, idx) => {
    // A settled collapsed strip already sits at its real floor: dwindle
    // clamps anything below it, so the space it occupies cannot actually
    // be taken. Reserving only collapseSize lets a growing sibling steal
    // that phantom slack and pushes the strip's windows off the screen
    // edge (negative sizes) — reserve the span it truly occupies instead.
    // Mid-transition strips (still large) keep the small reservation so
    // their shrink feeds the expansion.
    const span = s.a2 - s.a1
    if (span > minClient + 24) return baseMins[idx]
    const settled = s.windows.every(w => {
      const t = targets[w.address]
      const v = t ? (axis === "x" ? t.w : t.h) : 0
      return v <= minClient + 8
    })
    return settled ? Math.max(baseMins[idx], span) : baseMins[idx]
  })
  const wantClient = strips.map((s, idx) => {
    if (overrideSpan !== undefined) return stripMins[idx]
    const rep = reps[idx]
    const t = targets[rep.address]
    const v = t ? (axis === "x" ? t.w : t.h) : 0
    return Math.max(baseMins[idx], v > 0 ? v : baseMins[idx])
  })
  const clampRatio = r => Math.max(0.1, Math.min(1.9, r))
  const sumRange = (arr, a, b) => {
    let s = 0
    for (let i = a; i <= b; i++) s += arr[i]
    return s
  }
  const commands = []
  function emitChild(child, childSpan) {
    if (!child) return
    if (child.leaf !== undefined) {
      const idx = child.leaf
      const subs = subEntries && subEntries[idx]
      if (subs) {
        for (const sub of subs) {
          // Same-axis subs live inside the leaf's seam span; perpendicular
          // subs span the strip's full extent on their own axis, so fixed
          // bounds and the allocated span only apply to the former.
          const sameAxis = sub.axis === axis
          const subCmds = commandsForAxisEntry(
            sub, clients, mon, targets,
            sameAxis ? geom.seams[idx] : undefined,
            sameAxis ? geom.seams[idx + 1] : undefined,
            sameAxis ? childSpan : undefined
          )
          if (subCmds && subCmds.length) commands.push(...subCmds)
        }
      }
      return
    }
    emitNode(child, childSpan)
  }
  function emitNode(node, newBoxSpan) {
    if (!node || node.leaf !== undefined || !(newBoxSpan > 0)) return
    const { lo, hi, seam } = node
    const oldParent = geom.seams[hi + 1] - geom.seams[lo]
    const oldFirst = geom.seams[seam] - geom.seams[lo]
    if (!(oldParent > 0)) return
    const oldRatio = clampRatio(2 * oldFirst / oldParent)
    const padLeft = sumRange(geom.pads, lo, seam - 1)
    const padRight = sumRange(geom.pads, seam, hi)
    const minLeftBox = sumRange(stripMins, lo, seam - 1) + padLeft
    const minRightBox = sumRange(stripMins, seam, hi) + padRight
    const wantLeftClient = sumRange(wantClient, lo, seam - 1)
    const wantRightClient = sumRange(wantClient, seam, hi)
    let targetFirst
    if (focusedIdx >= lo && focusedIdx < seam) {
      targetFirst = Math.max(minLeftBox, Math.min(newBoxSpan - minRightBox, newBoxSpan - (wantRightClient + padRight)))
    } else if (focusedIdx >= seam && focusedIdx <= hi) {
      targetFirst = Math.max(minLeftBox, Math.min(newBoxSpan - minRightBox, wantLeftClient + padLeft))
    } else {
      const availClient = Math.max(0, newBoxSpan - padLeft - padRight)
      const wantAll = wantLeftClient + wantRightClient
      targetFirst = padLeft + (wantAll > 0 ? availClient * (wantLeftClient / wantAll) : availClient / 2)
    }
    let actualFirst
    if (node.controller) {
      // Ops in this batch execute in order: ancestor ops land first, so by
      // the time this op runs the seam sits at its live position rescaled
      // into the predicted box — not at oldFirst. All movement and floor
      // math must use the scaled position.
      const boxScale = newBoxSpan / oldParent
      const scaledFirst = oldFirst * boxScale
      const seamMove = targetFirst - scaledFirst
      // The probe measured how many seam-pixels one resize-pixel buys for
      // this controller (negative when the window sits right of the seam).
      // Fall back to the ratio heuristic for unprobed (cached/k=2) nodes.
      // Only the side LOSING span can be pushed under its floor. Bound the
      // seam movement when the controller lives on that side — an ancestor
      // op earlier in this batch may already have squeezed its share — and
      // never let either side's predicted post-op span drop below its
      // model-computed floor.
      const ctlIdx = strips.findIndex(s =>
        s.windows.some(w => w.address === node.controller))
      const ctlOnLeft = ctlIdx >= 0 && ctlIdx < node.seam
      const ctl = clients[node.controller]
      const cur = (ctl ? (axis === "x" ? ctl.w : ctl.h) : 0) * boxScale
      let move = seamMove
      if (move < 0) {
        // Bound against the LIVE first share too: ancestor ops earlier in
        // this batch may have under-delivered, leaving the real box smaller
        // than the scaled prediction — the excess would crush the side.
        const firstShare = Math.min(scaledFirst, oldFirst)
        let minMove = minLeftBox - firstShare
        if (ctlOnLeft) minMove = Math.max(minMove, FLOOR_GUARD - Math.min(cur, firstShare))
        if (move < minMove) move = Math.min(0, minMove)
      } else if (move > 0) {
        const rightShare = Math.min(newBoxSpan - scaledFirst, oldParent - oldFirst)
        let maxMove = rightShare - minRightBox
        if (!ctlOnLeft) maxMove = Math.min(maxMove, Math.min(cur, rightShare) - FLOOR_GUARD)
        if (move > maxMove) move = Math.max(0, maxMove)
      }
      // Convert the wanted seam move into a resize delta on the controller.
      // The probe measured seam-pixels per resize-pixel — but only ever
      // DE-amplify (|scale| > 1 asks for a smaller delta): a sub-1 scale is
      // usually a stale reading taken at a ratio clamp, and amplifying by
      // 1/scale emits an op far past the bounded move, crushing the
      // shrinking side. An unamplified delta can only under-deliver, which
      // the pass loop corrects. Unprobed nodes use window-centric sign:
      // +delta grows the controller's box, moving the seam by +delta when
      // the controller is left of the seam, -delta when right.
      let delta
      if (node.scale) {
        delta = Math.round(move * Math.sign(node.scale) / Math.max(1, Math.abs(node.scale)))
        actualFirst = scaledFirst + delta * node.scale
      } else {
        // Unprobed controller: its response scale and sign are unknown, so
        // a full-size request can land on a different seam entirely and
        // crush the layout. Send a bounded probe-sized step in the move's
        // direction; the next pass re-measures with a real scale.
        entry.usedUnprobed = true
        delta = Math.sign(move) * Math.min(Math.abs(move), 80) * (ctlOnLeft ? 1 : -1)
        actualFirst = scaledFirst + move
      }
      // Hard cap: a shrink request can never take more than the controller
      // itself has — dwindle cascades the excess into sibling splits and
      // crushes them to negative sizes. Grow requests are already bounded
      // by the shrinking side's floor.
      const ctlShrinks = ctlOnLeft ? delta < 0 : delta > 0
      if (ctlShrinks) {
        const cap = Math.max(0, cur - FLOOR_GUARD)
        delta = Math.sign(delta) * Math.min(Math.abs(delta), Math.round(cap))
      }
      trace("OP " + axis + " seam" + node.seam + " ctl=" + (node.controller||"?").slice(-6) +
            " scale=" + (node.scale||0).toFixed(2) + " move=" + Math.round(seamMove) +
            " delta=" + delta + " tgt=" + Math.round(targetFirst) +
            " minL=" + Math.round(minLeftBox) + " minR=" + Math.round(minRightBox))
      if (Math.abs(delta) >= 1) {
        commands.push("hl.dispatch(" + Model.resizeCommand(
          node.controller,
          axis === "x" ? delta : 0,
          axis === "y" ? delta : 0,
          true
        ) + ")")
      }
    } else {
      actualFirst = newBoxSpan / 2 * oldRatio
    }
    emitChild(node.left, actualFirst)
    emitChild(node.right, newBoxSpan - actualFirst)
  }
  emitChild(tree, overrideSpan !== undefined ? overrideSpan : geom.totalSpan)
  return commands
}

// Walks the split tree to the focused leaf; a node without a controller on
// that path is a seam no leaf resize can reach (its children are both
// subtrees), so the focused window's share is structurally capped and only
// a movetoroot restructure can free it.
function seamPathBlocked(node, leafIdx) {
  while (node && node.leaf === undefined) {
    if (!node.controller) return true
    node = leafIdx < node.seam ? node.left : node.right
  }
  return false
}

// A comb — every internal node with at least one leaf child — is the only
// dwindle topology where every seam is leaf-reachable. A node with two
// subtree children buries a seam no resize can move.
function treeIsComb(node) {
  while (node && node.leaf === undefined) {
    const l = node.left.leaf !== undefined, r = node.right.leaf !== undefined
    if (!l && !r) return false
    node = l ? node.right : node.left
  }
  return true
}

const MOVEROOT_COOLDOWN_PATH = "/tmp/focus-now-movetoroot.json"

function runExactPass(initialClients, forceProbe) {
  const target = initialClients[requestedAddress]
  if (!target || active() !== requestedAddress) return { handled: true }
  const allMonitors = monitors()
  const mon = Model.monitorForWindow(target, allMonitors)
  const windows = Model.workspaceWindows(initialClients, target, includeFloating)
  // The focused window must be in the pool — if it isn't, the snapshot caught
  // a mid-remap/mid-flight frame and any ops would act on phantom geometry.
  if (!windows.some(w => w.address === requestedAddress)) return { handled: true }
  const muteState = { checked: false, wasAnimated: false, muted: false }
  const axes = []
  let lanesBlocked = false
  for (const axis of ["x", "y"]) {
    const strips = Model.clusterStrips(Model.axisPool(target, windows, axis), axis)
    for (const strip of strips) {
      if (strip.windows.length > 1 &&
          Model.clusterStrips(strip.windows, axis).length > 1) lanesBlocked = true
    }
    if (strips.length < 2) continue
    const entry = buildAxisEntry(strips, mon, axis, muteState, forceProbe)
    if (!entry) {
      restoreAnimations()
      return { handled: false }
    }
    axes.push(entry)
  }
  const baseClients = muteState.checked ? snapshot() : initialClients
  const baseTarget = baseClients[requestedAddress]
  if (!baseTarget) {
    restoreAnimations()
    return { handled: true }
  }
  const targets = Model.layoutTargets(baseTarget, baseClients, allMonitors, options)
  for (const entry of axes) {
    const strips = liveStripsFromSpec(entry.spec, baseClients, entry.axis)
    if (strips) trace("SPEC " + entry.axis + " " + entry.spec.map((g, i) =>
      "[" + i + "]" + g.map(a => a.slice(-6)).join("+") + ":" +
      Math.round(strips[i].a2 - strips[i].a1)).join(" ") +
      " f=" + entry.spec.findIndex(g => g.indexOf(requestedAddress) >= 0) +
      " wants=" + entry.spec.map(g => {
        const t = targets[g[0]] || {}
        return Math.round(entry.axis === "x" ? (t.w || 0) : (t.h || 0))
      }).join(","))
  }
  const focusWant = targets[requestedAddress]
  const focusedGap = focusWant
    ? Math.max(focusWant.w > 0 ? focusWant.w - baseTarget.w : 0,
               focusWant.h > 0 ? focusWant.h - baseTarget.h : 0)
    : 0
  const blocked = focusedGap > 40 && axes.some(entry => {
    const idx = entry.spec.findIndex(group => group.indexOf(requestedAddress) >= 0)
    return idx >= 0 && seamPathBlocked(entry.tree, idx)
  })
  // A non-comb tree, or a strip whose members form side-by-side lanes on
  // this axis, carries seams no leaf resize can reach — ops computed from
  // the inferred topology land on wrong sides and crush windows. When the
  // layout isn't already at its targets, don't emit: signal the pass loop
  // to flatten with movetoroot and re-probe the comb it produces.
  const nonComb = axes.some(entry => !treeIsComb(entry.tree)) || lanesBlocked
  if (nonComb && !allTargetsReached(baseClients, targets)) {
    restoreAnimations()
    return { handled: false, nonComb: true, blocked }
  }
  const batch = []
  if (muteState.muted) batch.push("hl.config({ animations = { enabled = true } })")
  for (const entry of axes) {
    const cmds = commandsForAxisEntry(entry, baseClients, mon, targets)
    if (!cmds) {
      restoreAnimations()
      return { handled: false }
    }
    batch.push(...cmds)
  }
  // Absolute sibling collapses ride the tail of the batch, but only when the
  // focused window needs the room — collapsing into an over-target focused
  // window's shrink batch perturbs the same seams the ops just moved. The
  // seam ops were computed against pre-collapse geometry so they run first;
  // each leaf-absolute resize then pins a plump sibling exactly on its model
  // target (excess axis only, so shared-column members don't race), and the
  // focused window claims up to what the collapses freed — absolute resizes
  // climb ancestors, and the cap keeps the request inside space this batch
  // actually released so path-siblings aren't crushed below their pins.
  if (focusedGap > 160) {
    let freedX = 0, freedY = 0
    for (const a in targets) {
      if (a === requestedAddress) continue
      const w = baseClients[a], tw = targets[a]
      if (!w || !tw || w.floating ||
          String(w.workspaceId) !== String(baseTarget.workspaceId)) continue
      const sx = w.w - (tw.w || 0), sy = w.h - (tw.h || 0)
      if (Math.max(sx, sy) > 120) {
        batch.push('hl.dispatch(' + Model.resizeCommand(a,
          sx > 120 && tw.w > 0 ? tw.w : w.w,
          sy > 120 && tw.h > 0 ? tw.h : w.h, false) + ')')
        freedX += Math.max(0, sx); freedY += Math.max(0, sy)
      }
    }
    const tw = targets[requestedAddress]
    if (tw && baseTarget) {
      const gx = tw.w > 0 ? Math.min(tw.w - baseTarget.w, freedX) : 0
      const gy = tw.h > 0 ? Math.min(tw.h - baseTarget.h, freedY) : 0
      if (Math.max(gx, gy) > 160)
        batch.push('hl.dispatch(' + Model.resizeCommand(requestedAddress,
          gx > 160 ? baseTarget.w + gx : baseTarget.w,
          gy > 160 ? baseTarget.h + gy : baseTarget.h, false) + ')')
    }
  }
  // An empty batch is only a finished layout when every window actually sits
  // at its target — otherwise the tree produced no usable ops (degenerate
  // splits the seam math cannot reach) and the generic pass loop must try.
  if (!batch.length) {
    const reached = allTargetsReached(baseClients, targets)
    return { handled: reached, empty: !reached, blocked, nonComb }
  }
  // The plan was computed against baseClients; a tree mutation racing the
  // apply (a user togglesplit/swap fires no focus event) would land these
  // ops on a different tree and crush windows. Re-snapshot before emitting
  // and replan instead — the retry sees the mutation's settled state.
  {
    const fresh = snapshot()
    const freshTarget = fresh[requestedAddress]
    const wsId = String(baseTarget.workspaceId)
    let stale = !freshTarget
    if (!stale) {
      for (const a in baseClients) {
        const w = baseClients[a], f = fresh[a]
        if (!w || w.floating || String(w.workspaceId) !== wsId) continue
        if (!f || Math.abs(f.w - w.w) > 8 || Math.abs(f.h - w.h) > 8) { stale = true; break }
      }
      if (!stale) for (const a in fresh) {
        const f = fresh[a]
        if (f && !f.floating && String(f.workspaceId) === wsId && !baseClients[a]) { stale = true; break }
      }
    }
    if (stale) {
      trace("STALE-REPLAN")
      restoreAnimations()
      return { handled: false, retryFresh: true }
    }
  }
  trace("BATCH " + batch.join(" | "))
  lua(batch.join("; "))
  // The unmute travels in the batch so probes stay instant; clear the guard
  // only once it has actually run (a throw above leaves the exit handler to
  // restore instead).
  animationsMuted = false

  const after = snapshot()
  const afterTarget = after[requestedAddress]
  if (!afterTarget) return { handled: true }
  if (!forceProbe && !muteState.checked) {
    const hasSliver = Object.values(after).some(w =>
      w && !w.floating && String(w.workspaceId) === String(afterTarget.workspaceId) &&
      (w.w < DAMAGE_SIZE || w.h < DAMAGE_SIZE))
    const want = targets[requestedAddress]
    const stalled = want && !Model.targetReached(afterTarget, want, 64) &&
      !movedTowardTarget(baseTarget, afterTarget, want)
    if (hasSliver || stalled) {
      if (hasSliver) healDegenerate(afterTarget, after)
      return { handled: false, retryFresh: true, nonComb }
    }
  }
  const polish = []
  for (const entry of axes) {
    const beforeStrips = liveStripsFromSpec(entry.spec, baseClients, entry.axis)
    const afterStrips = liveStripsFromSpec(entry.spec, after, entry.axis)
    const beforeGeom = beforeStrips ? stripsGeometry(beforeStrips, mon, entry.axis) : null
    const afterGeom = afterStrips ? stripsGeometry(afterStrips, mon, entry.axis) : null
    if (!beforeGeom || !afterGeom) continue
    if (Math.abs(afterGeom.totalSpan - beforeGeom.totalSpan) > 24) continue
    const afterTargets = Model.layoutTargets(afterTarget, after, allMonitors, options)
    const cmds2 = commandsForAxisEntry(entry, after, mon, afterTargets)
    if (cmds2 && cmds2.length) polish.push(...cmds2)
  }
  if (polish.length) lua(polish.join("; "))
  return { handled: true, blocked, nonComb, unprobed: axes.some(e => e.usedUnprobed) }
}

// Sum of per-window distance to targets — the convergence metric the pass
// loop uses to detect both stalls and oscillation.
function targetDistance(clients, targets) {
  let dist = 0
  for (const address in targets) {
    const win = clients[address], t = targets[address]
    if (!win || !t) continue
    dist += Math.abs(win.w - (t.w > 0 ? t.w : win.w)) +
            Math.abs(win.h - (t.h > 0 ? t.h : win.h))
  }
  return dist
}

function applyExactDwindle(initialClients) {
  // Each pass moves the seams only partway toward the targets (dwindle clamps
  // ratio-driven requests against node floors), so a single batch leaves the
  // focused window short of its share. Loop passes until the layout settles:
  // a repeated fingerprint, or a pass that brings no net progress toward the
  // targets, means further batches only churn.
  const fingerprints = new Set()
  let clients = initialClients
  let forceProbe = false
  let lastDist = Infinity
  let failures = 0
  let delivered = false
  let reprobed = false
  for (let pass = 0; pass < 6; pass++) {
    const beforeSizes = {}
    for (const a in clients) { const w = clients[a]; if (w) beforeSizes[a] = w.w + "x" + w.h }
    const res = runExactPass(clients, forceProbe)
    if (!res.handled) {
      // A pass that fails after earlier passes already emitted ops leaves
      // the layout mid-flight — still count it handled so the generic pass
      // loop doesn't churn measure/undo cycles on converged geometry. Retry
      // with a fresh probe first: the failure is usually transient geometry
      // mid-transition. An empty batch means the seams are all at their
      // targets — the residual is pad noise no op can reach; don't re-probe.
      // A non-comb tree means ops would land on a topology the inferred
      // seams don't model — flatten first instead of emitting.
      if (res.empty && !res.nonComb) return pass > 0
      if (res.nonComb || res.empty || ++failures > 2) {
        if (!res.nonComb || cooledRecently(MOVEROOT_COOLDOWN_PATH, requestedAddress)) return pass > 0
        markCooled(MOVEROOT_COOLDOWN_PATH, [requestedAddress])
        trace("MOVEROOT " + requestedAddress.slice(-6))
        lua('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" })); hl.dispatch(hl.dsp.layout("movetoroot"))')
        clients = snapshot()
        forceProbe = true
        continue
      }
      clients = snapshot()
      forceProbe = true
      continue
    }
    forceProbe = false
    clients = snapshot()
    for (const a in beforeSizes) {
      const w = clients[a]
      if (w && w.w + "x" + w.h !== beforeSizes[a]) { delivered = true; break }
    }
    const target = clients[requestedAddress]
    if (!target) return true
    // Rescue crush damage between passes so stale-tree ops never build on
    // negative boxes.
    if (rescueNegatives(target, clients)) clients = snapshot()
    const targets = Model.layoutTargets(target, clients, monitors(), options)
    const dist = targetDistance(clients, targets)
    if (allTargetsReached(clients, targets)) break
    const fingerprint = workspaceFingerprint(clients)
    const repeated = fingerprints.has(fingerprint)
    fingerprints.add(fingerprint)
    if (repeated || dist >= lastDist - 8) {
      // A stall (or zero-delivery batch repeating the same fingerprint)
      // means the remaining distance sits behind seams no leaf resize can
      // reach — clamped ratios floor leaves at a share of their parent's
      // box, so only restructuring frees them. Flatten into a comb once,
      // then exact ops finish the job.
      // Only escalate once progress has demonstrably stalled: a "blocked"
      // seam (no probed controller) still gets bounded probe-step ops that
      // often DO deliver — movetoroot while those are landing just churns
      // the layout into a fresh wedge.
      // The residual must also be *takeable*: when every sibling already
      // sits at its floor, the focused window's deficit is ratio-clamp
      // residue no restructuring can recover.
      let surplus = 0
      for (const a in targets) {
        if (a === requestedAddress) continue
        const w = clients[a], t = targets[a]
        if (w && t && !w.floating) {
          surplus = Math.max(surplus, w.w - (t.w || 0), w.h - (t.h || 0))
        }
      }
      const stuck = dist > 48 && delivered && surplus > 120
      // A stall with unprobed ops in flight: probe-steps may have moved the
      // geometry enough that a fresh probe now measures real scales —
      // re-probe once before restructuring.
      if (res.unprobed && !reprobed) {
        reprobed = true
        forceProbe = true
        clients = snapshot()
        continue
      }
      // Restructuring only pays off when it can recover real pixels — a
      // sibling surplus to take, or the focused window itself crushed.
      // Floored siblings leave residue no restructure can reach.
      const takeable = surplus > 120 || Math.min(target.w, target.h) < 120
      if ((res.nonComb || stuck || res.blocked) && takeable &&
          !cooledRecently(MOVEROOT_COOLDOWN_PATH, requestedAddress)) {
        markCooled(MOVEROOT_COOLDOWN_PATH, [requestedAddress])
        trace("MOVEROOT " + requestedAddress.slice(-6))
        lua('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" })); hl.dispatch(hl.dsp.layout("movetoroot"))')
        clients = snapshot()
        forceProbe = true
        lastDist = Infinity
        fingerprints.clear()
        continue
      }
      break
    }
    lastDist = dist
  }
  return true
}

// On a lua-registered flat layout there is no split tree: the layout places
// columns from client widths sent through layoutmsg, so every collapsed
// column reaches the exact collapse floor in a single dispatch, with no
// reordering possible. Columns are vertical stacks: windows sharing an
// x-range form one column and get per-window client heights.
// Cell padding must match columns.lua exactly: the border on every side
// plus the full gaps_in on internal sides (area edges are already inset by
// gaps_out, so only the border is eaten there). Read live so custom
// gaps_in/border_size produce correct client sizes on any machine; the
// omarchy defaults (gap 5, border 2) are only a fallback.
function flatSeamConfig() {
  const read = key => Model.parseJson(call(["getoption", key, "-j"]), null)
  let gapsIn = { top: 5, right: 5, bottom: 5, left: 5 }
  const g = read("general:gaps_in")
  if (g && typeof g.css === "string") {
    // CSS order: top right bottom left.
    const parts = g.css.trim().split(/\s+/).map(Number)
    if (parts.length >= 4 && parts.slice(0, 4).every(n => Number.isFinite(n))) {
      gapsIn = { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] }
    }
  }
  const b = read("general:border_size")
  const border = b && Number.isFinite(Number(b.int)) ? Number(b.int) : 2
  const axisPads = horizontal => horizontal
    ? { before: border + gapsIn.left, after: border + gapsIn.right, edge: border }
    : { before: border + gapsIn.top, after: border + gapsIn.bottom, edge: border }
  return axisPads
}

function applyLuaColumns(initialClients, layout) {
  // layout:single_window_aspect_ratio pads a lone tiled window into a centered
  // square when the layout supplies no visual box — which is every window
  // under this provider. It silently fights the flex fill, so neutralize it
  // whenever a columns apply runs (it is a global compositor option).
  lua('hl.config({ layout = { single_window_aspect_ratio = { 0, 0 } } })')
  if (releaseLayout) {
    // Freeze: the layout holds the current geometry while the flag drops
    // incoming geom verbs until the pointer re-enters a window.
    lua("focus_now_set_hover_release(true)")
    return true
  }
  const target = initialClients[requestedAddress]
  if (!target || active() !== requestedAddress) {
    trace("FLAT-BAIL " + requestedAddress.slice(-6) + " target=" + !!target + " active=" + String(active()).slice(-6))
    return false
  }
  const all = Model.workspaceWindows(initialClients, target, includeFloating)
    .filter(w => w && !w.floating)
  if (all.length < 2 || !all.some(w => w.address === requestedAddress)) {
    trace("FLAT-BAIL " + requestedAddress.slice(-6) + " count=" + all.length)
    return false
  }
  const mon = Model.monitorForWindow(target, monitors())
  // The layout's ctx.area is the monitor work area inset by gaps_out.
  // CSS order: top right bottom left.
  let gaps = [0, 0, 0, 0]
  const gapOpt = Model.parseJson(call(["getoption", "general:gaps_out", "-j"]), null)
  if (gapOpt && typeof gapOpt.css === "string") {
    const parts = gapOpt.css.trim().split(/\s+/).map(Number)
    if (parts.length >= 4 && parts.slice(0, 4).every(n => Number.isFinite(n))) gaps = parts.slice(0, 4)
  }
  const wa = mon && mon.wa
  if (!wa) return false
  const area = {
    x: wa.x + gaps[3], y: wa.y + gaps[0],
    w: wa.w - gaps[3] - gaps[1], h: wa.h - gaps[0] - gaps[2]
  }
  const windows = all.filter(w => w.monitor === target.monitor)

  // The flat structure: slots tile the outer axis, each slot's members tile
  // its inner extent. Slots are geometric strips (windows sharing the outer
  // range); members order by their inner coordinate — identical to the
  // layout's own columns/rows model, so stacks and mixtures keep their
  // orientation instead of collapsing into a single plane.
  const rows = layout === "lua:rows"
  const outer = rows ? "y" : "x"
  const inner = rows ? "x" : "y"
  const lo = w => outer === "x" ? w.x : w.y
  const hi = w => outer === "x" ? w.x + w.w : w.y + w.h
  const ilo = w => inner === "x" ? w.x : w.y
  const ihi = w => inner === "x" ? w.x + w.w : w.y + w.h
  // Prefer the layout's own slot structure (authoritative stack membership);
  // fall back to geometric strips when no structure exists yet.
  const liveSet = new Set(windows.map(w => w.address))
  const wsName = workspaceRecord(target) && String(workspaceRecord(target).name || "")
  const structCols = wsName ? slotStructure(wsName) : []
  const slots = []
  const slotted = new Set()
  for (const col of structCols) {
    const members = col.filter(a => liveSet.has(a))
    if (members.length) {
      slots.push({ windows: members.map(a => windows.find(w => w.address === a)) })
      members.forEach(a => slotted.add(a))
    }
  }
  const leftovers = windows.filter(w => !slotted.has(w.address))
    .sort((a, b) => lo(a) - lo(b) || a.address.localeCompare(b.address))
  for (const w of leftovers) slots.push({ windows: [w] })
  if (!slots.length) {
    for (const s of Model.clusterStrips(windows, outer)) slots.push(s)
  }
  slots.sort((a, b) => {
    const a1 = Math.min(...a.windows.map(lo))
    const b1 = Math.min(...b.windows.map(lo))
    return a1 - b1
  })
  const focusedIndex = slots.findIndex(s =>
    s.windows.some(w => w.address === requestedAddress))
  if (focusedIndex < 0) {
    trace("FLAT-BAIL " + requestedAddress.slice(-6) + " no-slot")
    return false
  }

  const collapse = Math.max(1, options.collapseSize)
  // A grouped window's strip lives inside its cell. With the plugin's tab
  // overlay enabled the config decides the strip's edge and thickness;
  // otherwise the native groupbar only ever reserves on top via deco
  // extents. The strip's axis decides whether it reserves inside the
  // member's stack share (memberBar) or the slot's band (slotBar); the
  // emitted client rect shrinks on the strip's side — top needs no inset
  // since the native extents vacate it inside the box.
  const groupsCfg = (() => {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))
      const g = cfg && typeof cfg.groups === "object" && cfg.groups || {}
      const side = ["top", "bottom", "left", "right"].includes(g.position) ? g.position : "top"
      return {
        side: side,
        height: Math.max(16, Math.min(48, Math.round(Number(g.height) || 26))),
        vertical: g.orientation === "vertical",
        overlay: g.enabled !== false
      }
    } catch (_) {
      return { side: "top", height: 26, vertical: false, overlay: true }
    }
  })()
  const gbSide = groupsCfg.side
  const barAxis = (gbSide === "left" || gbSide === "right") ? "x" : "y"
  const gb = k => Model.parseJson(call(["getoption", "group:groupbar:" + k, "-j"]), {}) || {}
  let gbExtents = null
  const groupBar = w => {
    if (!w.grouped) return 0
    if (groupsCfg.overlay)
      return groupsCfg.vertical ? (w.groupSize || 1) * groupsCfg.height : groupsCfg.height
    if (gbExtents === null) {
      // Deco extents per Hyprland's groupbar: one strip of
      // gaps_out+indicator_height+indicator_gap+height per member when
      // stacked, one strip total when tabbed, plus a kept upper gap.
      const unit = gb("enabled").bool === false ? 0
        : (gb("gaps_out").int || 0) + (gb("indicator_height").int || 3)
          + (gb("indicator_gap").int || 5) + (gb("height").int || 22)
      gbExtents = {
        unit: unit,
        upper: gb("keep_upper_gap").bool === false ? 0 : (gb("gaps_out").int || 0),
        stacked: gb("stacked").bool === true
      }
    }
    return gbExtents.stacked ? (w.groupSize || 1) * gbExtents.unit + gbExtents.upper
      : gbExtents.unit + gbExtents.upper
  }
  const slotBar = s => outer === barAxis
    ? s.windows.reduce((m, w) => Math.max(m, groupBar(w)), 0) : 0
  const memberBar = w => inner === barAxis ? groupBar(w) : 0
  const rects = {}
  const n = slots.length
  const oStart = outer === "x" ? area.x : area.y
  const oSpan = outer === "x" ? area.w : area.h
  const iStart = inner === "x" ? area.x : area.y
  const iSpan = inner === "x" ? area.w : area.h
  const axisPads = flatSeamConfig()
  const outerPads = axisPads(outer === "x")
  const innerPads = axisPads(inner === "x")
  const oPads = 2 * outerPads.edge + (outerPads.before + outerPads.after) * (n - 1)
  const sibMin = s => Math.max(1, Model.minWindowsSpan(s.windows, outer, collapse) + slotBar(s))
  const otherSum = slots.reduce((sum, s, i) =>
    i === focusedIndex ? sum : sum + sibMin(s), 0)
  // Sibling minimums can overflow the outer span (stale geometry, merged
  // slots) and starve the focused slot to 1px — scale them down to fit.
  const focusedFloor = Math.min(Math.max(240, collapse), oSpan - oPads)
  const roomForOthers = Math.max(0, oSpan - oPads - focusedFloor)
  const oScale = otherSum > roomForOthers && otherSum > 0 ? roomForOthers / otherSum : 1
  // The multiplier caps the focused slot's share of the span (columns use
  // widthMultiplier on x, rows heightMultiplier on y); siblings split
  // whatever it leaves, proportional to their minimums — the planner's
  // distributeRemaining contract.
  const oMult = outer === "x" ? options.widthMultiplier : options.heightMultiplier
  const oSpanNet = Math.max(1, oSpan - oPads)
  const focusedShare = otherSum <= 0 ? oSpanNet
    : Math.max(1, Math.min(oSpanNet - otherSum * oScale,
      Math.max(focusedFloor, Math.round(oSpanNet * oMult))))
  const sibGrow = otherSum * oScale > 0
    ? Math.max(1, (oSpanNet - focusedShare) / (otherSum * oScale)) : 1
  let cursor = oStart
  for (let i = 0; i < n; i++) {
    const slot = slots[i]
    const share = i === focusedIndex
      ? focusedShare
      : Math.max(1, Math.round(sibMin(slot) * oScale * sibGrow))
    const before = i === 0 ? outerPads.edge : outerPads.before
    const after = i === n - 1 ? outerPads.edge : outerPads.after
    const pos = cursor + before
    cursor += before + share + after

    const members = slot.windows.slice().sort((a, b) => ilo(a) - ilo(b) || a.address.localeCompare(b.address))
    const m = members.length
    const iPads = 2 * innerPads.edge + (innerPads.before + innerPads.after) * (m - 1)
    const iAvail = Math.max(1, iSpan - iPads)
    const slotFocused = i === focusedIndex
    const others = members.filter(w => w.address !== requestedAddress).length
    let icursor = iStart
    const iFocusedFloor = Math.min(Math.max(240, collapse), iAvail)
    const iRoom = Math.max(0, iAvail - iFocusedFloor)
    const iScale = collapse * others > iRoom && others > 0 ? iRoom / (collapse * others) : 1
    const iSib = Math.max(1, Math.round(collapse * iScale))
    // Same multiplier contract on the member axis: the focused member caps
    // at its share and the collapsed members split the slack.
    const iBars = slotFocused
      ? members.reduce((sum, mm) => sum + (mm.address !== requestedAddress ? memberBar(mm) : 0), 0) : 0
    const iMult = inner === "x" ? options.widthMultiplier : options.heightMultiplier
    const iFocusedShare = others <= 0 ? Math.max(1, iAvail - iBars)
      : Math.max(1, Math.min(iAvail - iSib * others - iBars,
        Math.max(iFocusedFloor, Math.round(iAvail * iMult))))
    const iGrow = iSib * others > 0
      ? Math.max(1, (iAvail - iFocusedShare - iBars) / (iSib * others)) : 1
    for (let j = 0; j < m; j++) {
      const w = members[j]
      const isFocused = slotFocused && w.address === requestedAddress
      let size
      if (slotFocused) {
        size = isFocused ? iFocusedShare : Math.round(iSib * iGrow) + memberBar(w)
      } else {
        const curSum = members.reduce((sum, mm) => sum + Math.max(1, ihi(mm) - ilo(mm)), 0)
        size = Math.max(1, Math.round(iAvail * Math.max(1, ihi(w) - ilo(w)) / curSum)) + memberBar(w)
      }
      const ibefore = j === 0 ? innerPads.edge : innerPads.before
      const iafter = j === m - 1 ? innerPads.edge : innerPads.after
      const r = {}
      if (outer === "x") { r.x = pos; r.w = share } else { r.y = pos; r.h = share }
      if (inner === "x") { r.x = icursor + ibefore; r.w = size } else { r.y = icursor + ibefore; r.h = size }
      // Off-top strips vacate inside the member's band — top needs no
      // inset since the native extents already reserve inside the box.
      if (w.grouped && gbSide !== "top") {
        const inset = groupBar(w)
        if (gbSide === "bottom") r.h = Math.max(1, r.h - inset)
        else if (gbSide === "left") { r.x += inset; r.w = Math.max(1, r.w - inset) }
        else if (gbSide === "right") r.w = Math.max(1, r.w - inset)
      }
      rects[w.address] = r
      icursor += ibefore + size + iafter
    }
  }

  // Windows on other monitors keep their current rect so the geom map covers
  // the whole workspace and the flat scaffold never double-books them.
  const parts = all.map(w => {
    const r = rects[w.address] || {}
    const x = Math.round(r.x !== undefined ? r.x : w.x)
    const y = Math.round(r.y !== undefined ? r.y : w.y)
    const wv = Math.round(r.w !== undefined ? r.w : Math.max(w.w, collapse))
    const hv = Math.round(r.h !== undefined ? r.h : Math.max(w.h, collapse))
    return w.address + ":" + x + "," + y + "," + Math.max(collapse, wv) + "," + Math.max(collapse, hv)
  })
  trace("GEOM " + parts.join(" "))
  lua("hl.dispatch(hl.dsp.layout(\"geom " + parts.join(" ") + "\"))")
  return true
}

function isFlatLuaLayout(name) {
  return name === "lua:columns" || name === "lua:rows"
}

// lua:tree is the dwindle emulator: the same geometric planner that drives
// dwindle produces per-window target SIZES (layoutTargets carries no
// positions — the tree places them), sent through the "sizes" layoutmsg.
// The layout solves node ratios from the demands — exact shares, no seam
// ops, no clamps, no wedges.
function isLuaManagedLayout(name) {
  return isFlatLuaLayout(name) || name === "lua:tree"
}

function applyLuaTree(postClear) {
  const baseTarget = postClear[requestedAddress]
  if (!baseTarget) {
    trace("TREE-BAIL " + requestedAddress.slice(-6) + " no-target")
    return false
  }
  const targets = Model.layoutTargets(baseTarget, postClear, monitors(), options) || {}
  const wsId = String(baseTarget.workspaceId)
  const parts = []
  for (const a in postClear) {
    const w = postClear[a]
    if (!w || w.floating || String(w.workspaceId) !== wsId) continue
    const r = targets[a]
    // Never emit below collapseSize: falling back to the current size
    // would lock a window already collapsed past the floor into a
    // self-perpetuating sliver (0-height in, 1px demand out).
    const tw = r && r.w > 0 ? r.w : Math.max(options.collapseSize, w.w)
    const th = r && r.h > 0 ? r.h : Math.max(options.collapseSize, w.h)
    parts.push(a + ":" + Math.round(Math.max(options.collapseSize, tw)) + ","
      + Math.round(Math.max(options.collapseSize, th)))
  }
  if (!parts.length) {
    trace("TREE-BAIL " + requestedAddress.slice(-6) + " no-members")
    return false
  }
  trace("SIZES " + parts.join(" "))
  lua('hl.dispatch(hl.dsp.layout("sizes ' + parts.join(" ") + '"))')
  return true
}

function allTargetsReached(clients, targets) {
  if (!Model.targetReached(clients[requestedAddress], targets[requestedAddress])) return false
  for (const address in targets) {
    if (address === requestedAddress) continue
    if (!Model.targetReached(clients[address], targets[address], 4)) return false
  }
  return true
}

function movedAwayFromTarget(before, after, want) {
  if (!before || !after || !want) return false
  const distance = function(win) {
    return Math.abs(win.w - (want.w > 0 ? want.w : win.w)) +
      Math.abs(win.h - (want.h > 0 ? want.h : win.h))
  }
  return distance(after) > distance(before) + 2
}

const flippedSigns = {}
function signKey(operation) {
  return operation.address + ":" + (operation.dx ? "x" : "y")
}

function orientOp(operation) {
  if (!flippedSigns[signKey(operation)]) return operation
  return {
    address: operation.address,
    dx: -operation.dx,
    dy: -operation.dy,
    relative: operation.relative
  }
}

function trySingleOp(operation, clients, target, targets) {
  try {
    dispatch(Model.resizeCommand(operation.address, operation.dx, operation.dy, operation.relative))
  } catch (_) {
    return { ok: false }
  }
  const after = snapshot()
  const beforeWin = clients[operation.address]
  const movedWindow = after[operation.address]
  const want = targets[operation.address]
  const damaged = collateralDamage(clients, after, target)
  if (movedAwayFromTarget(beforeWin, movedWindow, want)) {
    undoResize(operation, beforeWin, movedWindow)
    if (damaged) healDegenerate(target, after)
    return { ok: false, wrongWay: true }
  }
  if (damaged) {
    undoResize(operation, beforeWin, movedWindow)
    healDegenerate(target, after)
    return { ok: false, damaged: damaged }
  }
  if (Model.sameSize(beforeWin, movedWindow, 4)) return { ok: false, noop: true }
  if (movedTowardTarget(beforeWin, movedWindow, want)) return { ok: true }
  undoResize(operation, beforeWin, movedWindow)
  return { ok: false, noop: true }
}

function tryOpWithHalving(operation, clients, target, targets) {
  let step = operation
  let lastDamaged = null
  for (let round = 0; round < 4; round++) {
    const base = round === 0 ? clients : snapshot()
    const baseTarget = base[requestedAddress] || target
    const res = trySingleOp(step, base, baseTarget, targets)
    if (res.ok) return res
    if (!res.damaged) return res
    lastDamaged = res.damaged
    const priorDamaged = base[res.damaged.address]
    if (priorDamaged && priorDamaged.address !== step.address) {
      const priorDim = step.dx ? priorDamaged.w : priorDamaged.h
      if (priorDim <= FLOOR_GUARD + 4) break
    }
    const nextDx = Math.trunc(step.dx / 2.5)
    const nextDy = Math.trunc(step.dy / 2.5)
    if (Math.abs(nextDx) + Math.abs(nextDy) < 16) break
    step = { address: step.address, dx: nextDx, dy: nextDy, relative: step.relative }
  }
  return { ok: false, damaged: lastDamaged }
}

function tryOpEitherDirection(rawOperation, clients, target, targets) {
  const operation = orientOp(rawOperation)
  const first = tryOpWithHalving(operation, clients, target, targets)
  if (first.ok || first.damaged) return first
  const flipped = {
    address: operation.address,
    dx: -operation.dx,
    dy: -operation.dy,
    relative: operation.relative
  }
  const second = tryOpWithHalving(flipped, snapshot(), target, targets)
  if (second.ok || second.damaged) {
    flippedSigns[signKey(rawOperation)] = !flippedSigns[signKey(rawOperation)]
  }
  return second
}

function unfocusedMean(clients, targets, axis) {
  let sum = 0
  let count = 0
  for (const address in targets) {
    if (address === requestedAddress) continue
    const want = axis === "x" ? targets[address].w : targets[address].h
    const win = clients[address]
    if (!win || !(want > 0)) continue
    sum += axis === "x" ? win.w : win.h
    count++
  }
  return count > 0 ? sum / count : 0
}

// When expanding the focused window is blocked because a sibling inside an
// opposing subtree is already at the collapse floor while another sibling in
// that subtree still holds space, growing the floor-pinned sibling toward the
// unfocused mean pulls room across their shared split without taking space
// from the focused window.
function relieveFloorSibling(damaged, axis, targets) {
  if (!damaged || damaged.address === requestedAddress) return false
  const key = damaged.address + ":relief:" + axis
  const preferred = flippedSigns[key] ? [-1, 1] : [1, -1]
  const initial = snapshot()
  const initialDamaged = initial[damaged.address]
  if (!initialDamaged) return false
  const curDim = axis === "x" ? initialDamaged.w : initialDamaged.h
  const mean = unfocusedMean(initial, targets, axis)
  const want = Math.max(16, Math.min(320, Math.round((mean || curDim + 45) - curDim)))
  const magnitudes = want > 44 ? [want, Math.max(16, Math.trunc(want / 2.2))] : [want]
  let fresh = initial
  for (const magnitude of magnitudes) {
    for (const sign of preferred) {
      const base = fresh || snapshot()
      fresh = null
      const baseTarget = base[requestedAddress]
      const baseDamaged = base[damaged.address]
      if (!baseTarget || !baseDamaged) return false
      const op = {
        address: damaged.address,
        dx: axis === "x" ? sign * magnitude : 0,
        dy: axis === "y" ? sign * magnitude : 0,
        relative: true
      }
      try {
        dispatch(Model.resizeCommand(op.address, op.dx, op.dy, op.relative))
      } catch (_) {
        continue
      }
      const after = snapshot()
      const afterTarget = after[requestedAddress]
      const afterDamaged = after[damaged.address]
      const grew = axis === "x"
        ? (afterDamaged && afterDamaged.w > baseDamaged.w + 4)
        : (afterDamaged && afterDamaged.h > baseDamaged.h + 4)
      const targetHeld = afterTarget &&
        afterTarget.w >= baseTarget.w - 2 &&
        afterTarget.h >= baseTarget.h - 2
      if (grew && targetHeld && !collateralDamage(base, after, baseTarget)) {
        if (sign === -1) flippedSigns[key] = true
        return true
      }
      undoResize(op, baseDamaged, afterDamaged)
      healDegenerate(baseTarget, after)
    }
  }
  return false
}

function temperedAlternative(operation, clients, targets, floorBlocked) {
  if (!floorBlocked) return operation
  const axis = operation.dx ? "x" : "y"
  const win = clients[operation.address]
  const want = targets[operation.address]
  if (!win || !want) return operation
  const cur = axis === "x" ? win.w : win.h
  const targetDim = axis === "x" ? want.w : want.h
  if (!(targetDim > 0) || cur >= 240 || cur <= targetDim) return operation
  const mean = Math.round(unfocusedMean(clients, targets, axis))
  const balancedTarget = Math.max(targetDim, mean)
  if (cur <= balancedTarget + 4) return null
  const mag = cur - balancedTarget
  return {
    address: operation.address,
    dx: axis === "x" ? Math.sign(operation.dx) * mag : 0,
    dy: axis === "y" ? Math.sign(operation.dy) * mag : 0,
    relative: operation.relative
  }
}

function applyOneLayoutPass(clients) {
  const target = clients[requestedAddress]
  if (!target || active() !== requestedAddress) return false
  const plan = Model.layoutOps(target, clients, monitors(), options)
  if (allTargetsReached(clients, plan.targets)) return false
  const first = plan.ops.filter(operation => (operation.candidate || 0) === 0)

  let moved = false
  const blocked = []
  for (let i = 0; i < first.length; i++) {
    const base = i === 0 ? clients : snapshot()
    const baseTarget = base[requestedAddress]
    if (!baseTarget) return false
    const res = tryOpEitherDirection(first[i], base, baseTarget, plan.targets)
    if (res.ok) moved = true
    else if (res.damaged) blocked.push({ damaged: res.damaged, axis: first[i].dx ? "x" : "y" })
  }
  if (moved) return true

  for (const item of blocked) {
    if (relieveFloorSibling(item.damaged, item.axis, plan.targets)) return true
  }

  const freshClients = first.length || blocked.length ? snapshot() : clients
  const freshTarget = freshClients[requestedAddress]
  if (!freshTarget) return false
  const alternatives = plan.ops
    .filter(operation => (operation.candidate || 0) !== 0)
    .sort((left, right) => Math.abs(right.dx) + Math.abs(right.dy) - Math.abs(left.dx) - Math.abs(left.dy))
  for (let i = 0; i < alternatives.length; i++) {
    const base = i === 0 ? freshClients : snapshot()
    const baseTarget = base[requestedAddress]
    if (!baseTarget) return false
    const adjusted = temperedAlternative(alternatives[i], base, plan.targets, blocked.length > 0)
    if (!adjusted) continue
    if (tryOpEitherDirection(adjusted, base, baseTarget, plan.targets).ok) return true
  }
  return false
}

// Flag unresolved damage so the service re-applies without waiting for a
// focus event — a wedged tree must not wait for the user to notice. Early
// exits (non-actionable target, managed-mode bail) run this too: a target
// crushed negative by a togglesplit fails isActionable and would otherwise
// emit clean while the workspace stays damaged.
function computeRepairPending() {
  const postCheck = snapshot()
  const postTarget = postCheck[requestedAddress]
  if (!postTarget || postTarget.floating || layoutName(postCheck) !== "dwindle") return false
  const wsId = String(postTarget.workspaceId)
  // Only real damage (a leaf squeezed under the floor or negative) justifies
  // a service-driven retry — everything else the retry would "fix" is
  // cosmetic, and a retry that restructures visible windows is bouncing.
  for (const a in postCheck) {
    const w = postCheck[a]
    if (w && !w.floating && String(w.workspaceId) === wsId &&
        (w.w < DAMAGE_SIZE || w.h < DAMAGE_SIZE)) return true
  }
  if (Math.min(postTarget.w, postTarget.h) < 24) return true
  return false
}

try {
  trace("ENTER " + requestedAddress.slice(-6))
  if (active() !== requestedAddress) {
    trace("BAIL " + requestedAddress.slice(-6) + " active=" + String(active()).slice(-6))
    emitBail()
    process.exit(0)
  }
  // Concurrent applies interleave dispatches and race the repair cooldowns —
  // serialize so each run dispatches against the previous run's settled state.
  if (acquireLock(3000)) process.on("exit", releaseLock)
  // animate=off: every geometry change snaps instantly. Muting the master
  // switch for the run still helps non-move transitions, but move/resize
  // commits can schedule after the flag restores — the persistent lever is
  // disabling the windowsMove leaf outright (state -1 marks it for revert).
  if (!animateLayout) {
    if (animationsEnabled()) muteAnimations()
    try {
      lua("hl.animation({ leaf = \"windowsMove\", enabled = false })")
      writeAnimSpeedState(-1)
    } catch (_) {}
  }
  // animateSpeed>0: the plugin owns the "windowsMove" leaf (Omarchy never
  // defines it), so only move/resize transitions take the configured
  // duration — every other animation keeps the user's own settings. Setting
  // it back to 0 re-emits the config's own definition so nothing stays
  // overridden.
  if (animateLayout && animateSpeedMs > 0) {
    try {
      lua("hl.animation({ leaf = \"windowsMove\", enabled = true, speed = " +
          (animateSpeedMs / 100) + ", bezier = \"easeOutQuint\" })")
      writeAnimSpeedState(animateSpeedMs)
    } catch (_) {}
  } else if (animateLayout && animSpeedState() !== 0) {
    if (revertWindowsMoveLeaf()) writeAnimSpeedState(0)
  }
  const initial = snapshot()
  const previousWindow = previousAddress ? initial[previousAddress] : null
  const targetWindow = initial[requestedAddress]
  // The Omarchy screensaver is a transient overlay that steals focus on a
  // special workspace. Letting it emit managed state would orphan the real
  // managed window's tracking, so skip it without emitting.
  if (targetWindow && String(targetWindow.cls || "").indexOf("omarchy.screensaver") !== -1) process.exit(0)
  const sameWorkspace = !!(previousWindow && targetWindow &&
    String(previousWindow.workspaceId) === String(targetWindow.workspaceId))
  foreignManaged = !!(previousWindow && !sameWorkspace)
  // Past the cheap early exits: from here a kill mid-run would strand
  // half-applied work, so the exit handler must re-arm the repair chain.
  repairOnKill = true
  // A pop window's rect is owned by the pop branch below — restoring it to
  // its saved rect inside the same apply that then re-expands it is pure
  // thrash (and the generated moves schedule the next apply, forever).
  const sameIsPop = previousAddress === requestedAddress && !!targetWindow &&
    Model.hasTag(targetWindow, "pop")
  if (sameWorkspace) restorePreviousFloating(
    (expandMode !== "near" || !includeFloating) && !sameIsPop, initial)
  if (sameWorkspace && !(stickyFullscreen && expandMode === "fullscreen") &&
      previousAddress && previousAddress !== requestedAddress &&
      (previousMode === "fullscreen" || previousMode === "maximized")) {
    lua(Model.clearManagedFullscreenEval(previousAddress, previousMode))
  }
  if (!allowManagedMode(initial[requestedAddress], initial)) {
    trace("SKIP-FULLSCREEN " + requestedAddress.slice(-6))
    emit("")
    process.exit(0)
  }

  if (releaseLayout) {
    // Freeze: the pointer sits off every window — hold all geometry and
    // managed state exactly as it is; a release never resizes anything.
    trace("RELEASE-BAIL " + requestedAddress.slice(-6))
    emit("")
    process.exit(0)
  }

  // Expansion follows focus, not the pointer: the release freeze drops
  // geometry verbs while the pointer sits off every window (bar, dock,
  // desktop), but an apply whose target still holds the active focus is a
  // deliberate focus change — dock click, keybind, IPC — and its expansion
  // must land regardless of where the pointer is parked. Stale hover-armed
  // applies fail this check (focus moved on) and stay frozen; every emit
  // path below also re-verifies active().
  if (active() === requestedAddress)
    lua("if focus_now_set_hover_release then focus_now_set_hover_release(false) end")

  if (expandMode === "fullscreen" && !releaseLayout) {
    applyFullscreenMode(targetWindow)
    process.exit(0)
  }

  lua(Model.clearOtherFullscreenEval(requestedAddress))
  let postClear = snapshot()
  const coverMode = targetWindow ? Model.managedFullscreenModeOf(targetWindow) : ""
  if (coverMode && expandMode !== "fullscreen") {
    // A managed cover under a non-fullscreen mode: keep maximized while the
    // workspace is otherwise empty, else unfloat it back into the layout so
    // the normal expansion plans against the real tree.
    const all = Model.workspaceWindows(postClear, targetWindow, true)
      .filter(w => w.address !== requestedAddress)
    const others = includeFloating ? all
      : all.filter(w => !w.floating || Model.managedFullscreenModeOf(w) !== "")
    if (coverMode === "maximized" && expandMode === "near" && others.length === 0) {
      emit("maximized")
      process.exit(0)
    }
    lua(Model.clearManagedFullscreenEval(requestedAddress, coverMode))
    postClear = snapshot()
  }
  if (targetWindow && !targetWindow.floating && layoutName(initial) === "dwindle") {
    // Damage the size path cannot deliver out of is a broken tree, not a
    // size problem: a leaf under a collapsed split re-damages after every
    // ratio reset. Escalation ladder per window set: at most two flattens
    // (15s apart), then one full mode-cycle rebuild, then nothing but the
    // invisible rescue keeps nudging — damage that survives a rebuild is a
    // wedge no dispatch reaches, and repeating visible restructures forever
    // is worse than the wedge.
    const damaged = damagedWindows(targetWindow, postClear)
    let hasDamaged = false
    for (const a in damaged) { hasDamaged = true; break }
    if (hasDamaged) {
      const pa = readPins()
      const key = hyprctl + ":" + String(targetWindow.workspaceId)
      const rec = pa[key] || {}
      const spec = Object.keys(postClear).filter(a => {
        const w = postClear[a]
        return w && !w.floating && String(w.workspaceId) === String(targetWindow.workspaceId)
      }).sort().join(",")
      const sameSet = rec.flatSpec === spec
      const flatN = sameSet ? (rec.flatN || 0) : 0
      const bandN = sameSet ? (rec.bandN || 0) : 0
      const rebN = sameSet ? (rec.rebN || 0) : 0
      const rescN = sameSet ? (rec.rescN || 0) : 0
      const since = Date.now() - (rec.flatAt || 0)
      const keep = { spec: rec.spec, pins: rec.pins, flatSpec: spec, lean: rec.lean, rescN: rescN + 1 }
      pa[key] = Object.assign(keep, { flatAt: rec.flatAt, flatN, bandN, rebN })
      if (flatN < 2 && (!sameSet || since > 15000)) {
        pa[key].flatAt = Date.now(); pa[key].flatN = flatN + 1
        writePins(pa)
        if (flattenWorkspaceTree(targetWindow, "damage", true)) postClear = snapshot()
      } else if (rebN < 1 && since > 15000) {
        pa[key].flatAt = Date.now(); pa[key].rebN = rebN + 1
        writePins(pa)
        if (rebuildWorkspaceTree(targetWindow, "damage")) postClear = snapshot()
      } else if (bandN < 1 && since > 15000) {
        // Columns demonstrably can't fit this set — siblings become bands,
        // where the collapse floor is on the height axis and always fits.
        // Terminal rung: bands must come last, since a later rebuild's
        // mode-cycle would re-columize the tree and undo them.
        pa[key].flatAt = Date.now(); pa[key].bandN = bandN + 1
        writePins(pa)
        if (bandNormalize(targetWindow, "damage")) postClear = snapshot()
      } else writePins(pa)
      // Budget handed to rescueNegatives: movetoroot escalation is allowed
      // only for the first few damaged applies of a window set — past that
      // the wedge has proven it relocates rather than heals, and only the
      // invisible absolute resets keep running.
      options._rescN = rescN
    }
  }

  const current = postClear[requestedAddress]
  // A popped-out window (+pop: floating+pinned) is an explicit opt into
  // managed floating, so the pin/pop exclusions in isActionable don't apply:
  // focus expands it to the workspace's floating share — exactly once, then
  // the pop keeps whatever size and position the user gives it. No managed
  // mode is emitted: nothing arms a leave-restore or spawns the monitor.
  if (current && current.floating && Model.hasTag(current, "pop")) {
    const marks = popMarks()
    let dirty = false
    for (const addr of Object.keys(marks)) {
      const w = postClear[addr]
      if (!w || !w.floating || !Model.hasTag(w, "pop") || Date.now() - (marks[addr].ts || 0) > 3600000) {
        delete marks[addr]
        dirty = true
      }
    }
    const applied = applyPopExpansion(current, marks[requestedAddress])
    if (applied.record) { marks[requestedAddress] = applied.record; dirty = true }
    if (dirty) savePopMarks(marks)
    trace("POP-EXPAND " + requestedAddress.slice(-6) + " " + JSON.stringify({ applied: applied.state, w: current.w, h: current.h }))
    if (applied.state === "dispatched") schedulePopReapply()
    emit("")
    process.exit(0)
  }
  if (!Model.isActionable(current, includeFloating)) {
    trace("SKIP-NONACTIONABLE " + requestedAddress.slice(-6) + " " + JSON.stringify(current && {
      mapped: current.mapped, pinned: current.pinned, floating: current.floating,
      w: current.w, h: current.h, pop: Model.hasTag(current, "pop")
    }))
    // A target crushed non-positive (a togglesplit landing on a degenerate
    // tree) fails isActionable on size alone — rescue it directly so the
    // next apply sees an actionable window. rescueNegatives skips the
    // target, so nothing else ever grows a negative focused window back.
    if (current && !current.floating && current.mapped !== false && !current.pinned &&
        (current.w <= 0 || current.h <= 0) && !healedRecently(requestedAddress)) {
      markHealed([requestedAddress])
      try {
        lua('hl.dispatch(' + Model.resizeCommand(requestedAddress,
          Math.max(current.w, options.collapseSize),
          Math.max(current.h, options.collapseSize), false) + ')')
      } catch (_) {}
    }
    if (previousAddress === requestedAddress) restoreRectangle(previousAddress, Model.parseManagedFloating(previousMode))
    emit("", computeRepairPending())
    process.exit(0)
  }

  if (current.floating) {
    const savedRectangle = previousAddress === requestedAddress ? Model.parseManagedFloating(previousMode) : null
    const applied = applyFloatingMode(current)
    emit(savedRectangle ? previousMode : (applied ? Model.managedFloatingMode(current) : ""))
    process.exit(0)
  }

  if (layoutName(postClear) === "scrolling") {
    applyScrollingMode()
    emit("")
    process.exit(0)
  }

  if (onlyWindow(postClear)) {
    // lua:columns already stretches a lone column across the area via flex,
    // so managed maximize adds real fullscreen (and its take-over churn when
    // the next window opens) for zero visual difference.
    if (!isLuaManagedLayout(layoutName(postClear))) {
      const mon = Model.monitorForWindow(targetWindow, monitors())
      if (mon) lua(Model.setManagedMaximizedEval(requestedAddress, mon.wa))
      // The eval re-verifies the sibling count atomically; if a new window
      // arrived between the snapshot and the dispatch it skips the maximize.
      // Only record managed state when the window actually got covered — a
      // vetoed maximize falls through to the normal layout apply below.
      const settled = snapshot()
      const now = settled[requestedAddress]
      if (now && Model.hasTag(now, "focus-now-max")) {
        emit("maximized")
        process.exit(0)
      }
      postClear = settled
    } else {
      // Clear a stale managed fullscreen so a window pinned at fs=1 from an
      // older apply (or a dwindle workspace) tiles normally under columns.
      lua(Model.clearManagedFullscreenEval(requestedAddress, "maximized"))
      if (layoutName(postClear) === "lua:tree") applyLuaTree(postClear)
      else applyLuaColumns(postClear, layoutName(postClear))
      emit("")
      process.exit(0)
    }
  }

  if (isFlatLuaLayout(layoutName(postClear))) {
    const flatOk = applyLuaColumns(postClear, layoutName(postClear))
    if (!flatOk) trace("FLAT-NOOP " + requestedAddress.slice(-6))
    emit("")
    process.exit(0)
  }

  if (layoutName(postClear) === "lua:tree") {
    const treeOk = applyLuaTree(postClear)
    if (!treeOk) trace("TREE-NOOP " + requestedAddress.slice(-6))
    emit("")
    process.exit(0)
  }

  trace("APPLY " + requestedAddress.slice(-6))
  // A dwindle workspace arriving from another layout (scrolling's strip, a
  // fresh workspace, manual splits) keeps a nested tree whose splits pin a
  // sibling above the collapse floor — the seam ops cannot reach it and
  // their clamped deltas crush windows into degenerate sizes before the
  // repair ladder rebuilds the layout. The service marks a provider
  // transition so the first apply afterwards flattens unconditionally;
  // without a marker, flatten only when a sibling is provably unreachable —
  // small slivers in a non-comb tree are converged output, not damage.
  const preTarget = postClear[requestedAddress]
  let transitioned = false
  if (preTarget) {
    const wsId = String(preTarget.workspaceId)
    const marker = "/tmp/focus-now-transition-" + wsId.replace(/[^A-Za-z0-9]/g, "_")
    try {
      transitioned = fs.existsSync(marker)
      if (transitioned) fs.unlinkSync(marker)
    } catch (_) {}
    if (transitioned) {
      flattenWorkspaceTree(preTarget, "transition", true)
      postClear = snapshot()
    }
  }
  // Stability contract: emit exactly one resize batch per apply. Iterative
  // convergence, seam probing (+40/-40 measure-undo cycles), and tree
  // restructuring all read on screen as bouncing — a layout that lands once
  // and approximately is correct; a layout still rearranging is not. Dwindle
  // clamps absolute resizes against split ratios, so pinned siblings hold the
  // collapse floor where the tree allows it and residue stays where it lands.
  const baseTarget = postClear[requestedAddress]
  if (baseTarget) try {
    const targets = Model.layoutTargets(baseTarget, postClear, monitors(), options) || {}
    const wsId = String(baseTarget.workspaceId)
    // On a degenerate comb every leaf's absolute resize writes its parent
    // split ratio, and a leaf's region is a product of all the ratios
    // shallower than it — so a pin emitted before its shallower neighbours
    // are final gets re-bounded by them and lands wherever the drift left
    // it: scattered residue on the slivers and a starving deepest leaf
    // squeezed to a zero/negative tile (a hidden window). Pins therefore
    // run shallow-to-deep along the comb axis, and each pin is capped so
    // the remainder can still fit every deeper leaf's share.
    const members = Object.keys(targets).filter(a => {
      const w = postClear[a]
      return w && !w.floating && String(w.workspaceId) === wsId
    })
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity
    for (const a of members) {
      const w = postClear[a]
      xMin = Math.min(xMin, w.x); xMax = Math.max(xMax, w.x)
      yMin = Math.min(yMin, w.y); yMax = Math.max(yMax, w.y)
    }
    let xHi = -Infinity, yHi = -Infinity
    for (const a of members) {
      const w = postClear[a]
      xHi = Math.max(xHi, w.x + Math.max(0, w.w)); yHi = Math.max(yHi, w.y + Math.max(0, w.h))
    }
    const combAxis = (xHi - xMin) >= (yHi - yMin) ? "x" : "y"
    members.sort((a, b) => postClear[a][combAxis] - postClear[b][combAxis])
    const axisDim = combAxis === "x" ? "w" : "h"
    const axisOf = w => Math.max(0, w[axisDim])
    const lo = combAxis === "x" ? xMin : yMin
    const hi = combAxis === "x" ? xHi : yHi
    const span = Math.max(1, hi - lo)
    // A leaf's planned share of the remainder is its axis target, or its
    // current size when the model leaves that axis free; a damaged leaf is
    // credited the collapse floor so the chain can't starve it again.
    const shareOf = a => {
      const t = targets[a], w = postClear[a]
      if (t && t[axisDim] > 0) return t[axisDim]
      return Math.max(axisOf(w), options.collapseSize)
    }
    const pin = (w, t, req) => 'hl.dispatch(' + Model.resizeCommand(
      w.address,
      combAxis === "x" ? req : (t.w > 0 ? t.w : w.w),
      combAxis === "y" ? req : (t.h > 0 ? t.h : w.h),
      false) + ')'
    // Windows already at their target are skipped, and a target already
    // attempted is never attempted again — re-pinning a converged leaf
    // rewrites a split ratio the other boxes are products of, so a repeat
    // apply on a settled layout must emit nothing even when residue sits
    // off the model size.
    const offTarget = (w, t) => (t.w > 0 && Math.abs(w.w - t.w) > 16) || (t.h > 0 && Math.abs(w.h - t.h) > 16)
    const pinsAll = readPins()
    // Spec is position-ordered along the comb axis: a movewindow reshuffles
    // the tree into a new spec, which earns every member a fresh attempt
    // budget — a slid-over window can expand again instead of holding the
    // residue accepted for its old slot.
    const spec = members.join(",")
    const pinsKey = hyprctl + ":" + wsId
    const prevRec = pinsAll[pinsKey] || {}
    const pins = prevRec.spec === spec ? prevRec.pins : {}
    // A target attempted twice is accepted wherever it landed: the clamps
    // can't deliver it on this tree, and chasing it further only keeps the
    // leaf moving. Ordinary residue is accepted after the first attempt;
    // gross overshoot — where a sibling pin stole the region back — earns
    // exactly one more attempt, always a shrink, never a rebound.
    const oversized = (w, t) =>
      (t.w > 0 && w.w > Math.max(t.w * 1.2, t.w + 30)) ||
      (t.h > 0 && w.h > Math.max(t.h * 1.2, t.h + 30))
    const recordOf = (a, t) => {
      const p = pins[a]
      return p && Math.abs(p.w - (t.w > 0 ? t.w : 0)) <= 4 && Math.abs(p.h - (t.h > 0 ? t.h : 0)) <= 4 ? p : null
    }
    const canPin = (a, w, t) => {
      const p = recordOf(a, t)
      if (!p) return true
      if ((p.n || 1) >= 2) return false
      return oversized(w, t)
    }
    const emittedReq = {}
    const emit = (a, w, t, req, out) => {
      const p = recordOf(a, t)
      out.push(pin(w, t, req))
      emittedReq[a] = req
      pins[a] = { w: t.w > 0 ? t.w : 0, h: t.h > 0 ? t.h : 0, n: (p ? (p.n || 1) : 0) + 1 }
    }
    // Feasible share for order position i inside its remainder `rest`:
    // never below the split's minimum, never above what leaves the deeper
    // leaves' reserve intact. The deepest leaf is different: it shares the
    // innermost split with its pair-mate, so `rest` is already its own
    // carved-out share and it may additionally eat the pair-mate's slack
    // down to the pair-mate's visibility floor — and no deeper, or the
    // mate starves instead.
    const reservesFor = ord => {
      // Reserve only each deeper leaf's MINIMUM need: a collapsed sibling
      // must fit its whole share, but an expanding leaf is happy to take
      // whatever remainder is left — reserving its full target would
      // squeeze the shallower pins to nothing. Plus ~12px of gap pads per
      // leaf — the span has to buy a boundary for every leaf too, or the
      // deepest one starves to a zero/negative tile (a hidden window).
      const r = new Array(ord.length).fill(0)
      for (let i = ord.length - 2; i >= 0; i--)
        r[i] = r[i + 1] + Math.min(shareOf(ord[i + 1]), options.collapseSize) + 12
      return r
    }
    const feasible = (ord, reserves, i, want, rest, prevReq) => {
      if (i === ord.length - 1 && i > 0)
        return Math.max(0, Math.min(want, rest + Math.max(0, (prevReq || 0) - DAMAGE_SIZE)))
      const hiBound = Math.min(rest * 0.95, rest - reserves[i])
      return Math.max(rest * 0.05, Math.min(want, hiBound))
    }
    const needy = i => {
      const a = members[i], t = targets[a], w = postClear[a]
      return !!(t && offTarget(w, t) && canPin(a, w, t))
    }
    let lean = prevRec.spec === spec ? prevRec.lean : null
    let landed = null
    const emitBoth = (a, t, rw, rh, out) => {
      const p = recordOf(a, t || {})
      out.push('hl.dispatch(' + Model.resizeCommand(a, rw, rh, false) + ')')
      if (t) pins[a] = { w: t.w > 0 ? t.w : 0, h: t.h > 0 ? t.h : 0, n: (p ? (p.n || 1) : 0) + 1 }
    }
    if (!combGeom(postClear, wsId)) {
      // Mixed band/column tree: comb ordering and the remainder/reserve
      // math are meaningless here — leaf regions nest on different axes,
      // and an expansion pin sized for a pure comb starves whatever shares
      // its slot into a hidden zero/negative box. Siblings only ever get
      // shrink-toward-target pins (a shrink frees space; it cannot starve
      // a pair-mate). The focused window gets no pixel pin — on a mixed
      // tree its region boundary isn't derivable, and overshooting it is
      // what wedges a sibling; a genuinely stuck focused window is left
      // for the movetoroot wedge recovery below.
      const batch = []
      for (const a of members) {
        if (a === requestedAddress) continue
        const w = postClear[a], t = targets[a]
        if (!t || !canPin(a, w, t)) continue
        // A leaf spanning most of an axis is a band/row member — its long
        // edge is its slot, not a share to shrink toward the model's split.
        const rw = w.w > (xHi - xMin) * 0.7 ? w.w : Math.min(t.w > 0 ? t.w : w.w, w.w)
        const rh = w.h > (yHi - yMin) * 0.7 ? w.h : Math.min(t.h > 0 ? t.h : w.h, w.h)
        if (Math.abs(w.w - rw) > 6 || Math.abs(w.h - rh) > 6) emitBoth(a, t, rw, rh, batch)
      }
      if (batch.length) lua(batch.join("; "))
      landed = snapshot()
    } else {
    // Which way does this comb lean? The combs a flatten produces put the
    // deepest leaf at the far end of the axis, but a tree built by hand or
    // a layout transition can lean the other way — and pinning in the
    // wrong direction re-bounds every leaf it already set. Detect it once
    // per spec with the first pin that was needed anyway: a leaf's resize
    // only moves leaves on its DEEP side, so the pin reveals which side
    // that is. The lean then rides along in the pin record; repeat applies
    // skip detection entirely.
    if (!lean) {
      const probeIdx = members.findIndex((a, i) => needy(i))
      if (probeIdx >= 0) {
        const a = members[probeIdx], w = postClear[a], t = targets[a]
        let prest = span
        for (let i = 0; i < probeIdx; i++) prest -= axisOf(postClear[members[i]])
        const req = feasible(members, reservesFor(members), probeIdx, shareOf(a), prest,
          probeIdx > 0 ? shareOf(members[probeIdx - 1]) : 0)
        if (Math.abs(axisOf(w) - req) > 6) {
          const probe = []
          emit(a, w, t, req, probe)
          lua(probe.join("; "))
          const mid = snapshot()
          let movedLower = 0, movedHigher = 0
          for (let j = 0; j < members.length; j++) {
            if (j === probeIdx) continue
            const b = postClear[members[j]], m = mid[members[j]]
            if (!b || !m) continue
            const moved = Math.abs(m[combAxis] - b[combAxis]) > 2 || Math.abs(axisOf(m) - axisOf(b)) > 2
            if (moved) { if (j > probeIdx) movedHigher++; else movedLower++ }
          }
          // A leaf's pin only ever moves leaves on its deep side — but the
          // deepest leaf shares its ratio with its pair-mate and nudges
          // exactly one leaf back toward the shallow end. All-higher moved
          // means higher positions are deeper ("right" lean); all-lower
          // moved means lower positions are deeper ("left"); a single
          // moved pair-mate means the probe WAS the deepest leaf.
          // Under a right lean every leaf deeper than the probe sits at a
          // higher position and moves; a left lean moves all the lower
          // positions. The deepest leaf only nudges its one pair-mate, so a
          // partial move means the probe was that deep leaf.
          const highCount = members.length - 1 - probeIdx
          if (movedHigher > 0 && movedLower === 0)
            lean = movedHigher === highCount ? "right" : "left"
          else if (movedLower > 0 && movedHigher === 0)
            lean = movedLower === probeIdx ? "left" : "right"
          else lean = "right"
        }
      }
      if (!lean) lean = "right"
    }
    // Pin shallow-to-deep: for a "right" lean the deepest leaf sits at the
    // highest axis position, so the order is ascending; "left" mirrors.
    const ord = lean === "left" ? members.slice().reverse() : members
    const reserves = reservesFor(ord)
    const batch = []
    let rest = span, prevReq = 0
    for (let i = 0; i < ord.length; i++) {
      const a = ord[i], w = postClear[a], t = targets[a]
      // The deepest leaf is never pinned: its expansion is free fill — every
      // sibling pinned to its floor leaves the remainder for it. Requesting
      // the deep leaf's expansion target directly asks dwindle for a pair
      // ratio that devours the pair-mate, cascading into hidden windows.
      // It still holds its minimum footprint in the remainder accounting.
      // A focused window elsewhere in the comb keeps its feasible-bounded
      // pin — under-delivery there is residue, not starvation.
      if (a === requestedAddress && i === ord.length - 1) {
        rest -= Math.min(shareOf(a), options.collapseSize) + 12
        prevReq = 0
        continue
      }
      if (emittedReq[a] != null) { rest -= emittedReq[a]; prevReq = emittedReq[a]; continue }
      let req = feasible(ord, reserves, i, shareOf(a), rest, prevReq)
      if (a === requestedAddress) {
        // The expansion can only ever claim what the span leaves after
        // every sibling's minimum share plus its gap pad — a bigger ask
        // gets clamped against the whole subtree and starves a sibling
        // into a hidden zero-size leaf.
        let sibFloor = 0
        for (const b of members)
          if (b !== a) sibFloor += Math.min(shareOf(b), options.collapseSize) + 12
        req = Math.min(req, Math.max(0, span - sibFloor))
      }
      if (t && offTarget(w, t) && canPin(a, w, t) && Math.abs(axisOf(w) - req) > 6)
        emit(a, w, t, req, batch)
      rest -= req
      prevReq = req
    }
    if (batch.length) lua(batch.join("; "))
    // One shrink-only corrective sweep — same two-attempt cap.
    if (batch.length || Object.keys(emittedReq).length) {
      const landed = snapshot()
      const corrective = []
      let crest = span, cprev = 0
      for (let i = 0; i < ord.length; i++) {
        const a = ord[i], t = targets[a], w = landed[a]
        const req = feasible(ord, reserves, i, shareOf(a), crest, cprev)
        if (t && w && oversized(w, t) && canPin(a, w, t) && emittedReq[a] == null)
          emit(a, w, t, req, corrective)
        crest -= w ? axisOf(w) : req
        cprev = req
      }
      if (corrective.length) lua(corrective.join("; "))
    }
      landed = snapshot()
    }
    // A focused window that lands far under its expansion target is not
    // residue — it is wedged under a collapsed parent and no pin reaches
    // it. Reparent it to root (its ex-mates were already collapsed) and
    // re-pin, bounded by the same attempt cap.
    const landedFocus = landed[requestedAddress]
    const ft = targets[requestedAddress]
    if (landedFocus && ft) {
      const underW = ft.w > 0 && landedFocus.w < ft.w - 200
      const underH = ft.h > 0 && landedFocus.h < ft.h - 200
      // Wedge recovery only when the rest of the layout actually converged —
      // on an unresponsive tree every member misses its target, and a
      // movetoroot there just reorders windows for nothing.
      let siblingsConverged = false
      for (const a of members) {
        if (a === requestedAddress) continue
        const t = targets[a], w = landed[a]
        if (t && w && !offTarget(w, t)) { siblingsConverged = true; break }
      }
      const fp = recordOf(requestedAddress, ft)
      // A focused window wedged to the collapse floor can't wait for the
      // layout to converge around it — its movetoroot is the only op that
      // ever frees it, so the convergence gate doesn't apply.
      const hardWedge = axisOf(landedFocus) <= options.collapseSize + DAMAGE_SIZE ||
        (ft[axisDim] > 0 && axisOf(landedFocus) < ft[axisDim] * 0.3)
      if ((underW || underH) && (siblingsConverged || hardWedge) && (!fp || (fp.n || 1) < 2)) {
        try {
          lua('hl.dispatch(hl.dsp.focus({ window = "address:' + requestedAddress + '" })); hl.dispatch(hl.dsp.layout("movetoroot"))')
          // After the reparent the focused leaf's pair is the whole sibling
          // subtree — ask for at most what leaves every sibling its floor.
          let sibFloor = 0
          for (const a of members)
            if (a !== requestedAddress) sibFloor += Math.min(shareOf(a), options.collapseSize) + 12
          const bound = Math.max(axisOf(landedFocus), span - sibFloor)
          const retry = []
          emit(requestedAddress, landedFocus, ft,
            ft[axisDim] > 0 ? Math.min(ft[axisDim], bound) : axisOf(landedFocus), retry)
          if (retry.length) lua(retry.join("; "))
        } catch (_) {}
      }
    }
    // Collapse floors dwindle's clamps demonstrably can't deliver — a
    // sibling sitting far above collapseSize after its pin attempts are
    // spent — get the band fallback once per window set: the workspace
    // switches to the flat rows layout, where every leaf is a band and
    // the floor lands on the height axis. Bounded by bandN like the ladder.
    // A transition consume this apply means landed rects are still
    // pre-flatten geometry — every sibling reads over-collapse until the
    // first pin cycle settles, so the permanent mode switch must wait for
    // steady-state evidence on a later apply.
    let bandRan = false
    if (!transitioned && (prevRec.bandN || 0) < 1 && targetWindow) {
      const overCollapse = a => {
        const t = targets[a], w = landed[a]
        if (!t || !w || canPin(a, w, t)) return false
        const lim = options.collapseSize * 2 + 16
        return (t.w > 0 && t.w <= options.collapseSize + 24 && w.w > Math.max(t.w + 30, lim)) ||
               (t.h > 0 && t.h <= options.collapseSize + 24 && w.h > Math.max(t.h + 30, lim))
      }
      if (members.some(a => a !== requestedAddress && overCollapse(a)))
        bandRan = bandNormalize(targetWindow, "collapse")
    }
    pinsAll[pinsKey] = { spec, pins, lean, flatSpec: prevRec.flatSpec, flatAt: prevRec.flatAt, flatN: prevRec.flatN, bandN: bandRan ? 1 : prevRec.bandN, rebN: prevRec.rebN, rescN: prevRec.rescN }
    writePins(pinsAll)
  } catch (pinErr) {
    try { trace("PINERR " + (pinErr && pinErr.stack || pinErr)) } catch (_) {}
  }
  // Real damage only: a window squeezed under the floor or negative gets an
  // absolute reset — cosmetic residue is left exactly where it lands. No
  // attempt cap: a hidden window must always be recovered, and a clamped
  // resize on an invisible leaf is a silent no-op, never a visible move.
  let sliverCheck = snapshot()
  let sliverTarget = sliverCheck[requestedAddress]
  if (sliverTarget && !sliverTarget.floating && layoutName(sliverCheck) === "dwindle") {
    rescueNegatives(sliverTarget, sliverCheck)
  }
  emit("", computeRepairPending())
} catch (_) {
  process.exit(0)
}
