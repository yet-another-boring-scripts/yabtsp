// A settings file written under the old name (yaoofp-settings.json) is carried over to yabtsp-settings.json.
//   node --test tests/settings-migration.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "yabtsp-home-"))
const config = path.join(home, ".config", "opencode")
fs.mkdirSync(config, { recursive: true })
const legacy = JSON.stringify({ optimizationPreset: "save-tokens", ponytailLevel: "ultra" })
fs.writeFileSync(path.join(config, "yaoofp-settings.json"), legacy)
process.env.USERPROFILE = home // os.homedir() on Windows
process.env.HOME = home

test("the first load copies the old settings file to the new name and uses it", async () => {
  await import(pathToFileURL(path.resolve(import.meta.dirname, "../plugins/pack-dashboard.ts")).href)
  assert.equal(fs.readFileSync(path.join(config, "yabtsp-settings.json"), "utf8"), legacy)
  assert.ok(fs.existsSync(path.join(config, "yaoofp-settings.json")), "the old file is left in place")
})

test("an existing new file is never overwritten by the old one", async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "yabtsp-home2-"))
  const cfg = path.join(other, ".config", "opencode")
  fs.mkdirSync(cfg, { recursive: true })
  fs.writeFileSync(path.join(cfg, "yaoofp-settings.json"), legacy)
  fs.writeFileSync(path.join(cfg, "yabtsp-settings.json"), '{"optimizationPreset":"save-money"}')
  const { status } = (await import("node:child_process")).spawnSync(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../plugins/ponytail.ts")).href)})`], { env: { ...process.env, USERPROFILE: other, HOME: other } })
  assert.equal(status, 0)
  assert.equal(fs.readFileSync(path.join(cfg, "yabtsp-settings.json"), "utf8"), '{"optimizationPreset":"save-money"}')
  fs.rmSync(other, { recursive: true, force: true })
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
