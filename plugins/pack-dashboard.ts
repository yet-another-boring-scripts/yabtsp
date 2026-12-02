import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import http from "node:http"

interface PromptPartLike {
  type?: string
  text?: string
}

interface MessageLike {
  role?: string
  content?: unknown[]
}

interface PluginContextLike {
  location: { directory: string }
  event?: {
    subscribe?: () =>
      | AsyncIterable<{
          type?: string
          created?: number
          data?: Record<string, unknown>
        }>
      | Promise<
          AsyncIterable<{
            type?: string
            created?: number
            data?: Record<string, unknown>
          }>
        >
  }
  session: {
    get?(input: { sessionID: string }): Promise<{ title?: string } | undefined>
    hook(
      name: "prompt",
      callback: (event: { sessionID: string; agent?: string; prompt?: { parts?: PromptPartLike[] } }) => Promise<void> | void,
    ): Promise<unknown>
    hook(
      name: "context",
      callback: (event: {
        sessionID: string
        agent?: string
        model?: { providerID?: string; modelID?: string }
        messages?: MessageLike[]
      }) => Promise<void> | void,
    ): Promise<unknown>
    hook(
      name: "compaction",
      callback: (event: { sessionID: string }) => Promise<void> | void,
    ): Promise<unknown>
    hook(
      name: "retry",
      callback: (event: { sessionID: string; attempt?: number; error?: { message?: string } }) => Promise<void> | void,
    ): Promise<unknown>
  }
  tool: {
    hook(
      name: "execute.before",
      callback: (event: { id?: string; sessionID: string; agent?: string; tool: string; input: unknown }) => Promise<void> | void,
    ): Promise<unknown>
    hook(
      name: "execute.after",
      callback: (event: {
        id?: string
        sessionID: string
        agent?: string
        tool: string
        input: unknown
        status: "completed" | "error"
      }) => Promise<void> | void,
    ): Promise<unknown>
  }
}

interface StepRecord {
  tool: string
  target: string
  status: "running" | "completed" | "error"
  durationMs?: number
  at: number
}

interface SessionState {
  sessionID: string
  title: string
  directory: string
  agent: string
  model: string
  status: "running" | "idle" | "error"
  currentAction: string
  lastPrompt: string
  createdAt: number
  turnCount: number
  toolCount: number
  charsSaved: number
  dedupCount: number
  prunedCount: number
  guardsCount: number
  unverifiedFiles: string[]
  activeTools: number
  lastActivityAt: number
  recentSteps: StepRecord[]
  titleFetchedAt: number
  // Fallback speed measurement state (used only if event stream is unavailable)
  lastContextAt: number
  firstToolAt: number
  lastAssistantChars: number
  tokPerSecSamples: number[]
  avgTokPerSec: number
}

interface EventRecord {
  id: number
  at: string
  plugin: string
  msg: string
  sessionID?: string
}

export interface YabtspSettings {
  optimizationPreset: "save-money" | "save-tokens" | "custom"
  ponytailLevel: "lite" | "full" | "ultra" | "caveman" | "off"
  pruneMode: "batch" | "sliding"
  pruneBatchSize: number
  rtkCompress: boolean
  smartOutlineRead: boolean
  keepLastOutputs: number
  minCharsToPrune: number
  dedupReads: boolean
  cleanShellNoise: boolean
  // Claude Code only (CloudCLI sets CLAUDE_CODE_AUTO_COMPACT_WINDOW from it): compact the chat earlier. 0 = Claude's own default.
  contextCap: number
  // The model that writes the summary when a chat passes contextCap (CloudCLI runs it in its own chat). "auto" = the lightest Claude 5 model.
  compactionModel: string
  autoTypecheck: boolean
  slopGuard: boolean
  unslopRulesInContext: boolean
  autoErrorPeek: boolean
  unverifiedEditsTracker: boolean
  tokPerSecMode: "auto" | "manual"
  manualTokPerSec: number
}

interface DashboardState {
  startedAt: number
  activeLocations: number
  metrics: Record<string, number>
  tokPerSecSamples: number[]
  avgTokPerSec: number
  hasEventStream: boolean
  settings: YabtspSettings
  sessions: Map<string, SessionState>
  events: EventRecord[]
  nextEventId: number
  toolStartTimes: Map<string, number>
  flushTimer: ReturnType<typeof setTimeout> | null
}

const VERSION = "1.2.0"
const PORT = 1487
const HOST = "127.0.0.1"
const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const STATS_FILE = path.join(CONFIG_DIR, "pack-stats.json")
const SETTINGS_FILE = path.join(CONFIG_DIR, "yabtsp-settings.json")
// The settings file was called yaoofp-settings.json before the rename: carry it over once.
const LEGACY_SETTINGS_FILE = path.join(CONFIG_DIR, "yaoofp-settings.json")
try {
  if (!fs.existsSync(SETTINGS_FILE) && fs.existsSync(LEGACY_SETTINGS_FILE)) fs.copyFileSync(LEGACY_SETTINGS_FILE, SETTINGS_FILE)
} catch {
  // read-only config dir: the defaults apply
}
const PITFALLS_FILE = path.join(CONFIG_DIR, "pitfalls.json")
const PONYTAIL_FILE = path.join(CONFIG_DIR, ".ponytail-active")

const DEFAULT_METRICS: Record<string, number> = {
  charsSaved: 0,
  prunedOutputs: 0,
  dedupReads: 0,
  ansiCleaned: 0,
  rtkCompressed: 0,
  smartOutlines: 0,
  compactionsHandled: 0,
  loopsIntercepted: 0,
  typecheckRuns: 0,
  typecheckErrorsCaught: 0,
  pitfallsCaptured: 0,
  pitfallsMatched: 0,
  lockfilesCapped: 0,
  destructiveBlocked: 0,
  slopCaught: 0,
  errorPeeksInjected: 0,
  unverifiedNudges: 0,
}

const COMPACTION_MODEL_CHOICES = ["auto", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]

const DEFAULT_SETTINGS: YabtspSettings = {
  optimizationPreset: "save-money",
  ponytailLevel: "full",
  pruneMode: "batch",
  pruneBatchSize: 15,
  rtkCompress: true,
  smartOutlineRead: true,
  keepLastOutputs: 5,
  minCharsToPrune: 120,
  dedupReads: true,
  cleanShellNoise: true,
  contextCap: 200_000,
  compactionModel: "auto",
  autoTypecheck: true,
  slopGuard: true,
  unslopRulesInContext: true,
  autoErrorPeek: true,
  unverifiedEditsTracker: true,
  tokPerSecMode: "auto",
  manualTokPerSec: 45,
}

// The two presets of the settings panel; /api/preset applies them from other front ends (the CloudCLI plugin dialog).
const PRESETS: Record<"save-money" | "save-tokens", Partial<YabtspSettings>> = {
  "save-money": { optimizationPreset: "save-money", ponytailLevel: "full", pruneMode: "batch", pruneBatchSize: 15, rtkCompress: true, smartOutlineRead: true, keepLastOutputs: 5, dedupReads: true, cleanShellNoise: true, contextCap: 200_000 },
  "save-tokens": { optimizationPreset: "save-tokens", ponytailLevel: "caveman", pruneMode: "sliding", pruneBatchSize: 15, rtkCompress: true, smartOutlineRead: true, keepLastOutputs: 5, dedupReads: true, cleanShellNoise: true, contextCap: 150_000 },
}

const G = globalThis as Record<string, unknown>

function readPonytailFile(): YabtspSettings["ponytailLevel"] {
  try {
    if (fs.existsSync(PONYTAIL_FILE)) {
      const v = fs.readFileSync(PONYTAIL_FILE, "utf8").trim().toLowerCase()
      if (v === "lite" || v === "full" || v === "ultra" || v === "caveman" || v === "off") return v
    }
  } catch {
    // ignore
  }
  return "full"
}

function sanitizeSettings(raw: Partial<YabtspSettings>): YabtspSettings {
  const preset =
    raw.optimizationPreset === "save-money" ||
    raw.optimizationPreset === "save-tokens" ||
    raw.optimizationPreset === "custom"
      ? raw.optimizationPreset
      : DEFAULT_SETTINGS.optimizationPreset

  const level =
    raw.ponytailLevel === "lite" ||
    raw.ponytailLevel === "full" ||
    raw.ponytailLevel === "ultra" ||
    raw.ponytailLevel === "caveman" ||
    raw.ponytailLevel === "off"
      ? raw.ponytailLevel
      : DEFAULT_SETTINGS.ponytailLevel

  const pruneMode = raw.pruneMode === "sliding" || raw.pruneMode === "batch" ? raw.pruneMode : DEFAULT_SETTINGS.pruneMode

  const pruneBatchSize =
    typeof raw.pruneBatchSize === "number" && Number.isFinite(raw.pruneBatchSize)
      ? Math.max(5, Math.min(50, Math.round(raw.pruneBatchSize)))
      : DEFAULT_SETTINGS.pruneBatchSize

  const keepLastOutputs =
    typeof raw.keepLastOutputs === "number" && Number.isFinite(raw.keepLastOutputs)
      ? Math.max(1, Math.min(30, Math.round(raw.keepLastOutputs)))
      : DEFAULT_SETTINGS.keepLastOutputs

  const minCharsToPrune =
    typeof raw.minCharsToPrune === "number" && Number.isFinite(raw.minCharsToPrune)
      ? Math.max(40, Math.min(2000, Math.round(raw.minCharsToPrune)))
      : DEFAULT_SETTINGS.minCharsToPrune

  const manualTokPerSec =
    typeof raw.manualTokPerSec === "number" && Number.isFinite(raw.manualTokPerSec)
      ? Math.max(1, Math.min(1000, Math.round(raw.manualTokPerSec)))
      : DEFAULT_SETTINGS.manualTokPerSec

  // 0 turns it off; anything else is clamped to a sane window (below ~60K the compaction fires on every other turn)
  const contextCap =
    typeof raw.contextCap === "number" && Number.isFinite(raw.contextCap)
      ? raw.contextCap <= 0 ? 0 : Math.max(60_000, Math.min(1_000_000, Math.round(raw.contextCap)))
      : DEFAULT_SETTINGS.contextCap
  const compactionModel = COMPACTION_MODEL_CHOICES.includes(raw.compactionModel as string) ? (raw.compactionModel as string) : DEFAULT_SETTINGS.compactionModel

  const base: YabtspSettings = {
    optimizationPreset: preset,
    ponytailLevel: level,
    pruneMode,
    pruneBatchSize,
    rtkCompress: raw.rtkCompress !== false,
    smartOutlineRead: raw.smartOutlineRead !== false,
    keepLastOutputs,
    minCharsToPrune,
    dedupReads: raw.dedupReads !== false,
    cleanShellNoise: raw.cleanShellNoise !== false,
    contextCap,
    compactionModel,
    autoTypecheck: raw.autoTypecheck !== false,
    slopGuard: raw.slopGuard !== false,
    unslopRulesInContext: raw.unslopRulesInContext !== false,
    autoErrorPeek: raw.autoErrorPeek !== false,
    unverifiedEditsTracker: raw.unverifiedEditsTracker !== false,
    tokPerSecMode: raw.tokPerSecMode === "manual" ? "manual" : "auto",
    manualTokPerSec,
  }

  // Apply one-click preset defaults when preset explicitly switched without custom overrides
  if (preset === "save-money" && raw.pruneMode === undefined) {
    base.pruneMode = "batch"
    base.pruneBatchSize = 15
    base.rtkCompress = true
    base.smartOutlineRead = true
    base.ponytailLevel = "full"
  } else if (preset === "save-tokens" && raw.pruneMode === undefined) {
    base.pruneMode = "sliding"
    base.rtkCompress = true
    base.smartOutlineRead = true
    base.ponytailLevel = "caveman"
  }

  return base
}

function loadSettings(): YabtspSettings {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as Partial<YabtspSettings>
      return sanitizeSettings({ ...parsed, ponytailLevel: parsed.ponytailLevel ?? readPonytailFile() })
    }
  } catch {
    // ignore corrupt settings
  }
  return sanitizeSettings({ ...DEFAULT_SETTINGS, ponytailLevel: readPonytailFile() })
}

function saveSettings(settings: YabtspSettings) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), "utf8")
    fs.writeFileSync(PONYTAIL_FILE, settings.ponytailLevel, "utf8")
  } catch {
    // ignore disk errors
  }
}

function loadPersistedState(): {
  metrics: Record<string, number>
  tokPerSecSamples: number[]
  avgTokPerSec: number
  sessions: Map<string, SessionState>
  events: EventRecord[]
} {
  const metrics = { ...DEFAULT_METRICS }
  let tokPerSecSamples: number[] = []
  let avgTokPerSec = 0
  const sessions = new Map<string, SessionState>()
  let events: EventRecord[] = []

  try {
    if (fs.existsSync(STATS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_FILE, "utf8")) as {
        statsVersion?: number
        metrics?: Record<string, unknown>
        tokPerSecSamples?: unknown[]
        avgTokPerSec?: unknown
        sessions?: SessionState[]
        events?: EventRecord[]
      }
      // v2 fixed double-counted pruning & shell-polluted tok/s; reset stale v1 numbers cleanly
      if (parsed.statsVersion === 2) {
        if (parsed.metrics && typeof parsed.metrics === "object") {
          for (const [k, v] of Object.entries(parsed.metrics)) {
            if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v
          }
        }
        if (Array.isArray(parsed.tokPerSecSamples)) {
          tokPerSecSamples = parsed.tokPerSecSamples
            .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
            .slice(-40)
        }
        if (typeof parsed.avgTokPerSec === "number" && Number.isFinite(parsed.avgTokPerSec)) {
          avgTokPerSec = parsed.avgTokPerSec
        }
        if (Array.isArray(parsed.sessions)) {
          for (const item of parsed.sessions.slice(0, 60)) {
            if (!item || typeof item.sessionID !== "string") continue
            sessions.set(item.sessionID, {
              ...item,
              status: "idle",
              activeTools: 0,
              lastContextAt: 0,
              firstToolAt: 0,
              lastAssistantChars: 0,
              tokPerSecSamples: Array.isArray(item.tokPerSecSamples) ? item.tokPerSecSamples : [],
              avgTokPerSec: typeof item.avgTokPerSec === "number" ? item.avgTokPerSec : 0,
              recentSteps: Array.isArray(item.recentSteps) ? item.recentSteps : [],
              unverifiedFiles: Array.isArray(item.unverifiedFiles) ? item.unverifiedFiles : [],
            })
          }
        }
      }
      if (Array.isArray(parsed.events)) {
        events = parsed.events.slice(0, 120)
      }
    }
  } catch {
    // ignore corrupt stats
  }

  return { metrics, tokPerSecSamples, avgTokPerSec, sessions, events }
}

function getState(): DashboardState {
  if (!G.__OPENCODE_PACK_STATE__) {
    const persisted = loadPersistedState()
    const state: DashboardState = {
      startedAt: Date.now(),
      activeLocations: 0,
      metrics: persisted.metrics,
      tokPerSecSamples: persisted.tokPerSecSamples,
      avgTokPerSec: persisted.avgTokPerSec,
      hasEventStream: false,
      settings: loadSettings(),
      sessions: persisted.sessions,
      events: persisted.events,
      nextEventId: (persisted.events[0]?.id ?? 0) + 1,
      toolStartTimes: new Map(),
      flushTimer: null,
    }
    G.__OPENCODE_PACK_STATE__ = state
  }
  return G.__OPENCODE_PACK_STATE__ as DashboardState
}

function getEffectiveTokPerSec(state: DashboardState, s?: SessionState): number {
  if (state.settings.tokPerSecMode === "manual") return state.settings.manualTokPerSec
  if (s && s.avgTokPerSec > 0) return s.avgTokPerSec
  if (state.avgTokPerSec > 0) return state.avgTokPerSec
  return state.settings.manualTokPerSec
}

function scheduleFlush(state: DashboardState) {
  if (state.flushTimer) return
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true })
      const serializableSessions = Array.from(state.sessions.values())
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .slice(0, 60)
        .map((s) => ({
          sessionID: s.sessionID,
          title: s.title,
          directory: s.directory,
          agent: s.agent,
          model: s.model,
          status: s.status,
          currentAction: s.currentAction,
          lastPrompt: s.lastPrompt,
          createdAt: s.createdAt,
          turnCount: s.turnCount,
          toolCount: s.toolCount,
          charsSaved: s.charsSaved,
          dedupCount: s.dedupCount,
          prunedCount: s.prunedCount,
          guardsCount: s.guardsCount,
          unverifiedFiles: s.unverifiedFiles,
          lastActivityAt: s.lastActivityAt,
          recentSteps: s.recentSteps.slice(0, 16),
          tokPerSecSamples: s.tokPerSecSamples.slice(-20),
          avgTokPerSec: s.avgTokPerSec,
        }))

      fs.writeFileSync(
        STATS_FILE,
        JSON.stringify(
          {
            statsVersion: 2,
            version: VERSION,
            updatedAt: new Date().toISOString(),
            metrics: state.metrics,
            tokPerSecSamples: state.tokPerSecSamples.slice(-40),
            avgTokPerSec: state.avgTokPerSec,
            sessions: serializableSessions,
            events: state.events.slice(0, 120),
          },
          null,
          2,
        ),
        "utf8",
      )
    } catch {
      // ignore disk errors
    }
  }, 1200)
}

function ensureBus() {
  const state = getState()
  if (G.__OPENCODE_PACK_BUS__) return

  G.__OPENCODE_PACK_BUS__ = {
    bump(metric: string, delta = 1) {
      state.metrics[metric] = (state.metrics[metric] ?? 0) + delta
      scheduleFlush(state)
    },
    logEvent(plugin: string, msg: string, sessionID?: string) {
      state.events.unshift({
        id: state.nextEventId++,
        at: new Date().toISOString(),
        plugin,
        msg,
        sessionID,
      })
      if (state.events.length > 150) state.events.length = 150
      if (
        sessionID &&
        (plugin === "loop-guard" || plugin === "auto-typecheck" || plugin === "slop-and-safety-guard")
      ) {
        const s = state.sessions.get(sessionID)
        if (s) s.guardsCount += 1
      }
      scheduleFlush(state)
    },
    addSessionSavings(sessionID: string, charsSaved: number, prunedDelta = 0, dedupDelta = 0) {
      const s = state.sessions.get(sessionID)
      if (s) {
        s.charsSaved += charsSaved
        s.prunedCount += prunedDelta
        s.dedupCount += dedupDelta
      }
      scheduleFlush(state)
    },
    setSessionMeta(sessionID: string, patch: Record<string, unknown>) {
      const s = state.sessions.get(sessionID)
      if (!s) return
      if (Array.isArray(patch.unverifiedFiles)) {
        s.unverifiedFiles = patch.unverifiedFiles.filter((x): x is string => typeof x === "string")
      }
    },
    getSettings(): YabtspSettings {
      state.settings = loadSettings()
      return state.settings
    },
  }
}

function upsertSession(sessionID: string, directory: string): SessionState {
  const state = getState()
  let s = state.sessions.get(sessionID)
  if (!s) {
    const now = Date.now()
    s = {
      sessionID,
      title: sessionID,
      directory,
      agent: "primary",
      model: "-",
      status: "running",
      currentAction: "Active",
      lastPrompt: "",
      createdAt: now,
      turnCount: 0,
      toolCount: 0,
      charsSaved: 0,
      dedupCount: 0,
      prunedCount: 0,
      guardsCount: 0,
      unverifiedFiles: [],
      activeTools: 0,
      lastActivityAt: now,
      recentSteps: [],
      titleFetchedAt: 0,
      lastContextAt: 0,
      firstToolAt: 0,
      lastAssistantChars: 0,
      tokPerSecSamples: [],
      avgTokPerSec: 0,
    }
    state.sessions.set(sessionID, s)
    if (state.sessions.size > 60) {
      let oldestId: string | null = null
      let oldestTs = Infinity
      for (const [id, item] of state.sessions) {
        if (item.lastActivityAt < oldestTs) {
          oldestTs = item.lastActivityAt
          oldestId = id
        }
      }
      if (oldestId && oldestId !== sessionID) state.sessions.delete(oldestId)
    }
  } else if (directory) {
    s.directory = directory
  }
  return s
}

function countAssistantOutputChars(messages: MessageLike[] | undefined): number {
  if (!Array.isArray(messages)) return 0
  let total = 0
  for (const msg of messages) {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      const p = part as Record<string, unknown>
      if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
        total += p.text.length
      } else if (p.type === "tool-call" && p.input && typeof p.input === "object") {
        try {
          total += JSON.stringify(p.input).length
        } catch {
          // ignore
        }
      }
    }
  }
  return total
}

function recordSpeedSample(state: DashboardState, s: SessionState, sampleTokPerSec: number) {
  if (!Number.isFinite(sampleTokPerSec) || sampleTokPerSec < 2 || sampleTokPerSec > 600) return
  s.tokPerSecSamples.push(sampleTokPerSec)
  if (s.tokPerSecSamples.length > 20) s.tokPerSecSamples.shift()
  s.avgTokPerSec = s.tokPerSecSamples.reduce((a, b) => a + b, 0) / s.tokPerSecSamples.length

  state.tokPerSecSamples.push(sampleTokPerSec)
  if (state.tokPerSecSamples.length > 40) state.tokPerSecSamples.shift()
  state.avgTokPerSec = state.tokPerSecSamples.reduce((a, b) => a + b, 0) / state.tokPerSecSamples.length
  scheduleFlush(state)
}

function summarizeInput(tool: string, input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const rec = input as Record<string, unknown>
  if (typeof rec.filePath === "string") return path.basename(rec.filePath)
  if (typeof rec.path === "string") return path.basename(rec.path) || rec.path
  if (typeof rec.command === "string") return rec.command.trim().slice(0, 70)
  if (typeof rec.pattern === "string") return rec.pattern.slice(0, 50)
  if (typeof rec.url === "string") return rec.url.slice(0, 60)
  if (typeof rec.query === "string") return rec.query.slice(0, 50)
  if (tool === "execute" && typeof rec.code === "string") return rec.code.trim().slice(0, 55)
  return ""
}

function readPitfallsCountAndTop(): { count: number; entries: unknown[] } {
  try {
    if (fs.existsSync(PITFALLS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PITFALLS_FILE, "utf8")) as { entries?: unknown[] }
      const list = Array.isArray(parsed.entries) ? parsed.entries : []
      return { count: list.length, entries: list.slice(-30).reverse() }
    }
  } catch {
    // ignore
  }
  return { count: 0, entries: [] }
}

function buildStatePayload() {
  const state = getState()
  state.settings = loadSettings()
  const now = Date.now()

  const globalTokPerSec =
    state.settings.tokPerSecMode === "manual"
      ? state.settings.manualTokPerSec
      : state.avgTokPerSec > 0
        ? state.avgTokPerSec
        : state.settings.manualTokPerSec

  const sessions = Array.from(state.sessions.values())
    .map((s) => {
      const staleMs = now - s.lastActivityAt
      const derivedStatus =
        s.activeTools > 0
          ? "running"
          : s.status === "error" && staleMs < 45_000
            ? "error"
            : staleMs < 25_000
              ? s.status
              : "idle"
      const tokensSavedEst = Math.round(s.charsSaved / 4)
      const sessionTokPerSec = getEffectiveTokPerSec(state, s)

      return {
        sessionID: s.sessionID,
        title: s.title,
        directory: s.directory,
        agent: s.agent,
        model: s.model,
        status: derivedStatus,
        currentAction: derivedStatus === "idle" && s.activeTools === 0 ? "Idle / waiting for input" : s.currentAction,
        lastPrompt: s.lastPrompt,
        createdAt: s.createdAt,
        lastActivityAt: s.lastActivityAt,
        turnCount: s.turnCount,
        toolCount: s.toolCount,
        charsSaved: s.charsSaved,
        tokensSavedEst,
        dedupCount: s.dedupCount,
        prunedCount: s.prunedCount,
        guardsCount: s.guardsCount,
        avgTokPerSec: Number(sessionTokPerSec.toFixed(1)),
        measuredTokPerSec: Number(s.avgTokPerSec.toFixed(1)),
        unverifiedFiles: s.unverifiedFiles,
        recentSteps: s.recentSteps,
      }
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)

  const pitfalls = readPitfallsCountAndTop()
  const tokensSavedEst = Math.round((state.metrics.charsSaved ?? 0) / 4)

  return {
    version: VERSION,
    now,
    uptimeSec: Math.round((now - state.startedAt) / 1000),
    settings: state.settings,
    ponytailMode: state.settings.ponytailLevel,
    tokensSavedEst,
    avgTokPerSec: Number(globalTokPerSec.toFixed(1)),
    measuredAvgTokPerSec: Number(state.avgTokPerSec.toFixed(1)),
    tokPerSecSource:
      state.settings.tokPerSecMode === "manual"
        ? "manual"
        : state.avgTokPerSec > 0
          ? "measured"
          : "fallback",
    metrics: state.metrics,
    sessions,
    events: state.events,
    pitfallsCount: pitfalls.count,
    pitfalls: pitfalls.entries,
  }
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>yabtsp v${VERSION} — OpenCode Monitor (localhost:1487)</title>
  <style>
    :root {
      --bg: #0b0e14;
      --sidebar: #0f131b;
      --surface: #131922;
      --surface2: #19202b;
      --border: #232b38;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #10b981;
      --accent-dim: rgba(16, 185, 129, 0.14);
      --warn: #f59e0b;
      --err: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; line-height: 1.45; }
    .app { display: grid; grid-template-columns: 260px 1fr; min-height: 100vh; }
    @media (max-width: 860px) { .app { grid-template-columns: 1fr; } .sidebar { border-right: none; border-bottom: 1px solid var(--border); } }

    .sidebar { background: var(--sidebar); border-right: 1px solid var(--border); padding: 18px 14px; display: flex; flex-direction: column; gap: 18px; }
    .brand { display: flex; flex-direction: column; gap: 3px; padding: 4px 8px; }
    .brand-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .brand-name { font-family: var(--mono); font-size: 18px; font-weight: 700; letter-spacing: -0.02em; color: var(--text); display: flex; align-items: center; gap: 8px; }
    .pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .pill { font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 5px; border: 1px solid var(--border); background: var(--surface); color: var(--accent); }

    nav { display: flex; flex-direction: column; gap: 4px; }
    .nav-btn { width: 100%; text-align: left; background: transparent; border: 1px solid transparent; color: var(--muted); padding: 8px 10px; border-radius: 6px; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: space-between; }
    .nav-btn:hover { background: var(--surface); color: var(--text); }
    .nav-btn.active { background: var(--accent-dim); color: var(--accent); border-color: rgba(16, 185, 129, 0.35); }
    .nav-group { display: flex; flex-direction: column; gap: 4px; }
    .chat-tree { display: none; flex-direction: column; gap: 3px; padding-left: 10px; margin-top: 2px; border-left: 1px solid var(--border); margin-left: 10px; max-height: 360px; overflow-y: auto; }
    .chat-tree.open { display: flex; }
    .chat-item { background: transparent; border: 1px solid transparent; border-radius: 5px; color: var(--muted); padding: 6px 8px; text-align: left; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 7px; width: 100%; }
    .chat-item:hover { background: var(--surface); color: var(--text); }
    .chat-item.active { background: var(--surface2); color: var(--text); border-color: var(--accent); }
    .chat-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; background: var(--muted); }
    .chat-dot.running { background: var(--accent); }
    .chat-dot.error { background: var(--err); }
    .chat-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }

    .sidebar-foot { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; font-family: var(--mono); font-size: 11px; color: var(--muted); }
    .foot-row { display: flex; justify-content: space-between; }

    .main { padding: 22px 26px; overflow-x: hidden; }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
    .page-title { font-size: 20px; font-weight: 700; margin: 0; }
    .top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .btn { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; font-size: 12px; cursor: pointer; font-weight: 500; }
    .btn:hover { border-color: var(--accent); }
    .btn.primary { background: var(--accent-dim); color: var(--accent); border-color: rgba(16, 185, 129, 0.45); }
    .btn.danger:hover { border-color: var(--err); color: var(--err); }

    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .kpi-val { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 25px; font-weight: 700; margin-top: 6px; color: var(--text); }
    .kpi-val.accent { color: var(--accent); }
    .kpi-sub { font-family: var(--mono); font-size: 11px; color: var(--muted); margin-top: 6px; }

    .grid-2 { display: grid; grid-template-columns: 1.35fr 1fr; gap: 16px; }
    @media (max-width: 1080px) { .grid-2 { grid-template-columns: 1fr; } }

    .card-h { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin: 0 0 12px; display: flex; justify-content: space-between; align-items: center; }
    .session-row { background: var(--surface2); border: 1px solid var(--border); border-radius: 7px; padding: 12px; margin-bottom: 8px; cursor: pointer; }
    .session-row:hover { border-color: rgba(16, 185, 129, 0.45); }
    .row-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .row-title { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .st { font-family: var(--mono); font-size: 10px; padding: 2px 7px; border-radius: 999px; text-transform: uppercase; font-weight: 700; }
    .st.running { background: var(--accent-dim); color: var(--accent); border: 1px solid rgba(16,185,129,0.4); }
    .st.idle { background: rgba(139,148,158,0.12); color: var(--muted); border: 1px solid var(--border); }
    .st.error { background: rgba(239,68,68,0.14); color: var(--err); border: 1px solid rgba(239,68,68,0.4); }
    .meta { font-family: var(--mono); font-size: 11px; color: var(--muted); margin-top: 6px; display: flex; flex-wrap: wrap; gap: 10px; }
    .action-box { margin-top: 8px; font-family: var(--mono); font-size: 12px; background: var(--bg); border: 1px solid var(--border); padding: 6px 9px; border-radius: 5px; }

    .kv-table { display: grid; grid-template-columns: 1fr auto; gap: 8px 14px; font-family: var(--mono); font-size: 12px; }
    .kv-table .k { color: var(--muted); }
    .kv-table .v { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }

    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; }
    .field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
    .field label { font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .field input[type="number"], .field select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font-family: var(--mono); font-size: 13px; }
    .toggle { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; background: var(--surface2); border: 1px solid var(--border); border-radius: 6px; margin-bottom: 8px; font-size: 13px; }
    .toggle input { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }

    .logs-toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .logs-toolbar input, .logs-toolbar select { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 12px; }
    .log-list { display: flex; flex-direction: column; gap: 6px; max-height: 68vh; overflow-y: auto; }
    .log-item { font-family: var(--mono); font-size: 12px; padding: 8px 10px; background: var(--surface2); border: 1px solid var(--border); border-radius: 6px; display: flex; gap: 10px; align-items: baseline; }
    .log-time { color: var(--muted); font-size: 11px; flex-shrink: 0; }
    .log-tag { color: var(--accent); flex-shrink: 0; }

    .steps-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12px; }
    .steps-table th, .steps-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
    .steps-table th { color: var(--muted); font-weight: 500; font-size: 11px; text-transform: uppercase; }
    .empty { color: var(--muted); text-align: center; padding: 26px 10px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="app">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-row">
          <span class="brand-name"><span class="pulse"></span>yabtsp <span style="font-size:11px;color:var(--muted);font-weight:500;">v${VERSION}</span></span>
          <span class="pill" id="sidePonytail">full</span>
        </div>
        <span class="brand-sub">yet another one opencode useful plugin</span>
      </div>

      <nav>
        <button class="nav-btn active" data-tab="overview">Overview</button>
        <button class="nav-btn" data-tab="settings">Settings</button>
        <button class="nav-btn" data-tab="logs">Logs &amp; Pitfalls <span class="pill" id="navLogsCount">0</span></button>
        <div class="nav-group">
          <button class="nav-btn" id="chatsToggleBtn">[Chats] <span class="pill" id="navChatsCount">0</span></button>
          <div class="chat-tree open" id="chatTree"></div>
        </div>
      </nav>

      <div class="sidebar-foot">
        <div class="foot-row"><span>Speed</span><span id="sideSpeed">0 tok/s</span></div>
        <div class="foot-row"><span>Tokens saved</span><span id="sideTokens">~0</span></div>
        <div class="foot-row"><span>Uptime</span><span id="sideUptime">0s</span></div>
      </div>
    </aside>

    <main class="main">
      <div class="topbar">
        <h1 class="page-title" id="pageTitle">Overview</h1>
        <div class="top-actions">
          <span class="pill" id="lastSync">-</span>
          <button class="btn" id="liveBtn">Live: ON</button>
          <button class="btn" id="refreshBtn">Refresh</button>
          <button class="btn danger" id="resetBtn">Reset Stats</button>
        </div>
      </div>

      <div id="viewRoot"></div>
    </main>
  </div>

  <script>
    let currentTab = 'overview';
    let selectedChatId = null;
    let chatsExpanded = true;
    let live = true;
    let dataCache = null;
    let logFilterPlugin = 'all';
    let logSearch = '';
    let logsSubView = 'events';

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function fmtNum(n) {
      return Number(n || 0).toLocaleString('en-US');
    }
    function fmtDuration(sec) {
      const s = Math.max(0, Math.round(sec || 0));
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm ' + (s % 60) + 's';
      const h = Math.floor(m / 60);
      return h + 'h ' + (m % 60) + 'm';
    }
    function ago(ts) {
      if (!ts) return '-';
      return fmtDuration((Date.now() - ts) / 1000) + ' ago';
    }

    function openChat(sessionID) {
      selectedChatId = sessionID;
      currentTab = 'chat';
      chatsExpanded = true;
      document.getElementById('chatTree').classList.add('open');
      render();
    }

    function setTab(tab) {
      currentTab = tab;
      if (tab !== 'chat') selectedChatId = null;
      render();
    }

    function renderSidebar(data) {
      document.getElementById('sidePonytail').textContent = data.ponytailMode || 'full';
      document.getElementById('navLogsCount').textContent = (data.events || []).length;
      document.getElementById('navChatsCount').textContent = (data.sessions || []).length;
      document.getElementById('sideSpeed').textContent = data.avgTokPerSec + ' tok/s';
      document.getElementById('sideTokens').textContent = '~' + fmtNum(data.tokensSavedEst);
      document.getElementById('sideUptime').textContent = fmtDuration(data.uptimeSec);
      document.getElementById('lastSync').textContent = new Date(data.now).toLocaleTimeString();

      document.querySelectorAll('.nav-btn[data-tab]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === currentTab);
      });

      const tree = document.getElementById('chatTree');
      const sessions = data.sessions || [];
      if (!sessions.length) {
        tree.innerHTML = '<div style="font-size:11px;color:var(--muted);padding:4px 6px;">No chats yet</div>';
      } else {
        tree.innerHTML = sessions.map(s => {
          const activeCls = currentTab === 'chat' && selectedChatId === s.sessionID ? ' active' : '';
          return '<button class="chat-item' + activeCls + '" onclick="openChat(\\'' + esc(s.sessionID) + '\\')">'
            + '<span class="chat-dot ' + esc(s.status) + '"></span>'
            + '<span class="chat-name" title="' + esc(s.title) + '">' + esc(s.title || s.sessionID) + '</span>'
            + '</button>';
        }).join('');
      }
    }

    function renderOverview(data) {
      document.getElementById('pageTitle').textContent = 'Overview';
      const m = data.metrics || {};
      const sessions = data.sessions || [];
      const running = sessions.filter(s => s.status === 'running').length;
      const guardsTotal = (m.loopsIntercepted || 0) + (m.slopCaught || 0) + (m.typecheckErrorsCaught || 0) + (m.destructiveBlocked || 0);
      const speedNote = data.tokPerSecSource === 'measured'
        ? 'measured avg across turns'
        : (data.tokPerSecSource === 'manual' ? 'manual setting' : 'default baseline (waiting turns)');

      const kpis = '<div class="kpis">'
        + '<div class="card"><div class="kpi-label">Tokens Saved</div><div class="kpi-val accent">~' + fmtNum(data.tokensSavedEst) + '</div><div class="kpi-sub">' + fmtNum(m.charsSaved) + ' chars pruned · ' + fmtNum(m.dedupReads) + ' dedup</div></div>'
        + '<div class="card"><div class="kpi-label">Gen Speed</div><div class="kpi-val">' + data.avgTokPerSec + ' tok/s</div><div class="kpi-sub">' + esc(speedNote) + '</div></div>'
        + '<div class="card"><div class="kpi-label">Chats (Running / Saved)</div><div class="kpi-val">' + running + ' / ' + sessions.length + '</div><div class="kpi-sub">' + fmtNum(m.compactionsHandled) + ' compactions · ' + fmtNum(m.errorPeeksInjected) + ' error peeks</div></div>'
        + '<div class="card"><div class="kpi-label">Guards &amp; Pitfalls</div><div class="kpi-val">' + fmtNum(guardsTotal) + ' / ' + fmtNum(data.pitfallsCount) + '</div><div class="kpi-sub">' + fmtNum(m.pitfallsMatched) + ' pitfall hints injected</div></div>'
        + '</div>';

      const sessHtml = sessions.length
        ? sessions.slice(0, 6).map(s =>
            '<div class="session-row" onclick="openChat(\\'' + esc(s.sessionID) + '\\')">'
            + '<div class="row-top"><span class="row-title">' + esc(s.title || s.sessionID) + '</span><span class="st ' + esc(s.status) + '">' + esc(s.status) + '</span></div>'
            + '<div class="meta"><span>' + esc(s.model) + '</span><span>saved: ~' + fmtNum(s.tokensSavedEst) + ' tok</span><span>' + s.avgTokPerSec + ' tok/s</span><span>' + ago(s.lastActivityAt) + '</span></div>'
            + '<div class="action-box">' + esc(s.currentAction) + '</div>'
            + '</div>'
          ).join('')
        : '<div class="empty">No OpenCode chats recorded yet.</div>';

      const rows = [
        ['prune-tool-outputs: rtk compressed', m.rtkCompressed || 0],
        ['prune-tool-outputs: pruned', m.prunedOutputs],
        ['prune-tool-outputs: dedup reads', m.dedupReads],
        ['prune-tool-outputs: ANSI cleaned', m.ansiCleaned],
        ['slop-guard: smart outlines (>350L)', m.smartOutlines || 0],
        ['slop-guard: lockfiles capped', m.lockfilesCapped],
        ['slop-guard: slop caught', m.slopCaught],
        ['slop-guard: destructive blocked', m.destructiveBlocked],
        ['smart-compaction: compactions', m.compactionsHandled],
        ['loop-guard: loops stopped', m.loopsIntercepted],
        ['auto-typecheck: runs / errors', (m.typecheckRuns || 0) + ' / ' + (m.typecheckErrorsCaught || 0)],
        ['vibe-turbo: error peeks', m.errorPeeksInjected],
        ['vibe-turbo: unverified nudges', m.unverifiedNudges],
        ['global-pitfalls: captured / matched', (m.pitfallsCaptured || 0) + ' / ' + (m.pitfallsMatched || 0)],
      ].map(([k, v]) => '<div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div>').join('');

      document.getElementById('viewRoot').innerHTML = kpis
        + '<div class="grid-2">'
        + '<div class="card"><div class="card-h"><span>Recent Chats (click for full stats)</span><span>showing ' + Math.min(6, sessions.length) + '</span></div>' + sessHtml + '</div>'
        + '<div class="card"><div class="card-h"><span>Module Telemetry</span><span>yabtsp v${VERSION}</span></div><div class="kv-table">' + rows + '</div></div>'
        + '</div>';
    }

    function renderSettings(data) {
      document.getElementById('pageTitle').textContent = 'Settings';
      const st = data.settings || {};
      const preset = st.optimizationPreset || 'save-money';
      document.getElementById('viewRoot').innerHTML =
        '<div class="card" style="margin-bottom:14px;">'
        + '<div class="card-h"><span>Optimization Preset</span><span class="pill">' + esc(preset) + '</span></div>'
        + '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px;">'
        + '<button class="btn' + (preset === 'save-money' ? ' primary' : '') + '" id="presetMoneyBtn">Save Money (Cache-friendly)</button>'
        + '<button class="btn' + (preset === 'save-tokens' ? ' primary' : '') + '" id="presetTokensBtn">Save Tokens (Max compression)</button>'
        + '</div>'
        + '<div style="font-size:12px;color:var(--muted);">'
        + '<b>Save Money:</b> RTK compresses shell/grep outputs once at capture + batch pruning every N tools (keeps prefix-cache intact, avoids 20x uncached penalty). '
        + '<b>Save Tokens:</b> RTK + sliding window on every turn + caveman mode (smallest raw context for no-cache / local / TPM-limited models).'
        + '</div>'
        + '</div>'
        + '<div class="settings-grid">'
        + '<div class="card"><div class="card-h"><span>Context &amp; Pruning</span></div>'
        + '<div class="field"><label>Ponytail Mode</label><select id="setPonytail">'
        + ['full', 'lite', 'ultra', 'caveman', 'off'].map(v => '<option value="' + v + '"' + (st.ponytailLevel === v ? ' selected' : '') + '>' + v + '</option>').join('')
        + '</select></div>'
        + '<div class="field"><label>Prune Strategy</label><select id="setPruneMode">'
        + '<option value="batch"' + (st.pruneMode !== 'sliding' ? ' selected' : '') + '>batch (cache-friendly)</option>'
        + '<option value="sliding"' + (st.pruneMode === 'sliding' ? ' selected' : '') + '>sliding (every turn)</option>'
        + '</select></div>'
        + '<div class="field"><label>Batch prune interval (tools)</label><input id="setBatchSize" type="number" min="5" max="50" value="' + esc(st.pruneBatchSize || 15) + '" /></div>'
        + '<div class="field"><label>Keep last tool outputs (window)</label><input id="setKeepLast" type="number" min="1" max="30" value="' + esc(st.keepLastOutputs) + '" /></div>'
        + '<div class="field"><label>Min chars before pruning</label><input id="setMinChars" type="number" min="40" max="2000" value="' + esc(st.minCharsToPrune) + '" /></div>'
        + '<div class="field"><label>Speed calculation (tok/s)</label><select id="setSpeedMode">'
        + '<option value="auto"' + (st.tokPerSecMode === 'auto' ? ' selected' : '') + '>Auto (measured avg: ' + data.measuredAvgTokPerSec + ' tok/s)</option>'
        + '<option value="manual"' + (st.tokPerSecMode === 'manual' ? ' selected' : '') + '>Manual override</option>'
        + '</select></div>'
        + '<div class="field"><label>Manual / fallback tok/s</label><input id="setManualSpeed" type="number" min="1" max="1000" value="' + esc(st.manualTokPerSec) + '" /></div>'
        + '</div>'
        + '<div class="card"><div class="card-h"><span>Active Guards &amp; Features</span></div>'
        + '<label class="toggle"><span>RTK-style shell/grep/stacktrace compression (execute.after)</span><input id="setRtk" type="checkbox"' + (st.rtkCompress !== false ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Smart Outline read for code files &gt;350 lines</span><input id="setSmartOutline" type="checkbox"' + (st.smartOutlineRead !== false ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Deduplicate repeated file reads</span><input id="setDedup" type="checkbox"' + (st.dedupReads ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Strip ANSI &amp; progress bars from logs</span><input id="setAnsi" type="checkbox"' + (st.cleanShellNoise ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Auto-typecheck / lint after edits</span><input id="setTypecheck" type="checkbox"' + (st.autoTypecheck ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Code Slop &amp; Shrink Guard</span><input id="setSlop" type="checkbox"' + (st.slopGuard ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Inject Unslop Code+UI rules</span><input id="setUnslop" type="checkbox"' + (st.unslopRulesInContext ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Auto Error Peek (stacktrace snippet)</span><input id="setPeek" type="checkbox"' + (st.autoErrorPeek ? ' checked' : '') + ' /></label>'
        + '<label class="toggle"><span>Unverified edits reminder</span><input id="setUnverified" type="checkbox"' + (st.unverifiedEditsTracker ? ' checked' : '') + ' /></label>'
        + '<div style="margin-top:12px;display:flex;gap:8px;align-items:center;"><button class="btn primary" id="saveSettingsBtn">Save Settings</button><span id="saveMsg" style="font-size:12px;color:var(--accent);"></span></div>'
        + '</div>'
        + '</div>';

      async function savePayload(payload) {
        const r = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (r.ok) {
          await load();
          const msgEl = document.getElementById('saveMsg');
          if (msgEl) msgEl.textContent = 'Saved and applied live!';
        }
      }

      document.getElementById('presetMoneyBtn').onclick = () => savePayload(${JSON.stringify(PRESETS["save-money"])});

      document.getElementById('presetTokensBtn').onclick = () => savePayload(${JSON.stringify(PRESETS["save-tokens"])});

      document.getElementById('saveSettingsBtn').onclick = () => savePayload({
        optimizationPreset: 'custom',
        ponytailLevel: document.getElementById('setPonytail').value,
        pruneMode: document.getElementById('setPruneMode').value,
        pruneBatchSize: Number(document.getElementById('setBatchSize').value),
        rtkCompress: document.getElementById('setRtk').checked,
        smartOutlineRead: document.getElementById('setSmartOutline').checked,
        keepLastOutputs: Number(document.getElementById('setKeepLast').value),
        minCharsToPrune: Number(document.getElementById('setMinChars').value),
        tokPerSecMode: document.getElementById('setSpeedMode').value,
        manualTokPerSec: Number(document.getElementById('setManualSpeed').value),
        dedupReads: document.getElementById('setDedup').checked,
        cleanShellNoise: document.getElementById('setAnsi').checked,
        autoTypecheck: document.getElementById('setTypecheck').checked,
        slopGuard: document.getElementById('setSlop').checked,
        unslopRulesInContext: document.getElementById('setUnslop').checked,
        autoErrorPeek: document.getElementById('setPeek').checked,
        unverifiedEditsTracker: document.getElementById('setUnverified').checked,
      });
    }

    function renderLogs(data) {
      document.getElementById('pageTitle').textContent = 'Logs & Pitfalls';
      const events = data.events || [];
      const plugins = ['all', ...Array.from(new Set(events.map(e => e.plugin)))];
      const filtered = events.filter(e => {
        if (logFilterPlugin !== 'all' && e.plugin !== logFilterPlugin) return false;
        if (logSearch && !(e.msg + ' ' + e.plugin + ' ' + (e.sessionID || '')).toLowerCase().includes(logSearch.toLowerCase())) return false;
        return true;
      });
      const pitfalls = (data.pitfalls || []).filter(p => {
        if (!logSearch) return true;
        return (p.errorName + ' ' + p.summary + ' ' + (p.fix || '')).toLowerCase().includes(logSearch.toLowerCase());
      });

      const listHtml = logsSubView === 'events'
        ? (filtered.length
            ? filtered.map(e =>
                '<div class="log-item"><span class="log-time">' + esc(new Date(e.at).toLocaleTimeString()) + '</span><span class="log-tag">[' + esc(e.plugin) + ']</span><span>' + esc(e.msg) + (e.sessionID ? ' <span style="color:var(--muted)">(' + esc(e.sessionID.slice(0, 14)) + ')</span>' : '') + '</span></div>'
              ).join('')
            : '<div class="empty">No matching log events.</div>')
        : (pitfalls.length
            ? pitfalls.map(p =>
                '<div class="log-item" style="flex-direction:column;gap:4px;"><div><span class="log-tag">' + esc(p.errorName) + '</span> <span style="color:var(--muted)">hits: ' + esc(p.hits) + '</span></div><div>' + esc(p.summary) + '</div>' + (p.fix ? '<div style="color:var(--accent)">Fix: ' + esc(p.fix) + '</div>' : '') + '</div>'
              ).join('')
            : '<div class="empty">No pitfalls captured yet.</div>');

      document.getElementById('viewRoot').innerHTML =
        '<div class="card">'
        + '<div class="logs-toolbar">'
        + '<button class="btn' + (logsSubView === 'events' ? ' primary' : '') + '" id="subEventsBtn">Plugin Events (' + events.length + ')</button>'
        + '<button class="btn' + (logsSubView === 'pitfalls' ? ' primary' : '') + '" id="subPitfallsBtn">Pitfalls DB (' + data.pitfallsCount + ')</button>'
        + '<select id="pluginSel">' + plugins.map(p => '<option value="' + esc(p) + '"' + (logFilterPlugin === p ? ' selected' : '') + '>' + esc(p) + '</option>').join('') + '</select>'
        + '<input id="logSearchInp" type="search" placeholder="Search logs or errors..." value="' + esc(logSearch) + '" style="flex:1;min-width:180px;" />'
        + '</div>'
        + '<div class="log-list">' + listHtml + '</div>'
        + '</div>';

      document.getElementById('subEventsBtn').onclick = () => { logsSubView = 'events'; render(); };
      document.getElementById('subPitfallsBtn').onclick = () => { logsSubView = 'pitfalls'; render(); };
      document.getElementById('pluginSel').onchange = (e) => { logFilterPlugin = e.target.value; render(); };
      document.getElementById('logSearchInp').oninput = (e) => { logSearch = e.target.value; render(); };
    }

    function renderChatDetail(data) {
      const s = (data.sessions || []).find(x => x.sessionID === selectedChatId) || (data.sessions || [])[0];
      if (!s) {
        document.getElementById('pageTitle').textContent = 'Chats';
        document.getElementById('viewRoot').innerHTML = '<div class="card"><div class="empty">No chat selected or no chats recorded yet.</div></div>';
        return;
      }
      document.getElementById('pageTitle').textContent = s.title || s.sessionID;

      const kpis = '<div class="kpis">'
        + '<div class="card"><div class="kpi-label">Chat Tokens Saved</div><div class="kpi-val accent">~' + fmtNum(s.tokensSavedEst) + '</div><div class="kpi-sub">' + fmtNum(s.prunedCount) + ' pruned · ' + fmtNum(s.dedupCount) + ' dedup</div></div>'
        + '<div class="card"><div class="kpi-label">Gen Speed</div><div class="kpi-val">' + s.avgTokPerSec + ' tok/s</div><div class="kpi-sub">' + (s.measuredTokPerSec > 0 ? 'measured in this chat' : 'global / baseline') + '</div></div>'
        + '<div class="card"><div class="kpi-label">Turns / Tool Calls</div><div class="kpi-val">' + fmtNum(s.turnCount) + ' / ' + fmtNum(s.toolCount) + '</div><div class="kpi-sub">' + fmtNum(s.guardsCount) + ' guard interventions</div></div>'
        + '<div class="card"><div class="kpi-label">Status</div><div class="kpi-val" style="font-size:20px;">' + esc(s.status.toUpperCase()) + '</div><div class="kpi-sub">last activity: ' + ago(s.lastActivityAt) + '</div></div>'
        + '</div>';

      const stepsRows = (s.recentSteps || []).length
        ? s.recentSteps.map(st =>
            '<tr><td><span class="st ' + esc(st.status) + '">' + esc(st.status) + '</span></td><td>' + esc(st.tool) + '</td><td>' + esc(st.target || '-') + '</td><td>' + (st.durationMs != null ? st.durationMs + 'ms' : '...') + '</td><td>' + ago(st.at) + '</td></tr>'
          ).join('')
        : '<tr><td colspan="5" class="empty">No tool calls recorded in this chat yet.</td></tr>';

      const chatEvents = (data.events || []).filter(e => e.sessionID === s.sessionID);

      document.getElementById('viewRoot').innerHTML = kpis
        + '<div class="grid-2">'
        + '<div class="card"><div class="card-h"><span>Execution Timeline</span><span>' + esc(s.model) + '</span></div>'
        + '<div class="action-box" style="margin-bottom:10px;">Current: ' + esc(s.currentAction) + '</div>'
        + (s.lastPrompt ? '<div style="font-size:12px;color:var(--muted);margin-bottom:10px;">Last prompt: ' + esc(s.lastPrompt) + '</div>' : '')
        + '<table class="steps-table"><thead><tr><th>Status</th><th>Tool</th><th>Target</th><th>Duration</th><th>When</th></tr></thead><tbody>' + stepsRows + '</tbody></table>'
        + '</div>'
        + '<div class="card"><div class="card-h"><span>Chat Metadata &amp; Guards</span></div>'
        + '<div class="kv-table" style="margin-bottom:16px;">'
        + '<div class="k">Session ID</div><div class="v">' + esc(s.sessionID) + '</div>'
        + '<div class="k">Workspace</div><div class="v">' + esc(s.directory) + '</div>'
        + '<div class="k">Model / Agent</div><div class="v">' + esc(s.model) + ' (' + esc(s.agent) + ')</div>'
        + '<div class="k">Chars Saved</div><div class="v">' + fmtNum(s.charsSaved) + '</div>'
        + '<div class="k">Unverified Edits</div><div class="v" style="color:' + ((s.unverifiedFiles || []).length ? 'var(--warn)' : 'var(--accent)') + '">' + ((s.unverifiedFiles || []).length ? esc(s.unverifiedFiles.join(', ')) : 'none') + '</div>'
        + '</div>'
        + '<div class="card-h"><span>Chat Plugin Events</span><span>' + chatEvents.length + '</span></div>'
        + '<div class="log-list" style="max-height:260px;">'
        + (chatEvents.length ? chatEvents.map(e => '<div class="log-item"><span class="log-tag">[' + esc(e.plugin) + ']</span><span>' + esc(e.msg) + '</span></div>').join('') : '<div class="empty">No guard events in this chat.</div>')
        + '</div></div></div>';
    }

    function render() {
      if (!dataCache) return;
      renderSidebar(dataCache);
      if (currentTab === 'overview') renderOverview(dataCache);
      else if (currentTab === 'settings') renderSettings(dataCache);
      else if (currentTab === 'logs') renderLogs(dataCache);
      else if (currentTab === 'chat') renderChatDetail(dataCache);
    }

    async function load() {
      try {
        const r = await fetch('/api/state', { cache: 'no-store' });
        if (r.ok) {
          dataCache = await r.json();
          render();
        }
      } catch {}
    }

    document.querySelectorAll('.nav-btn[data-tab]').forEach(btn => {
      btn.onclick = () => setTab(btn.dataset.tab);
    });
    document.getElementById('chatsToggleBtn').onclick = () => {
      chatsExpanded = !chatsExpanded;
      document.getElementById('chatTree').classList.toggle('open', chatsExpanded);
    };
    document.getElementById('refreshBtn').onclick = load;
    document.getElementById('liveBtn').onclick = (e) => {
      live = !live;
      e.target.textContent = 'Live: ' + (live ? 'ON' : 'OFF');
    };
    document.getElementById('resetBtn').onclick = async () => {
      await fetch('/api/reset', { method: 'POST' });
      await load();
    };

    load();
    setInterval(() => {
      if (!live) return;
      // Avoid overwriting active input typing in settings/search
      if (currentTab === 'settings') return;
      if (currentTab === 'logs' && document.activeElement && document.activeElement.id === 'logSearchInp') return;
      load();
    }, 1200);
  </script>
</body>
</html>`

function ensureHttpServer() {
  const handleRequest: http.RequestListener = (req, res) => {
    const urlPath = (req.url || "/").split("?")[0]
    if (urlPath === "/api/state" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
      res.end(JSON.stringify(buildStatePayload()))
      return
    }
    if (urlPath === "/api/settings" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => {
        body += String(chunk)
        if (body.length > 32_768) req.destroy()
      })
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}") as Partial<YabtspSettings>
          const state = getState()
          // The panel form does not know contextCap or compactionModel (CloudCLI sets them), so a save from it must not reset them.
          state.settings = sanitizeSettings({ contextCap: state.settings.contextCap, compactionModel: state.settings.compactionModel, ...parsed })
          saveSettings(state.settings)
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: true, settings: state.settings }))
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false }))
        }
      })
      return
    }
    if (urlPath === "/api/preset" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => {
        body += String(chunk)
        if (body.length > 1024) req.destroy()
      })
      req.on("end", () => {
        try {
          const name = (JSON.parse(body || "{}") as { name?: string }).name
          if (name !== "save-money" && name !== "save-tokens") throw new Error("unknown preset")
          const state = getState()
          state.settings = sanitizeSettings({ ...state.settings, ...PRESETS[name] })
          saveSettings(state.settings)
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: true, settings: state.settings }))
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ ok: false }))
        }
      })
      return
    }
    if (urlPath === "/api/reset" && req.method === "POST") {
      const state = getState()
      state.metrics = { ...DEFAULT_METRICS }
      state.events = []
      state.tokPerSecSamples = []
      state.avgTokPerSec = 0
      for (const s of state.sessions.values()) {
        s.charsSaved = 0
        s.dedupCount = 0
        s.prunedCount = 0
        s.guardsCount = 0
        s.tokPerSecSamples = []
        s.avgTokPerSec = 0
      }
      scheduleFlush(state)
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
    res.end(DASHBOARD_HTML)
  }

  // Always update global request handler so hot-reloads serve latest UI & API immediately
  G.__OPENCODE_PACK_HANDLER__ = handleRequest
  if (G.__OPENCODE_PACK_SERVER__) return

  const server = http.createServer((req, res) => {
    const activeHandler = (G.__OPENCODE_PACK_HANDLER__ as http.RequestListener | undefined) ?? handleRequest
    activeHandler(req, res)
  })

  server.on("error", () => {
    // Port 1487 may already be held by another process
  })

  try {
    server.listen(PORT, HOST)
    G.__OPENCODE_PACK_SERVER__ = server
  } catch {
    // ignore
  }
}

interface StepTiming {
  sessionID: string
  startedAt: number
  firstTokenAt: number
  streamedAt: number
}

function startEventSpeedTracker(ctx: PluginContextLike, state: DashboardState) {
  if (!ctx.event?.subscribe || G.__OPENCODE_PACK_EVENT_SUB__) return
  G.__OPENCODE_PACK_EVENT_SUB__ = true
  state.hasEventStream = true

  const stepTimings = new Map<string, StepTiming>()

  ;(async () => {
    try {
      const stream = await ctx.event!.subscribe!()
      for await (const ev of stream) {
        if (!ev || typeof ev !== "object" || typeof ev.type !== "string") continue
        const data = ev.data
        if (!data || typeof data !== "object") continue
        const msgID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
        if (!msgID) continue

        if (ev.type === "session.step.started") {
          const startedAt =
            typeof data.started === "number" && Number.isFinite(data.started)
              ? data.started
              : typeof ev.created === "number"
                ? ev.created
                : Date.now()
          stepTimings.set(msgID, { sessionID, startedAt, firstTokenAt: 0, streamedAt: 0 })
          if (stepTimings.size > 200) {
            const firstKey = stepTimings.keys().next().value
            if (firstKey) stepTimings.delete(firstKey)
          }
          continue
        }

        const timing = stepTimings.get(msgID)
        if (!timing) continue

        if (
          ev.type === "session.reasoning.started" ||
          ev.type === "session.text.started" ||
          ev.type === "session.tool.started"
        ) {
          if (!timing.firstTokenAt) {
            timing.firstTokenAt = typeof ev.created === "number" ? ev.created : Date.now()
          }
          continue
        }

        if (ev.type === "session.step.streamed") {
          timing.streamedAt = typeof ev.created === "number" ? ev.created : Date.now()
          continue
        }

        if (ev.type === "session.step.ended") {
          stepTimings.delete(msgID)
          const tokens = data.tokens as { output?: unknown; reasoning?: unknown } | undefined
          const outTok = typeof tokens?.output === "number" ? tokens.output : 0
          const reasTok = typeof tokens?.reasoning === "number" ? tokens.reasoning : 0
          const generatedTokens = outTok + reasTok
          if (generatedTokens < 15) continue

          const endAt = timing.streamedAt || (typeof ev.created === "number" ? ev.created : Date.now())
          // Measure decode window from first token to provider stream end (excludes shell execution & TTFT)
          const startAt =
            timing.firstTokenAt && endAt - timing.firstTokenAt >= 200
              ? timing.firstTokenAt
              : timing.startedAt
          const elapsedSec = (endAt - startAt) / 1000
          if (elapsedSec < 0.2 || elapsedSec > 300) continue

          const s = upsertSession(sessionID || timing.sessionID, "")
          recordSpeedSample(state, s, generatedTokens / elapsedSec)
        }
      }
    } catch {
      G.__OPENCODE_PACK_EVENT_SUB__ = false
      state.hasEventStream = false
    }
  })()
}

export default {
  id: "pack-dashboard",
  async setup(ctx: PluginContextLike) {
    const state = getState()
    state.activeLocations += 1
    ensureBus()
    ensureHttpServer()
    startEventSpeedTracker(ctx, state)

    await ctx.session.hook("prompt", (event) => {
      try {
        const s = upsertSession(event.sessionID, ctx.location.directory)
        const text = (event.prompt?.parts ?? [])
          .map((p) => (p && typeof p.text === "string" ? p.text : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
        if (text) s.lastPrompt = text.slice(0, 180)
        if (event.agent) s.agent = event.agent
        s.status = "running"
        s.currentAction = "Starting turn..."
        s.lastActivityAt = Date.now()
        scheduleFlush(state)
      } catch {
        // ignore
      }
    })

    await ctx.session.hook("context", (event) => {
      try {
        const now = Date.now()
        const s = upsertSession(event.sessionID, ctx.location.directory)
        const assistantChars = countAssistantOutputChars(event.messages)

        // Fallback speed calculation only when event stream is unavailable
        if (
          !state.hasEventStream &&
          s.lastContextAt > 0 &&
          s.firstToolAt > s.lastContextAt &&
          assistantChars > s.lastAssistantChars
        ) {
          const genSec = (s.firstToolAt - s.lastContextAt) / 1000
          const genTokens = (assistantChars - s.lastAssistantChars) / 4
          if (genSec >= 0.35 && genSec <= 120 && genTokens >= 12) {
            recordSpeedSample(state, s, genTokens / genSec)
          }
        }

        s.lastContextAt = now
        s.firstToolAt = 0
        s.lastAssistantChars = assistantChars
        s.turnCount += 1
        if (event.agent) s.agent = event.agent
        if (event.model?.providerID || event.model?.modelID) {
          s.model = `${event.model.providerID ?? ""}/${event.model.modelID ?? ""}`.replace(/^\/|\/$/g, "")
        }
        s.status = "running"
        s.currentAction = "Model thinking / generating response"
        s.lastActivityAt = now

        if (ctx.session.get && now - s.titleFetchedAt > 15_000) {
          s.titleFetchedAt = now
          Promise.resolve(ctx.session.get({ sessionID: event.sessionID }))
            .then((info) => {
              if (info?.title) s.title = info.title
            })
            .catch(() => {})
        }
        scheduleFlush(state)
      } catch {
        // ignore
      }
    })

    await ctx.session.hook("compaction", (event) => {
      try {
        const s = upsertSession(event.sessionID, ctx.location.directory)
        s.status = "running"
        s.currentAction = "Compacting context..."
        s.lastActivityAt = Date.now()
      } catch {
        // ignore
      }
    })

    await ctx.session.hook("retry", (event) => {
      try {
        const s = upsertSession(event.sessionID, ctx.location.directory)
        s.status = "error"
        s.currentAction = `Retrying (#${event.attempt ?? 1}): ${event.error?.message ?? "provider error"}`.slice(0, 120)
        s.lastActivityAt = Date.now()
      } catch {
        // ignore
      }
    })

    await ctx.tool.hook("execute.before", (event) => {
      try {
        const now = Date.now()
        const s = upsertSession(event.sessionID, ctx.location.directory)
        const target = summarizeInput(event.tool, event.input)
        if (!s.firstToolAt && s.lastContextAt > 0) {
          s.firstToolAt = now
        }
        if (event.agent) s.agent = event.agent
        s.activeTools += 1
        s.status = "running"
        s.currentAction = `Running ${event.tool}${target ? ` (${target})` : ""}`
        s.lastActivityAt = now
        if (event.id) state.toolStartTimes.set(event.id, now)
        s.recentSteps.unshift({ tool: event.tool, target, status: "running", at: now })
        if (s.recentSteps.length > 16) s.recentSteps.length = 16
      } catch {
        // ignore
      }
    })

    await ctx.tool.hook("execute.after", (event) => {
      try {
        const now = Date.now()
        const s = upsertSession(event.sessionID, ctx.location.directory)
        const target = summarizeInput(event.tool, event.input)
        const started = event.id ? state.toolStartTimes.get(event.id) : undefined
        if (event.id) state.toolStartTimes.delete(event.id)
        const durationMs = started !== undefined ? now - started : undefined

        s.activeTools = Math.max(0, s.activeTools - 1)
        s.toolCount += 1
        s.lastActivityAt = now
        s.status = event.status === "error" ? "error" : "running"
        s.currentAction =
          event.status === "error"
            ? `Tool error in ${event.tool}${target ? ` (${target})` : ""}`
            : `Finished ${event.tool}${target ? ` (${target})` : ""}`

        const runningStep = s.recentSteps.find((st) => st.status === "running" && st.tool === event.tool)
        if (runningStep) {
          runningStep.status = event.status
          runningStep.durationMs = durationMs
        } else {
          s.recentSteps.unshift({ tool: event.tool, target, status: event.status, durationMs, at: now })
          if (s.recentSteps.length > 16) s.recentSteps.length = 16
        }
        scheduleFlush(state)
      } catch {
        // ignore
      }
    })

    return () => {
      state.activeLocations = Math.max(0, state.activeLocations - 1)
      if (state.activeLocations === 0 && G.__OPENCODE_PACK_SERVER__) {
        try {
          ;(G.__OPENCODE_PACK_SERVER__ as http.Server).close()
        } catch {
          // ignore
        }
        G.__OPENCODE_PACK_SERVER__ = undefined
      }
    }
  },
}
