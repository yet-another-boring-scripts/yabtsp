import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

interface ToolResultLike {
  output?: unknown
  content?: string | Array<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }>
  metadata?: Record<string, unknown>
}

interface ToolAfterEvent {
  sessionID?: string
  tool: string
  input: unknown
  status: "completed" | "error"
  result?: ToolResultLike
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
  getSettings?: () => { autoTypecheck?: boolean }
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

interface PluginContextLike {
  location: { directory: string }
  tool: {
    hook(
      name: "execute.after",
      callback: (event: ToolAfterEvent) => Promise<void> | void,
    ): Promise<unknown>
  }
}

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"])
const MAX_ERROR_CHARS = 1800
const lastTscRunByRoot = new Map<string, number>()
const TSC_COOLDOWN_MS = 1500

function findUp(startDir: string, targetFile: string, maxHops = 8): string | null {
  let current = startDir
  for (let i = 0; i < maxHops; i++) {
    const candidate = path.join(current, targetFile)
    if (fs.existsSync(candidate)) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function runCmd(cmd: string, args: string[], cwd: string, timeout = 10_000): { ok: boolean; output: string } {
  try {
    execFileSync(cmd, args, {
      cwd,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { ok: true, output: "" }
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string; killed?: boolean }
    if (e.killed) {
      return { ok: true, output: "" } // Do not block or emit false errors on timeout
    }
    const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : ""
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf8") : ""
    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n")
    return { ok: false, output: combined || e.message || "Check failed" }
  }
}

function checkFile(filePath: string, workspaceDir: string): string | null {
  const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(workspaceDir, filePath)
  if (!fs.existsSync(absPath)) return null

  const ext = path.extname(absPath).toLowerCase()
  const fileDir = path.dirname(absPath)

  // 1. JSON validation (instant)
  if (ext === ".json") {
    try {
      const raw = fs.readFileSync(absPath, "utf8")
      JSON.parse(raw)
      return null
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return `JSON syntax error in ${absPath}:\n${msg}`
    }
  }

  // 2. JavaScript syntax check (instant)
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const res = runCmd("node", ["--check", absPath], fileDir, 5000)
    if (!res.ok && !/enoent/i.test(res.output)) return res.output
    return null
  }

  // 3. TypeScript check (tsconfig tsc --noEmit if available, else node syntax check)
  if (ext === ".ts" || ext === ".tsx") {
    const tsRoot = findUp(fileDir, "tsconfig.json")
    if (tsRoot) {
      const localTscJs = path.join(tsRoot, "node_modules", "typescript", "bin", "tsc")
      if (fs.existsSync(localTscJs)) {
        const now = Date.now()
        const lastRun = lastTscRunByRoot.get(tsRoot) ?? 0
        if (now - lastRun < TSC_COOLDOWN_MS) return null
        lastTscRunByRoot.set(tsRoot, now)

        const res = runCmd("node", [localTscJs, "--noEmit", "--pretty", "false"], tsRoot, 12_000)
        if (!res.ok && !/enoent/i.test(res.output)) return res.output
        return null
      }
    }
    return null
  }

  // 4. Python syntax (+ ruff if installed)
  if (ext === ".py") {
    const pyCmd = process.platform === "win32" ? "python" : "python3"
    const res = runCmd(pyCmd, ["-m", "py_compile", absPath], fileDir, 5000)
    if (!res.ok) return res.output
    const ruff = runCmd("ruff", ["check", "--output-format", "concise", absPath], fileDir, 5000)
    if (!ruff.ok && !/not recognized|enoent/i.test(ruff.output)) {
      return ruff.output
    }
    return null
  }

  // 5. Go vet
  if (ext === ".go") {
    const goRoot = findUp(fileDir, "go.mod")
    if (goRoot) {
      const res = runCmd("go", ["vet", "./..."], goRoot, 12_000)
      if (!res.ok && !/enoent/i.test(res.output)) return res.output
    }
    return null
  }

  // 6. Rust cargo check
  if (ext === ".rs") {
    const cargoRoot = findUp(fileDir, "Cargo.toml")
    if (cargoRoot) {
      const res = runCmd("cargo", ["check", "--message-format", "short"], cargoRoot, 15_000)
      if (!res.ok && !/enoent/i.test(res.output)) return res.output
    }
    return null
  }

  return null
}

function appendCheckNote(result: ToolResultLike | undefined, note: string): ToolResultLike {
  if (!result) return { content: note }

  if (typeof result.content === "string") {
    return {
      ...result,
      content: result.content ? `${result.content}\n\n${note}` : note,
    }
  }
  if (Array.isArray(result.content)) {
    return {
      ...result,
      content: [...result.content, { type: "text", text: `\n${note}` }],
    }
  }
  if (typeof result.output === "string") {
    return {
      ...result,
      output: `${result.output}\n\n${note}`,
    }
  }
  return {
    ...result,
    content: note,
  }
}

export default {
  id: "auto-typecheck",
  async setup(ctx: PluginContextLike) {
    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed" || !EDIT_TOOLS.has(event.tool)) return
        if (!event.input || typeof event.input !== "object") return
        const rec = event.input as Record<string, unknown>
        const filePath =
          typeof rec.filePath === "string"
            ? rec.filePath
            : typeof rec.path === "string"
              ? rec.path
              : null
        if (!filePath) return

        const bus = getBus()
        if (bus.getSettings?.().autoTypecheck === false) return
        bus.bump?.("typecheckRuns", 1)
        const errorText = checkFile(filePath, ctx.location.directory)
        if (!errorText) return

        bus.bump?.("typecheckErrorsCaught", 1)
        bus.logEvent?.("auto-typecheck", `Caught errors in ${path.basename(filePath)}`, event.sessionID)

        const trimmed =
          errorText.length > MAX_ERROR_CHARS
            ? errorText.slice(0, MAX_ERROR_CHARS) + "\n... (errors truncated)"
            : errorText

        event.result = appendCheckNote(
          event.result,
          `[AUTO-CHECK ERRORS after modifying "${filePath}" — fix these before finishing]:\n${trimmed}`,
        )
      } catch {
        // Never break tool execution on checker failure
      }
    })
  },
}
