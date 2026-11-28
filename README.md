# yaoofp: yet another one opencode useful plugin

A pack of OpenCode plugins that cut token cost and keep the agent from doing dumb things, plus two skills
(`ponytail`, `unslop`) that also work in other coding agents. One PowerShell line installs it.

```powershell
irm https://raw.githubusercontent.com/yet-another-boring-scripts/yaoofp/main/install.ps1 | iex
```

Read it first if you like: it is one file, and every other file it fetches is checked against the SHA-256
hashes in `manifest.json` before anything is written.

## What each agent gets

| Agent | Where | What |
|---|---|---|
| OpenCode | `~\.config\opencode` | the whole pack: 9 plugins, both skills, state seeds, dashboard on http://127.0.0.1:1487 |
| Claude Code | `~\.claude\skills` | `ponytail` and `unslop` skills |
| Codex | `~\.codex\skills` | `ponytail` and `unslop` skills |
| Cursor | `~\.cursor\skills` | `ponytail` and `unslop` skills |

The token-saving parts (output pruning, cache-stable system prompt, smart outline reads, error peek) are plugins
built on OpenCode's plugin hooks, so only OpenCode gets them. The skills are plain `SKILL.md` instructions.

With no options the installer picks every agent whose config folder exists. Name agents to install anyway:

```powershell
$env:YAOOFP_AGENT = 'claude,codex'        # opencode, claude, codex, cursor, all
irm https://raw.githubusercontent.com/yet-another-boring-scripts/yaoofp/main/install.ps1 | iex
```

## Options

Through `irm | iex` options are environment variables; when you run the downloaded script they are parameters.

| Environment variable | Parameter | |
|---|---|---|
| `YAOOFP_AGENT` | `-Agent` | `opencode`, `claude`, `codex`, `cursor`, `all` (comma separated) |
| `YAOOFP_DRYRUN=1` | `-DryRun` | show what would change, write nothing |
| `YAOOFP_UNINSTALL=1` | `-Uninstall` | remove what this installer wrote |
| `YAOOFP_SOURCE` | `-Source` | another https URL, a `http://127.0.0.1` URL or a local folder (for a fork or offline use) |

## What it does and does not do

- Writes only inside your user profile, needs no admin rights, installs no software, runs nothing it downloads.
- Downloads and verifies all files first; a checksum mismatch aborts before anything is written.
- Rejects manifest paths that are absolute, contain `..` or leave the agent's folder, and plain-HTTP sources other
  than this machine.
- A file you edited that would be replaced is copied to `~\.yaoofp\backup\<time>` first.
- State seeds (`pitfalls.json`, `PITFALLS.md`, `.ponytail-active`) are created only when missing and are never
  overwritten or removed, so reinstalling does not reset your learned pitfalls or ponytail level.
- Records what it wrote in `~\.yaoofp\installed.json`; uninstall removes exactly those files and keeps any you edited.

Works in Windows PowerShell 5.1 (the one built into Windows). Restart the agent afterwards.

## Develop

```
node tools/make-manifest.mjs            # after changing any file: refresh manifest.json
node tools/make-manifest.mjs --check    # fails if it is stale
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-install.ps1
```

The test serves the repo from a local server and runs the real `irm | iex` path inside throwaway user profiles
(auto-detect, rerun, restoring edited files, tampered download, unsafe manifest, non-HTTPS source, dry run,
uninstall, and the plugins' own test from an installed copy). It needs python for the file server and node for the
last check.

## Licenses

See `THIRD_PARTY.md` for the skills' upstream MIT licenses. This repository has no license file of its own yet.
