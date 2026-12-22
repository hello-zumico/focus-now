import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { spawnSync } from "node:child_process"

const rootDir = fileURLToPath(new URL("../", import.meta.url))
const read = name => readFileSync(join(rootDir, name), "utf8")

test("explicit Omarchy float rules are not tiled back", () => {
  const source = read("columns.lua")
  const start = source.indexOf("local regex_compile_cache = {}")
  const end = source.indexOf("-- With popups-on-open", start)
  assert.notEqual(start, -1, "float-rule helper block missing")
  assert.notEqual(end, -1, "popup block end missing")
  const harness = read("tests/columns-float-rules.lua")
  const result = spawnSync("lua", ["-"], {
    encoding: "utf8",
    input: source.slice(start, end) + "\n" + harness,
  })
  assert.equal(result.status, 0, (result.stdout || "") + (result.stderr || ""))
  assert.match(result.stdout, /float-rule regression checks ok/)
})
