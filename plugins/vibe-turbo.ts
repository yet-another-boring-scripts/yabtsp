import fs from "node:fs"
import path from "node:path"

interface SystemPartLike {
  type: "text"
  text: string
}

interface ToolResultLike {
  output?: unknown
  content?: string | Array<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }>
  metadata?: Record<string, unknown>
}

interface ToolAfterEvent {
  sessionID: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: ToolResultLike
  error?: { message?: string; error?: unknown }
}

interface PluginContextLike {
  location: { directory: string }
  session: {
    hook(
      name: "context",
      callback: (event: { sessionID: string; system: SystemPartLike[]; messages?: unknown[] }) => Promise<void> | void,
    ): Promise<unknown>
  }
  tool: {
    hook(name: "execute.after", callback: (event: ToolAfterEvent) => Promise<void> | void): Promise<unknown>
  }
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
  setSessionMeta?: (sessionID: string, patch: Record<string, unknown>) => void
  getSettings?: () => { autoErrorPeek?: boolean; unverifiedEditsTracker?: boolean }
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

const VIBE_FLOW_RULES = [
  "[VIBE TURBO]:",
  "- Batch independent read/grep/glob in parallel; never guess imports — check package.json/pyproject.toml first.",
  "- Run real build/test/smoke after edits before claiming done.",
].join("\n")

const MAX_SNIPPETS = 2
const CONTEXT_RADIUS = 4
const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"])
const VERIFY_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".cs", ".json", ".toml", ".yaml", ".yml",
])

const unverifiedBySession = new Map<string, Set<string>>()

function extractResultText(event: ToolAfterEvent): string {
  if (event.status === "error") {
    return event.error?.message || String(event.error?.error ?? "")
  }
  const res = event.result
  if (!res) return ""
  if (typeof res.content === "string") return res.content
  if (Array.isArray(res.content)) {
    return res.content
      .map((item) => (item && typeof item === "object" && "text" in item ? String((item as { text?: unknown }).text ?? "") : ""))
      .join("\n")
  }
  if (typeof res.output === "string") return res.output
  return ""
}

function findErrorLocations(text: string): Array<{ file: string; line: number }> {
  const seen = new Set<string>()
  const found: Array<{ file: string; line: number }> = []

  const patterns = [
    /([A-Za-z]:\\[^\s:"'()<>]+?\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)|(?:\.?\.?\/)?[A-Za-z0-9_.\-\\/]+?\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)):(\d+)(?::\d+)?/g,
    /([A-Za-z0-9_.\-\\/:]+?\.(?:ts|tsx))\(\s*(\d+)\s*,\s*\d+\s*\)/g,
    /File\s+"([^"]+?\.py)",\s+line\s+(\d+)/g,
  ]

  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const file = m[1]!
      const line = Number.parseInt(m[2]!, 10)
      if (!Number.isFinite(line) || line <= 0) continue
      if (/(?:node_modules|\.venv|site-packages|AppData|Program Files)/i.test(file)) continue
      const key = `${file}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({ file, line })
      if (found.length >= MAX_SNIPPETS) return found
    }
  }
  return found
}

function readCodeSnippet(fileRef: string, lineNum: number, workspaceDir: string): string | null {
  try {
    const abs = path.isAbsolute(fileRef) ? fileRef : path.resolve(workspaceDir, fileRef)
    if (!fs.existsSync(abs)) return null
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size > 512_000) return null

    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/)
    if (lineNum > lines.length) return null

    const start = Math.max(1, lineNum - CONTEXT_RADIUS)
    const end = Math.min(lines.length, lineNum + CONTEXT_RADIUS)
    const body = []
    for (let i = start; i <= end; i++) {
      const marker = i === lineNum ? ">" : " "
      body.push(`${marker} ${i}: ${lines[i - 1] ?? ""}`)
    }
    return `--- ${fileRef}:${lineNum} ---\n${body.join("\n")}`
  } catch {
    return null
  }
}

function appendNote(result: ToolResultLike | undefined, note: string): ToolResultLike {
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

function looksLikeVerificationRun(event: ToolAfterEvent, text: string): boolean {
  if (event.status !== "completed") return false
  if (/(?:Exit code:\s*[1-9]\d*|\b(?:ERR_[A-Z0-9_]+|TS\d{4,5}|SyntaxError|TypeError|ReferenceError|Traceback)\b|\[AUTO-CHECK ERRORS)/i.test(text)) {
    return false
  }
  if (event.tool === "execute") return true
  if (event.tool === "shell" && event.input && typeof event.input === "object") {
    const cmd = (event.input as { command?: unknown }).command
    if (typeof cmd === "string") {
      return /\b(?:test|vitest|jest|pytest|tsc|typecheck|build|lint|ruff|eslint|cargo|go|node|python|bun|npm|pnpm|yarn|uv|cmd\.exe)\b/i.test(cmd)
    }
  }
  return false
}

export default {
  id: "vibe-turbo",
  async setup(ctx: PluginContextLike) {
    await ctx.session.hook("context", (event) => {
      try {
        event.system.push({ type: "text", text: VIBE_FLOW_RULES })

        const bus = getBus()
        if (bus.getSettings?.().unverifiedEditsTracker === false) return
        const pending = unverifiedBySession.get(event.sessionID)
        if (pending && pending.size > 0 && Array.isArray(event.messages) && event.messages.length > 0) {
          const list = Array.from(pending).slice(-8)
          const note = `[UNVERIFIED EDITS — run build/test/check before finishing]: ${list.join(", ")}`
          // Append to the tail message (never event.system) so prefix cache stays intact
          const lastMsg = event.messages[event.messages.length - 1] as { content?: unknown } | undefined
          if (lastMsg && Array.isArray(lastMsg.content)) {
            lastMsg.content.push({ type: "text", text: `\n${note}` })
          } else if (lastMsg && typeof lastMsg.content === "string") {
            lastMsg.content = `${lastMsg.content}\n${note}`
          }
          bus.bump?.("unverifiedNudges", 1)
        }
      } catch {
        // Keep context resilient
      }
    })

    await ctx.tool.hook("execute.after", (event) => {
      try {
        const bus = getBus()
        const text = extractResultText(event)

        // Track modified files until a verification command passes
        if (event.status === "completed" && EDIT_TOOLS.has(event.tool) && event.input && typeof event.input === "object") {
          const rec = event.input as Record<string, unknown>
          const filePath =
            typeof rec.filePath === "string"
              ? rec.filePath
              : typeof rec.path === "string"
                ? rec.path
                : null
          if (filePath && VERIFY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
            const set = unverifiedBySession.get(event.sessionID) ?? new Set<string>()
            const label = path.isAbsolute(filePath)
              ? path.relative(ctx.location.directory, filePath) || path.basename(filePath)
              : filePath
            set.add(label.startsWith("..") ? path.basename(filePath) : label)
            unverifiedBySession.set(event.sessionID, set)
            bus.setSessionMeta?.(event.sessionID, { unverifiedFiles: Array.from(set) })
          }
        } else if (looksLikeVerificationRun(event, text)) {
          const had = unverifiedBySession.get(event.sessionID)
          if (had && had.size > 0) {
            had.clear()
            bus.setSessionMeta?.(event.sessionID, { unverifiedFiles: [] })
            bus.logEvent?.("vibe-turbo", "Verification command passed; unverified edits cleared", event.sessionID)
          }
        }

        if (event.tool !== "shell" && event.tool !== "execute") return
        if (bus.getSettings?.().autoErrorPeek === false) return
        if (!text || !/(?:error|exception|traceback|ts\d{4}|failed|syntaxerror|typeerror|referenceerror)/i.test(text)) {
          return
        }

        const locs = findErrorLocations(text)
        if (locs.length === 0) return

        const snippets = locs
          .map((l) => readCodeSnippet(l.file, l.line, ctx.location.directory))
          .filter((s): s is string => Boolean(s))

        if (snippets.length === 0) return
        bus.bump?.("errorPeeksInjected", snippets.length)
        bus.logEvent?.("vibe-turbo", `Auto Error Peek injected (${snippets.length} snippet(s))`, event.sessionID)
        event.result = appendNote(
          event.result,
          `[AUTO ERROR PEEK — code around failing line]:\n${snippets.join("\n")}`,
        )
      } catch {
        // Keep tool execution resilient
      }
    })
  },
}
