import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Command-aware shortening of shell output, applied at execute.after before the text enters the conversation.
// Every rule only removes what the agent does not need to read again (repeated lines, context lines of a diff,
// pass markers, progress noise), and the untouched output is kept in a file the agent can open if it needs more.

interface ToolResultLike {
  output?: unknown
  content?: unknown
}

interface ToolAfterEvent {
  sessionID?: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: ToolResultLike
}

interface PluginContextLike {
  tool: { hook(name: "execute.after", callback: (event: ToolAfterEvent) => Promise<void> | void): Promise<unknown> }
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
  addSessionSavings?: (sessionID: string, charsSaved: number, prunedDelta?: number, dedupDelta?: number) => void
  getSettings?: () => { rtkCompress?: boolean }
}

type Rule = { name: string; test: RegExp; minChars?: number; run: (lines: string[]) => string[] | null }

const MIN_CHARS = 1200 // below this a rule cannot pay for the footer
const MIN_SAVED_RATIO = 0.15
const RAW_KEEP_MS = 24 * 3600 * 1000

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

// `git` in command position, then any of -C <dir>, -c <k=v>, --no-pager, then the subcommand: agents write `git -C repo log` as often as `git log`.
const GIT = String.raw`(?:^|[;&|(])\s*git(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager|--git-dir=\S+|--work-tree=\S+))*\s+`

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

// Collapses runs of consecutive lines matching `noise` into one marker line; null when it would not help.
function collapse(lines: string[], noise: RegExp, label: string, minRun = 3): string[] {
  const out: string[] = []
  let run: string[] = []
  const flush = () => {
    if (run.length >= minRun) out.push(`[${plural(run.length, "line")}: ${label}]`)
    else out.push(...run)
    run = []
  }
  for (const line of lines) {
    if (noise.test(line)) run.push(line)
    else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out
}

// ---- ping: several hosts in one command become one line ----
type Probe = { host: string; sent: number; recv: number; avg?: number; unreachable: boolean; noDns: boolean }

// First line of one host's block (Linux/macOS, Windows English, Windows Russian). Group 1 is the host as the user typed it.
// Case matters: Windows' "Ping statistics for ..." must not read as a block start.
const PING_HEAD = /^(?:PING6?|Pinging|Обмен пакетами с)\s+([^\s\[(]+)/
const PING_NO_DNS = [
  /^ping6?: (?:cannot resolve )?([^\s:]+): (?:Name or service not known|Temporary failure in name resolution|Unknown host|nodename nor servname provided)/i,
  /^ping6?: unknown host (\S+)/i,
  /^Ping request could not find host (\S+?)\.(?:\s|$)/i,
  /^Не удалось обнаружить узел (\S+?)\.(?:\s|$)/i,
]
// Every other line a ping prints. A line that matches none of these is not ours and stays in the output.
const PING_BODY = /bytes from|Reply from|Ответ от|icmp_seq|Request timed out|Превышен интервал|[Dd]estination (?:host|net) unreachable|Заданный узел недоступен|ping statistics|Ping statistics for|Статистика Ping|packets transmitted|Packets:|Пакетов:|^\s*\(\d+% (?:loss|потерь)|^(?:rtt|round-trip) |Approximate round trip|Приблизительное время|Minimum =|Минимальное =/

function readPingLine(p: Probe, line: string): void {
  const sent = /(\d+) packets transmitted, (\d+)(?: packets)? received/.exec(line) ?? /Sent = (\d+), Received = (\d+)/i.exec(line) ?? /отправлено = (\d+), получено = (\d+)/i.exec(line)
  if (sent) {
    p.sent = Number(sent[1])
    p.recv = Number(sent[2])
  }
  const avg = /^(?:rtt|round-trip)[^=]*=\s*[\d.]+\/([\d.]+)\//.exec(line) ?? /Average = (\d+)\s*ms/i.exec(line) ?? /Среднее = (\d+)\s*мс/i.exec(line)
  if (avg) p.avg = Math.round(Number(avg[1]))
  if (/unreachable|недоступен/i.test(line)) p.unreachable = true
}

function pingSummary(lines: string[]): string[] | null {
  const probes: Probe[] = []
  const out: string[] = []
  let cur: Probe | null = null
  let slot = -1 // where the summary line goes: where the first ping block was
  const take = (p: Probe) => {
    probes.push(p)
    if (slot < 0) {
      slot = out.length
      out.push("")
    }
  }
  for (const line of lines) {
    const head = PING_HEAD.exec(line)
    const noDns = head ? null : PING_NO_DNS.map((re) => re.exec(line)).find(Boolean)
    if (head || noDns) {
      cur = { host: (head ?? noDns)![1], sent: 0, recv: 0, unreachable: false, noDns: !head }
      take(cur)
      if (noDns) cur = null
    } else if (cur && PING_BODY.test(line)) readPingLine(cur, line)
    else if (cur && !line.trim()) continue
    else {
      cur = null
      out.push(line)
    }
  }
  // A block without its statistics line was cut short (timeout, Ctrl-C): say nothing rather than guess.
  if (probes.length === 0 || probes.some((p) => !p.noDns && p.sent === 0)) return null
  out[slot] =
    "ping: " +
    probes
      .map((p) => {
        if (p.noDns) return `${p.host} no DNS`
        // Windows counts the router's "Destination host unreachable" replies as received; real replies leave a round-trip time.
        if (p.recv === 0 || (p.unreachable && p.avg === undefined)) return `${p.host} FAIL 0/${p.sent} ${p.unreachable ? "unreachable" : "timeout"}`
        const time = p.avg === undefined ? "" : ` ${p.avg}ms`
        return p.recv === p.sent ? `${p.host} ok${time}` : `${p.host} ${p.recv}/${p.sent}${time}`
      })
      .join(" | ")
  return out
}

const RULES: Rule[] = [
  {
    // Default `git log` prints five lines per commit; one line keeps what anyone reads: hash, date, author, subject.
    name: "git log",
    test: new RegExp(`${GIT}log\\b(?!.*(?:--oneline|--pretty|--format))`, "i"),
    run: (lines) => {
      const out: string[] = []
      let sha = ""
      let author = ""
      let date = ""
      let subject = ""
      let commits = 0
      const flush = () => {
        if (!sha) return
        out.push(`${sha.slice(0, 7)} ${date} ${author}: ${subject || "(no message)"}`)
        commits++
        sha = author = date = subject = ""
      }
      for (const line of lines) {
        const m = /^commit ([0-9a-f]{7,40})\b/.exec(line)
        if (m) {
          flush()
          sha = m[1]
        } else if (/^Author:/.test(line)) author = line.slice(7).replace(/\s*<[^>]*>\s*$/, "").trim()
        else if (/^Date:/.test(line)) {
          const t = Date.parse(line.slice(5).trim())
          date = Number.isNaN(t) ? line.slice(5).trim() : new Date(t).toISOString().slice(0, 10)
        } else if (sha && !subject && /^\s{4}\S/.test(line)) subject = line.trim()
      }
      flush()
      return commits >= 3 ? out : null
    },
  },
  {
    // A diff keeps every changed line, file header and hunk position; only the unchanged context lines go.
    name: "git diff",
    test: new RegExp(`${GIT}(?:diff|show)\\b`, "i"),
    run: (lines) => {
      if (lines.length < 150) return null
      const kept = lines.filter((l) => !(l.startsWith(" ") || /^index [0-9a-f]+\.\.[0-9a-f]+/.test(l)))
      return kept.length < lines.length * 0.85 ? kept : null
    },
  },
  {
    name: "test run",
    test: /\b(?:pytest|py\.test|jest|vitest|mocha|ava|go\s+test|cargo\s+test|rspec|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test)\b/i,
    run: (lines) => {
      const passing = /^\s*(?:✓|✔|PASS\b|PASSED\b|ok\s|\.{3}\s*ok$|=== (?:RUN|PAUSE|CONT)\b|--- PASS\b)|\bPASSED\b\s*(?:\[\s*\d+%\])?\s*$/i
      const progress = /^\s*[.sxF]{5,}(?:\s+\[\s*\d+%\])?\s*$/
      let out = collapse(lines, passing, "passing tests")
      out = collapse(out, progress, "progress dots")
      return out.length < lines.length - 4 ? out : null
    },
  },
  {
    name: "build or install log",
    test: /\b(?:npm|pnpm|yarn|bun|pip3?|uv|cargo|go|docker|make|cmake|gradle|mvn|apt(?:-get)?|brew)\s+(?:install|i|ci|add|build|compile|run\s+build|update|upgrade|pull|fetch)\b|\bdocker\s+(?:compose\s+)?build\b|\bpip3?\s+install\b/i,
    run: (lines) => {
      let out = collapse(lines, /^\s*(?:Compiling|Downloaded|Downloading|Fetching|Resolving|Unpacking|Collecting|Using cached|Get:\d+|Fetched|Selecting|Preparing to unpack|Setting up|Progress:)/i, "download or compile steps")
      out = collapse(out, /npm warn (?:deprecated|EBADENGINE)|^\s*npm WARN deprecated/i, "deprecation warnings")
      out = collapse(out, /^#\d+ (?:\[[^\]]+\] )?(?:CACHED|DONE\b|sha256:|transferring|extracting)/, "docker build steps")
      return out.length < lines.length - 5 ? out : null
    },
  },
  {
    // Two or three hosts already cost ~1 KB of reply lines that say "ok, 13 ms" or "timed out"; a line per run says the same.
    name: "ping",
    test: /(?:^|[\s;&|(])ping6?\s/i,
    minChars: 450,
    run: pingSummary,
  },
  {
    // `ls -l`, `find` and `tree` grow with the directory, not with what the agent asked.
    name: "file listing",
    test: /(?:^|[\s;&|])(?:ls\s+-[a-zA-Z]*[lR]|find\s|tree\b|dir\s)/,
    run: (lines) => {
      if (lines.length <= 150) return null
      // Counting is what agents most often ask a listing for, so the marker carries the counts by file type of ALL entries.
      const types = new Map<string, number>()
      for (const l of lines) {
        const m = /\.([A-Za-z0-9]{1,8})$/.exec(l.trim())
        if (m) types.set(m[1].toLowerCase(), (types.get(m[1].toLowerCase()) ?? 0) + 1)
      }
      const counts = [...types].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([e, n]) => `${n} .${e}`).join(", ")
      return [...lines.slice(0, 100), `[${lines.length - 120} more entries omitted; all ${lines.length} entries${counts ? `: ${counts}` : ""}]`, ...lines.slice(-20)]
    },
  },
  {
    // Big JSON (curl, gh api, kubectl -o json): structure and the first items instead of every item.
    name: "json",
    test: /./,
    run: (lines) => {
      const text = lines.join("\n").trim()
      if (text.length < 4000 || !/^[[{]/.test(text)) return null
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        return null
      }
      const shrink = (v: unknown, depth: number): unknown => {
        if (typeof v === "string") return v.length > 160 ? `${v.slice(0, 160)}…(+${v.length - 160} chars)` : v
        if (Array.isArray(v)) {
          const head = v.slice(0, 3).map((x) => shrink(x, depth + 1))
          return v.length > 3 ? [...head, `…(${v.length - 3} more items)`] : head
        }
        if (v && typeof v === "object") {
          if (depth >= 4) return `{…${Object.keys(v).length} keys}`
          return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x, depth + 1)]))
        }
        return v
      }
      return JSON.stringify(shrink(value, 0), null, 1).split("\n")
    },
  },
]

// Applied to every shell output: repeated lines, runaway lines and blank runs.
function genericPass(lines: string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    let line = lines[i]
    // Only runaway lines: a line cut at a few hundred characters was usually the answer, and re-running the command costs a whole request.
    if (line.length > 2000) line = `${line.slice(0, 1500)}…[+${line.length - 1500} chars of this line]`
    let j = i + 1
    while (j < lines.length && lines[j] === lines[i]) j++
    const run = j - i
    if (run >= 3 && line.trim()) out.push(`${line}  [×${run}]`)
    else if (run >= 3) out.push("")
    else for (let k = i; k < j; k++) out.push(k === i ? line : lines[k])
    i = j
  }
  return out
}

function shortenCommandOutput(command: string, raw: string): { text: string; rule: string } | null {
  const floor = Math.min(MIN_CHARS, ...RULES.filter((r) => r.minChars && r.test.test(command)).map((r) => r.minChars!))
  if (raw.length < floor) return null
  const lines = raw.replace(/\r\n/g, "\n").split("\n")
  let rule = "repeated lines"
  let current = lines
  for (const r of RULES) {
    if (!r.test.test(command)) continue
    const next = r.run(current)
    if (next) {
      current = next
      rule = r.name
      break
    }
  }
  if (rule === "repeated lines" && current.some((l) => l.length > 2000) && !current.some((l, i) => l.trim() && l === current[i + 1] && l === current[i + 2])) rule = "long lines cut"
  const text = genericPass(current).join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()
  return raw.length - text.length >= raw.length * MIN_SAVED_RATIO ? { text, rule } : null
}

function rawDir(): string {
  return process.env.YABTSP_RAW_DIR || path.join(os.homedir(), ".cache", "yabtsp", "raw")
}

function saveRaw(sessionID: string | undefined, raw: string): string | null {
  try {
    const dir = path.join(rawDir(), (sessionID || "session").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "session")
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`)
    fs.writeFileSync(file, raw)
    return file
  } catch {
    return null
  }
}

function pruneRaw(): void {
  try {
    const root = rawDir()
    for (const session of fs.readdirSync(root)) {
      const dir = path.join(root, session)
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f)
        if (Date.now() - fs.statSync(p).mtimeMs > RAW_KEEP_MS) fs.rmSync(p, { force: true })
      }
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
    }
  } catch {
    // nothing saved yet
  }
}

function readText(res: ToolResultLike | undefined): string | null {
  if (!res) return null
  if (typeof res.output === "string") return res.output
  if (typeof res.content === "string") return res.content
  return null
}

export default {
  // Exposed so the rules can be tested without a tool call; OpenCode only calls setup.
  shorten: shortenCommandOutput,
  async setup(ctx: PluginContextLike) {
    pruneRaw()
    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.tool !== "shell" || event.status !== "completed") return
        const bus = getBus()
        if (bus.getSettings?.().rtkCompress === false) return
        const raw = readText(event.result)
        if (!raw) return
        const command =
          event.input && typeof event.input === "object" && typeof (event.input as { command?: unknown }).command === "string"
            ? (event.input as { command: string }).command
            : ""
        // Opening a saved full output must show it as it is, not shorten it into yet another file.
        if (/yabtsp[\\/]raw[\\/]/.test(command)) return
        const short = shortenCommandOutput(command, raw)
        if (!short) return
        const file = saveRaw(event.sessionID, raw)
        const note = `[yabtsp: ${short.rule}, ${raw.length} → ${short.text.length} chars${file ? `; full output: ${file}` : ""}]`
        const text = `${short.text}\n${note}`
        event.result = { ...event.result, output: text, content: text }
        const saved = raw.length - text.length
        bus.bump?.("rtkCompressed", 1)
        bus.bump?.("charsSaved", saved)
        if (event.sessionID) bus.addSessionSavings?.(event.sessionID, saved, 0, 0)
        bus.logEvent?.("command-filters", `${short.rule}: ${raw.length} → ${text.length} chars`, event.sessionID)
      } catch {
        // Never break tool execution on a filter bug
      }
    })
  },
}
