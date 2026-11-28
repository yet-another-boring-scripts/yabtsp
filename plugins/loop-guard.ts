interface SystemPartLike {
  type: "text"
  text: string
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
  result?: {
    type?: string
    value?: unknown
  }
}

interface MessageLike {
  role: "system" | "user" | "assistant" | "tool"
  content: unknown[]
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

interface PluginContextLike {
  session: {
    hook(
      name: "context",
      callback: (event: { sessionID?: string; system: SystemPartLike[]; messages: MessageLike[] }) => Promise<void> | void,
    ): Promise<unknown>
  }
}

function normalizeSignature(call: ToolCallLike): string {
  const input = call.input && typeof call.input === "object" ? call.input : {}
  const name = call.name

  if (name === "shell") {
    const cmd = typeof input.command === "string" ? input.command.trim().replace(/\s+/g, " ") : ""
    return `shell:${cmd.slice(0, 140)}`
  }
  if (name === "read" || name === "edit" || name === "write" || name === "apply_patch") {
    const file =
      typeof input.filePath === "string"
        ? input.filePath
        : typeof input.path === "string"
          ? input.path
          : ""
    return `${name}:${file}`
  }
  if (name === "grep" || name === "glob") {
    const pat = typeof input.pattern === "string" ? input.pattern : ""
    const dir = typeof input.path === "string" ? input.path : ""
    return `${name}:${pat}@${dir}`
  }
  try {
    return `${name}:${JSON.stringify(input).slice(0, 140)}`
  } catch {
    return name
  }
}

function resultLooksLikeError(part: ToolResultLike | undefined): boolean {
  if (!part?.result) return false
  if (part.result.type === "error") return true
  const raw =
    typeof part.result.value === "string"
      ? part.result.value
      : JSON.stringify(part.result.value ?? "")
  return /(?:^|\s)(?:error|err_|exception|traceback|failed|enoent|syntaxerror|typeerror|ts\d{4}:)/i.test(
    raw.slice(0, 1500),
  )
}

function detectLoopWarning(messages: MessageLike[]): string | null {
  const calls: ToolCallLike[] = []
  const resultsById = new Map<string, ToolResultLike>()

  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      const p = part as { type?: unknown }
      if (msg.role === "assistant" && p.type === "tool-call") {
        calls.push(part as ToolCallLike)
      } else if ((msg.role === "tool" || msg.role === "assistant") && p.type === "tool-result") {
        const tr = part as ToolResultLike
        if (typeof tr.id === "string") resultsById.set(tr.id, tr)
      }
    }
  }

  if (calls.length < 3) return null

  // Inspect only the recent window of tool calls
  const recent = calls.slice(-10)
  const counts = new Map<string, { count: number; errors: number; sample: string }>()
  const editCountsByFile = new Map<string, number>()

  for (const call of recent) {
    const sig = normalizeSignature(call)
    const entry = counts.get(sig) ?? { count: 0, errors: 0, sample: sig }
    entry.count++
    if (resultLooksLikeError(resultsById.get(call.id))) {
      entry.errors++
    }
    counts.set(sig, entry)

    if (call.name === "edit" || call.name === "write" || call.name === "apply_patch") {
      const input = call.input && typeof call.input === "object" ? call.input : {}
      const file =
        typeof input.filePath === "string"
          ? input.filePath
          : typeof input.path === "string"
            ? input.path
            : ""
      if (file) {
        editCountsByFile.set(file, (editCountsByFile.get(file) ?? 0) + 1)
      }
    }
  }

  // Check consecutive identical tail calls (3+ in a row)
  const lastSig = normalizeSignature(recent[recent.length - 1]!)
  let consecutive = 0
  for (let i = recent.length - 1; i >= 0; i--) {
    if (normalizeSignature(recent[i]!) === lastSig) consecutive++
    else break
  }

  if (consecutive >= 3) {
    return `[LOOP GUARD]: You ran "${lastSig}" ${consecutive} times in a row. STOP repeating the exact same action. Re-read the full error/file from scratch, rethink your root-cause hypothesis, and switch to a different approach.`
  }

  // Check repeated failing call in recent window
  for (const entry of counts.values()) {
    if (entry.count >= 3 && entry.errors >= 2) {
      return `[LOOP GUARD]: "${entry.sample}" has failed repeatedly (${entry.errors}/${entry.count} recent calls). Do NOT retry the same fix/command blindly. Inspect the actual cause or ask the user if blocked.`
    }
  }

  // Check thrashing the same file with edits (4+ times in last 10 tool calls)
  for (const [file, count] of editCountsByFile.entries()) {
    if (count >= 4) {
      return `[LOOP GUARD]: File "${file}" was edited ${count} times in the last ${recent.length} tool calls. Pause, read the surrounding context/types carefully, and fix the underlying design issue in one clean pass.`
    }
  }

  return null
}

export default {
  id: "loop-guard",
  async setup(ctx: PluginContextLike) {
    await ctx.session.hook("context", (event) => {
      try {
        const warning = detectLoopWarning(event.messages)
        if (warning) {
          event.system.push({ type: "text", text: warning })
          const bus = getBus()
          bus.bump?.("loopsIntercepted", 1)
          bus.logEvent?.("loop-guard", warning.slice(0, 140), event.sessionID)
        }
      } catch {
        // Keep context resilient
      }
    })
  },
}
