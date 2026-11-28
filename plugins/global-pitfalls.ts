import fs from "node:fs"
import path from "node:path"
import os from "node:os"

interface SystemPartLike {
  type: "text"
  text: string
}

interface MessageLike {
  role: "system" | "user" | "assistant" | "tool"
  content: unknown[]
}

interface ToolAfterEvent {
  sessionID: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: {
    output?: unknown
    content?: unknown
  }
  error?: {
    message?: string
    error?: unknown
  }
}

interface PluginContextLike {
  location: { directory: string }
  session: {
    hook(
      name: "context",
      callback: (event: { sessionID: string; system: SystemPartLike[]; messages: MessageLike[] }) => Promise<void> | void,
    ): Promise<unknown>
  }
  tool: {
    hook(
      name: "execute.after",
      callback: (event: ToolAfterEvent) => Promise<void> | void,
    ): Promise<unknown>
  }
}

interface PitfallEntry {
  id: string
  errorName: string
  summary: string
  tool: string
  target?: string
  fix?: string
  hits: number
  createdAt: string
  updatedAt: string
}

interface PitfallStore {
  version: 1
  entries: PitfallEntry[]
}

interface SessionTracker {
  lastError?: {
    id: string
    errorName: string
    tool: string
    target?: string
    at: number
  }
  recentUpdates: Array<{
    tool: string
    detail: string
    at: number
  }>
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

const SIMILARITY_THRESHOLD = 0.65
const MAX_ENTRIES = 120
const MAX_INJECTED_MATCHES = 5

const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const STORE_PATH = path.join(CONFIG_DIR, "pitfalls.json")
const PITFALLS_MD_PATH = path.join(CONFIG_DIR, "PITFALLS.md")
const GLOBAL_CLAUDE_MD_PATH = path.join(CONFIG_DIR, "CLAUDE.md")

const UPDATE_TOOLS = new Set(["edit", "write", "apply_patch"])
const sessionTrackers = new Map<string, SessionTracker>()

function normalizeSemantic(text: string): string {
  return text
    .replace(/([a-z\p{Ll}0-9])([A-Z\p{Lu}])/gu, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function compactSemantic(text: string): string {
  return text.replace(/[_-\s]+/g, "").toLowerCase()
}

function tokenize(text: string): string[] {
  const norm = normalizeSemantic(text)
  if (!norm) return []
  return Array.from(new Set(norm.split(" ").filter((t) => t.length >= 2)))
}

function charTrigrams(text: string): Set<string> {
  const norm = normalizeSemantic(text).replace(/\s+/g, " ")
  const grams = new Set<string>()
  if (norm.length < 3) {
    if (norm.length > 0) grams.add(norm)
    return grams
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    grams.add(norm.slice(i, i + 3))
  }
  return grams
}

function trigramsDice(a: string, b: string): number {
  const ga = charTrigrams(a)
  const gb = charTrigrams(b)
  if (ga.size === 0 || gb.size === 0) return 0
  let inter = 0
  for (const g of ga) {
    if (gb.has(g)) inter++
  }
  return (2 * inter) / (ga.size + gb.size)
}

function softTokenMatch(a: string, b: string): number {
  if (a === b) return 1
  const minLen = Math.min(a.length, b.length)
  if (minLen >= 4) {
    const prefixLen = Math.floor(minLen * 0.75)
    if (a.slice(0, prefixLen) === b.slice(0, prefixLen)) return 0.85
  }
  return 0
}

function tokenSimilarity(tokensA: string[], tokensB: string[]): number {
  if (tokensA.length === 0 || tokensB.length === 0) return 0
  let matched = 0
  for (const ta of tokensA) {
    let best = 0
    for (const tb of tokensB) {
      const s = softTokenMatch(ta, tb)
      if (s > best) best = s
      if (best === 1) break
    }
    matched += best
  }
  return (2 * matched) / (tokensA.length + tokensB.length)
}

function tokenCoverage(needleTokens: string[], haystackTokens: string[]): number {
  if (needleTokens.length === 0 || haystackTokens.length === 0) return 0
  let matched = 0
  for (const nt of needleTokens) {
    let best = 0
    for (const ht of haystackTokens) {
      const s = softTokenMatch(nt, ht)
      if (s > best) best = s
      if (best === 1) break
    }
    matched += best
  }
  return matched / needleTokens.length
}

function semanticSimilarity(queryText: string, entryText: string, errorName?: string): number {
  const normQ = normalizeSemantic(queryText)
  const normE = normalizeSemantic(entryText)
  if (!normQ || !normE) return 0

  if (errorName) {
    const normErr = normalizeSemantic(errorName)
    const compactErr = compactSemantic(errorName)
    const compactQ = compactSemantic(queryText)
    if (normErr.length >= 4 && (normQ.includes(normErr) || compactQ.includes(compactErr))) {
      return 1
    }
    const errTokens = tokenize(errorName)
    const qTokens = tokenize(queryText)
    const cov = tokenCoverage(errTokens, qTokens)
    if (cov >= 0.65 && errTokens.length >= 2) {
      return Math.min(0.96, cov)
    }
  }

  const qTokens = tokenize(queryText)
  const eTokens = tokenize(entryText)
  const tokScore = tokenSimilarity(qTokens, eTokens)
  const triScore = trigramsDice(queryText, entryText)
  const combined = 0.55 * tokScore + 0.45 * triScore
  return combined
}

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
  }
}

function loadStore(): PitfallStore {
  try {
    if (!fs.existsSync(STORE_PATH)) return { version: 1, entries: [] }
    const raw = fs.readFileSync(STORE_PATH, "utf8")
    const parsed = JSON.parse(raw) as Partial<PitfallStore>
    if (Array.isArray(parsed.entries)) {
      return { version: 1, entries: parsed.entries }
    }
  } catch {
    // ignore corrupt store
  }
  return { version: 1, entries: [] }
}

function renderPitfallsMarkdown(entries: PitfallEntry[], existingUserSection: string): string {
  const lines: string[] = [
    "# Global OpenCode Pitfalls & Memory (CLAUDE.md-style)",
    "",
    "<!-- Manually add persistent rules under Global Rules; Auto-Captured Pitfalls is managed automatically -->",
    "",
    "## Global Rules",
    existingUserSection.trim() || "- Keep changes minimal, verified, and free of repeated failing loops.",
    "",
    "## Auto-Captured Pitfalls",
    "",
  ]

  if (entries.length === 0) {
    lines.push("_No pitfalls recorded yet._")
  } else {
    const sorted = [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    for (const entry of sorted) {
      lines.push(`### \`${entry.errorName}\``)
      lines.push(`- **Tool:** \`${entry.tool}\`${entry.target ? ` | **Target:** \`${entry.target}\`` : ""} | **Hits:** ${entry.hits}`)
      lines.push(`- **Summary:** ${entry.summary}`)
      if (entry.fix) {
        lines.push(`- **Fix / Update:** ${entry.fix}`)
      }
      lines.push(`- **Last seen:** ${entry.updatedAt}`)
      lines.push("")
    }
  }

  return lines.join("\n")
}

function extractUserRulesSection(): string {
  try {
    if (!fs.existsSync(PITFALLS_MD_PATH)) return ""
    const raw = fs.readFileSync(PITFALLS_MD_PATH, "utf8")
    const match = raw.match(/## Global Rules\s*\r?\n([\s\S]*?)(?=\r?\n## Auto-Captured Pitfalls|$)/)
    return match?.[1]?.trim() ?? ""
  } catch {
    return ""
  }
}

function saveStore(store: PitfallStore) {
  try {
    ensureConfigDir()
    if (store.entries.length > MAX_ENTRIES) {
      store.entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      store.entries = store.entries.slice(0, MAX_ENTRIES)
    }
    fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), "utf8")
    const userRules = extractUserRulesSection()
    fs.writeFileSync(PITFALLS_MD_PATH, renderPitfallsMarkdown(store.entries, userRules), "utf8")
  } catch {
    // ignore disk errors
  }
}

function extractToolText(event: ToolAfterEvent): string {
  if (event.status === "error") {
    return event.error?.message || String(event.error?.error ?? "Tool error")
  }
  const res = event.result
  if (!res) return ""
  if (typeof res.content === "string") return res.content
  if (Array.isArray(res.content)) {
    return res.content
      .map((item) => {
        if (item && typeof item === "object" && "text" in item) {
          return String((item as { text?: unknown }).text ?? "")
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (typeof res.output === "string") return res.output
  return ""
}

function looksLikeFailure(event: ToolAfterEvent, text: string): boolean {
  if (event.status === "error") return true
  if (!text) return false
  if (text.includes("[AUTO-CHECK ERRORS")) return true
  if (event.tool === "shell" || event.tool === "execute") {
    return /(?:Exit code:\s*[1-9]\d*|\b(?:ERR_[A-Z0-9_]+|TS\d{4,5}|ENOENT|EACCES|SyntaxError|TypeError|ReferenceError|ModuleNotFoundError|ImportError|Traceback)\b|Cannot find (?:package|module)|error\[E\d{4}\])/i.test(
      text.slice(0, 3000),
    )
  }
  return false
}

function extractExactErrorName(text: string, fallbackTool: string): { errorName: string; summary: string } {
  const autoCheckIdx = text.indexOf("[AUTO-CHECK ERRORS")
  const relevant =
    autoCheckIdx >= 0
      ? text.slice(autoCheckIdx).replace(/^\[AUTO-CHECK ERRORS[^\r\n]*\r?\n?/, "")
      : text
  const head = relevant.slice(0, 3000)

  const typedErr = head.match(/\b([A-Z][a-zA-Z0-9]*(?:Error|Exception|Panic))\s*:\s*([^\r\n]{1,100})/)
  if (typedErr) {
    const name = `${typedErr[1]}: ${typedErr[2]!.trim()}`
    return { errorName: name.slice(0, 110), summary: name.slice(0, 220) }
  }

  const tsErr = head.match(/([^\r\n]*?\bTS\d{4,5}\b[^\r\n]{0,120})/)
  if (tsErr) {
    const code = head.match(/\b(TS\d{4,5})\b/)?.[1] ?? "TypeScriptError"
    return { errorName: code, summary: tsErr[1]!.trim().slice(0, 220) }
  }

  const codeErr = head.match(/\b(ERR_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|EADDRINUSE)\b([^\r\n]{0,100})/)
  if (codeErr) {
    return {
      errorName: codeErr[1]!,
      summary: `${codeErr[1]}${codeErr[2] ?? ""}`.trim().slice(0, 220),
    }
  }

  const cannotFind = head.match(/(Cannot find (?:package|module|name)\s+[^\r\n]{1,90})/i)
  if (cannotFind) {
    return { errorName: cannotFind[1]!.trim(), summary: cannotFind[1]!.trim().slice(0, 220) }
  }

  const rustErr = head.match(/error\[(E\d{4})\]:\s*([^\r\n]{1,100})/)
  if (rustErr) {
    return { errorName: rustErr[1]!, summary: `${rustErr[1]}: ${rustErr[2]}`.slice(0, 220) }
  }

  const firstLine =
    head
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("[AUTO-CHECK")) ?? `${fallbackTool} failed`
  return {
    errorName: firstLine.slice(0, 90),
    summary: firstLine.slice(0, 220),
  }
}

function extractTarget(event: ToolAfterEvent): string | undefined {
  if (!event.input || typeof event.input !== "object") return undefined
  const rec = event.input as Record<string, unknown>
  if (typeof rec.filePath === "string") return rec.filePath
  if (typeof rec.path === "string") return rec.path
  if (typeof rec.command === "string") return rec.command.trim().slice(0, 100)
  return undefined
}

function isUpdateCommand(event: ToolAfterEvent): boolean {
  if (UPDATE_TOOLS.has(event.tool)) return true
  if (event.tool === "shell" && event.input && typeof event.input === "object") {
    const cmd = (event.input as { command?: unknown }).command
    if (typeof cmd === "string") {
      return /\b(?:npm|pnpm|yarn|bun|pip|uv|cargo|go|apt|winget|choco|git)\b.*\b(?:install|add|update|upgrade|build|compile|apply|checkout|pull)\b/i.test(
        cmd,
      )
    }
  }
  return false
}

function recordPitfall(
  errorName: string,
  summary: string,
  tool: string,
  target: string | undefined,
  fixHint?: string,
): PitfallEntry {
  const store = loadStore()
  const now = new Date().toISOString()

  let bestIdx = -1
  let bestScore = 0
  for (let i = 0; i < store.entries.length; i++) {
    const entry = store.entries[i]!
    const score = semanticSimilarity(errorName, entry.errorName, entry.errorName)
    if (score >= SIMILARITY_THRESHOLD && score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }

  if (bestIdx >= 0) {
    const existing = store.entries[bestIdx]!
    existing.hits += 1
    existing.updatedAt = now
    if (summary && summary.length > existing.summary.length) existing.summary = summary
    if (target) existing.target = target
    if (fixHint) existing.fix = fixHint
    saveStore(store)
    return existing
  }

  const created: PitfallEntry = {
    id: `pit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    errorName,
    summary,
    tool,
    target,
    fix: fixHint,
    hits: 1,
    createdAt: now,
    updatedAt: now,
  }
  store.entries.push(created)
  saveStore(store)
  return created
}

function attachFixToPitfall(pitfallId: string, fixText: string) {
  const store = loadStore()
  const entry = store.entries.find((e) => e.id === pitfallId)
  if (!entry) return
  entry.fix = fixText
  entry.updatedAt = new Date().toISOString()
  saveStore(store)
}

function buildContextQuery(messages: MessageLike[]): string {
  const chunks: string[] = []
  // Check the last few messages (user prompt + recent tool calls/results)
  const tail = messages.slice(-8)
  for (const msg of tail) {
    if (!msg || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      const p = part as Record<string, unknown>
      if (p.type === "text" && typeof p.text === "string") {
        if (!p.text.startsWith("<system-update>") && !p.text.startsWith("<background-result")) {
          chunks.push(p.text.slice(0, 600))
        }
      } else if (p.type === "tool-call") {
        const name = typeof p.name === "string" ? p.name : ""
        const inp = p.input && typeof p.input === "object" ? JSON.stringify(p.input).slice(0, 300) : ""
        chunks.push(`${name} ${inp}`)
      } else if (p.type === "tool-result" && p.result && typeof p.result === "object") {
        const val = (p.result as { value?: unknown }).value
        const str = typeof val === "string" ? val : JSON.stringify(val ?? "")
        chunks.push(str.slice(0, 600))
      }
    }
  }
  return chunks.join("\n")
}

function readOptionalGlobalClaudeMd(workspaceDir: string): string | null {
  const candidates = [
    GLOBAL_CLAUDE_MD_PATH,
    path.join(os.homedir(), ".claude", "CLAUDE.md"),
    path.join(workspaceDir, "CLAUDE.md"),
  ]
  const sections: string[] = []
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const txt = fs.readFileSync(p, "utf8").trim()
        if (txt) sections.push(txt.slice(0, 900))
      }
    } catch {
      // ignore
    }
  }
  return sections.length > 0 ? sections.join("\n---\n") : null
}

export default {
  id: "global-pitfalls",
  async setup(ctx: PluginContextLike) {
    // Initialize PITFALLS.md on startup if missing so user can inspect/edit it anytime
    try {
      ensureConfigDir()
      if (!fs.existsSync(PITFALLS_MD_PATH)) {
        const store = loadStore()
        fs.writeFileSync(PITFALLS_MD_PATH, renderPitfallsMarkdown(store.entries, ""), "utf8")
      }
    } catch {
      // ignore
    }

    await ctx.tool.hook("execute.after", (event) => {
      try {
        const tracker = sessionTrackers.get(event.sessionID) ?? { recentUpdates: [] }
        sessionTrackers.set(event.sessionID, tracker)

        const text = extractToolText(event)
        const target = extractTarget(event)
        const failed = looksLikeFailure(event, text)

        if (isUpdateCommand(event)) {
          tracker.recentUpdates.push({
            tool: event.tool,
            detail: target ?? event.tool,
            at: Date.now(),
          })
          if (tracker.recentUpdates.length > 5) tracker.recentUpdates.shift()
        }

        if (failed) {
          const { errorName, summary } = extractExactErrorName(text, event.tool)
          const recentUpdateContext =
            tracker.recentUpdates.length > 0
              ? `Triggered after update: ${tracker.recentUpdates[tracker.recentUpdates.length - 1]!.detail}`
              : undefined
          const entry = recordPitfall(errorName, summary, event.tool, target)
          const bus = getBus()
          bus.bump?.("pitfallsCaptured", 1)
          bus.logEvent?.("global-pitfalls", `Captured pitfall: ${entry.errorName}`, event.sessionID)
          tracker.lastError = {
            id: entry.id,
            errorName: entry.errorName,
            tool: event.tool,
            target,
            at: Date.now(),
          }
          if (recentUpdateContext && !entry.fix) {
            attachFixToPitfall(entry.id, `Occurred right after ${recentUpdateContext}; verify before repeating`)
          }
          return
        }

        // If a previous error existed, an update happened, and now a check/command succeeded -> save the fix!
        if (
          tracker.lastError &&
          tracker.recentUpdates.length > 0 &&
          (event.tool === "shell" || event.tool === "execute" || UPDATE_TOOLS.has(event.tool)) &&
          Date.now() - tracker.lastError.at < 10 * 60_000
        ) {
          const updatesSummary = tracker.recentUpdates
            .slice(-3)
            .map((u) => `${u.tool}(${u.detail})`)
            .join(" -> ")
          if (event.tool === "shell" || event.tool === "execute") {
            attachFixToPitfall(
              tracker.lastError.id,
              `Resolved after ${updatesSummary}; verified with ${event.tool}(${target ?? ""})`,
            )
            tracker.lastError = undefined
          }
        }
      } catch {
        // Never break tool execution
      }
    })

    await ctx.session.hook("context", (event) => {
      try {
        const staticLines: string[] = []

        const userRules = extractUserRulesSection()
        if (userRules) {
          staticLines.push(`[GLOBAL RULES (${PITFALLS_MD_PATH})]:`)
          staticLines.push(userRules.slice(0, 400))
        }

        const claudeMd = readOptionalGlobalClaudeMd(ctx.location.directory)
        if (claudeMd) {
          staticLines.push("[GLOBAL/WORKSPACE CLAUDE.md NOTES]:")
          staticLines.push(claudeMd.slice(0, 500))
        }

        if (staticLines.length > 0) {
          event.system.push({
            type: "text",
            text: staticLines.join("\n"),
          })
        }

        const store = loadStore()
        if (store.entries.length > 0 && Array.isArray(event.messages) && event.messages.length > 0) {
          const query = buildContextQuery(event.messages)
          if (query) {
            const scored = store.entries
              .map((entry) => {
                const entryText = `${entry.errorName} ${entry.summary} ${entry.target ?? ""} ${entry.fix ?? ""}`
                const score = semanticSimilarity(query, entryText, entry.errorName)
                return { entry, score }
              })
              .filter((x) => x.score >= SIMILARITY_THRESHOLD)
              .sort((a, b) => b.score - a.score)
              .slice(0, MAX_INJECTED_MATCHES)

            if (scored.length > 0) {
              getBus().bump?.("pitfallsMatched", scored.length)
              // Inject dynamic matches at the tail message so event.system stays 100% static & cacheable
              const tailNote = [
                `[MATCHED PITFALLS (>=65% match, ignoring _ and -) — DO NOT REPEAT]:`,
                ...scored.map(({ entry, score }) => {
                  const pct = Math.round(score * 100)
                  return `- [${pct}%] \`${entry.errorName}\`: ${entry.summary}${entry.fix ? ` | Fix: ${entry.fix}` : ""}`
                }),
              ].join("\n")
              const lastMsg = event.messages[event.messages.length - 1] as { content?: unknown } | undefined
              if (lastMsg && Array.isArray(lastMsg.content)) {
                lastMsg.content.push({ type: "text", text: `\n${tailNote}` })
              } else if (lastMsg && typeof lastMsg.content === "string") {
                lastMsg.content = `${lastMsg.content}\n${tailNote}`
              }
            }
          }
        }
      } catch {
        // Never break context hook
      }
    })
  },
}
