import fs from "node:fs"
import path from "node:path"

interface SystemPartLike {
  type: "text"
  text: string
}

interface ToolBeforeEvent {
  id?: string
  tool: string
  input: unknown
}

interface ToolResultLike {
  output?: unknown
  content?: string | Array<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }>
  metadata?: Record<string, unknown>
}

interface ToolAfterEvent {
  id?: string
  sessionID?: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: ToolResultLike
}

interface PluginContextLike {
  location: { directory: string }
  session: {
    hook(
      name: "context",
      callback: (event: { system: SystemPartLike[] }) => Promise<void> | void,
    ): Promise<unknown>
  }
  tool: {
    hook(name: "execute.before", callback: (event: ToolBeforeEvent) => Promise<void> | void): Promise<unknown>
    hook(name: "execute.after", callback: (event: ToolAfterEvent) => Promise<void> | void): Promise<unknown>
  }
}

const BLOATED_READ_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "poetry.lock",
  "cargo.lock",
  "composer.lock",
  "gemfile.lock",
  "pipfile.lock",
])

const MAX_BLOATED_READ_LINES = 120
const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"])
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".cs"])

const UNSLOP_RULES = [
  "[UNSLOP]:",
  "- Code: complete runnable code only (no `// ... existing ...`, `TODO`, `NotImplementedError`, empty `catch {}`, debug logs).",
  "- UI: clean hierarchy, restrained palette, real loading/empty/error states (no purple/blue neon gradients, stacked glass blur, fake `99.9%` metrics).",
].join("\n")

const SMART_OUTLINE_MIN_LINES = 350

function buildSmartOutline(text: string, filePath: string): string | null {
  const lines = text.split(/\r?\n/)
  if (lines.length <= SMART_OUTLINE_MIN_LINES) return null
  const declRe =
    /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)|(?:async\s+)?function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|def\s+\w+|async\s+def\s+\w+|func\s+\w+|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+|impl\b)/
  const symbols: string[] = []
  for (let i = 25; i < lines.length - 15; i++) {
    const line = lines[i]!
    if (declRe.test(line)) {
      symbols.push(`${i + 1}: ${line.slice(0, 140)}`)
      if (symbols.length >= 80) break
    }
  }
  const head = lines.slice(0, 25).map((l, idx) => `${idx + 1}: ${l}`).join("\n")
  const tail = lines.slice(-15).map((l, idx) => `${lines.length - 15 + idx + 1}: ${l}`).join("\n")
  const outline = [
    head,
    "",
    `[SMART OUTLINE: ${path.basename(filePath)} has ${lines.length} lines — showing ${symbols.length} symbols; use read(offset, limit) for exact body]`,
    ...symbols,
    "",
    tail,
  ].join("\n")
  return outline.length < text.length * 0.7 ? outline : null
}

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|%USERPROFILE%)(?:\s|$)/i, reason: "destructive recursive delete on root/home directory" },
  { re: /\b(?:del|erase|rmdir|rd)\s+(?:\/[sqf]\s+)*(?:[A-Za-z]:\\(?:\*|\s|$)|%USERPROFILE%)/i, reason: "destructive delete on drive root or user profile" },
  { re: /\bformat\s+[A-Za-z]:/i, reason: "disk format command" },
  { re: /\bgit\s+push\b[^|;&]*--force(?:-with-lease)?\b[^|;&]*\b(?:main|master)\b/i, reason: "force-push to main/master branch" },
]

// Track original line counts before `write` overwrites so accidental half-file truncation is caught
const preWriteLineCounts = new Map<string, number>()

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
  addSessionSavings?: (sessionID: string, charsSaved: number, prunedDelta?: number, dedupDelta?: number) => void
  getSettings?: () => { slopGuard?: boolean; unslopRulesInContext?: boolean; smartOutlineRead?: boolean }
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

function isBloatedReadTarget(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase()
  if (BLOATED_READ_FILES.has(base)) return true
  return base.endsWith(".min.js") || base.endsWith(".min.css") || base.endsWith(".js.map") || base.endsWith(".css.map")
}

function getModifiedText(tool: string, input: Record<string, unknown>, absPath: string): string | null {
  if (tool === "write" && typeof input.content === "string") return input.content
  if (tool === "edit" && typeof input.newString === "string") return input.newString
  if (tool === "apply_patch" && fs.existsSync(absPath)) {
    try {
      return fs.readFileSync(absPath, "utf8")
    } catch {
      return null
    }
  }
  return null
}

function detectCodeSlop(snippet: string): string[] {
  const issues: string[] = []

  if (/(?:\/\/|#|\/\*)\s*\.\.\.\s*(?:existing|rest of|remaining|unchanged|more)\b/i.test(snippet)) {
    issues.push('Contains truncation placeholder comment ("... existing/rest of code ..."). Always write complete code.')
  }

  if (/\bthrow\s+new\s+Error\s*\(\s*["'`](?:not\s+implemented|todo|placeholder)["'`]\s*\)|raise\s+NotImplementedError\b/i.test(snippet)) {
    issues.push("Contains unimplemented stub error (`NotImplementedError` / `not implemented`). Implement real behavior.")
  }

  if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/m.test(snippet)) {
    issues.push("Contains completely empty `catch {}` block swallowing errors silently.")
  }

  const debugLogs = snippet.match(/\bconsole\.log\s*\(\s*["'`](?:debug|test|here|aaa|111|xxx)/gi)
  if (debugLogs && debugLogs.length > 0) {
    issues.push(`Contains leftover debug log (${debugLogs[0]}).`)
  }

  return issues
}

function appendSlopNote(result: ToolResultLike | undefined, note: string): ToolResultLike {
  if (!result) return { content: note }
  if (typeof result.content === "string") {
    return { ...result, content: result.content ? `${result.content}\n\n${note}` : note }
  }
  if (Array.isArray(result.content)) {
    return { ...result, content: [...result.content, { type: "text", text: `\n${note}` }] }
  }
  if (typeof result.output === "string") {
    return { ...result, output: `${result.output}\n\n${note}` }
  }
  return { ...result, content: note }
}

function countLines(text: string): number {
  return text ? text.split(/\r?\n/).length : 0
}

export default {
  id: "slop-and-safety-guard",
  async setup(ctx: PluginContextLike) {
    await ctx.session.hook("context", (event) => {
      try {
        if (getBus().getSettings?.().unslopRulesInContext === false) return
        event.system.push({ type: "text", text: UNSLOP_RULES })
      } catch {
        // Keep context resilient
      }
    })

    await ctx.tool.hook("execute.before", (event) => {
      if (!event.input || typeof event.input !== "object") return
      const input = event.input as Record<string, unknown>

      if (event.tool === "read") {
        const filePath =
          typeof input.filePath === "string"
            ? input.filePath
            : typeof input.path === "string"
              ? input.path
              : null
        if (filePath && isBloatedReadTarget(filePath) && input.limit === undefined) {
          input.limit = MAX_BLOATED_READ_LINES
          getBus().bump?.("lockfilesCapped", 1)
        }
        return
      }

      if (event.tool === "write") {
        const filePath =
          typeof input.filePath === "string"
            ? input.filePath
            : typeof input.path === "string"
              ? input.path
              : null
        if (filePath) {
          const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(ctx.location.directory, filePath)
          try {
            if (fs.existsSync(absPath)) {
              const prevLines = countLines(fs.readFileSync(absPath, "utf8"))
              preWriteLineCounts.set(absPath, prevLines)
            }
          } catch {
            // ignore
          }
        }
        return
      }

      if (event.tool === "shell" && typeof input.command === "string") {
        for (const rule of DESTRUCTIVE_SHELL_PATTERNS) {
          if (rule.re.test(input.command)) {
            const bus = getBus()
            bus.bump?.("destructiveBlocked", 1)
            bus.logEvent?.("slop-and-safety-guard", `Blocked: ${rule.reason}`)
            throw new Error(
              `[SAFETY GUARD] Blocked ${rule.reason}. Ask the user for explicit confirmation before running destructive commands.`,
            )
          }
        }
      }
    })

    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed" || !event.input || typeof event.input !== "object") return
        const input = event.input as Record<string, unknown>
        const filePath =
          typeof input.filePath === "string"
            ? input.filePath
            : typeof input.path === "string"
              ? input.path
              : null

        if (event.tool === "read" && filePath && input.offset === undefined && input.limit === undefined) {
          const bus = getBus()
          if (bus.getSettings?.().smartOutlineRead === false) return
          const ext = path.extname(filePath).toLowerCase()
          if (!CODE_EXTENSIONS.has(ext) || isBloatedReadTarget(filePath) || !event.result) return
          const res = event.result
          let rawText: string | null = null
          let mode: "content-str" | "content-arr" | "output-str" | null = null
          if (typeof res.content === "string") {
            rawText = res.content
            mode = "content-str"
          } else if (Array.isArray(res.content)) {
            const firstText = res.content.find(
              (p): p is { type: "text"; text: string } =>
                Boolean(p && typeof p === "object" && p.type === "text" && typeof p.text === "string"),
            )
            if (firstText && res.content.length === 1) {
              rawText = firstText.text
              mode = "content-arr"
            }
          } else if (typeof res.output === "string") {
            rawText = res.output
            mode = "output-str"
          }
          if (!rawText || !mode) return
          const outlined = buildSmartOutline(rawText, filePath)
          if (!outlined) return
          const saved = rawText.length - outlined.length
          if (mode === "content-str") event.result = { ...res, content: outlined }
          else if (mode === "output-str") event.result = { ...res, output: outlined }
          else event.result = { ...res, content: [{ type: "text", text: outlined }] }
          bus.bump?.("smartOutlines", 1)
          bus.bump?.("charsSaved", saved)
          if (event.sessionID) bus.addSessionSavings?.(event.sessionID, saved, 0, 0)
          return
        }

        if (!EDIT_TOOLS.has(event.tool) || !filePath) return

        const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(ctx.location.directory, filePath)
        const issues: string[] = []

        if (event.tool === "write") {
          const prevLines = preWriteLineCounts.get(absPath)
          preWriteLineCounts.delete(absPath)
          if (prevLines !== undefined && prevLines >= 40 && typeof input.content === "string") {
            const nextLines = countLines(input.content)
            if (nextLines < prevLines * 0.45) {
              issues.push(
                `File shrank drastically on full \`write\` (${prevLines} -> ${nextLines} lines). Verify no existing logic was accidentally deleted.`,
              )
            }
          }
        }

        const bus = getBus()
        if (bus.getSettings?.().slopGuard === false) return
        const ext = path.extname(absPath).toLowerCase()
        if (CODE_EXTENSIONS.has(ext) && !absPath.toLowerCase().includes(`${path.sep}plugins${path.sep}`)) {
          const snippet = getModifiedText(event.tool, input, absPath)
          if (snippet) issues.push(...detectCodeSlop(snippet))
        }

        if (issues.length === 0) return
        bus.bump?.("slopCaught", issues.length)
        bus.logEvent?.("slop-and-safety-guard", `Slop caught in ${path.basename(filePath)}: ${issues[0]}`)
        const note = `[SLOP GUARD for "${filePath}"]:\n- ${issues.join("\n- ")}`
        event.result = appendSlopNote(event.result, note)
      } catch {
        // Keep tool execution resilient
      }
    })
  },
}
