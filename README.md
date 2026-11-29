<p align="center"><img src="assets/icon.png" width="128" alt=""></p>

# yabtsp: Yet Another Boring Token Shortening Plugin

Plugins for coding agents that cut what a session costs: long command output, big file reads, noisy logs and a
system prompt that changes every turn. It is a pack for OpenCode, it runs inside Claude Code chats through the
[YABCCF](https://github.com/yet-another-boring-scripts/YABCCF) fork of CloudCLI, and it ships two skills for Claude Code,
Codex and Cursor. One PowerShell line installs it.

```powershell
irm https://raw.githubusercontent.com/yet-another-boring-scripts/yabtsp/main/install.ps1 | iex
```

Read it first if you like: it is one file, and every other file it fetches is checked against the SHA-256 hashes in
`manifest.json` before anything is written. (Formerly *yaoofp*. The old repository address redirects here, and the old
settings file, environment variables and state folder are picked up automatically.)

## What it saves

Measured on real output from a real machine, characters before and after (the footer that says where the full text
is saved is included). Not a simulation:

| Output | Before | After | Saved |
|---|---:|---:|---:|
| `git log -n 60` in a real repo (one line per commit) | 138,369 | 5,939 | 96% |
| `ls -la` of a real `node_modules` | 36,992 | 6,533 | 82% |
| `find` over a real package tree | 151,072 | 16,711 | 89% |
| `curl` of a 476-item JSON API response | 923,212 | 4,954 | 99% |
| 400 identical log lines plus one error | 18,048 | 190 | 99% |
| `git diff` across 12 real commits (context lines dropped, every changed line kept) | 358,635 | 300,191 | 16% |
| `Read` of a 447-line source file (outline instead of the file) | 11,969 | 2,406 | 80% |
| `seq 1 600` as Bash output | 2,976 | 596 | 80% |

Characters are not dollars. What you save depends on how often a session produces output like this. Shortened output
also stays out of the context for every later turn, which is where most of the cost builds up.

### Measured in real Claude Code sessions

The table above counts characters. This one counts the tokens a real model was billed for, in the same kind of chat
the pack is meant for: Claude Code driven through [YABCCF](https://github.com/yet-another-boring-scripts/YABCCF) with
`tools/savings-bench.mjs` (in that repo), one fixture repository per run, the same prompt with and without the pack,
three runs each, every answer checked against the known right one (all of them were right).

| Task | No plugin | Filters only | Full pack |
|---|---:|---:|---:|
| `npm test`, 120 passing tests | 24,761 | 22,515 (-9%) | 24,069 (-3%) |
| `node build.mjs`, 260 log lines | 26,717 | 26,755 (0%) | 25,785 (-3%) |
| `find assets -type f`, 240 files | 28,281 | 24,006 (-15%) | 25,531 (-10%) |
| `git log`, 70 commits | 32,938 | 34,851 (+6%) | 46,225 (+40%) |
| six big commands one after another | 182,645 | 122,441 (-33%) | 117,614 (-36%) |

Read it as follows:

- **It pays off in long sessions with noisy output** (-33% to -36% for six commands) and barely moves a two-step
  chat, where Claude Code's own ~12,000-token prompt dominates every turn.
- **The `git log` row is noise, not a result.** The model chose its own `git log --format=...` commands in some runs
  with the pack and in some without, and each extra command costs a whole extra turn. With three runs per cell a
  difference like that cannot be told from luck. The filters-only column is the better guide to what the filters do.
- **The full pack costs a little more than the filters alone** (its rules add roughly 500 tokens to every turn). Its
  rules (`ponytail`, the slop guard, pitfalls) are there for smaller diffs and fewer repeated mistakes, which this
  benchmark does not measure.
- A truncated listing used to cost an extra turn when the agent needed a count (+44% on the `find` task). The marker
  now carries the counts by file type, which is why that row is negative.
- Failing commands are not shortened in Claude Code (see the limits below); a failing `npm test` cost 8% more with the
  pack in the same benchmark, again within what three runs can show.

How it was run: model `gemini-4-hydrogen` through an Anthropic-compatible proxy that does not do prompt caching, so
the numbers are plain input plus output tokens, not what a Claude subscription meters. Nothing here confirms
claims like "-50%" or "-76%"; the simulation in `tests/test_yabtsp.mjs` that prints such numbers uses invented
turns and prices. Re-run it on your own model and tasks before relying on a number.

## Claude Code: compact earlier (the setting that saves the most)

In a long Claude Code chat, most of the usage is not what you type or what a command prints: it is Claude re-reading
the entire chat on every step. In one author's real logs (959 main-thread calls) the median chat was 458,000 tokens
long at the moment of a call, and about 77% of the usage, priced with the API's relative rates (a cached read costs
0.1 of a fresh token), was that re-reading. A shorter chat makes every later step cheaper, and the saving is much
bigger than anything shortening one command's output can give.

Claude Code compacts the chat when it nears its window. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` tells it to treat the window
as smaller; it compacts roughly 35,000 tokens before that size (on a 1M window the same logs peaked at 965,000).

- **Through CloudCLI/YABCCF** it is on by default at 200,000 and the *Compact long chats at* switch in the plugin
  dialog changes it (150K, 200K, 300K or off). The `save-money` preset uses 200K, `save-tokens` 150K. It applies to
  new chats. An environment variable set on the server wins over the setting.
- **In plain Claude Code** put it in `~/.claude/settings.json` yourself:
  `{ "env": { "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "200000" } }`. The installer does not edit that file.

What was measured: a chat that reads ten large files one by one used 2,313,125 input tokens without the setting and
535,191 with a 100,000 window (four compactions, same right answer), but took 148 s instead of 76 s because each
compaction is itself a model call. What was estimated, not measured: replaying the author's real logs with a 200,000
cap gave about 36% of the original weighted usage (about 2.8 times more work for the same limit). That uses API prices;
how a subscription weighs cached reads is not public, so treat it as an upper bound. The price is that a summary
replaces the detail of the earlier part of the chat, so keep the cap higher (or off) for work that needs exact
earlier output.

## How it keeps the agent safe

- A rule only removes what the agent does not need to read again: repeated lines, the unchanged context of a diff,
  pass markers, download and compile noise, the tail of a long listing. Changed lines, errors, warnings and test
  summaries stay.
- The unshortened output is saved under `~/.cache/yabtsp/raw/` for 24 hours, and the shortened text names the file,
  so the agent can open it when it does need more. Opening that file is never shortened again.
- Output under 1,200 characters, and anything a rule would shrink by less than 15%, is left alone.
- `/ponytail`, the dashboard and the individual plugins can be turned off; the shortening follows the `rtkCompress`
  setting.

## What is inside

| Plugin | Does |
|---|---|
| `command-filters` | command-aware shortening of shell output: `git log`, `git diff`, listings, test runs, build and install logs, big JSON, repeated lines |
| `prune-tool-outputs` | generic output compression and pruning of old tool results |
| `smart-compaction` | a compact repo map for the compaction step |
| `vibe-turbo` | rules that keep the prompt prefix identical between turns (prompt-cache friendly), tracks unverified edits |
| `global-pitfalls` | remembers errors and their fixes and warns when one comes back |
| `slop-and-safety-guard` | blocks destructive commands, catches slop, smart outline reads of big files |
| `loop-guard` | warns when the same call keeps failing |
| `auto-typecheck` | checks a file after it was edited and reports errors |
| `ponytail` | minimal-change rules, `/ponytail lite\|full\|ultra\|caveman\|off` |
| `pack-dashboard` | local monitor on http://127.0.0.1:1487 with the settings presets *Save Money* and *Save Tokens* |

## What each agent gets

| Agent | Where | What |
|---|---|---|
| OpenCode | `~\.config\opencode` | the whole pack, state seeds and the dashboard |
| Claude Code | `~\.claude\skills` | `ponytail` and `unslop` skills |
| Codex | `~\.codex\skills` | `ponytail` and `unslop` skills |
| Cursor | `~\.cursor\skills` | `ponytail` and `unslop` skills |
| CloudCLI ([YABCCF](https://github.com/yet-another-boring-scripts/YABCCF)) | `~\.cloudcli\agent-plugins` | the plugins, run inside Claude Code chats |

With no options the installer picks every agent whose config folder exists. Name agents to install anyway:

```powershell
$env:YABTSP_AGENT = 'claude,codex'        # opencode, claude, codex, cursor, cloudcli, all
irm https://raw.githubusercontent.com/yet-another-boring-scripts/yabtsp/main/install.ps1 | iex
```

On a Linux server running YABCCF, install the plugins without PowerShell (YABCCF's installer does this for you):

```sh
mkdir -p ~/.cloudcli/agent-plugins && curl -fsSL https://github.com/yet-another-boring-scripts/yabtsp/archive/refs/heads/main.tar.gz | tar xz --strip-components=2 -C ~/.cloudcli/agent-plugins yabtsp-main/plugins
```

### Limits in Claude Code

Claude Code lets a hook replace the output of a command that succeeded, but not the output of one that failed
(non-zero exit code), and it cuts command output at 30,000 characters before any hook sees it. So in Claude Code
(through YABCCF) failing test runs and linters are not shortened, and a very large output is only shortened from its
first 30,000 characters. OpenCode has neither limit. Plugins also cannot rewrite earlier messages in Claude Code, so
the sliding pruning of old tool results does nothing there. If you also use the `token-saver` plugin for Claude Code, the
two work side by side: whatever it already shortened is below the threshold here.

## Options

Through `irm | iex` options are environment variables; when you run the downloaded script they are parameters.

| Environment variable | Parameter | |
|---|---|---|
| `YABTSP_AGENT` | `-Agent` | `opencode`, `claude`, `codex`, `cursor`, `cloudcli`, `all` (comma separated) |
| `YABTSP_DRYRUN=1` | `-DryRun` | show what would change, write nothing |
| `YABTSP_UNINSTALL=1` | `-Uninstall` | remove what this installer wrote |
| `YABTSP_SOURCE` | `-Source` | another https URL, a `http://127.0.0.1` URL or a local folder (for a fork or offline use) |

## What the installer does and does not do

- Writes only inside your user profile, needs no admin rights, installs no software, runs nothing it downloads.
- Downloads and verifies all files first; a checksum mismatch aborts before anything is written.
- Rejects manifest paths that are absolute, contain `..` or leave the agent's folder, and plain-HTTP sources other
  than this machine.
- A file you edited that would be replaced is copied to `~\.yabtsp\backup\<time>` first.
- State seeds (`pitfalls.json`, `PITFALLS.md`, `.ponytail-active`) are created only when missing and are never
  overwritten or removed, so reinstalling does not reset your learned pitfalls or ponytail level.
- Records what it wrote in `~\.yabtsp\installed.json`; uninstall removes exactly those files and keeps any you edited.

Works in Windows PowerShell 5.1 (the one built into Windows). Restart the agent afterwards.

## Develop

```
node tools/make-manifest.mjs            # after changing any file: refresh manifest.json
node tools/make-manifest.mjs --check    # fails if it is stale
node --test tests/command-filters.test.mjs tests/settings-migration.test.mjs tests/preset.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-install.ps1
```

`test-install.ps1` serves the repo from a local server and runs the real `irm | iex` path inside throwaway user
profiles (auto-detect, rerun, restoring edited files, tampered download, unsafe manifest, non-HTTPS source, legacy
names, dry run, uninstall, and the plugins' own test from an installed copy). It needs python for the file server and
node for the last check. `tests/test_yabtsp.mjs` loads every plugin against a mock OpenCode context; its 60-turn
cost comparison is a simulation with invented numbers, not a measurement.

## License

MIT, see `LICENSE`. The two skills keep their upstream MIT licenses, see `THIRD_PARTY.md`.
