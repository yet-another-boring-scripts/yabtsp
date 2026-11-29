// The /api/preset endpoint of the dashboard plugin, in a throwaway profile (it writes the settings file).
//   node --test tests/preset.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import test from "node:test"
import { pathToFileURL } from "node:url"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "yabtsp-preset-"))
process.env.USERPROFILE = home
process.env.HOME = home
const plugin = (await import(pathToFileURL(path.resolve(import.meta.dirname, "../plugins/pack-dashboard.ts")).href)).default
const noop = async () => {}
await plugin.setup({ location: { directory: home }, session: { hook: noop, get: async () => ({}) }, tool: { hook: noop }, command: { transform: noop } })
const handler = globalThis.__OPENCODE_PACK_HANDLER__

function post(url, payload) {
  return new Promise((resolve) => {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.url = url
    req.method = "POST"
    let status = 0
    handler(req, { writeHead: (s) => { status = s }, end: (c) => resolve({ status, body: JSON.parse(String(c || "{}")) }) })
  })
}

test("save-tokens switches to sliding pruning and caveman, and keeps other settings", async () => {
  const r = await post("/api/preset", { name: "save-tokens" })
  assert.equal(r.status, 200)
  assert.deepEqual([r.body.settings.optimizationPreset, r.body.settings.pruneMode, r.body.settings.ponytailLevel], ["save-tokens", "sliding", "caveman"])
  assert.equal(r.body.settings.autoTypecheck, true)
  assert.match(fs.readFileSync(path.join(home, ".config", "opencode", "yabtsp-settings.json"), "utf8"), /"save-tokens"/)
})

test("save-money switches back to batch pruning", async () => {
  const r = await post("/api/preset", { name: "save-money" })
  assert.deepEqual([r.body.settings.optimizationPreset, r.body.settings.pruneMode, r.body.settings.ponytailLevel], ["save-money", "batch", "full"])
})

test("an unknown preset is rejected and changes nothing", async () => {
  const r = await post("/api/preset", { name: "free-lunch" })
  assert.equal(r.status, 400)
  const state = JSON.parse(await new Promise((resolve) => handler({ url: "/api/state", method: "GET", on() {} }, { writeHead() {}, end: resolve })))
  assert.equal(state.settings.optimizationPreset, "save-money")
})

test("presets carry the Claude context cap; a panel save without it keeps the value; 0 turns it off", async () => {
  assert.equal((await post("/api/preset", { name: "save-tokens" })).body.settings.contextCap, 150000)
  assert.equal((await post("/api/preset", { name: "save-money" })).body.settings.contextCap, 200000)
  assert.equal((await post("/api/settings", { optimizationPreset: "custom", pruneMode: "batch" })).body.settings.contextCap, 200000)
  assert.equal((await post("/api/settings", { contextCap: 0 })).body.settings.contextCap, 0)
  assert.equal((await post("/api/settings", { contextCap: 10000 })).body.settings.contextCap, 60000)
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
