// Regenerates manifest.json (file list, SHA-256, where each file goes per agent).
// node tools/make-manifest.mjs           write manifest.json
// node tools/make-manifest.mjs --check   exit 1 if manifest.json is out of date
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const AGENTS = ["opencode", "claude", "codex", "cursor"] // agents that read skills from <dir>/skills
const list = (dir) => (fs.existsSync(path.join(ROOT, dir)) ? fs.readdirSync(path.join(ROOT, dir)).sort() : [])
const sha = (rel) => crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex")

const files = []
// Plugins use the OpenCode plugin API: OpenCode loads them itself, and the CloudCLI fork (YABCCF) runs them inside Claude Code chats.
for (const n of list("plugins").filter((n) => n.endsWith(".ts"))) files.push({ src: `plugins/${n}`, targets: { opencode: `plugins/${n}`, cloudcli: `agent-plugins/${n}` } })
// Skills are plain SKILL.md folders that every listed agent reads from its user-level skills directory.
for (const n of list("skills")) files.push({ src: `skills/${n}/SKILL.md`, targets: Object.fromEntries(AGENTS.map((a) => [a, `skills/${n}/SKILL.md`])) })
// State seeds: written only when missing, never overwritten, never removed on uninstall.
const seeds = { "pitfalls.json": "pitfalls.json", "PITFALLS.md": "PITFALLS.md", "ponytail-active": ".ponytail-active" }
for (const [src, dest] of Object.entries(seeds)) files.push({ src: `seeds/${src}`, seed: true, targets: { opencode: dest } })
for (const f of files) f.sha256 = sha(f.src)

const version = /const VERSION = "([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, "plugins", "pack-dashboard.ts"), "utf8"))?.[1]
if (!version) throw new Error("VERSION not found in plugins/pack-dashboard.ts")
const text = `${JSON.stringify({ name: "yabtsp", version, files }, null, 2)}\n`

const target = path.join(ROOT, "manifest.json")
if (process.argv.includes("--check")) {
  if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text) { console.error("manifest.json is out of date: run node tools/make-manifest.mjs"); process.exit(1) }
  console.log(`manifest.json is current (v${version}, ${files.length} files)`)
} else {
  fs.writeFileSync(target, text)
  console.log(`wrote manifest.json: v${version}, ${files.length} files`)
}
