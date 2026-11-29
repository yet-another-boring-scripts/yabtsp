import fs from "node:fs"
import path from "node:path"
import os from "node:os"

interface SystemPartLike {
  type: "text"
  text: string
}

interface PromptPartLike {
  type?: string
  text?: string
}

interface PluginContextLike {
  session: {
    hook(
      name: "context" | "compaction",
      callback: (event: { system: SystemPartLike[] }) => Promise<void> | void,
    ): Promise<unknown>
    hook(
      name: "prompt",
      callback: (event: { prompt?: { parts?: PromptPartLike[] } }) => Promise<void> | void,
    ): Promise<unknown>
  }
  command?: {
    transform(
      callback: (editor: {
        add(def: {
          name: string
          description?: string
          execute: (input: { prompt?: { parts?: PromptPartLike[] } }) => Promise<void> | void
        }): void
      }) => Promise<void> | void,
    ): Promise<unknown>
  }
}

type PonytailLevel = "lite" | "full" | "ultra" | "caveman"

const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const STATE_FILE = path.join(CONFIG_DIR, ".ponytail-active")
const SETTINGS_FILE = path.join(CONFIG_DIR, "yabtsp-settings.json")
// The settings file was called yaoofp-settings.json before the rename: carry it over once.
const LEGACY_SETTINGS_FILE = path.join(CONFIG_DIR, "yaoofp-settings.json")
try {
  if (!fs.existsSync(SETTINGS_FILE) && fs.existsSync(LEGACY_SETTINGS_FILE)) fs.copyFileSync(LEGACY_SETTINGS_FILE, SETTINGS_FILE)
} catch {
  // read-only config dir: the defaults apply
}
const VALID_LEVELS = new Set<PonytailLevel>(["lite", "full", "ultra", "caveman"])
const DEFAULT_LEVEL: PonytailLevel = "full"

const CORE_RULES = [
  "Minimal working change only. Read callers/tests/config first; reuse repo/stdlib/installed deps (no new deps for small tasks).",
  "No unrequested abstractions, wrappers, config, or 'for later' code. Deletion > addition. Comment only WHY (1 line).",
  "Bug fix: fix root cause once in shared code; add 1 small test/assert for non-trivial logic.",
  "Never cut: validation, error handling, security, a11y, explicit requirements.",
].join("\n")

const LEVEL_INSTRUCTIONS: Record<PonytailLevel, string> = {
  lite: [
    "PONYTAIL: lite (/ponytail lite|full|ultra|caveman|off)",
    CORE_RULES,
    "Keep diffs minimal; end with 1 line on skipped/unchecked + risk.",
  ].join("\n"),
  full: [
    "PONYTAIL: full (/ponytail lite|full|ultra|caveman|off)",
    CORE_RULES,
    "End with 1 line: skipped/unchecked + risk.",
  ].join("\n"),
  ultra: [
    "PONYTAIL: ultra (/ponytail lite|full|ultra|caveman|off)",
    "Push back if request overcomplicates; prefer 1 file over 3.",
    CORE_RULES,
  ].join("\n"),
  caveman: [
    "PONYTAIL: caveman (/ponytail lite|full|ultra|caveman|off)",
    CORE_RULES,
    "Thinking: analyze root cause, callers, edge cases deeply, but keep internal reasoning terse/telegraphic (short bullet fragments, zero prose).",
    "Reply: caveman-terse. Drop filler, intros, recaps, padding. Keep exact paths, commands, numbers, risks. Code/diffs stay normal.",
  ].join("\n"),
}

function normalizeLevel(raw: string | undefined | null): PonytailLevel | null {
  if (!raw) return null
  const val = raw.trim().toLowerCase()
  return val === "lite" || val === "full" || val === "ultra" || val === "caveman" ? val : null
}

function readState(): { active: boolean; level: PonytailLevel } {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true })
      fs.writeFileSync(STATE_FILE, DEFAULT_LEVEL, "utf8")
      return { active: true, level: DEFAULT_LEVEL }
    }
    const raw = fs.readFileSync(STATE_FILE, "utf8").trim().toLowerCase()
    if (raw === "off" || raw === "false" || raw === "disabled") {
      return { active: false, level: DEFAULT_LEVEL }
    }
    return { active: true, level: normalizeLevel(raw) ?? DEFAULT_LEVEL }
  } catch {
    return { active: true, level: DEFAULT_LEVEL }
  }
}

function writeState(next: "off" | PonytailLevel) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, next, "utf8")
    if (fs.existsSync(SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as Record<string, unknown>
      parsed.ponytailLevel = next
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(parsed, null, 2), "utf8")
    }
  } catch {
    // ignore disk errors
  }
}

function extractPromptText(parts: PromptPartLike[] | undefined): string {
  if (!Array.isArray(parts)) return ""
  return parts
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .join(" ")
    .trim()
}

function handleModeDirective(text: string): boolean {
  if (!text) return false
  if (/\b(?:stop ponytail|normal mode|ponytail off)\b/i.test(text)) {
    writeState("off")
    return true
  }
  const cmdMatch = text.match(/\/ponytail(?:\s+(lite|full|ultra|caveman|off))?/i)
  if (!cmdMatch) return false

  const arg = cmdMatch[1]?.toLowerCase()
  if (arg === "off") {
    writeState("off")
  } else if (arg && VALID_LEVELS.has(arg as PonytailLevel)) {
    writeState(arg as PonytailLevel)
  } else {
    const curr = readState()
    writeState(curr.active ? curr.level : DEFAULT_LEVEL)
  }
  return true
}

export default {
  id: "ponytail",
  async setup(ctx: PluginContextLike) {
    readState()

    if (ctx.command) {
      try {
        await ctx.command.transform((editor) => {
          editor.add({
            name: "ponytail",
            description: "Switch ponytail mode (lite/full/ultra/caveman/off)",
            execute(input) {
              const text = extractPromptText(input.prompt?.parts)
              handleModeDirective(text.startsWith("/ponytail") ? text : `/ponytail ${text}`)
            },
          })
        })
      } catch {
        // Ignore if command registry differs across versions
      }
    }

    try {
      await ctx.session.hook("prompt", (event) => {
        handleModeDirective(extractPromptText(event.prompt?.parts))
      })
    } catch {
      // Optional hook
    }

    const inject = (event: { system: SystemPartLike[] }) => {
      try {
        const state = readState()
        if (!state.active) return
        event.system.push({
          type: "text",
          text: LEVEL_INSTRUCTIONS[state.level],
        })
      } catch {
        // Keep session resilient
      }
    }

    await ctx.session.hook("context", inject)
    await ctx.session.hook("compaction", inject)
  },
}
