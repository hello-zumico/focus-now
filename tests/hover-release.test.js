const test = require("node:test")
const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const MONITOR = path.join(__dirname, "..", "hover-release.js")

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

const mockSource = `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args[0] === "-j") {
  const s = JSON.parse(fs.readFileSync(process.env.FOCUS_NOW_STATE, "utf8"))
  console.log(JSON.stringify(s[args[1]]))
  process.exit(0)
}
process.exit(0)
`

function fixture(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-hover-"))
  const hyprctl = path.join(dir, "hyprctl")
  const statePath = path.join(dir, "state.json")
  fs.writeFileSync(statePath, JSON.stringify(state))
  fs.writeFileSync(hyprctl, mockSource)
  fs.chmodSync(hyprctl, 0o755)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, statePath, hyprctl }
}

function setState(fx, patch) {
  const next = { ...JSON.parse(fs.readFileSync(fx.statePath, "utf8")), ...patch }
  fs.writeFileSync(fx.statePath, JSON.stringify(next))
}

function runMonitor(fx) {
  const child = spawn("node", [MONITOR, fx.hyprctl, "350"], {
    env: { ...process.env, FOCUS_NOW_STATE: fx.statePath, XDG_STATE_HOME: fx.dir }
  })
  let out = ""
  child.stdout.on("data", d => { out += String(d) })
  return {
    lines() { return out.trim().split("\n").filter(Boolean) },
    kill() { child.kill("SIGKILL") }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

const monitors = [{ id: 0, activeWorkspace: { id: 1 } }]

test("a popup covering a neighbor emits no hover steal", async t => {
  // Zen's context menu spills over B: the pointer is inside B's rect while
  // zen stays focused (the compositor hit-tests the popup as zen's). The
  // geometric pick for B must NOT emit — emitting focuses B and dismisses
  // the menu.
  const zen = win("zen", 0, 0, 500, 400)
  const b = win("b", 0, 410, 500, 400)
  const fx = fixture(t, {
    cursorpos: { x: 100, y: 500 },
    clients: [zen, b],
    activewindow: zen,
    monitors
  })
  const mon = runMonitor(fx)
  t.after(() => mon.kill())
  await sleep(500)
  assert.deepEqual(mon.lines(), [])
  // A genuine hover over B refocuses it via follow_mouse — but the focus
  // event itself drives the service's apply; the monitor emits nothing for
  // an unmoved pointer either way.
  setState(fx, { activewindow: b })
  await sleep(400)
  assert.deepEqual(mon.lines(), [])
})

test("hovering the focused window still emits", async t => {
  const zen = win("zen", 0, 0, 500, 400)
  const fx = fixture(t, {
    cursorpos: { x: 100, y: 200 },
    clients: [zen],
    activewindow: zen,
    monitors
  })
  const mon = runMonitor(fx)
  t.after(() => mon.kill())
  await sleep(400)
  assert.ok(mon.lines().some(l => l.includes('"hover":true') && l.includes('"address":"zen"')))
})

test("floating workspaces keep the geometric pick", async t => {
  // follow_mouse is off there — the emit carries the refocus.
  const zen = win("zen", 0, 0, 500, 400, { tags: ["omarchy-floating-workspace"] })
  const b = win("b", 0, 410, 500, 400, { floating: true })
  const fx = fixture(t, {
    cursorpos: { x: 100, y: 500 },
    clients: [zen, b],
    activewindow: zen,
    monitors
  })
  const mon = runMonitor(fx)
  t.after(() => mon.kill())
  await sleep(400)
  assert.ok(mon.lines().some(l => l.includes('"hover":true') && l.includes('"address":"b"')))
})
