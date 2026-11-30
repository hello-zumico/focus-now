const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const APPLY = path.join(__dirname, "..", "apply.js")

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

const monitor = {
  id: 0,
  x: 0,
  y: 0,
  width: 1000,
  height: 800,
  scale: 1,
  reserved: [0, 40, 0, 0],
  focused: true
}

function fakeHyprctlSource() {
  return `#!/usr/bin/env node
const fs = require("node:fs")
const statePath = process.env.FOCUS_NOW_STATE
const logPath = process.env.FOCUS_NOW_LOG
const args = process.argv.slice(2)
function state() { return JSON.parse(fs.readFileSync(statePath, "utf8")) }
function save(next) { fs.writeFileSync(statePath, JSON.stringify(next)) }
function log(line) { fs.appendFileSync(logPath, line + "\\n") }
function targetAddress(code) {
  let match = String(code).match(/[cw]\\.address == "([^"]+)"/)
  if (match) return match[1]
  match = String(code).match(/window = "address:([^"]+)"/)
  return match ? match[1] : ""
}
function recalcComb(next) {
  const n = next.clients.length
  const ratios = next.combRatios
  const boxes = new Array(n)
  let x = 10
  let w = next.combSpan || 1516
  for (let depth = n - 1; depth >= 1; depth--) {
    const first = w / 2 * ratios[depth - 1]
    boxes[depth] = { x: x + first, w: w - first }
    w = first
  }
  boxes[0] = { x: x, w: w }
  for (let i = 0; i < n; i++) {
    const padL = i === 0 ? 2 : 7
    const padR = i === n - 1 ? 2 : 7
    next.clients[i].at = [Math.round(boxes[i].x + padL), next.clients[i].at[1]]
    next.clients[i].size = [Math.round(boxes[i].w - padL - padR), next.clients[i].size[1]]
  }
  next.combBoxes = boxes
}
function resizeComb(next, address, dx) {
  const index = next.clients.findIndex(w => w.address === address)
  if (index < 0 || !dx) return
  const splitIndex = index === 0 ? 0 : index - 1
  const n = next.clients.length
  let parentW = next.combSpan || 1516
  for (let depth = n - 1; depth > splitIndex + 1; depth--) {
    parentW = parentW / 2 * next.combRatios[depth - 1]
  }
  next.combRatios[splitIndex] = Math.max(0.1, Math.min(1.9, next.combRatios[splitIndex] + dx * 2 / parentW))
  recalcComb(next)
}
// An absolute resize on a tiled window asks the compositor for an exact
// size: dwindle solves the nearest split ratio for it. box[i].w for i>0 is
// parentW * (1 - r[i-1]/2) with parentW = span * Π r[k]/2 over k=i..n-2;
// box[0].w is the chain of firsts, span * Π r[k]/2 over k=0..n-2, so r[0]
// solves directly for its width.
function absResizeComb(next, address, targetW) {
  const index = next.clients.findIndex(w => w.address === address)
  if (index < 0) return
  const n = next.clients.length
  const span = next.combSpan || 1516
  const clamp = v => Math.max(0.1, Math.min(1.9, v))
  if (index === 0) {
    let outer = span
    for (let k = 1; k <= n - 2; k++) outer = outer * next.combRatios[k] / 2
    next.combRatios[0] = clamp(2 * targetW / outer)
  } else {
    let parentW = span
    for (let k = index; k <= n - 2; k++) parentW = parentW * next.combRatios[k] / 2
    next.combRatios[index - 1] = clamp(2 * (1 - targetW / parentW))
  }
  recalcComb(next)
}
function resizeClients(code) {
  const next = state()
  for (const match of String(code).matchAll(/window\\.resize\\(\\{ window = "address:([^"]+)", x = (-?\\d+), y = (-?\\d+), relative = (true|false) \\}\\)/g)) {
    if (next.ignoreResize) continue
    if (next.combRatios) {
      if (match[4] === "true") resizeComb(next, match[1], Number(match[2]))
      else absResizeComb(next, match[1], Number(match[2]))
      continue
    }
    const client = next.clients.find(w => w.address === match[1])
    if (!client) continue
    const dx = Number(match[2])
    const dy = Number(match[3])
    const floorW = (next.widthFloors || {})[client.address] || 1
    if (match[4] === "true") {
      client.size = [Math.max(floorW, client.size[0] + dx), Math.max(1, client.size[1] + dy)]
    } else {
      client.size = [Math.max(floorW, dx), Math.max(1, dy)]
    }
  }
  save(next)
}
function moveClients(code) {
  const next = state()
  for (const match of String(code).matchAll(/window\\.move\\(\\{ window = "address:([^"]+)", x = (-?\\d+), y = (-?\\d+), relative = false \\}\\)/g)) {
    const client = next.clients.find(w => w.address === match[1])
    if (client) client.at = [Number(match[2]), Number(match[3])]
  }
  save(next)
}
function fullscreenStates(code) {
  const next = state()
  const target = targetAddress(code)
  if (/target\\.fullscreen == 1|target\\.fullscreen == 2/.test(code)) {
    const client = next.clients.find(w => w.address === target)
    if (client) {
      client.fullscreen = 0
      client.fullscreenClient = 0
    }
  }
  if (/other\\.address ~= target\\.address/.test(code)) {
    const wsScoped = /other\\.workspace\\.id == target\\.workspace\\.id/.test(code)
    const targetWin = next.clients.find(w => w.address === target)
    const targetWs = targetWin && targetWin.workspace ? targetWin.workspace.id : undefined
    for (const client of next.clients) {
      if (client.address === target) continue
      if (!(client.fullscreen && client.fullscreenClient === 1)) continue
      if (wsScoped) {
        const clientWs = client.workspace ? client.workspace.id : undefined
        if (targetWs === undefined || clientWs !== targetWs) continue
      }
      client.fullscreen = 0
      client.fullscreenClient = 0
    }
  }
  if (/internal = 1, client = 1/.test(code)) {
    const client = next.clients.find(w => w.address === target)
    if (client) {
      // Simulate the eval's atomic sibling check: when it carries
      // get_workspace_windows, only maximize if the live state still shows
      // the target alone on its workspace.
      const ws = client.workspace && client.workspace.id
      const siblings = /siblings <= 1/.test(code)
        ? next.clients.filter(w => !w.floating && w.mapped !== false &&
            ws !== undefined && w.workspace && w.workspace.id === ws).length
        : 1
      if (siblings <= 1) {
        client.fullscreen = 1
        client.fullscreenClient = 1
      }
    }
  }
  if (/internal = 2, client = 1/.test(code)) {
    const client = next.clients.find(w => w.address === target)
    if (client) {
      client.fullscreen = 2
      client.fullscreenClient = 1
    }
  }
  save(next)
}
// Cover expansion: floating + exact rect + tags, plus the conditional clear
// effects inside the owned-check evals (they concatenate the address, so the
// scope is resolved from the find-pattern / other-scope markers instead).
function coverStates(code) {
  const next = state()
  const target = targetAddress(code)
  const t = next.clients.find(w => w.address === target)
  // The maximized eval gates its cover on an atomic sibling recount.
  if (/siblings <= 1/.test(code) && t) {
    const ws = t.workspace && t.workspace.id
    const siblings = next.clients.filter(w => !w.floating && w.mapped !== false &&
      ws !== undefined && w.workspace && w.workspace.id === ws).length
    if (siblings > 1) { save(next); return }
  }
  const legacyMode = String(code).match(/w\\.fullscreen == (\\d) and w\\.fullscreen_client == 1/)
  const owned = c => {
    const tags = c.tags || []
    if (tags.includes("focus-now-fs") || tags.includes("focus-now-max")) return true
    if (legacyMode) return c.fullscreen === Number(legacyMode[1]) && c.fullscreenClient === 1
    return c.fullscreen !== 0 && c.fullscreenClient === 1
  }
  for (const m of String(code).matchAll(/window\\.float\\(\\{ window = "address:([^"]+)", action = "on" \\}\\)/g)) {
    const c = next.clients.find(w => w.address === m[1])
    if (c) c.floating = true
  }
  for (const m of String(code).matchAll(/tag\\(\\{ window = "address:([^"]+)", tag = "\\+([^"]+)" \\}\\)/g)) {
    const c = next.clients.find(w => w.address === m[1])
    if (!c) continue
    c.tags = Array.isArray(c.tags) ? c.tags : []
    if (!c.tags.includes(m[2])) c.tags.push(m[2])
  }
  for (const m of String(code).matchAll(/tag\\(\\{ window = "address:([^"]+)", tag = "-([^"]+)" \\}\\)/g)) {
    const c = next.clients.find(w => w.address === m[1])
    if (c) c.tags = (c.tags || []).filter(x => x !== m[2])
  }
  const hasClear = /action = "off"|-focus-now-(fs|max)|fullscreen_state\\(\\{ internal = 0/.test(code)
  if (hasClear) {
    const otherScope = /other\\.address ~= target\\.address/.test(code)
    const ws = t && t.workspace && t.workspace.id
    const strips = [...String(code).matchAll(/tag = "-(focus-now-[^"]+)"/g)].map(m => m[1])
    for (const c of next.clients) {
      const inScope = otherScope
        ? (c.address !== target && ws !== undefined && c.workspace && c.workspace.id === ws)
        : (target ? c.address === target : true)
      if (!inScope || !owned(c)) continue
      if (/fullscreen_state/.test(code)) { c.fullscreen = 0; c.fullscreenClient = 0 }
      if (/action = "off"/.test(code)) c.floating = false
      if (strips.length) c.tags = (c.tags || []).filter(x => !strips.includes(x))
    }
  }
  save(next)
}
if (args[0] === "-j") {
  const next = state()
  const key = args[1]
  if (key === "activewindow") console.log(JSON.stringify(next.activewindow || {}))
  else if (key === "clients") {
    console.log(JSON.stringify(next.clients || []))
    // clientsBump: after N reads, a new window maps mid-apply — simulates the
    // snapshot-vs-live race the atomic sibling check guards against.
    if (next.clientsBump && next.clientsBumpClient) {
      next.clientsCalls = (next.clientsCalls || 0) + 1
      if (next.clientsCalls === next.clientsBump) next.clients.push(next.clientsBumpClient)
      save(next)
    }
  }
  else if (key === "activeworkspace") console.log(JSON.stringify(next.activeworkspace || {}))
  else if (key === "workspaces") console.log(JSON.stringify(next.workspaces || []))
  else if (key === "monitors") console.log(JSON.stringify(next.monitors || []))
  else if (key === "cursorpos") {
    if (Array.isArray(next.cursorSequence) && next.cursorSequence.length) {
      const cursor = next.cursorSequence.shift()
      save(next)
      console.log(JSON.stringify(cursor))
    } else {
      console.log(JSON.stringify(next.cursor || { x: 0, y: 0 }))
    }
  }
  process.exit(0)
}
if (args[0] === "getoption" && args[1] === "plugin:hyprbars:bar_height") {
  console.log(JSON.stringify({ int: state().barHeight === undefined ? 30 : state().barHeight }))
  process.exit(0)
}
if (args[0] === "eval" || args[0] === "dispatch") {
  const code = args[1]
  log(args[0] + " " + code)
  fullscreenStates(code)
  coverStates(code)
  resizeClients(code)
  moveClients(code)
  if (/bring_to_top/.test(code)) {
    const next = state()
    next.top = targetAddress(code)
    save(next)
  }
  const colresizes = [...String(code).matchAll(/layout\\("colresize ([^)]+)"\\)/g)].map(m => m[1])
  if (colresizes.length) {
    const next = state()
    next.colresizes = (next.colresizes || []).concat(colresizes)
    next.colresize = colresizes[colresizes.length - 1]
    save(next)
  }
  if (/layout\\("center"\\)/.test(code)) {
    const next = state()
    next.centered = true
    save(next)
  }
  if (/layout\\("movetoroot"\\)/.test(code)) {
    const next = state()
    next.movedToRoot = true
    save(next)
  }
  // Batched focus + togglesplit sequences are applied in order: a focus makes
  // the window active, a togglesplit flips the focused window's node — a
  // column sliver becomes a wide band and vice versa.
  let lastFocus = null
  for (const m of String(code).matchAll(/focus\\(\\{ window = "address:([^"]+)" \\}\\)|layout\\("togglesplit"\\)/g)) {
    const next = state()
    if (m[1]) {
      lastFocus = m[1]
      const c = next.clients.find(w => w.address === m[1])
      if (c) next.activewindow = c
    } else if (lastFocus) {
      const c = next.clients.find(w => w.address === lastFocus)
      if (c) c.size = c.size[1] > c.size[0] ? [1400, 32] : [40, 700]
    }
    save(next)
  }
  process.exit(0)
}
process.exit(1)
`
}

function fixture(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "focus-now-apply-"))
  const statePath = path.join(dir, "state.json")
  const logPath = path.join(dir, "calls.log")
  const hyprctl = path.join(dir, "hyprctl")
  fs.writeFileSync(statePath, JSON.stringify(state))
  fs.writeFileSync(logPath, "")
  fs.writeFileSync(hyprctl, fakeHyprctlSource())
  fs.chmodSync(hyprctl, 0o755)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { statePath, logPath, hyprctl }
}

function runApply(fixture, args) {
  const result = spawnSync(process.execPath, [APPLY, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      FOCUS_NOW_STATE: fixture.statePath,
      FOCUS_NOW_LOG: fixture.logPath,
      FOCUS_NOW_DEBUG: "",
      // Isolates apply.js's per-workspace columns read from the real
      // ~/.config/omarchy/focus-now.json.
      FOCUS_NOW_CONFIG: path.join(fixture.statePath, "..", "config.json"),
      FOCUS_NOW_POP_MARKS: path.join(fixture.statePath, "..", "pop-marks.json")
    }
  })
  assert.equal(result.status, 0, result.stderr)
  return {
    stdout: result.stdout.trim(),
    stderr: result.stderr,
    log: fs.readFileSync(fixture.logPath, "utf8"),
    state: JSON.parse(fs.readFileSync(fixture.statePath, "utf8"))
  }
}

function applyArgs(fx, focused, managedAddress = "", managedMode = "", mode = "near", includeFloating = false, sticky = false) {
  return [focused, "0.85", "0.85", includeFloating ? "1" : "0", "1", fx.hyprctl, managedAddress, managedMode, mode, sticky ? "1" : "0"]
}

function workspaceState(clients, extra = {}) {
  const active = extra.activewindow || clients[0] || {}
  const layouts = { "1": "dwindle" }
  for (const client of clients) {
    const ws = client.workspace
    if (ws && ws.tiledLayout) layouts[String(ws.id)] = ws.tiledLayout
  }
  if (extra.activeworkspace && extra.activeworkspace.tiledLayout) {
    layouts[String(extra.activeworkspace.id || 1)] = extra.activeworkspace.tiledLayout
  }
  const workspaces = Object.entries(layouts).map(([id, tiledLayout]) => ({
    id: Number(id),
    name: String(id),
    tiledLayout
  }))
  return {
    activewindow: active,
    activeworkspace: { id: 1, name: "1", tiledLayout: "dwindle", ...extra.activeworkspace },
    workspaces: extra.workspaces || workspaces,
    clients,
    monitors: [monitor],
    cursor: { x: 0, y: 0 },
    ...extra
  }
}

test("a stale focused address exits without compositor side effects", t => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "a"))
  // The bail payload unmarks the address in the service — a silent exit
  // would leave it "handled" and drop every real focus event for it.
  assert.equal(result.stdout, '{"address":"a","managed":"","bail":true}')
  assert.equal(result.log, "")
})

test("a focused apply clears the release freeze before emitting", t => {
  // Expansion follows focus, not the pointer: a deliberate focus change
  // (dock click, keybind) while the pointer sits off every window must
  // still expand. The apply lifts the hover-release freeze so its geometry
  // verbs are not dropped.
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: a }))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.match(result.log, /eval if focus_now_set_hover_release then focus_now_set_hover_release\(false\) end/)
})

test("a popped-out window expands to the floating share on focus", t => {
  const popped = win("popped", 0, 40, 500, 760, { tags: ["pop"], floating: true, pinned: true, workspace: { id: 42, name: "42" } })
  const sibling = win("sibling", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([popped, sibling], { activewindow: popped }))
  const result = runApply(fx, applyArgs(fx, "popped"))
  // Popped = managed floating: expands to the 0.85 share of the 1000x760
  // work area and emits no managed mode — nothing arms a leave-restore,
  // so the window holds its expanded rect until it is popped back in.
  assert.deepEqual(JSON.parse(result.stdout), { address: "popped", managed: "" })
  assert.match(result.log, /window\.resize/)
  const client = result.state.clients.find(w => w.address === "popped")
  assert.deepEqual(client.size, [850, 646])
})

test("a manually resized pop is never re-expanded", t => {
  const popped = win("popped", 0, 40, 500, 760, { tags: ["pop"], floating: true, pinned: true, workspace: { id: 42, name: "42" } })
  const fx = fixture(t, workspaceState([popped], { activewindow: popped }))
  runApply(fx, applyArgs(fx, "popped"))
  // User resizes the expanded pop down — the mark's seed-vs-target check
  // must read it as user sizing, not script settle, and leave it alone.
  const resized = JSON.parse(fs.readFileSync(fx.statePath, "utf8"))
  resized.clients.find(w => w.address === "popped").size = [600, 400]
  fs.writeFileSync(fx.statePath, JSON.stringify(resized))
  fs.writeFileSync(fx.logPath, "")
  const second = runApply(fx, applyArgs(fx, "popped"))
  assert.equal(second.log.includes("window.resize"), false, second.log)
  assert.deepEqual(second.state.clients.find(w => w.address === "popped").size, [600, 400])
})

test("a user-owned fullscreen state is preserved", t => {
  const a = win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 2 })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "fullscreen", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.equal(result.log, "")
})

test("a managed maximized single window is idempotent in near mode", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "maximized", "near"))
  assert.equal(result.stdout, '{"address":"a","managed":"maximized"}')
  // No re-cover churn for an already-covered target.
  assert.doesNotMatch(result.log, /tag = "\+focus-now-max"/)
  assert.equal(result.state.clients[0].floating, true)
  assert.ok(result.state.clients[0].tags.includes("focus-now-max"))
})

test("a managed maximized window clears before tiled expansion when siblings appear", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const b = win("b", 800, 40, 200, 760)
  const fx = fixture(t, workspaceState([a, b]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "maximized", "near"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.match(result.log, /action = "off"/)
  assert.match(result.log, /-focus-now-max/)
  assert.equal(result.state.clients[0].floating, false)
  assert.deepEqual(result.state.clients[0].tags, [])
  assert.match(result.log, /window\.resize/)
})

test("a managed fullscreen window is idempotent in fullscreen mode", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "fullscreen", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":"fullscreen"}')
  assert.match(result.log, /window\.float/)
  assert.match(result.log, /tag = "\+focus-now-fs"/)
  // The clear-others eval always carries an `action = "off"` literal guarded
  // at runtime — the target itself must never be addressed by an unfloat.
  assert.doesNotMatch(result.log, /window = "address:a", action = "off"/)
  assert.equal(result.state.clients[0].floating, true)
  assert.ok(result.state.clients[0].tags.includes("focus-now-fs"))
})

test("fullscreen mode leaves an unmanaged floating window at the user's rect", t => {
  // Floating windows are the user's — fullscreen mode must not cover them
  // (the clear would steal the float) nor hover-expand them into managed
  // state no marker can identify.
  const a = win("a", 200, 200, 640, 400, { floating: true })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.doesNotMatch(result.log, /tag = "\+focus-now-fs"/)
  assert.equal(result.state.clients[0].floating, true)
  assert.deepEqual(result.state.clients[0].size, [640, 400])
})

test("fullscreen mode releases a popped window without stealing its float", t => {
  // SUPER+O pins and +pops — a hard user boundary. The cover tags withdraw
  // (no more borderless unknown state) but the float and pin are the pop
  // script's to manage.
  const a = win("a", 0, 0, 1000, 800, { floating: true, pinned: true, tags: ["pop", "focus-now-fs"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.deepEqual(result.state.clients[0].tags, ["pop"])
  assert.equal(result.state.clients[0].floating, true)
})

test("fullscreen mode restores a failed pop to floating", t => {
  // SUPER+O on a covered window unfurls the float first, leaving a tiled,
  // pinned, still-fs-tagged window — the failed pop. Strip the stale tag
  // and re-float so it lands as the pop the user asked for.
  const a = win("a", 0, 0, 1000, 800, { pinned: true, tags: ["pop", "focus-now-fs"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.deepEqual(result.state.clients[0].tags, ["pop"])
  // The refloat dispatch resolves its window lua-side (concatenated
  // address) — assert the eval carries the guarded pop restore.
  assert.match(result.log, /if popped then/)
})

test("fullscreen mode re-floats a failed pop whose cover tag was already stripped", t => {
  // The service's release probe can beat the apply to the tag strip: the
  // residue is a tiled window carrying only the pop tag (pin can't survive
  // on a tile). The release eval must still run to re-float it.
  const a = win("a", 0, 0, 1000, 800, { tags: ["pop"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.match(result.log, /if popped then/)
})

test("an unpinned floating pop is only re-pinned under the restore marker", t => {
  // The pop script's pop-back is unpin → unfloat → -pop. An apply landing
  // between unpin and unfloat sees a floating, unpinned, pop-tagged window —
  // re-pinning it resurrects the pop the user just removed (SUPER+O
  // ping-pongs between two red-bordered states). The repin must stay gated
  // behind focus_now_pop_restore, which only our own refloat sets.
  const a = win("a", 0, 0, 1000, 800, { floating: true, pinned: false, tags: ["pop"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.match(result.log, /not w\.pinned and restoring\[key\]/)
  // The marker must be set when we refloat a failed pop, and cleared once
  // the pop is complete — a stale marker would make every later unpin look
  // like our restore.
  assert.match(result.log, /not w\.floating then restoring\[key\] = true/)
  assert.match(result.log, /restoring\[key\] = nil/)
})

test("fullscreen mode upgrades a managed maximized window without toggling", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "maximized", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":"fullscreen"}')
  // The cover re-asserts in place: the maximized tag swaps for the
  // fullscreen one without an unfloat in between.
  assert.doesNotMatch(result.log, /window = "address:a", action = "off"/)
  assert.match(result.log, /tag = "\+focus-now-fs"/)
  assert.match(result.log, /tag = "-focus-now-max"/)
  assert.equal(result.state.clients[0].floating, true)
  assert.ok(result.state.clients[0].tags.includes("focus-now-fs"))
  assert.ok(!result.state.clients[0].tags.includes("focus-now-max"))
})

test("near mode clears managed fullscreen before proportional expansion", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b]))
  const result = runApply(fx, applyArgs(fx, "a", "a", "fullscreen", "near"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.match(result.log, /action = "off"/)
  assert.match(result.log, /-focus-now-fs/)
  assert.equal(result.state.clients[0].floating, false)
  assert.deepEqual(result.state.clients[0].tags, [])
})

test("the only tiled workspace window is maximized through the cover mechanism", t => {
  const a = win("a", 200, 200, 500, 500)
  const fx = fixture(t, workspaceState([a]))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.equal(result.stdout, '{"address":"a","managed":"maximized"}')
  assert.match(result.log, /tag = "\+focus-now-max"/)
  assert.match(result.log, /action = "on"/)
  const c = result.state.clients[0]
  assert.equal(c.floating, true)
  assert.ok(c.tags.includes("focus-now-max"))
  assert.deepEqual(c.at, [0, 40])
  assert.deepEqual(c.size, [1000, 760])
})

test("a tiled window is still treated as alone when floating windows are excluded", t => {
  const a = win("a", 0, 40, 500, 760)
  const floating = win("float", 200, 200, 200, 100, { floating: true })
  const fx = fixture(t, workspaceState([a, floating]))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.equal(result.stdout, '{"address":"a","managed":"maximized"}')
  assert.match(result.log, /tag = "\+focus-now-max"/)
})
test("a stale lone-window snapshot does not maximize when a sibling mapped mid-apply", t => {
  // The clients snapshot can lag the compositor: a second window maps between
  // the snapshot that decides "only window" and the maximize dispatch. The
  // eval's atomic sibling check must veto it, and the window falls through to
  // a normal tiled apply instead of being recorded as managed.
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a], { clientsBump: 2, clientsBumpClient: b }))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.equal(result.state.clients[0].fullscreen, 0)
  assert.equal(result.state.clients[0].fullscreenClient, 0)
  // The normal tiled apply still ran for the two windows.
  assert.match(result.log, /window\.resize|splitratio|preselect/)
})

test("scrolling layout applies the column share without a redundant center", t => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], {
    activeworkspace: { tiledLayout: "scrolling" }
  }))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  // The focused column free-fills the remainder after the sibling collapses:
  // a fixed multiplier share would leave dead space at the viewport edge —
  // scrolling does not stretch columns to fill the monitor.
  assert.equal(result.state.colresize, "0.943")
  assert.equal(result.state.centered, undefined)
})

test("a special workspace's layout wins over the reported active workspace", t => {
  const scratch = { id: -98, name: "special:scratchpad" }
  const a = win("a", 27, 12, 734, 814, { workspace: scratch })
  const b = win("b", 775, 12, 734, 814, { workspace: scratch })
  const fx = fixture(t, workspaceState([a, b], {
    activewindow: a,
    workspaces: [
      { id: 1, name: "1", tiledLayout: "dwindle" },
      { id: -98, name: "special:scratchpad", tiledLayout: "scrolling" }
    ]
  }))
  const result = runApply(fx, applyArgs(fx, "a"))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.equal(result.state.colresize, "0.943")
  assert.equal(result.state.centered, undefined)
})

test("the screensaver overlay exits without emitting or touching managed state", t => {
  const saver = win("saver", 0, 0, 1000, 800, {
    class: "org.omarchy.screensaver",
    workspace: { id: -97, name: "special:screensaver-eDP-1" }
  })
  const managed = win("managed", 0, 0, 1000, 760, { fullscreen: 1, fullscreenClient: 1 })
  const fx = fixture(t, workspaceState([saver, managed], {
    activewindow: saver,
    workspaces: [
      { id: 1, name: "1", tiledLayout: "dwindle" },
      { id: -97, name: "special:screensaver-eDP-1", tiledLayout: "dwindle" }
    ]
  }))
  const result = runApply(fx, applyArgs(fx, "saver", "managed", "maximized", "near"))
  assert.equal(result.stdout, "")
  assert.equal(result.log, "")
  const kept = result.state.clients.find(w => w.address === "managed")
  assert.equal(kept.fullscreen, 1)
  assert.equal(kept.fullscreenClient, 1)
})

test("floating windows are skipped when includeFloating is off", t => {
  const a = win("a", 100, 100, 200, 100, { floating: true })
  const fx = fixture(t, workspaceState([a], { cursor: { x: 150, y: 150 } }))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "near", false))
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.match(result.log, /other\.fullscreen_client == 1/)
  assert.doesNotMatch(result.log, /window\.resize|window\.move|movetoroot/)
})

test("hovered floating windows expand, move into the work area, and raise", t => {
  const a = win("a", 900, 650, 200, 100, { floating: true })
  const fx = fixture(t, workspaceState([a], { cursor: { x: 950, y: 700 } }))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "near", true))
  assert.equal(result.stdout, '{"address":"a","managed":"floating:900:650:200:100"}')
  assert.match(result.log, /window\.resize/)
  assert.match(result.log, /window\.move/)
  assert.match(result.log, /bring_to_top/)
  assert.equal(result.state.top, "a")
  assert.deepEqual(result.state.clients[0].size, [850, 646])
  assert.deepEqual(result.state.clients[0].at, [150, 154])
})

test("a previously managed floating window restores before the new one expands", t => {
  const previous = win("previous", 900, 650, 850, 646, { floating: true })
  const current = win("current", 100, 100, 200, 100, { floating: true })
  const fx = fixture(t, workspaceState([previous, current], {
    activewindow: current,
    cursor: { x: 150, y: 120 }
  }))
  const result = runApply(fx, applyArgs(
    fx,
    "current",
    "previous",
    "floating:900:650:200:100",
    "near",
    true
  ))
  assert.equal(result.stdout, '{"address":"current","managed":"floating:100:100:200:100"}')
  const previousCall = result.log.indexOf('address:previous')
  const currentCall = result.log.indexOf('address:current')
  assert.ok(previousCall >= 0)
  assert.ok(currentCall > previousCall)
  assert.match(result.log, /address:previous", x = 200, y = 100/)
  assert.match(result.log, /address:current", x = 850, y = 646/)
  assert.deepEqual(result.state.clients[0].size, [200, 100])
  assert.deepEqual(result.state.clients[0].at, [900, 650])
})

test("a skipped floating reapply preserves its saved original rectangle", t => {
  const a = win("a", 100, 100, 850, 646, { floating: true })
  const fx = fixture(t, workspaceState([a], { cursor: { x: 20, y: 20 } }))
  const result = runApply(fx, applyArgs(
    fx,
    "a",
    "a",
    "floating:100:100:200:100",
    "near",
    true
  ))
  assert.equal(result.stdout, '{"address":"a","managed":"floating:100:100:200:100"}')
  assert.match(result.log, /other\.fullscreen_client == 1/)
  assert.doesNotMatch(result.log, /window\.resize|window\.move|movetoroot/)
})

test("a floating window expands when the pointer enters during the hover grace", t => {
  const a = win("a", 100, 100, 200, 100, { floating: true })
  const fx = fixture(t, workspaceState([a], {
    cursorSequence: [
      { x: 20, y: 20 },
      { x: 150, y: 150 }
    ]
  }))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "near", true))
  assert.equal(result.stdout, '{"address":"a","managed":"floating:100:100:200:100"}')
  assert.match(result.log, /address:a", x = 850, y = 646/)
})

test("fullscreen mode clears other fullscreen windows but keeps the target managed", t => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760, { fullscreen: 2, fullscreenClient: 1 })
  const fx = fixture(t, workspaceState([a, b]))
  const result = runApply(fx, applyArgs(fx, "a", "", "", "fullscreen"))
  assert.equal(result.stdout, '{"address":"a","managed":"fullscreen"}')
  assert.match(result.log, /other\.address ~= target\.address/)
  assert.equal(result.state.clients[0].floating, true)
  assert.ok(result.state.clients[0].tags.includes("focus-now-fs"))
  assert.equal(result.state.clients[1].fullscreen, 0)
  assert.equal(result.state.clients[1].fullscreenClient, 0)
})

test("sticky fullscreen keeps the previous managed fullscreen window", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "fullscreen", "fullscreen", false, true))
  assert.equal(result.stdout, '{"address":"b","managed":"fullscreen"}')
  assert.doesNotMatch(result.log, /other\.address ~= target\.address/)
  const ca = result.state.clients[0]
  const cb = result.state.clients[1]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-fs"))
  assert.equal(cb.floating, true)
  assert.ok(cb.tags.includes("focus-now-fs"))
})

test("non-sticky fullscreen clears the previous managed fullscreen window", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "fullscreen", "fullscreen"))
  assert.equal(result.stdout, '{"address":"b","managed":"fullscreen"}')
  const ca = result.state.clients[0]
  assert.equal(ca.floating, false)
  assert.deepEqual(ca.tags, [])
  const cb = result.state.clients[1]
  assert.equal(cb.floating, true)
  assert.ok(cb.tags.includes("focus-now-fs"))
})

test("sticky fullscreen preserves user-owned fullscreen windows", t => {
  const a = win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 2 })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "b", "", "", "fullscreen", false, true))
  assert.equal(result.stdout, '{"address":"b","managed":"fullscreen"}')
  assert.equal(result.state.clients[0].fullscreen, 2)
  assert.equal(result.state.clients[0].fullscreenClient, 2)
  const cb = result.state.clients[1]
  assert.equal(cb.floating, true)
  assert.ok(cb.tags.includes("focus-now-fs"))
})

test("sticky fullscreen does not preserve managed fullscreen in near mode", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "fullscreen", "near", false, true))
  assert.match(result.log, /action = "off"/)
  assert.match(result.log, /-focus-now-fs/)
  assert.equal(result.state.clients[0].floating, false)
  assert.deepEqual(result.state.clients[0].tags, [])
})

test("refocusing a sticky fullscreen window re-tracks it as managed", t => {
  // A stale real-fs window left by an older version is adopted and migrated
  // to the geometric cover: the fs flag drops and the tag takes ownership.
  const a = win("a", 0, 40, 500, 760, { fullscreen: 2, fullscreenClient: 1 })
  const b = win("b", 500, 40, 500, 760, { fullscreen: 2, fullscreenClient: 1 })
  const fx = fixture(t, workspaceState([a, b], { activewindow: a }))
  const result = runApply(fx, applyArgs(fx, "a", "b", "fullscreen", "fullscreen", false, true))
  assert.equal(result.stdout, '{"address":"a","managed":"fullscreen"}')
  const ca = result.state.clients[0]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-fs"))
  assert.equal(result.state.clients[1].fullscreen, 2)
  assert.equal(result.state.clients[1].fullscreenClient, 1)
})

test("near mode leaves managed fullscreen on other workspaces alone", t => {
  const a = win("a", 0, 0, 1000, 800, { floating: true, tags: ["focus-now-fs"] })
  const b = win("b", 0, 40, 500, 760, { workspace: { id: 2, name: "2" } })
  const fx = fixture(t, workspaceState([a, b], {
    activewindow: b,
    activeworkspace: { id: 2, name: "2" }
  }))
  const result = runApply(fx, applyArgs(fx, "b"))
  const ca = result.state.clients[0]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-fs"))
})

test("a managed window on another workspace keeps its state", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const b = win("b", 0, 40, 500, 760, { workspace: { id: 2, name: "2" } })
  const fx = fixture(t, workspaceState([a, b], {
    activewindow: b,
    activeworkspace: { id: 2, name: "2" }
  }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "maximized", "near"))
  assert.doesNotMatch(result.log, /window = "address:a", action = "off"/)
  const ca = result.state.clients[0]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-max"))
})

test("a managed window on the same workspace is still cleared", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { activewindow: b }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "maximized", "near"))
  assert.match(result.log, /action = "off"/)
  assert.match(result.log, /-focus-now-max/)
  assert.equal(result.state.clients[0].floating, false)
  assert.deepEqual(result.state.clients[0].tags, [])
})

test("a cross-workspace apply stays silent so managed tracking survives", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const b = win("b", 0, 40, 500, 760, { workspace: { id: 2, name: "2" } })
  const fx = fixture(t, workspaceState([a, b], {
    activewindow: b,
    activeworkspace: { id: 2, name: "2" }
  }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "maximized", "near"))
  assert.equal(result.stdout, "")
  const ca = result.state.clients[0]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-max"))
  const cb = result.state.clients[1]
  assert.equal(cb.floating, true)
  assert.ok(cb.tags.includes("focus-now-max"))
})

test("a cross-workspace multi-window apply also stays silent", t => {
  const a = win("a", 0, 40, 1000, 760, { floating: true, tags: ["focus-now-max"] })
  const scratch = { id: -98, name: "special:scratchpad" }
  const b = win("b", 0, 40, 400, 760, { workspace: scratch })
  const c = win("c", 400, 40, 400, 760, { workspace: scratch })
  const fx = fixture(t, workspaceState([a, b, c], {
    activewindow: b,
    workspaces: [
      { id: 1, name: "1", tiledLayout: "dwindle" },
      { id: -98, name: "special:scratchpad", tiledLayout: "dwindle" }
    ]
  }))
  const result = runApply(fx, applyArgs(fx, "b", "a", "maximized", "near"))
  assert.equal(result.stdout, "")
  const ca = result.state.clients[0]
  assert.equal(ca.floating, true)
  assert.ok(ca.tags.includes("focus-now-max"))
})
test("a non-converging layout never reorders windows", t => {
  const a = win("a", 0, 40, 500, 760)
  const b = win("b", 500, 40, 500, 760)
  const fx = fixture(t, workspaceState([a, b], { ignoreResize: true }))
  const result = runApply(fx, applyArgs(fx, "a"))
  // A non-converging layout that carries no real damage requests no retry —
  // cosmetic residue is left where the single resize batch landed it — and
  // nothing may reorder to get there.
  assert.equal(result.stdout, '{"address":"a","managed":""}')
  assert.equal(result.state.movedToRoot, undefined)
  assert.doesNotMatch(result.log, /movetoroot/)
})

test("nested dwindle comb expands every window in place and collapses all siblings to floor", t => {
  const a = win("a", 12, 12, 181, 814)
  const b = win("b", 207, 12, 175, 814)
  const c = win("c", 396, 12, 365, 814)
  const d = win("d", 775, 12, 749, 814)
  const initial = workspaceState([a, b, c, d], {
    monitors: [{ id: 0, x: 0, y: 0, width: 1536, height: 864, scale: 1, reserved: [0, 38, 0, 0], focused: true }],
    combRatios: [1.0, 1.0, 1.0],
    combSpan: 1516
  })
  const fx = fixture(t, initial)
  for (let step = 0; step < 6; step++) {
    const focused = ["a", "b", "c", "d", "a", "d"][step]
    const current = JSON.parse(fs.readFileSync(fx.statePath, "utf8"))
    current.activewindow = current.clients.find(w => w.address === focused)
    fs.writeFileSync(fx.statePath, JSON.stringify(current))
    fs.writeFileSync(fx.logPath, "")
    const args = [focused, "0.95", "0.95", "0", "1", fx.hyprctl, "", "", "near", "0"]
    const result = runApply(fx, args)
    assert.equal(result.stdout, `{"address":"${focused}","managed":""}`)
    // Expansion never slides or reparents windows: when a sibling's clamps
    // cannot deliver collapseSize on the column axis, the band fallback
    // switches the workspace to the flat rows layout instead.
    assert.doesNotMatch(result.log, /movetoroot|window\.swap/)
    if (step > 0) {
      const resizeBatches = result.log.trim().split("\n").filter(line => line.includes("window.resize"))
      assert.ok(resizeBatches.length <= 6, `warm-cache transition ${focused} ran without rebound (${resizeBatches.length} batches)`)
    }
    const clients = result.state.clients
    for (let i = 0; i < clients.length - 1; i++) {
      assert.ok(clients[i].at[0] < clients[i + 1].at[0], `order preserved for ${focused}`)
    }
    for (const client of clients) {
      if (client.address === focused) {
        // Single-shot pins free what each leaf's parent region allows — on a
        // nested comb the focused window absorbs the remainder (≥~73% share),
        // and no second op may chase the residue or it would re-inflate the
        // sibling pins.
        assert.ok(client.size[0] >= 1000, `focused ${focused} expanded (${client.size[0]})`)
      } else {
        // Single-shot absolute pins land where dwindle's ratio clamps allow —
        // a leaf nested under a small parent region can't be pinned below its
        // box, and leaves sharing a split ratio overwrite each other's pin,
        // so nested siblings hold a stable residue rather than the exact
        // floor. Collapsed substantially, never mid-apply iterative noise.
        assert.ok(client.size[0] >= 28 && client.size[0] <= 110,
          `sibling ${client.address} collapsed toward floor (${client.size[0]}) when ${focused} focused`)
      }
    }
    if (focused === "d") {
      const collapsed = clients.filter(w => w.address !== "d").map(w => w.size[0])
      assert.ok(Math.max(...collapsed) <= 110,
        `all collapsed siblings under residue bound when d focused: ${collapsed.join(",")}`)
    }
  }

  // A repeat apply on the converged state should be nearly free — no resize
  // rebound from the main pass and a no-op from the sliver equalizer.
  fs.writeFileSync(fx.logPath, "")
  const warmResult = runApply(fx, ["d", "0.95", "0.95", "0", "1", fx.hyprctl, "", "", "near", "0"])
  const warmBatches = warmResult.log.trim().split("\n").filter(line => line.includes("window.resize"))
  assert.ok(warmBatches.length <= 1, `converged state reapply was cheap (${warmBatches.length} batches)`)

  // Custom collapseSize (e.g. 90px) holds every collapsed sibling near 90px —
  // pins request the leaf's split-region size, so a window's own box lands
  // under target by the gap pad, and the two leaves sharing the outermost
  // split can't both reach target: one carries the clamp residue.
  const customResult = runApply(fx, ["d", "0.95", "0.95", "0", "1", fx.hyprctl, "", "", "near", "0", "90"])
  const customCollapsed = customResult.state.clients.filter(w => w.address !== "d").map(w => w.size[0])
  for (const w of customCollapsed) {
    assert.ok(w >= 76 && w <= 160, `custom collapseSize=90 applied (${w})`)
  }
})

test("a collapsed column pinned above the collapse size keeps its comb orientation", t => {
  // A pinned-but-visible column under an x-split is a correctly-oriented comb
  // member — flipping it to a band re-nests the tree, which the repair ladder
  // then flattens back into columns, oscillating forever. Wrong size is
  // convergence residue: the leaf must stay put.
  const a = win("a", 12, 40, 1300, 760)
  const pinned = win("s1", 1330, 40, 62, 760)
  const normal = win("s2", 1400, 40, 37, 760)
  const fx = fixture(t, workspaceState([a, pinned, normal], {
    widthFloors: { s1: 62 },
    monitors: [{ id: 0, x: 0, y: 0, width: 1536, height: 864, scale: 1, reserved: [0, 38, 0, 0], focused: true }]
  }))
  const result = runApply(fx, ["a", "0.95", "0.95", "0", "1", fx.hyprctl, "", "", "near", "0", "32"])
  const splits = result.log.trim().split("\n").filter(line => line.includes("togglesplit"))
  assert.equal(splits.length, 0, `no togglesplit for a comb member: ${result.log}`)
  const after = result.state.clients.find(w => w.address === "s1")
  assert.ok(after.size[1] > after.size[0], `pinned sliver stayed a column (${after.size.join("x")})`)
})
