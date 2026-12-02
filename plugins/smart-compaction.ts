import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

interface SystemPartLike {
  type: "text"
  text: string
}

interface MessageLike {
  role: "system" | "user" | "assistant" | "tool"
  content: unknown[]
}

interface SessionHookEvent {
  sessionID: string
  system: SystemPartLike[]
  messages: MessageLike[]
}

interface PluginContextLike {
  location: { directory: string }
  session: {
    hook(
      name: "context" | "compaction",
      callback: (event: SessionHookEvent) => Promise<void> | void,
    ): Promise<unknown>
  }
}

interface PackBus {
  bump?: (metric: string, delta?: number) => void
  logEvent?: (plugin: string, msg: string, sessionID?: string) => void
}

function getBus(): PackBus {
  return ((globalThis as Record<string, unknown>).__OPENCODE_PACK_BUS__ as PackBus) ?? {}
}

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  "coverage",
  ".cache",
  ".opencode",
  ".idea",
  ".vscode",
  "bin",
  "obj",
])

const KEY_NPM_STACK = new Set([
  "next",
  "react",
  "react-dom",
  "vue",
  "nuxt",
  "svelte",
  "astro",
  "vite",
  "tailwindcss",
  "typescript",
  "zod",
  "prisma",
  "@prisma/client",
  "drizzle-orm",
  "express",
  "fastify",
  "hono",
  "elysia",
  "effect",
  "vitest",
  "jest",
  "playwright",
  "@playwright/test",
  "electron",
  "eslint",
  "@opencode/plugin",
])

const KEY_PY_STACK = new Set([
  "fastapi",
  "django",
  "flask",
  "pydantic",
  "sqlalchemy",
  "pytest",
  "ruff",
  "uvicorn",
  "aiohttp",
  "httpx",
  "torch",
  "numpy",
  "pandas",
])

const MAX_TREE_ENTRIES = 45
const MAX_DEPTH = 3
const MAX_MAP_CHARS = 1100
const MAP_CACHE_TTL_MS = 600_000

interface CachedMap {
  text: string
  updatedAt: number
}

const mapCache = new Map<string, CachedMap>()
const lastCompactionBySession = new Map<string, number>()

function safeReadText(filePath: string, maxBytes = 24_576): string | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    const fd = fs.openSync(filePath, "r")
    try {
      const buf = Buffer.alloc(Math.min(stat.size, maxBytes))
      const read = fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.subarray(0, read).toString("utf8")
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function buildCompactTree(rootDir: string): string {
  const lines: string[] = []
  let truncated = false

  function walk(dir: string, depth: number, prefix: string) {
    if (lines.length >= MAX_TREE_ENTRIES) {
      truncated = true
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    for (const entry of entries) {
      if (lines.length >= MAX_TREE_ENTRIES) {
        truncated = true
        return
      }
      if (entry.isDirectory() && IGNORE_DIRS.has(entry.name)) continue

      if (entry.isDirectory()) {
        lines.push(`${prefix}${entry.name}/`)
        if (depth < MAX_DEPTH) {
          walk(path.join(dir, entry.name), depth + 1, `${prefix}  `)
        }
      } else {
        lines.push(`${prefix}${entry.name}`)
      }
    }
  }

  walk(rootDir, 1, "")
  if (truncated) lines.push("... (truncated)")
  return lines.join("\n")
}

function resolveInstalledNpmVersion(rootDir: string, pkgName: string, declared: string): string {
  try {
    const pkgJson = path.join(rootDir, "node_modules", ...pkgName.split("/"), "package.json")
    const txt = safeReadText(pkgJson, 2048)
    if (txt) {
      const parsed = JSON.parse(txt) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version) {
        const parts = parsed.version.split(".")
        return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : parsed.version
      }
    }
  } catch {
    // ignore
  }
  return declared.replace(/^[~^>=<\s]+/, "")
}

function extractManifestSummary(rootDir: string): string[] {
  const facts: string[] = []
  const stackVersions: string[] = []

  const pkgText = safeReadText(path.join(rootDir, "package.json"))
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as Record<string, unknown>
      const name = typeof pkg.name === "string" ? pkg.name : "unnamed"
      const scripts =
        pkg.scripts && typeof pkg.scripts === "object"
          ? Object.keys(pkg.scripts as Record<string, unknown>).slice(0, 10)
          : []
      const depsObj =
        pkg.dependencies && typeof pkg.dependencies === "object"
          ? (pkg.dependencies as Record<string, unknown>)
          : {}
      const devDepsObj =
        pkg.devDependencies && typeof pkg.devDependencies === "object"
          ? (pkg.devDependencies as Record<string, unknown>)
          : {}

      const allDeps = { ...depsObj, ...devDepsObj }
      for (const [dep, ver] of Object.entries(allDeps)) {
        if (KEY_NPM_STACK.has(dep) && typeof ver === "string") {
          stackVersions.push(`${dep}@${resolveInstalledNpmVersion(rootDir, dep, ver)}`)
        }
      }

      facts.push(
        `package.json (${name}): scripts=[${scripts.join(", ")}] deps=[${Object.keys(depsObj).slice(0, 10).join(", ")}]`,
      )
    } catch {
      // ignore invalid json
    }
  }

  const pyText = safeReadText(path.join(rootDir, "pyproject.toml"))
  if (pyText) {
    const nameMatch = pyText.match(/^\s*name\s*=\s*["']([^"']+)["']/m)
    facts.push(`pyproject.toml: name=${nameMatch?.[1] ?? "unknown"}`)
    for (const pkg of KEY_PY_STACK) {
      const m = pyText.match(new RegExp(`["']${pkg}\\s*([><=~!^][^"']*)?["']`, "i"))
      if (m) stackVersions.push(`${pkg}${m[1] ? m[1].trim() : ""}`)
    }
  }

  const reqText = safeReadText(path.join(rootDir, "requirements.txt"))
  if (reqText) {
    for (const line of reqText.split(/\r?\n/)) {
      const m = line.trim().match(/^([A-Za-z0-9_.-]+)\s*([=><!~]+\s*[^\s;#]+)?/)
      if (m && KEY_PY_STACK.has(m[1]!.toLowerCase())) {
        stackVersions.push(`${m[1]!.toLowerCase()}${m[2] ? m[2].replace(/\s+/g, "") : ""}`)
      }
    }
  }

  const cargoText = safeReadText(path.join(rootDir, "Cargo.toml"))
  if (cargoText) {
    const nameMatch = cargoText.match(/^\s*name\s*=\s*["']([^"']+)["']/m)
    facts.push(`Cargo.toml: name=${nameMatch?.[1] ?? "unknown"}`)
    for (const crate of ["tokio", "axum", "serde", "actix-web", "sqlx", "clap"]) {
      const m = cargoText.match(new RegExp(`^\\s*${crate}\\s*=\\s*(?:["']([^"']+)["']|\\{[^}]*version\\s*=\\s*["']([^"']+)["'])`, "m"))
      if (m) stackVersions.push(`${crate}@${m[1] ?? m[2] ?? ""}`)
    }
  }

  const goMod = safeReadText(path.join(rootDir, "go.mod"), 2048)
  if (goMod) {
    const modMatch = goMod.match(/^module\s+(\S+)/m)
    const goVer = goMod.match(/^go\s+(\S+)/m)
    if (modMatch) facts.push(`go.mod: ${modMatch[1]}${goVer ? ` (go ${goVer[1]})` : ""}`)
  }

  if (stackVersions.length > 0) {
    facts.push(`Stack versions (use exact API for these): ${Array.from(new Set(stackVersions)).slice(0, 14).join(", ")}`)
  }

  const mcpText = safeReadText(path.join(rootDir, ".mcp.json"))
  if (mcpText) {
    try {
      const mcp = JSON.parse(mcpText) as { mcpServers?: Record<string, unknown> }
      if (mcp.mcpServers && typeof mcp.mcpServers === "object") {
        facts.push(`MCP servers: [${Object.keys(mcp.mcpServers).join(", ")}]`)
      }
    } catch {
      // ignore
    }
  }

  return facts
}

function getGitSummary(rootDir: string): string | null {
  try {
    if (!fs.existsSync(path.join(rootDir, ".git"))) return null
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: rootDir,
      timeout: 1200,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    const status = execFileSync("git", ["status", "--short"], {
      cwd: rootDir,
      timeout: 1200,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 12)
    return `git: branch=${branch || "detached"}${status.length ? ` | dirty=[${status.join("; ")}]` : " | clean"}`
  } catch {
    return null
  }
}

function getProjectMap(rootDir: string, forceRefresh: boolean): string {
  const cached = mapCache.get(rootDir)
  const now = Date.now()
  if (!forceRefresh && cached && now - cached.updatedAt < MAP_CACHE_TTL_MS) {
    return cached.text
  }

  const parts: string[] = [`[PROJECT MAP: ${rootDir}]`]
  const manifests = extractManifestSummary(rootDir)
  if (manifests.length > 0) parts.push(...manifests)
  const git = getGitSummary(rootDir)
  if (git) parts.push(git)

  const tree = buildCompactTree(rootDir)
  if (tree) {
    parts.push("Files:")
    parts.push(tree)
  }

  let text = parts.join("\n")
  if (text.length > MAX_MAP_CHARS) {
    text = text.slice(0, MAX_MAP_CHARS) + "\n... (map trimmed)"
  }

  mapCache.set(rootDir, { text, updatedAt: now })
  return text
}

function countCompactionParts(messages: MessageLike[]): number {
  let count = 0
  for (const msg of messages) {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "compaction") {
        count++
      }
    }
  }
  return count
}

function extractPathFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null
  const rec = input as Record<string, unknown>
  if (typeof rec.filePath === "string") return rec.filePath
  if (typeof rec.path === "string") return rec.path
  return null
}

function extractUserText(msg: MessageLike): string {
  if (!Array.isArray(msg.content)) return ""
  return msg.content
    .filter((p): p is { type: "text"; text: string } => {
      return Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
    })
    .map((p) => p.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
}

function buildPinnedCompactionFacts(messages: MessageLike[], rootDir: string): string {
  const modifiedFiles = new Set<string>()
  const readFiles = new Set<string>()
  const recentErrors: string[] = []
  const userMessages: string[] = []

  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue

    if (msg.role === "user") {
      const text = extractUserText(msg)
      if (text && !text.startsWith("<background-result") && !text.startsWith("<system-update>")) {
        userMessages.push(text.length > 400 ? text.slice(0, 400) + "..." : text)
      }
      continue
    }

    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue
        const p = part as { type?: unknown; name?: unknown; input?: unknown }
        if (p.type === "tool-call" && typeof p.name === "string") {
          const filePath = extractPathFromInput(p.input)
          if (!filePath) continue
          if (p.name === "edit" || p.name === "write" || p.name === "apply_patch") {
            modifiedFiles.add(filePath)
          } else if (p.name === "read") {
            readFiles.add(filePath)
          }
        }
      }
    }

    if (msg.role === "tool" || msg.role === "assistant") {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue
        const p = part as {
          type?: unknown
          name?: unknown
          result?: { type?: unknown; value?: unknown }
        }
        if (p.type === "tool-result" && p.result?.type === "error") {
          const raw =
            typeof p.result.value === "string"
              ? p.result.value
              : JSON.stringify(p.result.value ?? "")
          const firstLine = raw.split(/\r?\n/)[0]?.slice(0, 180) ?? "error"
          recentErrors.push(`${String(p.name ?? "tool")}: ${firstLine}`)
        }
      }
    }
  }

  const lines: string[] = [
    "[PINNED FACTS TO PRESERVE IN COMPACTION SUMMARY]",
    "You MUST preserve these concrete facts accurately in the summary:",
    `- Workspace: ${rootDir}`,
  ]

  if (modifiedFiles.size > 0) {
    lines.push(`- Modified/created files (${modifiedFiles.size}): ${Array.from(modifiedFiles).slice(-25).join(", ")}`)
  }
  if (readFiles.size > 0) {
    lines.push(`- Key inspected files: ${Array.from(readFiles).slice(-12).join(", ")}`)
  }
  if (recentErrors.length > 0) {
    lines.push("- Recent unresolved/encountered errors:")
    for (const err of recentErrors.slice(-4)) {
      lines.push(`  * ${err}`)
    }
  }
  if (userMessages.length > 0) {
    // Keeps every request up to 20 so a compaction does not drop the tasks in the middle of a long chat
    const pinnedUsers =
      userMessages.length <= 20
        ? userMessages
        : [userMessages[0]!, ...userMessages.slice(-19)]
    lines.push("- Key user requests/constraints:")
    for (const u of pinnedUsers) {
      lines.push(`  * "${u}"`)
    }
  }

  return lines.join("\n")
}

export default {
  id: "smart-compaction",
  async setup(ctx: PluginContextLike) {
    await ctx.session.hook("compaction", (event) => {
      try {
        const pinned = buildPinnedCompactionFacts(event.messages, ctx.location.directory)
        const map = getProjectMap(ctx.location.directory, true)
        event.system.push({
          type: "text",
          text: `${pinned}\n\n${map}`,
        })
        const bus = getBus()
        bus.bump?.("compactionsHandled", 1)
        bus.logEvent?.("smart-compaction", "Pinned facts & stack map injected into compaction", event.sessionID)
      } catch {
        // Keep compaction resilient
      }
    })

    await ctx.session.hook("context", (event) => {
      try {
        const compactions = countCompactionParts(event.messages)
        const prev = lastCompactionBySession.get(event.sessionID)
        const justCompacted = prev !== undefined && compactions > prev
        lastCompactionBySession.set(event.sessionID, compactions)

        const mapText = getProjectMap(ctx.location.directory, justCompacted)
        const header = justCompacted
          ? "[POST-COMPACTION ORIENTATION: Use this cached project map instead of re-scanning the entire codebase.]\n"
          : ""
        event.system.push({
          type: "text",
          text: `${header}${mapText}`,
        })
      } catch {
        // Keep context resilient
      }
    })
  },
}
