const test = require("node:test")
const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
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

const monitorJson = [{ id: 0, x: 0, y: 0, width: 1000, height: 800, scale: 1, reserved: [0, 40, 0, 0], focused: true }]
const monitors = M.parseMonitors(JSON.stringify(monitorJson))
const cfg = { widthMultiplier: 0.8, heightMultiplier: 0.8, includeFloating: false }

function meta(w) {
  return M.windowMeta(w)
}

function clientMap(...windows) {
  const out = {}
  for (const w of windows) out[w.address] = meta(w)
  return out
}

test("normalizes and steps multiplier selectors", () => {
  const normalized = M.normalizeConfig({ widthMultiplier: 0.84, heightMultiplier: 2, expandMode: "bad" })
  assert.equal(normalized.widthMultiplier, 0.85)
  assert.equal(normalized.heightMultiplier, 0.95)
  assert.equal(normalized.expandMode, "near")
  assert.equal(M.stepMultiplier(0.85, 1), 0.9)
  assert.equal(M.stepMultiplier(0.5, -1), 0.4)
  assert.equal(M.stepMultiplier(0.25, -1), 0.25)
  assert.equal(M.nearestMultiplier(0.3, 0.85), 0.33)
})

test("side-by-side focus gets multiplier and neighbors share remainder", () => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const clients = clientMap(a, b)
  const targets = M.layoutTargets(clients.a, clients, monitors, cfg)
  assert.equal(targets.a.w, 800)
  assert.equal(targets.b.w, 200)
  assert.equal(targets.a.h, 760)
  assert.equal(targets.b.h, undefined)
})

test("three columns shrink unfocused strips proportionally", () => {
  const a = win("a", 0, 40, 250, 760)
  const b = win("b", 250, 40, 250, 760)
  const c = win("c", 500, 40, 500, 760)
  const clients = clientMap(a, b, c)
  const targets = M.layoutTargets(clients.c, clients, monitors, cfg)
  assert.equal(targets.c.w, 800)
  assert.equal(targets.a.w + targets.b.w, 200)
  assert.ok(targets.a.w >= 80)
  assert.ok(targets.b.w >= 80)
})

test("vertical neighbor shares height only when it overlaps horizontally", () => {
  const a = win("a", 0, 40, 500, 380)
  const b = win("b", 0, 420, 500, 380)
  const c = win("c", 500, 40, 500, 760)
  const clients = clientMap(a, b, c)
  const targets = M.layoutTargets(clients.a, clients, monitors, cfg)
  assert.equal(targets.a.h, 608)
  assert.equal(targets.b.h, 152)
  assert.equal(targets.c.h, undefined)
})


test("bottom window in an L-shaped layout expands only vertically", () => {
  const bottom = win("bottom", 0, 500, 1000, 300)
  const topLeft = win("top-left", 0, 40, 500, 460)
  const topRight = win("top-right", 500, 40, 500, 460)
  const clients = clientMap(bottom, topLeft, topRight)
  const targets = M.layoutTargets(clients.bottom, clients, monitors, cfg)
  assert.equal(targets.bottom.w, 1000)
  assert.equal(targets.bottom.h, 608)
  assert.equal(targets["top-left"].h, 152)
  assert.equal(targets["top-right"].h, 152)
  assert.equal(targets["top-left"].w, undefined)
  assert.equal(targets["top-right"].w, undefined)
})

test("no neighbors claim the full work-area dimensions", () => {
  const a = win("a", 200, 200, 300, 200)
  const targets = M.layoutTargets(clientMap(a).a, clientMap(a), monitors, { ...cfg, widthMultiplier: 0.5 })
  assert.equal(targets.a.w, 1000)
  assert.equal(targets.a.h, 760)
})

test("layout ops resize the focused split edge", () => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const plan = M.layoutOps(clientMap(a, b).a, clientMap(a, b), monitors, cfg)
  assert.ok(plan.ops.some(op => op.address === "a" && op.dx > 0 && op.dy === 0 && op.candidate === 0))
  assert.ok(plan.ops.some(op => op.address === "b" && op.candidate > 0))
  assert.match(M.resizeCommand("a", 10, 0), /window = "address:a"/)
  assert.match(M.resizeCommand("a", 10, 0), /relative = true/)
})

test("every unfocused strip shares the remainder evenly", () => {
  const scaled = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1920, height: 1080, scale: 1.25, reserved: [0, 0, 0, 26], focused: true }
  ]))
  const focused = win("focused", 965, 12, 422, 814)
  const left = win("left", 12, 12, 939, 814)
  const topRight = win("top-right", 1401, 12, 123, 120)
  const bottomRight = win("bottom-right", 1401, 146, 123, 680)
  const clients = clientMap(focused, left, topRight, bottomRight)
  const targets = M.layoutTargets(clients.focused, clients, scaled, { ...cfg, widthMultiplier: 0.85 })
  assert.equal(targets.focused.w, 1261)
  assert.equal(targets.left.w, 112)
  assert.equal(targets["top-right"].w, 111)
  assert.equal(targets["bottom-right"].w, 111)
  const plan = M.layoutOps(clients.focused, clients, scaled, { ...cfg, widthMultiplier: 0.85 })
  assert.ok(plan.ops.some(op => op.address === "focused" && op.dx < 0 && op.candidate === 0))
  assert.ok(plan.ops.some(op => op.address === "left" && op.dx < 0 && op.candidate > 0))
})

test("floating windows are ignored unless requested", () => {
  const a = win("a", 0, 40, 500, 760, { floating: true })
  const b = win("b", 500, 40, 500, 760)
  const clients = clientMap(a, b)
  assert.equal(M.isActionable(clients.a, false), false)
  assert.equal(M.isActionable(clients.a, true), true)
  assert.deepEqual(M.workspaceWindows(clients, clients.b, false).map(w => w.address), ["b"])
})

test("floating windows expand to the configured work-area share", () => {
  const focused = meta(win("float", 950, 700, 80, 40, { floating: true }))
  const target = M.floatingTarget(focused, monitors, cfg)
  assert.deepEqual({ w: target.w, h: target.h }, { w: 800, h: 608 })
  const placement = M.floatingPlacement(focused, target, { x: 960, y: 710 })
  assert.deepEqual(placement, { x: 200, y: 192, w: 800, h: 608 })
  const evalCode = M.floatingResizeEval("float", placement)
  assert.match(evalCode, /x = 800, y = 608, relative = false/)
  assert.match(evalCode, /x = 200, y = 192, relative = false/)
  assert.match(evalCode, /bring_to_top/)
})

test("floating expansion requires the pointer inside the window", () => {
  const focused = meta(win("float", 100, 100, 200, 100, {
    floating: true,
    tags: ["omarchy-floating-workspace"]
  }))
  assert.equal(M.hasTag(focused, "omarchy-floating-workspace"), true)
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 110 }, 0, 2), true)
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 150 }, 0, 2), true)
  assert.equal(M.pointInsideWindow(focused, { x: 150, y: 99 }, 0, 2), false)
  assert.equal(M.pointInsideWindow(focused, { x: 101, y: 150 }, 0, 2), false)
  assert.equal(M.pointInsideWindow(focused, null, 0, 2), false)
})

test("floating managed state restores the original rectangle", () => {
  const focused = meta(win("float", 950, 700, 80, 40, { floating: true }))
  const mode = M.managedFloatingMode(focused)
  const rect = M.parseManagedFloating(mode)
  assert.deepEqual(rect, { x: 950, y: 700, w: 80, h: 40 })
  const evalCode = M.restoreFloatingEval("float", rect)
  assert.match(evalCode, /x = 80, y = 40, relative = false/)
  assert.match(evalCode, /x = 950, y = 700, relative = false/)
  assert.doesNotMatch(evalCode, /bring_to_top/)
  assert.match(M.clearManagedWindowEval("float", mode), /window\.resize/)
  assert.match(M.clearManagedWindowEval("float", "maximized"), /fullscreen_state/)
})

test("managed fullscreen ownership is distinguished from user state", () => {
  const userFullscreen = meta(win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 2 }))
  const userMaximized = meta(win("a", 0, 40, 500, 760, { fullscreen: 1, fullscreenClient: 1 }))
  const pluginFullscreen = meta(win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 1 }))
  assert.equal(M.isManagedFullscreen(userFullscreen, "a", "fullscreen"), false)
  assert.equal(M.isManagedFullscreen(userFullscreen, "a", "maximized"), false)
  assert.equal(M.isManagedFullscreen(userMaximized, "a", "maximized"), true)
  assert.equal(M.isManagedFullscreen(pluginFullscreen, "a", "fullscreen"), true)
  assert.equal(M.isManagedFullscreen(pluginFullscreen, "a", "maximized"), false)
  assert.equal(M.isManagedFullscreen(pluginFullscreen, "b", "fullscreen"), false)
})

test("managed fullscreen cleanup only matches the owned state", () => {
  assert.match(M.clearManagedFullscreenEval("a", "maximized"), /w\.fullscreen == 1 and w\.fullscreen_client == 1/)
  assert.match(M.clearManagedFullscreenEval("a", "fullscreen"), /w\.fullscreen == 2 and w\.fullscreen_client == 1/)
  assert.match(M.clearManagedFullscreenEval("a", "unknown"), /focus-now-fs/)
  assert.doesNotMatch(M.managedOwnedCondition("unknown"), /fullscreen == /)
  // The cover tags are the durable ownership markers: set on manage,
  // stripped on every clear, and themselves enough to authorize the clear
  // when service-side tracking was dropped by a shell restart.
  assert.match(M.setManagedFullscreenEval("a", { x: 0, y: 0, w: 1000, h: 800 }), /tag = "\+focus-now-fs"/)
  assert.match(M.setManagedMaximizedEval("a", { x: 0, y: 40, w: 1000, h: 760 }), /tag = "\+focus-now-max"/)
  assert.match(M.clearManagedFullscreenEval("a", "fullscreen"), /tag = "-focus-now-fs"/)
  assert.match(M.clearManagedFullscreenEval("a", "fullscreen"), /t == "focus-now-fs"/)
  assert.match(M.clearOtherFullscreenEval("a"), /tag = "-focus-now-fs"/)
  assert.match(M.clearManagedFullscreenEval("a", "fullscreen"), /action = "off"/)
  assert.equal(M.managedFullscreenModeOf(meta(win("a", 0, 0, 100, 100, { fullscreen: 2, fullscreenClient: 0 }))), "fullscreen")
  assert.equal(M.managedFullscreenModeOf(meta(win("a", 0, 0, 100, 100, { fullscreen: 1, fullscreenClient: 0 }))), "maximized")
  assert.equal(M.managedFullscreenModeOf(meta(win("a", 0, 0, 100, 100, { tags: ["focus-now-fs"] }))), "fullscreen")
  assert.equal(M.managedFullscreenModeOf(meta(win("a", 0, 0, 100, 100, { tags: ["focus-now-max"] }))), "maximized")
  assert.equal(M.managedFullscreenModeOf(meta(win("a", 0, 0, 100, 100, { fullscreen: 0 }))), "")
})

test("managed fullscreen states are reused only for the requested mode", () => {
  const maximized = meta(win("a", 0, 40, 500, 760, { fullscreen: 1, fullscreenClient: 1 }))
  const fullscreen = meta(win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 1 }))
  const coverMax = meta(win("a", 0, 40, 500, 760, { floating: true, tags: ["focus-now-max"] }))
  assert.equal(M.managedFullscreenApplies(maximized, "a", "maximized", "near", true), true)
  assert.equal(M.managedFullscreenApplies(maximized, "a", "maximized", "near", false), false)
  assert.equal(M.managedFullscreenApplies(maximized, "a", "maximized", "fullscreen", true), false)
  assert.equal(M.managedFullscreenApplies(fullscreen, "a", "fullscreen", "fullscreen", false), true)
  assert.equal(M.managedFullscreenApplies(fullscreen, "a", "fullscreen", "near", false), false)
  assert.equal(M.managedFullscreenApplies(coverMax, "a", "maximized", "near", true), true)
  const wa = { x: 0, y: 40, w: 1000, h: 760 }
  assert.match(M.setManagedMaximizedEval("a", wa), /window\.float/)
  // The eval re-counts live workspace windows before covering so a stale
  // clients snapshot cannot wrongly expand a window that has siblings.
  assert.match(M.setManagedMaximizedEval("a", wa), /get_workspace_windows/)
  assert.match(M.setManagedMaximizedEval("a", wa), /siblings <= 1/)
})

test("a focused window in a shared edge column resizes its own boundary", () => {
  const scaled = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1920, height: 1080, scale: 1.25, reserved: [0, 0, 0, 26], focused: true }
  ]))
  const devin = win("devin", 12, 12, 123, 814)
  const zen = win("zen", 149, 12, 1238, 814)
  const om = win("om", 1401, 12, 123, 120)
  const foot = win("foot", 1401, 146, 123, 680)
  const clients = clientMap(devin, zen, om, foot)
  const cfg85 = { ...cfg, widthMultiplier: 0.85, heightMultiplier: 0.85 }
  const footPlan = M.layoutOps(clients.foot, clients, scaled, cfg85)
  const omPlan = M.layoutOps(clients.om, clients, scaled, cfg85)
  assert.ok(footPlan.ops.some(op => op.address === "foot" && op.dx < 0 && op.candidate === 0))
  assert.ok(omPlan.ops.some(op => op.address === "om" && op.dx < 0 && op.candidate === 0))
  assert.ok(omPlan.ops.some(op => op.address === "om" && op.dy > 0 && op.candidate === 0))
})

test("stacked rows resize the focused row's own boundary", () => {
  const top = win("top", 12, 12, 1512, 80)
  const upper = win("upper", 12, 106, 1512, 80)
  const middle = win("middle", 12, 200, 1512, 532)
  const bottom = win("bottom", 12, 746, 1512, 80)
  const clients = clientMap(top, upper, middle, bottom)
  const stackedMonitors = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1536, height: 864, scale: 1, reserved: [0, 38, 0, 38], focused: true }
  ]))
  const cfg85 = { ...cfg, widthMultiplier: 0.85, heightMultiplier: 0.85 }
  const topPlan = M.layoutOps(clients.top, clients, stackedMonitors, cfg85)
  const upperPlan = M.layoutOps(clients.upper, clients, stackedMonitors, cfg85)
  const bottomPlan = M.layoutOps(clients.bottom, clients, stackedMonitors, cfg85)
  assert.ok(topPlan.ops.some(op => op.address === "top" && op.dy > 0 && op.candidate === 0))
  assert.ok(upperPlan.ops.some(op => op.address === "upper" && op.dy < 0 && op.candidate === 0))
  assert.ok(bottomPlan.ops.some(op => op.address === "bottom" && op.dy < 0 && op.candidate === 0))
  assert.ok(topPlan.ops.some(op => op.address === "middle" && op.dy < 0 && op.candidate > 0))
  assert.ok(M.layoutOps(clients.middle, clients, stackedMonitors, cfg85)
    .ops.some(op => op.address === "middle" && op.dy !== 0 && op.candidate === 0))
})

test("target completion tolerates compositor borders and gaps", () => {
  assert.equal(M.targetReached({ w: 1512, h: 532 }, { w: 1536, h: 532 }), true)
  assert.equal(M.targetReached({ w: 1200, h: 532 }, { w: 1536, h: 532 }), false)
})

test("the model exposes no layout-reordering dispatch", () => {
  assert.equal(M.moveToRootEval, undefined)
})

test("hover bridge handles floating-mode input changes without polling", () => {
  const install = M.installHoverBridgeEval(true)
  assert.match(install, /o\.workspace_mode = bridge\.wrapped_workspace_mode/)
  assert.match(install, /hl\.on\("workspace\.active"/)
  assert.match(install, /hl\.on\("monitor\.focused"/)
  assert.match(install, /omarchy-floating-workspace/)
  // The restore value is the user's own setting — only captured when the
  // live value differs from what the bridge applied, so an applied override
  // is never recorded as the user's choice and restored at uninstall.
  assert.match(install, /current ~= bridge\.applied_follow then bridge\.restore_follow_mouse = floats and 0 or current/)
  assert.match(install, /follow_mouse = 1/)
  assert.match(install, /mouse_refocus = false/)
  const uninstall = M.uninstallHoverBridgeEval(0, false)
  assert.match(uninstall, /subscription:remove/)
  assert.match(uninstall, /o\.workspace_mode = bridge\.workspace_mode/)
  assert.match(uninstall, /restore_follow = 0/)
  assert.match(uninstall, /elseif active_workspace_floats\(\) then restore_follow = 0/)
  assert.match(uninstall, /restore_refocus = false/)
  assert.match(uninstall, /restore_mouse_refocus ~= nil/)

  const tiledOnly = M.installHoverBridgeEval(false)
  assert.match(tiledOnly, /follow_mouse = \(active_workspace_floats\(\) and 0 or 1\)/)
  assert.doesNotMatch(tiledOnly, /follow_mouse = 1,/)

  const refocused = M.installHoverBridgeEval(true, true)
  assert.match(refocused, /mouse_refocus = true/)
})

test("state bridge refreshes only when the active window changes floating state", () => {
  const install = M.installStateBridgeEval("/opt/my quickshell", "/opt/my shell", true, 0.75, 0.6)

  assert.match(install, /bridge\.expand_enabled = true/)
  assert.match(install, /bridge\.width_multiplier = 0\.75/)
  assert.match(install, /bridge\.height_multiplier = 0\.6/)
  assert.match(install, /hl\.on\("window\.update_rules"/)
  assert.match(install, /bridge\.floating_states\[window\.address\] = current/)
  assert.match(install, /active\.address ~= window\.address/)
  assert.match(install, /focus_now_pop_restore/)
  assert.match(install, /deferred_refresh\(window\.address\)/)
  assert.match(install, /bridge\.deferred_refresh = deferred_refresh/)
  // The deferred path serves pop-restore markers and pop-tag gains — both
  // floating windows — so it must NOT route through refresh_if_active, whose
  // floating filter would drop exactly the refreshes it exists to deliver.
  assert.match(install, /hl\.timer\(function\(\) local active = hl\.get_active_window\(\); if not active or active\.address ~= address then return end; hl\.exec_cmd\(refresh_command\) end/)
  assert.match(install, /ipc call focus-now refresh/)
  assert.match(install, /'\/opt\/my quickshell' -p '\/opt\/my shell'/)
  assert.doesNotMatch(install, /while|sleep/)

  const uninstall = M.uninstallStateBridgeEval()
  assert.match(uninstall, /subscription:remove/)
  assert.match(uninstall, /focus_now_state_bridge", nil/)
})

test("floating hover monitor restores on leave and reports re-entry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "focus-now-hover-"))
  const activePath = path.join(dir, "active.json")
  const cursorPath = path.join(dir, "cursor.json")
  const evalsPath = path.join(dir, "evals.txt")
  const hyprctlPath = path.join(dir, "hyprctl")
  const focused = win("target", 100, 100, 200, 100, { floating: true })
  fs.writeFileSync(activePath, JSON.stringify(focused))
  fs.writeFileSync(cursorPath, JSON.stringify({ x: 0, y: 0 }))
  fs.writeFileSync(hyprctlPath, `#!/bin/sh
if [ "$1" = "-j" ] && [ "$2" = "activewindow" ]; then
  cat "$3"
elif [ "$1" = "-j" ] && [ "$2" = "cursorpos" ]; then
  cat "$4"
elif [ "$1" = "eval" ]; then
  printf '%s\\n' "$2" >> "$5"
fi
`.replace(/\$3/g, activePath).replace(/\$4/g, cursorPath).replace(/\$5/g, evalsPath))
  fs.chmodSync(hyprctlPath, 0o755)

  const child = spawn(process.execPath, [
    path.join(__dirname, "..", "hover-monitor.js"),
    "target",
    hyprctlPath,
    "floating:100:100:200:100"
  ], { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })

  const waitFor = needle => new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (output.includes(needle)) {
        clearInterval(timer)
        resolve()
      } else if (child.exitCode !== null || Date.now() - started > 3000) {
        clearInterval(timer)
        reject(new Error(`monitor did not emit ${needle}; output=${output}`))
      }
    }, 10)
  })

  try {
    await waitFor('"left"')
    const restoreEval = fs.readFileSync(evalsPath, "utf8")
    assert.match(restoreEval, /window\.resize/)
    assert.match(restoreEval, /window\.move/)

    fs.writeFileSync(cursorPath, JSON.stringify({ x: 150, y: 120 }))
    await waitFor('"entered"')

    fs.writeFileSync(activePath, JSON.stringify(win("other", 300, 100, 200, 100, { floating: true })))
    await waitFor('"inactive"')
    if (child.exitCode === null) await new Promise(resolve => child.once("exit", resolve))
  } finally {
    if (child.exitCode === null) child.kill()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("rotated monitors swap the pixel size before scaling", () => {
  // transform 1 (90°) on a 1600x2560 panel at scale 2: the logical surface
  // is 1280x800, not 800x1280 — the mode size must swap axes on odd
  // transforms before the scale division.
  const rotated = M.parseMonitors(JSON.stringify([
    { id: 0, x: 0, y: 0, width: 1600, height: 2560, scale: 2, transform: 1, reserved: [0, 0, 0, 26], focused: true }
  ]))
  assert.equal(rotated[0].w, 1280)
  assert.equal(rotated[0].h, 800)
  assert.equal(rotated[0].wa.w, 1280)
  assert.equal(rotated[0].wa.h, 800 - 26)
  // Even transforms (0/2) and flipped-normal keep the native orientation.
  for (const t of [0, 2, 4, 6]) {
    const flat = M.parseMonitors(JSON.stringify([
      { id: 0, x: 0, y: 0, width: 1600, height: 2560, scale: 2, transform: t, reserved: [0, 0, 0, 0], focused: true }
    ]))
    assert.equal(flat[0].w, 800, "transform " + t)
    assert.equal(flat[0].h, 1280, "transform " + t)
  }
  // Odd transforms (90/270, flipped or not) all swap.
  for (const t of [1, 3, 5, 7]) {
    const side = M.parseMonitors(JSON.stringify([
      { id: 0, x: 0, y: 0, width: 1600, height: 2560, scale: 2, transform: t, reserved: [0, 0, 0, 0], focused: true }
    ]))
    assert.equal(side[0].w, 1280, "transform " + t)
    assert.equal(side[0].h, 800, "transform " + t)
  }
})
