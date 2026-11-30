<p align="center"><img src="assets/icon.png" width="128" alt=""></p>

# yabtsp: Yet Another Boring Token Shortening Plugin

English · [Русский](README.ru.md)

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

### Measured in real Claude Code sessions, by preset

The table above counts characters. This one counts what a real model was billed for, in the kind of chat the pack
is meant for: Claude Code driven through [YABCCF](https://github.com/yet-another-boring-scripts/YABCCF) with
`tools/savings-bench.mjs` (in that repo). Every task runs three times in each of three modes: **no plugin**, the
**Save Money** preset and the **Save Tokens** preset (each with its own compaction cap), on one fresh fixture repository
per run, the same prompt each time. Every answer was checked against the known right one: all 63 runs were right.
Numbers are the mean of three runs. Input counts fresh, cache-written and cache-read tokens together; money is the API
list price of a mid-priced Sonnet-class model ($2 / $10 per million tokens, cached reads at a tenth, cache writes at
1.25x), not a subscription bill. "Saved" is against the no-plugin row of the same task.

| Task | Mode | Turns | Input tokens | Input $ | Output tokens | Output $ | Reply time | Saved tokens | Saved $ |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `npm test`, 120 passing | no plugin | 2.0 | 24.7K | 0.0494 | 114 | 0.0011 | 6.7 s | | |
| | Save Money | 2.0 | 23.9K | 0.0478 | 131 | 0.0013 | 8.1 s | 3% | 3% |
| | Save Tokens | 2.0 | 24.0K | 0.0480 | 87 | 0.0009 | 7.3 s | 3% | 3% |
| `npm test`, failing | no plugin | 2.0 | 25.3K | 0.0506 | 147 | 0.0015 | 7.3 s | | |
| | Save Money | 2.0 | 27.3K | 0.0547 | 200 | 0.0020 | 8.3 s | -8% | -9% |
| | Save Tokens | 2.0 | 27.5K | 0.0550 | 161 | 0.0016 | 7.8 s | -9% | -9% |
| `git log`, 70 commits | no plugin | 2.0 | 28.6K | 0.0537 | 918 | 0.0092 | 7.5 s | | |
| | Save Money | 3.0 | 40.4K | 0.0586 | 440 | 0.0044 | 8.5 s | -38% | 0% |
| | Save Tokens | 2.3 | 30.2K | 0.0530 | 619 | 0.0062 | 7.9 s | -4% | 6% |
| `node build.mjs`, 260 lines | no plugin | 2.0 | 26.6K | 0.0532 | 191 | 0.0019 | 5.3 s | | |
| | Save Money | 2.0 | 25.6K | 0.0511 | 225 | 0.0023 | 5.7 s | 4% | 3% |
| | Save Tokens | 2.0 | 25.7K | 0.0513 | 149 | 0.0015 | 4.7 s | 4% | 4% |
| `find assets -type f`, 240 files | no plugin | 2.0 | 25.1K | 0.0502 | 1.8K | 0.0179 | 10.1 s | | |
| | Save Money | 2.0 | 25.3K | 0.0506 | 192 | 0.0019 | 4.9 s | 5% | 23% |
| | Save Tokens | 2.0 | 25.4K | 0.0508 | 269 | 0.0027 | 5.3 s | 4% | 21% |
| six big commands in one chat | no plugin | 7.0 | 182.6K | 0.1304 | 355 | 0.0035 | 28.0 s | | |
| | Save Money | 7.0 | 117.2K | 0.0910 | 373 | 0.0037 | 29.8 s | 36% | 29% |
| | Save Tokens | 7.0 | 117.5K | 0.0912 | 357 | 0.0036 | 32.1 s | 36% | 29% |
| ten 37 KB files read one by one | no plugin | 11.0 | 1.94M | 0.8635 | 807 | 0.0081 | 51.0 s | | |
| | Save Money | 11.0 | 1.13M | 0.8984 | 868 | 0.0087 | 75.1 s | 42% | -4% |
| | Save Tokens | 11.0 | 769.4K | 0.9986 | 918 | 0.0092 | 102.6 s | 60% | -16% |
| **all of the above in sequence** | no plugin | 28.0 | 2.25M | 1.2510 | 4.3K | 0.0432 | 116.0 s | | |
| | Save Money | 29.0 | 1.39M | 1.2523 | 2.4K | 0.0243 | 140.4 s | 38% | 1% |
| | Save Tokens | 28.3 | 1.02M | 1.3479 | 2.6K | 0.0256 | 167.7 s | 55% | -6% |

Read it as follows:

- **Only the six-command chat is a clear result:** -36% tokens and -29% money with the same answer and about the same
  time. It is the only task where the output of several commands piles up in the context and is re-read on every step.
- **A two-step chat does not move.** Claude Code's own ~12,000-token prompt dominates every turn, so differences of a
  few percent either way (and the -8% / -9% of the failing test run, which Claude Code does not let hooks shorten) are
  noise at three runs per cell.
- **Two rows are luck, not the pack.** In the `find` row the money saving (21-23%) is one no-plugin run that wrote a
  2,000-token reply, not a difference in what was read. In the `git log` row the Save Money runs happened to pick
  other `git log --format=...` commands, and each extra command costs a whole extra turn.
- **The compaction cap saves tokens and can lose money.** The ten-file chat compacted once under Save Money and
  three times under Save Tokens. Input tokens fell by 42% and 60%, but the bill rose 4% and 16% and replies took 1.5
  and 2 times as long: a compaction is itself a model call, and it rewrites the prompt cache, so what follows is
  read at the full price again. Tokens and money disagree here, and the money figure is the one that matches an API
  bill. A subscription's limit may weigh cached reads differently; that is not public. Here compaction fired at about
  63,000 tokens of context per call, earlier than the 200K / 150K caps suggest. I did not find out why (the proxy
  model is unknown to Claude Code, which may assume its own window).
- **Short of a long chat the Save Money / Save Tokens presets differ little in Claude Code**, because hooks cannot
  rewrite earlier messages: what differs is the compaction cap and how terse the rules are. The sliding pruning that
  separates them in OpenCode has nothing to act on here.

How it was run: model `gemini-4-hydrogen` through an Anthropic-compatible proxy. That proxy reports cached input, so
the table prices it, but it is not Anthropic's own cache, and an unknown model name is priced as Sonnet 5.5. A few
runs on one model are not a benchmark of the pack in general. Nothing here confirms claims like "-50%" or "-76%"; the
simulation in `tests/test_yabtsp.mjs` that prints such numbers uses invented turns and prices. Re-run
`tools/savings-bench.mjs` on your own model and tasks before relying on a number. Inside CloudCLI/YABCCF the same
table is kept live for your own chats (*Agent plugins*, *Spent per mode*, with the preset **Off** as the baseline).

## Claude Code: compact earlier (fewer tokens; money depends on chat length)

In a long Claude Code chat, most of the usage is not what you type or what a command prints: it is Claude re-reading
the entire chat on every step. In one author's real logs (959 main-thread calls) the median chat was 458,000 tokens
long at the moment of a call, and about 77% of the usage, priced with the API's relative rates (a cached read costs
0.1 of a fresh token), was that re-reading. A shorter chat makes every later step cheaper. That is an estimate from
one person's logs; the measurements below are narrower, and on money they do not all point the same way.

Claude Code compacts the chat when it nears its window. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` tells it to treat the window
as smaller; it compacts roughly 35,000 tokens before that size (on a 1M window the same logs peaked at 965,000).

- **Through CloudCLI/YABCCF** it is on by default at 200,000 and the *Compact long chats at* switch in the plugin
  dialog changes it (150K, 200K, 300K or off). The `save-money` preset uses 200K, `save-tokens` 150K. It applies to
  new chats. An environment variable set on the server wins over the setting.
- **In plain Claude Code** put it in `~/.claude/settings.json` yourself:
  `{ "env": { "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "200000" } }`. The installer does not edit that file.

What was measured: a chat that reads ten large files one by one used 2,313,125 input tokens without the setting and
535,191 with a 100,000 window (four compactions, same right answer), but took 148 s instead of 76 s because each
compaction is itself a model call. The by-preset run above (ten 37 KB files, 11 steps, the 200K and 150K caps) cut
input tokens by 42% and 60% but **cost 4% and 16% more money**, because a compaction rewrites the prompt cache; the
cap did not pay off in a chat that short. What was estimated, not measured: replaying the author's real logs with a 200,000
cap gave about 36% of the original weighted usage (about 2.8 times more work for the same limit). That uses API prices;
how a subscription weighs cached reads is not public, so treat it as an upper bound, and the run above is a reason
to doubt it for short chats like that one. The price is that a summary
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
| `command-filters` | command-aware shortening of shell output: `git log`, `git diff`, listings, test runs, build and install logs, big JSON, repeated lines, `ping` of several hosts (one line: `ping: 1.1.1.1 ok 12ms \| ya.ru 3/4 30ms \| 10.10.10.10 FAIL 0/4 timeout \| vk.ru no DNS`; Linux, macOS, Windows English and Russian) |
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
