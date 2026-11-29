interface YabtspSettingsLike {
  optimizationPreset?: "save-money" | "save-tokens" | "custom"
  pruneMode?: "batch" | "sliding"
  pruneBatchSize?: number
  rtkCompress?: boolean
  keepLastOutputs?: number
  minCharsToPrune?: number
  dedupReads?: boolean
  cleanShellNoise?: boolean
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
  addSessionSavings?: (sessionID: string, charsSaved: number, prunedDelta?: number, dedupDelta?: number) => void
  getSettings?: () => YabtspSettingsLike
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

interface ToolAfterEvent {
  sessionID?: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: {
    output?: unknown
    content?: string | Array<{ type: "text"; text: string } | Record<string, unknown>>
    metadata?: Record<string, unknown>
  }
}

interface PluginContextLike {
  options: Record<string, unknown>
  session: {
    hook(
      name: "context" | "compaction",
      callback: (event: { sessionID?: string; messages: unknown[] }) => Promise<void> | void,
    ): Promise<unknown>
  }
  tool?: {
    hook(name: "execute.after", callback: (event: ToolAfterEvent) => Promise<void> | void): Promise<unknown>
  }
}

interface ToolCallLike {
  type: "tool-call"
  id: string
  name: string
  input?: Record<string, unknown>
}

interface ToolResultLike {
  type: "tool-result"
  id: string
  name: string
  namespace?: string
  result: {
    type: "json" | "text" | "error" | "content"
    value: unknown
  }
  providerExecuted?: boolean
  cache?: unknown
  providerMetadata?: Record<string, Record<string, unknown>>
}

interface MessageLike {
  id?: string
  role: "system" | "user" | "assistant" | "tool"
  content: unknown[]
  providerMetadata?: Record<string, Record<string, unknown>>
  metadata?: Record<string, unknown>
}

interface PruneOptions {
  keepLast: number
  minChars: number
  dedupReads: boolean
  cleanShellNoise: boolean
  pruneMode: "batch" | "sliding"
  batchSize: number
  rtkCompress: boolean
  tools?: Set<string>
  preserveErrors: boolean
  applyToCompaction: boolean
}

const DEFAULT_KEEP_LAST = 5
const DEFAULT_MIN_CHARS = 120
const DEFAULT_BATCH_SIZE = 15

// Matches ANSI escape sequences (colors, cursor movement, OSC sequences)
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

function parseOptions(raw: Record<string, unknown>): PruneOptions {
  const keepLast =
    typeof raw.keepLast === "number" && Number.isInteger(raw.keepLast) && raw.keepLast >= 0
      ? raw.keepLast
      : DEFAULT_KEEP_LAST
  const minChars =
    typeof raw.minChars === "number" && Number.isFinite(raw.minChars) && raw.minChars >= 0
      ? raw.minChars
      : DEFAULT_MIN_CHARS
  const batchSize =
    typeof raw.batchSize === "number" && Number.isFinite(raw.batchSize) && raw.batchSize >= 5
      ? Math.floor(raw.batchSize)
      : DEFAULT_BATCH_SIZE
  const dedupReads = raw.dedupReads !== false
  const cleanShellNoise = raw.cleanShellNoise !== false
  const pruneMode = raw.pruneMode === "sliding" ? "sliding" : "batch"
  const rtkCompress = raw.rtkCompress !== false
  const tools =
    Array.isArray(raw.tools) && raw.tools.every((item): item is string => typeof item === "string")
      ? new Set<string>(raw.tools)
      : undefined
  const preserveErrors = raw.preserveErrors === true
  const applyToCompaction = raw.applyToCompaction === true
  return {
    keepLast,
    minChars,
    dedupReads,
    cleanShellNoise,
    pruneMode,
    batchSize,
    rtkCompress,
    tools,
    preserveErrors,
    applyToCompaction,
  }
}

function safeJsonLength(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value === "string") return value.length
  try {
    return JSON.stringify(value).length
  } catch {
    return String(value).length
  }
}

function estimateResultChars(result: ToolResultLike["result"] | undefined): number {
  if (!result || typeof result !== "object") return 0
  if (result.type === "text" || result.type === "error") {
    return typeof result.value === "string" ? result.value.length : safeJsonLength(result.value)
  }
  if (result.type === "json") {
    return safeJsonLength(result.value)
  }
  if (result.type === "content" && Array.isArray(result.value)) {
    let total = 0
    for (const item of result.value) {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
        const text = (item as { text?: unknown }).text
        total += typeof text === "string" ? text.length : 0
      } else {
        total += safeJsonLength(item) + 500
      }
    }
    return total
  }
  return safeJsonLength(result)
}

function formatChars(chars: number): string {
  if (chars >= 1000) return `${(chars / 1000).toFixed(1)}k`
  return String(chars)
}

function cleanTerminalOutput(text: string): string {
  if (!text) return text
  // Strip ANSI escape codes
  let cleaned = text.replace(ANSI_REGEX, "")
  // Handle carriage-return progress bar overwrites: keep only final segment per line
  if (cleaned.includes("\r")) {
    cleaned = cleaned
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line
        const parts = line.split("\r").filter((s) => s.length > 0)
        return parts.length > 0 ? parts[parts.length - 1]! : ""
      })
      .join("\n")
  }
  // Collapse noisy progress/spinner/duplicate lines
  const lines = cleaned.split("\n")
  const out: string[] = []
  let prevLine = ""
  let repeatCount = 0

  for (const line of lines) {
    const trimmed = line.trim()
    // Skip pure spinner/progress-bar frames
    if (/^(?:[|/\-\\⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*|\[[=>#\-\s]{4,}\]\s*\d*%?)$/.test(trimmed)) {
      continue
    }
    if (trimmed.length > 0 && trimmed === prevLine) {
      repeatCount++
      continue
    }
    if (repeatCount > 0) {
      out.push(`  [... repeated ${repeatCount} more time(s)]`)
      repeatCount = 0
    }
    out.push(line)
    prevLine = trimmed
  }
  if (repeatCount > 0) {
    out.push(`  [... repeated ${repeatCount} more time(s)]`)
  }
  return out.join("\n")
}

function cleanToolResultNoise(part: ToolResultLike): ToolResultLike | null {
  if (!part.result || typeof part.result !== "object") return null
  if (part.name !== "shell" && part.name !== "execute") return null

  if ((part.result.type === "text" || part.result.type === "error") && typeof part.result.value === "string") {
    const cleaned = cleanTerminalOutput(part.result.value)
    if (cleaned !== part.result.value) {
      return {
        ...part,
        result: { ...part.result, value: cleaned },
      }
    }
  } else if (part.result.type === "content" && Array.isArray(part.result.value)) {
    let changed = false
    const nextValue = part.result.value.map((item) => {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
        const text = (item as { text?: unknown }).text
        if (typeof text === "string") {
          const cleaned = cleanTerminalOutput(text)
          if (cleaned !== text) {
            changed = true
            return { ...item, text: cleaned }
          }
        }
      }
      return item
    })
    if (changed) {
      return {
        ...part,
        result: { ...part.result, value: nextValue },
      }
    }
  }
  return null
}

function getReadKey(call: ToolCallLike): { key: string; filePath: string; isFullRead: boolean } | null {
  if (call.name !== "read" || !call.input || typeof call.input !== "object") return null
  const filePath =
    typeof call.input.filePath === "string"
      ? call.input.filePath
      : typeof call.input.path === "string"
        ? call.input.path
        : null
  if (!filePath) return null

  const offset = typeof call.input.offset === "number" ? call.input.offset : undefined
  const limit = typeof call.input.limit === "number" ? call.input.limit : undefined
  const isFullRead = offset === undefined && limit === undefined
  const key = `${filePath}::${offset ?? ""}::${limit ?? ""}`
  return { key, filePath, isFullRead }
}

function isTargetToolResult(part: unknown, options: PruneOptions): part is ToolResultLike {
  if (!part || typeof part !== "object") return false
  const candidate = part as Partial<ToolResultLike>
  if (candidate.type !== "tool-result") return false
  if (options.tools && (!candidate.name || !options.tools.has(candidate.name))) return false
  if (options.preserveErrors && candidate.result?.type === "error") return false
  return true
}

function cloneMessage(msg: MessageLike, content: unknown[]): MessageLike {
  try {
    const proto = Object.getPrototypeOf(msg)
    if (proto && proto !== Object.prototype) {
      return Object.assign(Object.create(proto), msg, { content })
    }
  } catch {
    // Fall back to plain spread below
  }
  return { ...msg, content }
}

// Track already-counted tool-result IDs per session so re-pruning the same DB message across turns never inflates stats
const countedActionsBySession = new Map<string, Set<string>>()

function markCounted(sessionKey: string, actionKey: string): boolean {
  let set = countedActionsBySession.get(sessionKey)
  if (!set) {
    if (countedActionsBySession.size >= 60) {
      const firstKey = countedActionsBySession.keys().next().value
      if (firstKey !== undefined) countedActionsBySession.delete(firstKey)
    }
    set = new Set<string>()
    countedActionsBySession.set(sessionKey, set)
  }
  if (set.has(actionKey)) return false
  if (set.size >= 2000) {
    const first = set.values().next().value
    if (first !== undefined) set.delete(first)
  }
  set.add(actionKey)
  return true
}

function pruneMessages(
  messages: MessageLike[],
  options: PruneOptions,
  sessionID?: string,
): MessageLike[] {
  // 1. Index tool calls by id so we can deduplicate repeated `read` calls
  const callById = new Map<string, ToolCallLike>()
  const locations: Array<{ msgIndex: number; partIndex: number; part: ToolResultLike }> = []

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex]
    if (!msg || !Array.isArray(msg.content)) continue

    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "tool-call") {
          const tc = part as ToolCallLike
          if (typeof tc.id === "string") callById.set(tc.id, tc)
        }
      }
    }

    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (let partIndex = 0; partIndex < msg.content.length; partIndex++) {
      const part = msg.content[partIndex]
      if (isTargetToolResult(part, options)) {
        locations.push({ msgIndex, partIndex, part })
      }
    }
  }

  // 2 & 3. Choose pruning boundary:
  // - "sliding" (save-tokens): prune everything before last N on every turn + dedup immediately.
  // - "batch" (save-money): only prune/dedup indices < batchCutoff so trailing messages keep prefix cache 90%+ intact!
  const eligibleCount = Math.max(0, locations.length - options.keepLast)
  const batchCutoff =
    options.pruneMode === "batch"
      ? Math.floor(eligibleCount / Math.max(5, options.batchSize)) * Math.max(5, options.batchSize)
      : locations.length

  const dedupTargets = new Map<string, string>() // "msgIndex:partIndex" -> filePath
  if (options.dedupReads) {
    const seenExact = new Map<string, number>() // exact key -> latest index in `locations`
    const seenFullByPath = new Map<string, number>() // filePath -> latest full-read index in `locations`

    for (let i = locations.length - 1; i >= 0; i--) {
      const loc = locations[i]!
      const call = callById.get(loc.part.id)
      if (!call) continue
      const readInfo = getReadKey(call)
      if (!readInfo) continue

      const locKey = `${loc.msgIndex}:${loc.partIndex}`
      if (i < batchCutoff && (seenExact.has(readInfo.key) || seenFullByPath.has(readInfo.filePath))) {
        dedupTargets.set(locKey, readInfo.filePath)
      } else {
        seenExact.set(readInfo.key, i)
        if (readInfo.isFullRead) {
          seenFullByPath.set(readInfo.filePath, i)
        }
      }
    }
  }

  const nonDedupLocations = locations
    .map((loc, idx) => ({ loc, idx }))
    .filter(({ loc }) => !dedupTargets.has(`${loc.msgIndex}:${loc.partIndex}`))

  const pruneTargets = new Set<string>()
  const pruneCount = nonDedupLocations.length - options.keepLast
  for (let i = 0; i < pruneCount; i++) {
    const item = nonDedupLocations[i]!
    if (options.pruneMode === "batch" && item.idx >= batchCutoff) continue
    pruneTargets.add(`${item.loc.msgIndex}:${item.loc.partIndex}`)
  }

  let changed = false
  let charsSavedThisPass = 0
  let dedupCountThisPass = 0
  let prunedCountThisPass = 0
  let cleanedCountThisPass = 0
  const sessionKey = sessionID || "__global__"

  const nextMessages = messages.map((msg, msgIndex) => {
    if (!msg || (msg.role !== "tool" && msg.role !== "assistant") || !Array.isArray(msg.content)) {
      return msg
    }

    let msgChanged = false
    const nextContent = msg.content.map((rawPart, partIndex) => {
      if (!isTargetToolResult(rawPart, options)) return rawPart
      let toolResult = rawPart
      const locKey = `${msgIndex}:${partIndex}`
      const uniquePartKey = toolResult.id || locKey

      const dedupFilePath = dedupTargets.get(locKey)
      if (dedupFilePath) {
        const chars = estimateResultChars(toolResult.result)
        if (chars > options.minChars) {
          msgChanged = true
          const placeholder = `[deduplicated: "${dedupFilePath}" (${formatChars(chars)} chars) was read again more recently below]`
          if (markCounted(sessionKey, `${uniquePartKey}:dedup`)) {
            charsSavedThisPass += Math.max(0, chars - placeholder.length)
            dedupCountThisPass++
          }
          return {
            ...toolResult,
            result: {
              type: "text" as const,
              value: placeholder,
            },
          }
        }
      }

      if (pruneTargets.has(locKey)) {
        const chars = estimateResultChars(toolResult.result)
        if (chars > options.minChars) {
          msgChanged = true
          const isError = toolResult.result?.type === "error"
          const placeholder = `[pruned ${isError ? "error " : ""}output of ${toolResult.name} (${formatChars(chars)} chars); only last ${options.keepLast} tool outputs kept]`
          if (markCounted(sessionKey, `${uniquePartKey}:prune`)) {
            charsSavedThisPass += Math.max(0, chars - placeholder.length)
            prunedCountThisPass++
          }
          return {
            ...toolResult,
            result: {
              type: isError ? ("error" as const) : ("text" as const),
              value: placeholder,
            },
          }
        }
      }

      if (options.cleanShellNoise) {
        const beforeChars = estimateResultChars(toolResult.result)
        const cleaned = cleanToolResultNoise(toolResult)
        if (cleaned) {
          msgChanged = true
          const afterChars = estimateResultChars(cleaned.result)
          if (markCounted(sessionKey, `${uniquePartKey}:ansi`)) {
            charsSavedThisPass += Math.max(0, beforeChars - afterChars)
            cleanedCountThisPass++
          }
          toolResult = cleaned
        }
      }

      return toolResult
    })

    if (!msgChanged) return msg
    changed = true
    return cloneMessage(msg, nextContent)
  })

  if (changed) {
    const bus = getBus()
    if (charsSavedThisPass > 0) bus.bump?.("charsSaved", charsSavedThisPass)
    if (dedupCountThisPass > 0) bus.bump?.("dedupReads", dedupCountThisPass)
    if (prunedCountThisPass > 0) bus.bump?.("prunedOutputs", prunedCountThisPass)
    if (cleanedCountThisPass > 0) bus.bump?.("ansiCleaned", cleanedCountThisPass)
    if (sessionID && charsSavedThisPass > 0) {
      bus.addSessionSavings?.(sessionID, charsSavedThisPass, prunedCountThisPass, dedupCountThisPass)
    }
  }

  return changed ? nextMessages : messages
}

function getEffectiveOptions(base: PruneOptions): PruneOptions {
  const s = getBus().getSettings?.()
  if (!s) return base
  return {
    ...base,
    keepLast: typeof s.keepLastOutputs === "number" ? s.keepLastOutputs : base.keepLast,
    minChars: typeof s.minCharsToPrune === "number" ? s.minCharsToPrune : base.minChars,
    dedupReads: typeof s.dedupReads === "boolean" ? s.dedupReads : base.dedupReads,
    cleanShellNoise: typeof s.cleanShellNoise === "boolean" ? s.cleanShellNoise : base.cleanShellNoise,
    pruneMode: s.pruneMode === "sliding" || s.pruneMode === "batch" ? s.pruneMode : base.pruneMode,
    batchSize: typeof s.pruneBatchSize === "number" ? s.pruneBatchSize : base.batchSize,
    rtkCompress: typeof s.rtkCompress === "boolean" ? s.rtkCompress : base.rtkCompress,
  }
}

// Built-in RTK-style output compressor: shrinks new shell/grep/glob outputs AT execute.after
// before they enter conversation history (append-only -> preserves 100% of prefix cache).
function compressWithRtk(tool: string, input: unknown, raw: string): string | null {
  if (!raw || raw.length < 450) return null
  const cleaned = cleanTerminalOutput(raw)
  const lines = cleaned.split(/\r?\n/)
  const cmd =
    tool === "shell" && input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string"
      ? (input as { command: string }).command.trim()
      : ""

  let outLines = lines
  let compressed = false

  if (tool === "shell" && /\bgit\s+status\b/i.test(cmd)) {
    const filtered = lines.filter((l) => !/^\s*\(use "git /i.test(l) && l.trim() !== "")
    if (filtered.length < lines.length - 2) {
      outLines = filtered
      compressed = true
    }
  } else if (tool === "shell" && /\b(?:npm|pnpm|yarn|bun|vitest|jest|pytest|cargo|go)\s+(?:test|run\s+test)/i.test(cmd)) {
    const kept: string[] = []
    let passBuf: string[] = []
    const flushPass = () => {
      if (passBuf.length > 5) {
        kept.push(`[rtk: ${passBuf.length} passing test lines collapsed]`)
      } else if (passBuf.length > 0) {
        kept.push(...passBuf)
      }
      passBuf = []
    }
    for (const l of lines) {
      if (/^\s*(?:✓|✔|PASS\b|ok\s+\d+|passed\b|\.\.\.\s*ok$)/i.test(l) && !/fail|error|err!/i.test(l)) {
        passBuf.push(l)
        continue
      }
      flushPass()
      kept.push(l)
    }
    flushPass()
    if (kept.length < lines.length - 4) {
      outLines = kept
      compressed = true
    }
  } else if (tool === "shell" && /\b(?:npm|pnpm|yarn|pip|uv|cargo)\s+(?:install|i|add|ci|build)\b/i.test(cmd)) {
    const filtered = lines.filter(
      (l) => !/^\s*(?:Downloading|Fetching|Resolving|Unpacking|added \d+ packages|Progress:|http fetch GET)/i.test(l),
    )
    if (filtered.length < lines.length - 5) {
      outLines = filtered
      compressed = true
    }
  } else if (tool === "grep" || tool === "glob") {
    if (lines.length > 90) {
      outLines = [
        ...lines.slice(0, 60),
        `[rtk: ${lines.length - 75} matching lines omitted — narrow pattern if needed]`,
        ...lines.slice(-15),
      ]
      compressed = true
    }
  }

  // Generic head+tail safety net for huge command logs (>130 lines or >6500 chars)
  // Also collapse repetitive vendor/internal stacktrace frames in shell logs (node_modules, node:internal, .venv)
  if (tool === "shell" && outLines.length > 15) {
    const vendorRe = /^\s*at\s+.*(?:node_modules[\\/]|node:internal\/|site-packages[\\/]|[\\/]\.venv[\\/]|webpack:|vite\/dist)/i
    const filtered: string[] = []
    let vendorRun = 0
    let stashed: string[] = []
    for (const l of outLines) {
      if (vendorRe.test(l)) {
        vendorRun++
        if (stashed.length < 2) stashed.push(l)
        continue
      }
      if (vendorRun >= 3) {
        filtered.push(`[rtk: ${vendorRun} vendor/internal stack frames omitted]`)
        compressed = true
      } else if (stashed.length > 0) {
        filtered.push(...stashed)
      }
      vendorRun = 0
      stashed = []
      filtered.push(l)
    }
    if (vendorRun >= 3) {
      filtered.push(`[rtk: ${vendorRun} vendor/internal stack frames omitted]`)
      compressed = true
    } else if (stashed.length > 0) {
      filtered.push(...stashed)
    }
    outLines = filtered
  }

  if (outLines.length > 130) {
    outLines = [
      ...outLines.slice(0, 65),
      `[rtk: ${outLines.length - 110} middle lines compressed]`,
      ...outLines.slice(-45),
    ]
    compressed = true
  }

  let result = outLines.join("\n")
  if (result.length > 7000) {
    result = `${result.slice(0, 3600)}\n\n[rtk: ${result.length - 6000} middle chars compressed]\n\n${result.slice(-2400)}`
    compressed = true
  }

  if (!compressed && cleaned.length >= raw.length - 120) return null
  if (result.length >= raw.length - 100) return null
  return result
}

export default {
  id: "prune-tool-outputs",
  async setup(ctx: PluginContextLike) {
    const options = parseOptions(ctx.options ?? {})

    if (ctx.tool) {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (event.tool !== "shell" && event.tool !== "grep" && event.tool !== "glob") return
          const eff = getEffectiveOptions(options)
          if (!eff.rtkCompress || !event.result) return

          const res = event.result
          let rawText: string | null = null
          let mode: "content-str" | "content-arr" | "output-str" | null = null

          if (typeof res.content === "string") {
            rawText = res.content
            mode = "content-str"
          } else if (Array.isArray(res.content)) {
            const firstText = res.content.find(
              (p): p is { type: "text"; text: string } =>
                Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string"),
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
          const compacted = compressWithRtk(event.tool, event.input, rawText)
          if (!compacted) return

          const saved = rawText.length - compacted.length
          if (mode === "content-str") event.result = { ...res, content: compacted }
          else if (mode === "output-str") event.result = { ...res, output: compacted }
          else if (mode === "content-arr") {
            event.result = { ...res, content: [{ type: "text", text: compacted }] }
          }

          const bus = getBus()
          bus.bump?.("rtkCompressed", 1)
          bus.bump?.("charsSaved", saved)
          if (event.sessionID) bus.addSessionSavings?.(event.sessionID, saved, 0, 0)
        } catch {
          // Keep tool execution resilient
        }
      })
    }

    await ctx.session.hook("context", (event) => {
      try {
        const updated = pruneMessages(event.messages as MessageLike[], getEffectiveOptions(options), event.sessionID)
        if (updated !== (event.messages as unknown)) {
          event.messages = updated
        }
      } catch {
        // Keep session resilient if a message shape differs
      }
    })

    if (options.applyToCompaction) {
      await ctx.session.hook("compaction", (event) => {
        try {
          const updated = pruneMessages(event.messages as MessageLike[], getEffectiveOptions(options), event.sessionID)
          if (updated !== (event.messages as unknown)) {
            event.messages = updated
          }
        } catch {
          // Keep compaction resilient
        }
      })
    }
  },
}
