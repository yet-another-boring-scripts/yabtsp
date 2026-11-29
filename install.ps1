<#
.SYNOPSIS
  Installs yabtsp (Yet Another Boring Token Shortening Plugin) and its skills into your coding agents.

.DESCRIPTION
  OpenCode gets the whole pack: plugins, skills and state seeds.
  Claude Code, Codex and Cursor get the two skills (ponytail, unslop) in their user-level skills folder.
  CloudCLI (the YABCCF fork) gets the plugins in ~\.cloudcli\agent-plugins, where it runs them inside Claude Code chats.
  An agent counts as "found" when its config folder exists (~\.config\opencode, ~\.claude, ~\.codex, ~\.cursor, ~\.cloudcli).

  Nothing outside your user profile is touched and no admin rights are needed. Every file is downloaded and checked
  against manifest.json (SHA-256) before anything is written. A file you edited that would be replaced is copied to
  ~\.yabtsp\backup first. State seeds (pitfalls, ponytail level) are only created when missing.

.PARAMETER Agent
  opencode, claude, codex, cursor, cloudcli or all (comma separated). Default: every agent found on this machine.

.PARAMETER Source
  Where manifest.json and the files come from: an https URL, an http URL on this machine, or a local folder.

.PARAMETER DryRun
  Show what would change and change nothing.

.PARAMETER Uninstall
  Remove the files this installer wrote. Files you edited are kept.

.EXAMPLE
  irm https://raw.githubusercontent.com/yet-another-boring-scripts/yabtsp/main/install.ps1 | iex

.EXAMPLE
  # Through "irm | iex" options are passed as environment variables:
  $env:YABTSP_AGENT = 'claude,codex'; $env:YABTSP_DRYRUN = '1'
  irm https://raw.githubusercontent.com/yet-another-boring-scripts/yabtsp/main/install.ps1 | iex
#>
[CmdletBinding()]
param(
    [string[]]$Agent,
    [string]$Source,
    [switch]$DryRun,
    [switch]$Uninstall
)

# Everything runs in a child scope so "irm | iex" leaves no variables, functions or preferences in your session.
& {
    param($AgentArg, $SourceArg, [bool]$DryRunArg, [bool]$UninstallArg)

    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest very slow in Windows PowerShell 5.1
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

    $DefaultSource = 'https://raw.githubusercontent.com/yet-another-boring-scripts/yabtsp/main'
    $sep = [IO.Path]::DirectorySeparatorChar
    $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
    $stateDir = Join-Path $userHome '.yabtsp'
    # The state folder was called .yaoofp before the rename: move it once so uninstall still finds what was installed.
    $oldStateDir = Join-Path $userHome '.yaoofp'
    if ((Test-Path -LiteralPath $oldStateDir) -and -not (Test-Path -LiteralPath $stateDir)) { Move-Item -LiteralPath $oldStateDir -Destination $stateDir }
    $stateFile = Join-Path $stateDir 'installed.json'

    $agents = [ordered]@{
        opencode = Join-Path (Join-Path $userHome '.config') 'opencode'
        claude   = Join-Path $userHome '.claude'
        codex    = Join-Path $userHome '.codex'
        cursor   = Join-Path $userHome '.cursor'
        cloudcli = Join-Path $userHome '.cloudcli'
    }

    # Options from the environment: YABTSP_<NAME>, or the pre-rename YAOOFP_<NAME>.
    function Get-Opt([string]$name) {
        $v = [Environment]::GetEnvironmentVariable("YABTSP_$name")
        if (-not $v) { $v = [Environment]::GetEnvironmentVariable("YAOOFP_$name") }
        $v
    }
    function Say([string]$text, [string]$color = 'Gray') { Write-Host $text -ForegroundColor $color }
    function Get-Sha([string]$path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
    function Test-Rel([string]$p) { ($p -match '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$') -and ($p -notmatch '(^|/)\.\.?(/|$)') }
    function ConvertTo-LocalPath([string]$rel) { $rel -replace '/', $sep }

    # Options: parameters win, then environment variables (the only way to pass options through "irm | iex").
    $dry = $DryRunArg -or ((Get-Opt 'DRYRUN') -in @('1', 'true'))
    $uninstall = $UninstallArg -or ((Get-Opt 'UNINSTALL') -in @('1', 'true'))

    # ---------- uninstall ----------
    if ($uninstall) {
        if (-not (Test-Path -LiteralPath $stateFile)) { Say 'Nothing recorded as installed.'; return }
        $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $left = @()
        foreach ($e in @($state.files)) {
            if (-not (Test-Path -LiteralPath $e.path)) { continue }
            if ((Get-Sha $e.path) -ne $e.sha256) { Say "  ! kept     $($e.agent)  $($e.path)  (you edited it)" Yellow; $left += $e; continue }
            Say "  - remove   $($e.agent)  $($e.path)"
            if (-not $dry) {
                Remove-Item -LiteralPath $e.path -Force
                $dir = Split-Path -Parent $e.path
                if ((Split-Path -Leaf (Split-Path -Parent $dir)) -eq 'skills' -and -not (Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir -Force }
            }
        }
        if (-not $dry) {
            if ($left.Count) { Set-Content -LiteralPath $stateFile -Value (ConvertTo-Json -InputObject @{ version = $state.version; files = $left } -Depth 4) -Encoding UTF8 }
            else { Remove-Item -LiteralPath $stateFile -Force }
        }
        Say $(if ($dry) { 'Dry run: nothing was removed.' } else { 'Uninstalled. State seeds (pitfalls, ponytail level) were left in place.' }) Green
        return
    }

    # ---------- pick agents ----------
    $names = @($agents.Keys)
    if (-not $AgentArg -and (Get-Opt 'AGENT')) { $AgentArg = @((Get-Opt 'AGENT') -split '[,;\s]+' | Where-Object { $_ }) }
    if ($AgentArg) {
        $want = @($AgentArg | ForEach-Object { "$_".ToLowerInvariant() })
        foreach ($a in $want) { if ($a -ne 'all' -and $a -notin $names) { throw "Unknown agent '$a'. Use: $($names -join ', '), all." } }
        $selected = if ($want -contains 'all') { $names } else { @($names | Where-Object { $_ -in $want }) }
    } else {
        $selected = @($names | Where-Object { Test-Path -LiteralPath $agents[$_] })
        if (-not $selected) { throw "No supported agent found (looked for: $(($names | ForEach-Object { $agents[$_] }) -join ', ')). Name one explicitly, e.g. `$env:YABTSP_AGENT='claude'." }
    }

    # ---------- source ----------
    $src = if ($SourceArg) { $SourceArg } elseif (Get-Opt 'SOURCE') { Get-Opt 'SOURCE' } else { $DefaultSource }
    $src = $src.TrimEnd('/', '\')
    $isUrl = $src -match '^https?://'
    if ($isUrl) {
        $uri = [Uri]$src
        if ($uri.Scheme -ne 'https' -and $uri.Host -notin @('127.0.0.1', 'localhost')) { throw "Refusing a non-HTTPS source: $src" }
    } elseif (-not (Test-Path -LiteralPath $src -PathType Container)) { throw "Source folder not found: $src" }

    function Get-Part([string]$rel, [string]$to) {
        for ($try = 1; $try -le 2; $try++) {
            try {
                if ($isUrl) { Invoke-WebRequest -UseBasicParsing -Uri "$src/$rel" -OutFile $to -TimeoutSec 60 | Out-Null }
                else { Copy-Item -LiteralPath (Join-Path $src (ConvertTo-LocalPath $rel)) -Destination $to -Force }
                return
            } catch { if ($try -eq 2) { throw "Could not get $rel from ${src}: $($_.Exception.Message)" } Start-Sleep -Seconds 2 }
        }
    }

    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    $tmp = Join-Path $stateDir ('tmp-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        # ---------- manifest (data from the network: every path is validated) ----------
        Get-Part 'manifest.json' (Join-Path $tmp 'manifest.json')
        $m = Get-Content -LiteralPath (Join-Path $tmp 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($m.name -ne 'yabtsp' -or -not $m.files) { throw 'manifest.json is not a yabtsp manifest.' }
        foreach ($f in @($m.files)) {
            if (-not (Test-Rel $f.src)) { throw "Unsafe path in manifest: $($f.src)" }
            if ($f.sha256 -notmatch '^[0-9a-f]{64}$') { throw "Bad checksum for $($f.src) in manifest." }
            foreach ($t in $f.targets.PSObject.Properties) {
                if ($t.Name -notin $names) { throw "Unknown agent '$($t.Name)' in manifest." }
                if (-not (Test-Rel $t.Value)) { throw "Unsafe target path in manifest: $($t.Value)" }
            }
        }

        # ---------- plan ----------
        $plan = @()
        foreach ($a in $selected) {
            foreach ($f in @($m.files)) {
                $t = $f.targets.PSObject.Properties[$a]
                if (-not $t) { continue }
                $dest = Join-Path $agents[$a] (ConvertTo-LocalPath $t.Value)
                if (-not [IO.Path]::GetFullPath($dest).StartsWith([IO.Path]::GetFullPath($agents[$a]) + $sep)) { throw "Target escapes the agent folder: $dest" }
                $plan += [pscustomobject]@{ Agent = $a; File = $f; Rel = $t.Value; Dest = $dest; Seed = [bool]($f.PSObject.Properties['seed'] -and $f.seed) }
            }
        }

        # ---------- download and verify everything before writing anything ----------
        $store = @{}
        foreach ($f in @($m.files | Where-Object { $_.src -in @($plan | ForEach-Object { $_.File.src }) })) {
            $to = Join-Path $tmp ($store.Count.ToString() + '.part')
            Get-Part $f.src $to
            if ((Get-Sha $to) -ne $f.sha256) { throw "Checksum mismatch for $($f.src): the download does not match manifest.json. Nothing was installed." }
            $store[$f.src] = $to
        }

        # ---------- apply ----------
        $recorded = @{}
        if (Test-Path -LiteralPath $stateFile) { foreach ($e in @((Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json).files)) { $recorded[$e.path] = $e } }
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $counts = @{ install = 0; update = 0; unchanged = 0; kept = 0 }
        $backedUp = $false
        foreach ($p in $plan) {
            $new = $p.File.sha256
            $exists = Test-Path -LiteralPath $p.Dest
            $action = 'install'
            if ($exists) {
                if ($p.Seed) { $action = 'kept' }
                elseif ((Get-Sha $p.Dest) -eq $new) { $action = 'unchanged' }
                else { $action = 'update' }
            }
            $label = @{ install = '+ install  '; update = '~ update   '; unchanged = '= unchanged'; kept = '. kept     ' }[$action]
            $note = if ($action -eq 'kept') { '  (already exists, left as is)' } else { '' }
            Say "  $label $($p.Agent)  $($p.Rel)$note"
            $counts[$action]++
            if ($dry) { continue }
            if ($action -in @('install', 'update')) {
                if ($action -eq 'update') {
                    $ours = $recorded.ContainsKey($p.Dest) -and ($recorded[$p.Dest].sha256 -eq (Get-Sha $p.Dest))
                    if (-not $ours) {   # a file we did not write or one you edited: keep a copy
                        $bk = Join-Path (Join-Path (Join-Path (Join-Path $stateDir 'backup') $stamp) $p.Agent) (ConvertTo-LocalPath $p.Rel)
                        New-Item -ItemType Directory -Path (Split-Path -Parent $bk) -Force | Out-Null
                        Copy-Item -LiteralPath $p.Dest -Destination $bk -Force
                        $backedUp = $true
                    }
                }
                New-Item -ItemType Directory -Path (Split-Path -Parent $p.Dest) -Force | Out-Null
                Copy-Item -LiteralPath $store[$p.File.src] -Destination $p.Dest -Force
            }
            if (-not $p.Seed -and $action -ne 'kept') { $recorded[$p.Dest] = [pscustomobject]@{ agent = $p.Agent; path = $p.Dest; sha256 = $new } }
        }

        if (-not $dry) {
            Set-Content -LiteralPath $stateFile -Value (ConvertTo-Json -InputObject @{ version = $m.version; files = @($recorded.Values) } -Depth 4) -Encoding UTF8
        }
        Say ''
        Say "yabtsp v$($m.version): $($counts.install) installed, $($counts.update) updated, $($counts.unchanged) unchanged, $($counts.kept) kept - agents: $($selected -join ', ')" Green
        if ($dry) { Say 'Dry run: nothing was written.' Yellow; return }
        if ($backedUp) { Say "Files you had changed were saved in $(Join-Path (Join-Path $stateDir 'backup') $stamp)" Yellow }
        Say 'Restart the agent(s) to load it.'
        if ('opencode' -in $selected) { Say 'OpenCode dashboard: http://127.0.0.1:1487' }
        Say 'Remove it again with: $env:YABTSP_UNINSTALL = ''1''; irm <this script> | iex'
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
} $Agent $Source $DryRun.IsPresent $Uninstall.IsPresent
