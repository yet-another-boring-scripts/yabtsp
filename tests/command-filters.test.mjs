// Command-aware output filters: what they shorten, what they must keep, and the recovery file.
//   node --test tests/command-filters.test.mjs      (Node 22.18+ / 24+: runs the .ts plugin directly)
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

process.env.YABTSP_RAW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "yabtsp-raw-"))
const plugin = (await import(pathToFileURL(path.resolve(import.meta.dirname, "../plugins/command-filters.ts")).href)).default
const shorten = plugin.shorten

const gitLog = Array.from({ length: 40 }, (_, i) => [
  `commit ${(i + 1).toString(16).padStart(8, "a")}${"0".repeat(32)}`,
  "Author: Jane Dev <jane@example.com>",
  `Date:   Sat Nov ${(i % 28) + 1} 10:00:00 2026 +0200`,
  "",
  `    Fix issue number ${i} in the parser`,
  "    ",
  "    Longer body text that nobody needs when scanning history.",
  "",
].join("\n")).join("\n")

const diff = (() => {
  const out = ["diff --git a/src/app.ts b/src/app.ts", "index 1a2b3c4..5d6e7f8 100644", "--- a/src/app.ts", "+++ b/src/app.ts"]
  for (let h = 0; h < 6; h++) {
    out.push(`@@ -${h * 60 + 1},30 +${h * 60 + 1},31 @@ function f${h}() {`)
    for (let i = 0; i < 12; i++) out.push(` const unchanged_${h}_${i} = ${i}`)
    out.push(`-  const old_${h} = 1`, `+  const new_${h} = 2`, `+  const added_${h} = 3`)
    for (let i = 12; i < 24; i++) out.push(` const unchanged_${h}_${i} = ${i}`)
  }
  return out.join("\n")
})()

const pytest = [
  "============================= test session starts =============================",
  "platform linux -- Python 3.12.1, pytest-8.1.1",
  ...Array.from({ length: 140 }, (_, i) => `tests/test_mod.py::test_case_${i} PASSED${" ".repeat(10)}[ ${Math.round(i / 1.4)}%]`),
  "============================= 140 passed in 4.21s =============================",
].join("\n")

const cargo = [
  ...Array.from({ length: 90 }, (_, i) => `   Compiling crate-${i} v0.${i}.1`),
  "warning: unused variable `x` in src/main.rs:12",
  "    Finished dev [unoptimized + debuginfo] target(s) in 41.2s",
].join("\n")

test("git log becomes one line per commit and keeps every subject", () => {
  const r = shorten("git log", gitLog)
  assert.equal(r.rule, "git log")
  assert.ok(r.text.length < gitLog.length * 0.35, `${r.text.length} of ${gitLog.length}`)
  for (let i = 0; i < 40; i++) assert.match(r.text, new RegExp(`Fix issue number ${i} in the parser`))
  assert.match(r.text.split("\n")[0], /^aaaaaaa 2026-11-\d\d Jane Dev: Fix issue number 0/)
})

test("git log is recognised with -C <dir>, --no-pager and -c options in front", () => {
  for (const cmd of ["git -C /tmp/repo log -n 40", "git --no-pager log", "git -c core.pager=cat -C /x log --stat"]) assert.equal(shorten(cmd, gitLog)?.rule, "git log", cmd)
  assert.notEqual(shorten("echo git log", gitLog)?.rule, "git log")
})

test("git log with --oneline is left to the generic pass", () => {
  assert.equal(shorten("git log --oneline", gitLog)?.rule === "git log", false)
})

test("git diff keeps every changed line, file header and hunk position, drops context", () => {
  const r = shorten("git diff HEAD~1", diff)
  assert.equal(r.rule, "git diff")
  assert.ok(r.text.length < diff.length * 0.6)
  for (const l of diff.split("\n")) if (/^[-+@]/.test(l) || l.startsWith("diff --git")) assert.ok(r.text.includes(l), `lost: ${l}`)
  assert.ok(!r.text.includes("unchanged_3_5"))
})

test("a passing test run collapses pass lines but keeps the summary", () => {
  const r = shorten("python -m pytest -v", pytest)
  assert.equal(r.rule, "test run")
  assert.ok(r.text.length < pytest.length * 0.2)
  assert.match(r.text, /140 passed in 4\.21s/)
  assert.match(r.text, /140 lines: passing tests/)
})

test("a test run keeps a failing line even between passing ones", () => {
  const mixed = pytest.replace("test_case_70 PASSED", "test_case_70 FAILED")
  const r = shorten("pytest", mixed)
  assert.match(r.text, /test_case_70 FAILED/)
})

test("compile and download steps collapse, warnings stay", () => {
  const r = shorten("cargo build", cargo)
  assert.equal(r.rule, "build or install log")
  assert.match(r.text, /warning: unused variable `x`/)
  assert.match(r.text, /Finished dev/)
  assert.ok(r.text.length < cargo.length * 0.25)
})

test("long file listings keep head and tail with a count", () => {
  const ls = Array.from({ length: 400 }, (_, i) => `-rw-r--r-- 1 u g ${1000 + i} Nov 29 10:00 file_${i}.txt`).join("\n")
  const r = shorten("ls -la /var/data", ls)
  assert.equal(r.rule, "file listing")
  assert.match(r.text, /file_0\.txt/)
  assert.match(r.text, /file_399\.txt/)
  assert.match(r.text, /280 more entries omitted; all 400 entries: 400 \.txt/)
})

test("a truncated listing still answers a count by file type", () => {
  const find = Array.from({ length: 300 }, (_, i) => `assets/img/icon-${i}.${["png", "svg", "txt"][i % 3]}`).join("\n")
  const r = shorten("find assets -type f", find)
  assert.match(r.text, /all 300 entries: 100 \.png, 100 \.svg, 100 \.txt/)
})

test("big JSON keeps the structure and the first items", () => {
  const json = JSON.stringify({ total: 500, items: Array.from({ length: 500 }, (_, i) => ({ id: i, name: `item ${i}`, tags: ["a", "b"] })) })
  const r = shorten("curl -s https://api.example.com/items", json)
  assert.equal(r.rule, "json")
  assert.ok(r.text.length < json.length * 0.1)
  assert.match(r.text, /"total": 500/)
  assert.match(r.text, /497 more items/)
})

test("repeated lines and runaway lines are shortened for any command", () => {
  const out = `${"retrying connection\n".repeat(200)}${"x".repeat(3000)}\ndone`
  const r = shorten("./run.sh", out)
  assert.equal(r.rule, "repeated lines")
  assert.match(r.text, /retrying connection {2}\[×200\]/)
  assert.match(r.text, /…\[\+2700 chars\]/)
  assert.ok(r.text.endsWith("done"))
})

test("short output and outputs that do not shrink enough are untouched", () => {
  assert.equal(shorten("ls", "a\nb\nc"), null)
  const distinct = Array.from({ length: 200 }, (_, i) => `unique line ${i} with some content`).join("\n")
  assert.equal(shorten("./run.sh", distinct), null)
})

test("the hook rewrites a shell result, saves the raw text and reports savings", async () => {
  let hook
  const bumps = {}
  globalThis.__OPENCODE_PACK_BUS__ = { bump: (k, n = 1) => { bumps[k] = (bumps[k] || 0) + n }, getSettings: () => ({ rtkCompress: true }) }
  await plugin.setup({ tool: { hook: async (_name, cb) => { hook = cb } } })
  const event = { sessionID: "ses-1", tool: "shell", status: "completed", input: { command: "git log" }, result: { output: gitLog, content: gitLog } }
  hook(event)
  assert.ok(event.result.output.length < gitLog.length * 0.4)
  const m = /full output: (\S+?)\]/.exec(event.result.output)
  assert.ok(m, "footer points at the saved file")
  assert.equal(fs.readFileSync(m[1], "utf8"), gitLog)
  assert.equal(bumps.rtkCompressed, 1)
  assert.equal(bumps.charsSaved, gitLog.length - event.result.output.length)

  const other = { sessionID: "ses-1", tool: "read", status: "completed", input: {}, result: { output: gitLog } }
  hook(other)
  assert.equal(other.result.output, gitLog, "only shell results are touched")
  const failed = { sessionID: "ses-1", tool: "shell", status: "error", input: { command: "git log" }, result: { output: gitLog } }
  hook(failed)
  assert.equal(failed.result.output, gitLog, "failed commands are left as they are")
  const reopen = { sessionID: "ses-1", tool: "shell", status: "completed", input: { command: `cat ${m[1]}` }, result: { output: gitLog } }
  hook(reopen)
  assert.equal(reopen.result.output, gitLog, "a saved full output is shown as it is")
  globalThis.__OPENCODE_PACK_BUS__ = { getSettings: () => ({ rtkCompress: false }) }
  const off = { sessionID: "ses-1", tool: "shell", status: "completed", input: { command: "git log" }, result: { output: gitLog } }
  hook(off)
  assert.equal(off.result.output, gitLog, "rtkCompress off disables it")
})

test.after(() => fs.rmSync(process.env.YABTSP_RAW_DIR, { recursive: true, force: true }))
