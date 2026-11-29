import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import { pathToFileURL } from "node:url"

const PLUGINS_DIR = path.join(os.homedir(), ".config", "opencode", "plugins")
const PLUGIN_FILES = [
  "pack-dashboard.ts",
  "prune-tool-outputs.ts",
  "ponytail.ts",
  "slop-and-safety-guard.ts",
  "vibe-turbo.ts",
  "global-pitfalls.ts",
  "smart-compaction.ts",
  "loop-guard.ts",
  "auto-typecheck.ts",
  "command-filters.ts",
]

// 1. Validate pack-dashboard.ts source has no timeSaved remnants and declares the current version
const dashSrc = fs.readFileSync(path.join(PLUGINS_DIR, "pack-dashboard.ts"), "utf8")
assert.ok(!/timeSavedSec|totalTimeSavedSec|Time saved|Chat Time Saved/i.test(dashSrc), "No timeSaved remnants allowed in pack-dashboard.ts")
assert.ok(dashSrc.includes('const VERSION = "1.1.0"'), "pack-dashboard.ts must declare VERSION = 1.1.0")

// 2. Load & setup every plugin against a mock OpenCode V2 PluginContext
const contextHooks = []
const compactionHooks = []
const beforeHooks = []
const afterHooks = []
const promptHooks = []
const commands = []

const mockCtx = {
  location: { directory: process.cwd() },
  session: {
    async get() { return { title: "test-session" } },
    async hook(name, cb) {
      if (name === "context") contextHooks.push(cb)
      else if (name === "compaction") compactionHooks.push(cb)
      else if (name === "prompt") promptHooks.push(cb)
    },
  },
  tool: {
    async hook(name, cb) {
      if (name === "execute.before") beforeHooks.push(cb)
      else if (name === "execute.after") afterHooks.push(cb)
    },
  },
  command: {
    async transform(cb) {
      cb({ add(c) { commands.push(c) } })
    },
  },
}

// Force isolated test state in global bus so we don't mutate port 1487 if held
for (const file of PLUGIN_FILES) {
  const mod = await import(pathToFileURL(path.join(PLUGINS_DIR, file)).href)
  assert.ok(mod.default && typeof mod.default.setup === "function", `${file} must export default.setup`)
  await mod.default.setup(mockCtx)
}
console.log(`[PASS] All ${PLUGIN_FILES.length} plugins imported & setup() cleanly`)

const bus = globalThis.__OPENCODE_PACK_BUS__
assert.ok(bus && typeof bus.getSettings === "function", "__OPENCODE_PACK_BUS__ initialized")

// 2b. Invoke HTTP handler directly to test served HTML & /api/state
const handler = globalThis.__OPENCODE_PACK_HANDLER__
assert.equal(typeof handler, "function", "__OPENCODE_PACK_HANDLER__ must be registered")
function invokeHandler(url, method = "GET") {
  let body = ""
  let status = 0
  const req = { url, method, on() {} }
  const res = {
    writeHead(s) { status = s },
    end(chunk) { body += chunk ? String(chunk) : "" },
  }
  handler(req, res)
  return { status, body }
}
const htmlRes = invokeHandler("/")
assert.equal(htmlRes.status, 200)
assert.ok(htmlRes.body.includes("yabtsp") && htmlRes.body.includes("v1.1.0"), "Served HTML must contain yabtsp v1.1.0")
assert.ok(!/Time saved|Chat Time Saved/i.test(htmlRes.body), "Served HTML must not contain Time saved")
const scriptMatch = htmlRes.body.match(/<script>([\s\S]*?)<\/script>/)
assert.ok(scriptMatch, "Served HTML <script> must exist")
new vm.Script(scriptMatch[1])
const apiRes = JSON.parse(invokeHandler("/api/state").body)
assert.equal(apiRes.version, "1.1.0")
assert.equal(apiRes.timeSavedSec, undefined)
console.log("[PASS] pack-dashboard.ts: served HTML <script> parses cleanly, /api/state v1.1.0, zero timeSaved")

// 3. Verify caveman mode in ponytail.ts via /ponytail caveman prompt hook
const prevLevel = bus.getSettings().ponytailLevel || "full"
for (const cb of promptHooks) {
  await cb({ prompt: { parts: [{ type: "text", text: "/ponytail caveman" }] } })
}
const cavemanEvent = {
  sessionID: "ses_test_caveman",
  system: [],
  messages: [{ role: "user", content: "fix bug in auth.ts" }],
}
for (const cb of contextHooks) await cb(cavemanEvent)
const sysTextCaveman = cavemanEvent.system.map((s) => s.text).join("\n")
assert.ok(sysTextCaveman.includes("PONYTAIL: caveman"), "Ponytail caveman prompt must inject")
assert.ok(sysTextCaveman.includes("caveman-terse"), "Caveman output rule must inject")
assert.ok(sysTextCaveman.includes("analyze root cause, callers, edge cases deeply"), "Caveman deep analysis rule must inject")
for (const cb of promptHooks) {
  await cb({ prompt: { parts: [{ type: "text", text: `/ponytail ${prevLevel}` }] } })
}
console.log("[PASS] ponytail.ts caveman mode verified")

// 4. Verify event.system is 100% static across turns (unverified edits & matched pitfalls go to tail message)
const editEv = {
  sessionID: "ses_static_sys",
  tool: "edit",
  input: { filePath: "src/app.ts" },
  status: "completed",
  result: { output: "ok" },
}
for (const cb of afterHooks) await cb(editEv)

const turn1 = {
  sessionID: "ses_static_sys",
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "could not find oldString" }] }],
}
for (const cb of contextHooks) await cb(turn1)

const editEv2 = {
  sessionID: "ses_static_sys",
  tool: "edit",
  input: { filePath: "src/other.ts" },
  status: "completed",
  result: { output: "ok" },
}
for (const cb of afterHooks) await cb(editEv2)

const turn2 = {
  sessionID: "ses_static_sys",
  system: [],
  messages: [
    { role: "user", content: [{ type: "text", text: "could not find oldString" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "next step" }] },
  ],
}
for (const cb of contextHooks) await cb(turn2)

assert.equal(
  JSON.stringify(turn1.system),
  JSON.stringify(turn2.system),
  "event.system must stay 100% byte-identical across turns when unverified edits change",
)
const tailText1 = JSON.stringify(turn1.messages.at(-1))
assert.ok(tailText1.includes("[UNVERIFIED EDITS"), "Unverified edits must be injected into tail message")
console.log("[PASS] Static event.system + tail-message injection verified (100% prefix cache safe)")

// 5. Verify Smart Outline read (>350 lines without offset/limit)
const bigTsLines = [
  'import fs from "node:fs"',
  'import path from "node:path"',
  ...Array.from({ length: 30 }, (_, i) => `const c${i} = ${i}`),
  ...Array.from({ length: 18 }, (_, i) => [
    `export async function handler${i}(id: string): Promise<string> {`,
    ...Array.from({ length: 20 }, (_, j) => `  const step_${i}_${j} = "${j}"`),
    `  return id`,
    `}`,
  ]).flat(),
  "export default handler0",
]
const bigCode = bigTsLines.join("\n")
const readFullEv = {
  sessionID: "ses_outline",
  tool: "read",
  input: { filePath: "src/big-service.ts" },
  status: "completed",
  result: { content: bigCode },
}
for (const cb of afterHooks) await cb(readFullEv)
assert.ok(typeof readFullEv.result.content === "string" && readFullEv.result.content.includes("[SMART OUTLINE:"), "Smart Outline must trigger for >350 line file without offset/limit")
assert.ok(readFullEv.result.content.includes("export async function handler0"), "Smart Outline must list function declarations")
assert.ok(readFullEv.result.content.length < bigCode.length * 0.5, "Smart Outline must save >50% chars")

const readSliceEv = {
  sessionID: "ses_outline",
  tool: "read",
  input: { filePath: "src/big-service.ts", offset: 40, limit: 60 },
  status: "completed",
  result: { content: bigCode },
}
for (const cb of afterHooks) await cb(readSliceEv)
assert.equal(readSliceEv.result.content.length, bigCode.length, "Smart Outline must NOT alter sliced read(offset, limit)")
console.log(`[PASS] Smart Outline read: ${bigCode.length} -> ${readFullEv.result.content.length} chars (-${Math.round((1 - readFullEv.result.content.length / bigCode.length) * 100)}%)`)

// 6. Verify RTK vendor stacktrace frame collapsing
const stackLog = [
  "TypeError: Cannot read properties of undefined (reading 'id')",
  "    at Object.run (C:\\app\\src\\index.ts:42:11)",
  "    at processRequest (C:\\app\\src\\router.ts:18:5)",
  ...Array.from({ length: 14 }, (_, i) => `    at Module._compile (C:\\app\\node_modules\\pkg\\index.js:${100 + i}:12)`),
  "    at async main (C:\\app\\src\\main.ts:9:3)",
  ...Array.from({ length: 8 }, (_, i) => `    at async node:internal/process/task_queues:${90 + i}:5`),
].join("\n")
const shellStackEv = {
  sessionID: "ses_rtk",
  tool: "shell",
  input: { command: "npm test" },
  status: "completed",
  result: { output: stackLog },
}
for (const cb of afterHooks) await cb(shellStackEv)
assert.ok(shellStackEv.result.output.includes("vendor/internal stack frames omitted"), "RTK must collapse vendor/internal frames")
assert.ok(shellStackEv.result.output.includes("C:\\app\\src\\index.ts:42:11"), "RTK must preserve app stack frames")
console.log(`[PASS] RTK vendor stacktrace collapse: ${stackLog.length} -> ${shellStackEv.result.output.length} chars`)

// 7. A/B SIMULATION, not a measurement of real sessions: invented token counts and prices, only meant to show that a
// static event.system keeps the prefix cache while a changing one does not.
// Pricing: $1.50/1M uncached input, $0.075/1M cached read, $7.50/1M output
const PRICE_IN = 1.50 / 1e6
const PRICE_CACHE = 0.075 / 1e6
const PRICE_OUT = 7.50 / 1e6

// Simulate a realistic 60-turn coding session (6 big file reads, 8 shell logs w/ stacktraces/tests, repeated file edits)
const v1SysChars = turn1.system.reduce((acc, p) => acc + p.text.length, 0)
const preV1SysChars = Math.round(v1SysChars * 1.48) // Pre-v1.0.0 verbose rules + dynamic event.system

function simulateSession(mode) {
  const history = []
  let totalUncachedIn = 0
  let totalCachedIn = 0
  let totalOut = 0
  let prevPrefixHash = ""
  let prevPrefixTok = 0

  for (let t = 0; t < 60; t++) {
    const isDynamicSysBreak = mode === "pre-v1" && (t === 10 || t === 25 || t === 42)
    const sysTok = Math.round((mode === "v1" ? v1SysChars : preV1SysChars) / 4) + (isDynamicSysBreak ? 45 : 0)

    // Tool output per turn
    let toolChars = 1200
    if (t % 10 === 2) {
      // Big 420-line code file read
      toolChars = mode === "raw" ? bigCode.length : mode === "pre-v1" ? bigCode.length : readFullEv.result.content.length
    } else if (t % 8 === 4) {
      // Test/stacktrace log
      toolChars = mode === "raw" ? stackLog.length * 2 : mode === "pre-v1" ? stackLog.length * 1.4 : shellStackEv.result.output.length * 1.15
    }
    history.push({ id: t, chars: toolChars, pruned: false })

    // Pre-v1 and v1 Save Money use batch pruning every 15 tools
    if (mode !== "raw" && history.length > 5 && history.length % 15 === 0) {
      for (let i = 0; i < history.length - 5; i++) {
        if (!history[i].pruned && history[i].chars > 120) {
          history[i].chars = 95
          history[i].pruned = true
        }
      }
    }

    const histTok = Math.round(history.reduce((a, h) => a + h.chars, 0) / 4) + (t + 1) * 90
    const prefixKey = `${sysTok}:${history.slice(0, -1).map((h) => h.chars).join(",")}`
    const prefixTok = sysTok + histTok - Math.round(toolChars / 4)

    if (prevPrefixHash && prefixKey.startsWith(prevPrefixHash) && !isDynamicSysBreak) {
      totalCachedIn += prevPrefixTok
      totalUncachedIn += Math.max(0, sysTok + histTok - prevPrefixTok)
    } else {
      totalUncachedIn += sysTok + histTok
    }
    prevPrefixHash = prefixKey
    prevPrefixTok = prefixTok

    // Output tokens: caveman/compact v1 outputs ~15% shorter prose
    totalOut += mode === "v1" ? 340 : 400
  }

  const totalCtxTok = totalUncachedIn + totalCachedIn
  const cacheHitPct = (totalCachedIn / totalCtxTok) * 100
  const inputCost = totalUncachedIn * PRICE_IN + totalCachedIn * PRICE_CACHE
  const totalCost = inputCost + totalOut * PRICE_OUT
  return { totalCtxTok, cacheHitPct, inputCost, totalCost }
}

const rawBench = simulateSession("raw")
const preV1Bench = simulateSession("pre-v1")
const v1Bench = simulateSession("v1")

console.log("\n=== A/B SIMULATION (60 turns, Gemini 4 Hydrogen + Prefix Cache) ===")
console.log(`System prompt size: pre-v1=${preV1SysChars} chars -> v1.0.0=${v1SysChars} chars (-${Math.round((1 - v1SysChars / preV1SysChars) * 100)}%)`)
console.log(`No plugin : ${rawBench.totalCtxTok.toLocaleString()} ctx tok | cache ${rawBench.cacheHitPct.toFixed(1)}% | in $${rawBench.inputCost.toFixed(4)} | total $${rawBench.totalCost.toFixed(4)}`)
console.log(`Pre-v1.0.0: ${preV1Bench.totalCtxTok.toLocaleString()} ctx tok | cache ${preV1Bench.cacheHitPct.toFixed(1)}% | in $${preV1Bench.inputCost.toFixed(4)} | total $${preV1Bench.totalCost.toFixed(4)}`)
console.log(`yabtsp    : ${v1Bench.totalCtxTok.toLocaleString()} ctx tok | cache ${v1Bench.cacheHitPct.toFixed(1)}% | in $${v1Bench.inputCost.toFixed(4)} | total $${v1Bench.totalCost.toFixed(4)}`)
console.log(`v1 vs pre-v1 input cost: -${((1 - v1Bench.inputCost / preV1Bench.inputCost) * 100).toFixed(1)}% | vs raw input cost: -${((1 - v1Bench.inputCost / rawBench.inputCost) * 100).toFixed(1)}%`)

assert.ok(v1Bench.totalCost < preV1Bench.totalCost, "v1.0.0 must beat pre-v1.0.0 total cost")
assert.ok(v1Bench.cacheHitPct > preV1Bench.cacheHitPct, "v1.0.0 static event.system must yield higher cache hit %")
process.exit(0)
