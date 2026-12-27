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
  assert.match(r.text, /…\[\+1500 chars of this line\]/)
  assert.ok(r.text.endsWith("done"))
  // A few long lines that were asked for (a slice of minified code) stay whole; runaway ones say what was cut.
  assert.equal(shorten("python3 slice.py", `${"a".repeat(1800)}\n`.repeat(1) + "b".repeat(1900)), null)
  assert.equal(shorten("cat min.js", "y".repeat(9000)).rule, "long lines cut")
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

const linuxPing = (host, ip, rtt, lost = 0) => [
  `PING ${host} (${ip}) 56(84) bytes of data.`,
  ...Array.from({ length: 4 - lost }, (_, i) => `64 bytes from ${ip}: icmp_seq=${i + 1} ttl=57 time=${rtt}.${i} ms`),
  "",
  `--- ${host} ping statistics ---`,
  `4 packets transmitted, ${4 - lost} received, ${lost * 25}% packet loss, time 3005ms`,
  ...(lost < 4 ? [`rtt min/avg/max/mdev = ${rtt}.0/${rtt}.4/${rtt}.9/0.3 ms`] : []),
  "",
]
const deadPing = [
  "PING 10.10.10.10 (10.10.10.10) 56(84) bytes of data.",
  ...Array.from({ length: 4 }, (_, i) => `From 192.168.1.1 icmp_seq=${i + 1} Destination Host Unreachable`),
  "",
  "--- 10.10.10.10 ping statistics ---",
  "4 packets transmitted, 0 received, +4 errors, 100% packet loss, time 3070ms",
  "",
]

test("ping: several hosts become one line, in the order they ran", () => {
  const raw = [...deadPing, ...linuxPing("1.1.1.1", "1.1.1.1", 12), ...linuxPing("ya.ru", "213.180.193.56", 30, 1), "ping: vk.ru: Name or service not known"].join("\n")
  const short = shorten("for h in 10.10.10.10 1.1.1.1 ya.ru vk.ru; do ping -c4 $h; done", raw)
  assert.equal(short.rule, "ping")
  assert.equal(short.text, "ping: 10.10.10.10 FAIL 0/4 unreachable | 1.1.1.1 ok 12ms | ya.ru 3/4 30ms | vk.ru no DNS")
})

test("ping: Windows output in English and in Russian", () => {
  const en = [
    "Pinging ya.ru [213.180.193.56] with 32 bytes of data:",
    "Reply from 213.180.193.56: bytes=32 time=30ms TTL=57",
    "Reply from 213.180.193.56: bytes=32 time=31ms TTL=57",
    "",
    "Ping statistics for 213.180.193.56:",
    "    Packets: Sent = 4, Received = 4, Lost = 0 (0% loss),",
    "Approximate round trip times in milli-seconds:",
    "    Minimum = 30ms, Maximum = 31ms, Average = 30ms",
    "",
    "Pinging 10.10.10.10 with 32 bytes of data:",
    "Request timed out.", "Request timed out.", "Request timed out.", "Request timed out.",
    "",
    "Ping statistics for 10.10.10.10:",
    "    Packets: Sent = 4, Received = 0, Lost = 4 (100% loss),",
  ].join("\r\n")
  assert.equal(shorten("ping ya.ru; ping 10.10.10.10", en).text, "ping: ya.ru ok 30ms | 10.10.10.10 FAIL 0/4 timeout")
  const ru = [
    "Обмен пакетами с vk.com [87.240.137.164] по с 32 байтами данных:",
    "Ответ от 87.240.137.164: число байт=32 время=40мс TTL=57",
    "Ответ от 87.240.137.164: число байт=32 время=41мс TTL=57",
    "Ответ от 87.240.137.164: число байт=32 время=40мс TTL=57",
    "",
    "Статистика Ping для 87.240.137.164:",
    "    Пакетов: отправлено = 4, получено = 3, потеряно = 1",
    "    (25% потерь)",
    "Приблизительное время приема-передачи в мс:",
    "    Минимальное = 40мсек, Максимальное = 41 мсек, Среднее = 40 мсек",
    "",
    "Не удалось обнаружить узел vk.ruu. Проверьте имя узла и повторите попытку.",
  ].join("\n")
  assert.equal(shorten("ping vk.com && ping vk.ruu", ru).text, "ping: vk.com 3/4 40ms | vk.ruu no DNS")
})

test("ping: lines that are not ping output stay, and a block cut short is left alone", () => {
  const raw = ["== check ==", ...linuxPing("1.1.1.1", "1.1.1.1", 12), "done: exit 0", ...linuxPing("ya.ru", "213.180.193.56", 30)].join("\n")
  const short = shorten("echo '== check =='; ping -c4 1.1.1.1; echo done; ping -c4 ya.ru", raw)
  assert.deepEqual(short.text.split("\n"), ["== check ==", "ping: 1.1.1.1 ok 12ms | ya.ru ok 30ms", "done: exit 0"])
  const cut = [...linuxPing("1.1.1.1", "1.1.1.1", 12), "PING ya.ru (213.180.193.56) 56(84) bytes of data.", "64 bytes from 213.180.193.56: icmp_seq=1 ttl=57 time=30.1 ms"].join("\n")
  assert.notEqual(shorten("ping -c4 1.1.1.1; ping ya.ru", cut)?.rule, "ping")
  assert.equal(shorten("ping -c1 1.1.1.1", linuxPing("1.1.1.1", "1.1.1.1", 12).slice(0, 3).join("\n")), null, "one short ping is not worth a footer")
})

test.after(() => fs.rmSync(process.env.YABTSP_RAW_DIR, { recursive: true, force: true }))
