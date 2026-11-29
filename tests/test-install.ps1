# End-to-end checks for install.ps1 on Windows PowerShell 5.1.
# Serves this repo over local HTTP and runs the real `irm | iex` path inside throwaway user profiles (USERPROFILE is
# pointed at them, so your own agent folders are never touched). Needs python on PATH for the tiny file server.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-install.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$work = Join-Path (Join-Path $env:LOCALAPPDATA 'Temp') ('yabtsp-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$script:failures = 0
$servers = @()

function Check([bool]$ok, [string]$what) {
    if ($ok) { Write-Host "  ok   $what" } else { Write-Host "  FAIL $what" -ForegroundColor Red; $script:failures++ }
}
function Sha([string]$p) { (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function New-Profile([string]$name, [string[]]$dirs) {
    $p = Join-Path $work $name
    foreach ($d in $dirs) { New-Item -ItemType Directory -Path (Join-Path $p $d) -Force | Out-Null }
    New-Item -ItemType Directory -Path $p -Force | Out-Null
    $p
}
function Start-Server([string]$dir, [int]$port) {
    $py = (Get-Command python).Source
    $proc = Start-Process -FilePath $py -ArgumentList @('-m', 'http.server', "$port", '--bind', '127.0.0.1', '--directory', "`"$dir`"") -WindowStyle Hidden -PassThru
    $script:servers += $proc
    for ($i = 0; $i -lt 30; $i++) {
        try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/install.ps1" -TimeoutSec 2 | Out-Null; return "http://127.0.0.1:$port" } catch { Start-Sleep -Milliseconds 300 }
    }
    throw "file server on port $port did not start"
}
# Runs `irm <url>/install.ps1 | iex` in a fresh powershell.exe with the given environment variables.
function Invoke-Install([string]$url, [string]$profileDir, [hashtable]$vars = @{}) {
    $set = @{ USERPROFILE = $profileDir; YABTSP_SOURCE = $url }
    foreach ($k in $vars.Keys) { $set[$k] = $vars[$k] }
    $old = @{}
    foreach ($k in $set.Keys) { $old[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $set[$k]) }
    $keep = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm '$url/install.ps1' | iex" 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    } finally {
        $ErrorActionPreference = $keep
        foreach ($k in $old.Keys) { [Environment]::SetEnvironmentVariable($k, $old[$k]) }
    }
}
function Copy-Repo([string]$to) {
    New-Item -ItemType Directory -Path $to | Out-Null
    foreach ($n in 'install.ps1', 'manifest.json') { Copy-Item -LiteralPath (Join-Path $repo $n) -Destination $to }
    foreach ($d in 'plugins', 'skills', 'seeds') { Copy-Item -LiteralPath (Join-Path $repo $d) -Destination $to -Recurse }
}

try {
    $url = Start-Server $repo 18731
    $plugins = @(Get-ChildItem (Join-Path $repo 'plugins') -Filter *.ts)

    Write-Host '1. auto-detect: OpenCode + Claude Code found, Codex and Cursor absent'
    $p1 = New-Profile 'p1' @('.config\opencode', '.claude')
    $r = Invoke-Install $url $p1
    Check ($r.Code -eq 0) "exit code 0 (got $($r.Code))"
    $oc = Join-Path $p1 '.config\opencode'
    Check ((@(Get-ChildItem (Join-Path $oc 'plugins') -Filter *.ts)).Count -eq $plugins.Count) "all $($plugins.Count) plugins installed for OpenCode"
    Check ((Sha (Join-Path $oc 'plugins\ponytail.ts')) -eq (Sha (Join-Path $repo 'plugins\ponytail.ts'))) 'plugin is byte-identical to the repo copy'
    Check ((Test-Path (Join-Path $oc 'skills\ponytail\SKILL.md')) -and (Test-Path (Join-Path $oc 'skills\unslop\SKILL.md'))) 'OpenCode got both skills'
    Check ((Test-Path (Join-Path $oc 'pitfalls.json')) -and (Test-Path (Join-Path $oc '.ponytail-active'))) 'state seeds created'
    Check ((Test-Path (Join-Path $p1 '.claude\skills\ponytail\SKILL.md')) -and (Test-Path (Join-Path $p1 '.claude\skills\unslop\SKILL.md'))) 'Claude Code got both skills'
    Check (-not (Test-Path (Join-Path $p1 '.claude\plugins'))) 'Claude Code got no plugins'
    Check (-not (Test-Path (Join-Path $p1 '.codex')) -and -not (Test-Path (Join-Path $p1 '.cursor'))) 'absent agents were not created'
    Check (-not (@(Get-ChildItem (Join-Path $p1 '.yabtsp') -Directory -Filter 'tmp-*' -ErrorAction SilentlyContinue)).Count) 'temp download folder cleaned up'

    Write-Host '2. rerun keeps your state and changes nothing'
    Set-Content -LiteralPath (Join-Path $oc '.ponytail-active') -Value 'lite' -NoNewline
    $r = Invoke-Install $url $p1
    Check ($r.Code -eq 0 -and $r.Out -match '0 installed, 0 updated') 'nothing to install or update'
    Check ((Get-Content -LiteralPath (Join-Path $oc '.ponytail-active') -Raw) -eq 'lite') 'ponytail level you set was kept'
    Check (-not (Test-Path (Join-Path $p1 '.yabtsp\backup'))) 'no backup created'

    Write-Host '3. a file you edited is restored and backed up first'
    $edited = Join-Path $oc 'plugins\loop-guard.ts'
    Add-Content -LiteralPath $edited -Value '// my edit'
    $r = Invoke-Install $url $p1
    Check ((Sha $edited) -eq (Sha (Join-Path $repo 'plugins\loop-guard.ts'))) 'file restored to the shipped version'
    $bk = @(Get-ChildItem (Join-Path $p1 '.yabtsp\backup') -Recurse -Filter 'loop-guard.ts' -ErrorAction SilentlyContinue)
    Check ($bk.Count -eq 1 -and (Get-Content -LiteralPath $bk[0].FullName -Raw) -match 'my edit') 'your version was saved under .yabtsp\backup'

    Write-Host '4. a download that does not match the manifest installs nothing'
    $bad = Join-Path $work 'tampered'; Copy-Repo $bad
    Add-Content -LiteralPath (Join-Path $bad 'plugins\loop-guard.ts') -Value '// tampered'
    $badUrl = Start-Server $bad 18732
    $p4 = New-Profile 'p4' @('.config\opencode')
    $r = Invoke-Install $badUrl $p4
    Check ($r.Code -ne 0 -and $r.Out -match 'Checksum mismatch') 'fails with a checksum error'
    Check (-not (Test-Path (Join-Path $p4 '.config\opencode\plugins')) -and -not (Test-Path (Join-Path $p4 '.yabtsp\installed.json'))) 'nothing was written'

    Write-Host '5. a manifest that points outside the agent folder is rejected'
    $evil = Join-Path $work 'evil'; Copy-Repo $evil
    $mf = Join-Path $evil 'manifest.json'
    $text = [IO.File]::ReadAllText($mf)
    [IO.File]::WriteAllText($mf, ($text -replace '"opencode":\s*"plugins/loop-guard\.ts"', '"opencode": "../../evil.txt"'))
    $evilUrl = Start-Server $evil 18733
    $p5 = New-Profile 'p5' @('.config\opencode')
    $r = Invoke-Install $evilUrl $p5
    Check ($r.Code -ne 0 -and $r.Out -match 'Unsafe target path') 'rejected as unsafe'
    Check (-not (Test-Path (Join-Path $p5 '.config\opencode\plugins')) -and -not (Test-Path (Join-Path $p5 '..\evil.txt'))) 'nothing was written'

    Write-Host '6. a plain-HTTP source on another host is refused'
    $p6 = New-Profile 'p6' @('.config\opencode')
    $r = Invoke-Install $url $p6 @{ YABTSP_SOURCE = 'http://example.com/yabtsp' }
    Check ($r.Code -ne 0 -and $r.Out -match 'non-HTTPS') 'refused before any download'

    Write-Host '7. naming an agent installs even when its folder is missing; unknown names fail'
    $p7 = New-Profile 'p7' @()
    $r = Invoke-Install $url $p7 @{ YABTSP_AGENT = 'codex,cursor,cloudcli' }
    Check ($r.Code -eq 0 -and (Test-Path (Join-Path $p7 '.codex\skills\ponytail\SKILL.md')) -and (Test-Path (Join-Path $p7 '.cursor\skills\unslop\SKILL.md'))) 'Codex and Cursor skills created'
    Check ((@(Get-ChildItem (Join-Path $p7 '.cloudcli\agent-plugins') -Filter *.ts -ErrorAction SilentlyContinue)).Count -eq $plugins.Count -and -not (Test-Path (Join-Path $p7 '.cloudcli\skills'))) 'CloudCLI got the plugins in agent-plugins and no skills'
    Check (-not (Test-Path (Join-Path $p7 '.config\opencode'))) 'OpenCode was not touched'
    $r = Invoke-Install $url $p7 @{ YABTSP_AGENT = 'vscode' }
    Check ($r.Code -ne 0 -and $r.Out -match "Unknown agent 'vscode'") 'unknown agent rejected'
    $p7b = New-Profile 'p7b' @()
    $r = Invoke-Install $url $p7b
    Check ($r.Code -ne 0 -and $r.Out -match 'No supported agent found') 'no agent found gives a clear error'

    Write-Host '7b. the pre-rename names still work: YAOOFP_AGENT and the old .yaoofp state folder'
    $p7c = New-Profile 'p7c' @('.yaoofp')
    Set-Content -LiteralPath (Join-Path $p7c '.yaoofp\installed.json') -Value '{"version":"1.0.0","files":[]}'
    $r = Invoke-Install $url $p7c @{ YAOOFP_AGENT = 'codex' }
    Check ($r.Code -eq 0 -and (Test-Path (Join-Path $p7c '.codex\skills\ponytail\SKILL.md'))) 'legacy YAOOFP_AGENT is honoured'
    Check ((Test-Path (Join-Path $p7c '.yabtsp\installed.json')) -and -not (Test-Path (Join-Path $p7c '.yaoofp'))) 'the old state folder was moved to .yabtsp'

    Write-Host '8. dry run writes nothing (parameters + local folder source, run as a script)'
    $p8 = New-Profile 'p8' @('.config\opencode')
    $keep = $env:USERPROFILE; $env:USERPROFILE = $p8
    $ErrorActionPreference = 'Continue'
    $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'install.ps1') -Source $repo -DryRun 2>&1 | Out-String
    $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'; $env:USERPROFILE = $keep
    Check ($code -eq 0 -and $out -match 'Dry run') 'dry run reports and exits cleanly'
    Check (-not (Test-Path (Join-Path $p8 '.config\opencode\plugins')) -and -not (Test-Path (Join-Path $p8 '.yabtsp\installed.json'))) 'nothing was written'

    Write-Host '9. uninstall removes what was installed and keeps edits and state seeds'
    Add-Content -LiteralPath (Join-Path $p1 '.claude\skills\unslop\SKILL.md') -Value 'my note'
    $r = Invoke-Install $url $p1 @{ YABTSP_UNINSTALL = '1' }
    Check ($r.Code -eq 0) 'uninstall exits cleanly'
    Check (-not (Test-Path (Join-Path $oc 'plugins\ponytail.ts')) -and -not (Test-Path (Join-Path $p1 '.claude\skills\ponytail'))) 'installed files and empty skill folders removed'
    Check ((Test-Path (Join-Path $p1 '.claude\skills\unslop\SKILL.md')) -and $r.Out -match 'you edited it') 'a skill you edited was kept'
    Check ((Test-Path (Join-Path $oc 'pitfalls.json')) -and (Test-Path (Join-Path $oc '.ponytail-active'))) 'state seeds left in place'

    Write-Host '10. the shipped plugins pass their own test from an installed copy'
    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) {
        $p10 = New-Profile 'p10' @('.config\opencode')
        $r = Invoke-Install $url $p10
        $keep = $env:USERPROFILE; $env:USERPROFILE = $p10; $ErrorActionPreference = 'Continue'
        Push-Location $p10
        $out = & $node.Source (Join-Path $repo 'tests\test_yabtsp.mjs') 2>&1 | Out-String
        $code = $LASTEXITCODE
        Pop-Location; $ErrorActionPreference = 'Stop'; $env:USERPROFILE = $keep
        Check ($code -eq 0 -and $out -match 'All 10 plugins imported') 'tests\test_yabtsp.mjs passes'
    } else { Write-Host '  skip node is not installed' }
}
finally {
    foreach ($s in $servers) { Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
if ($script:failures) { Write-Host "`n$script:failures check(s) FAILED" -ForegroundColor Red; exit 1 }
Write-Host "`nALL CHECKS PASSED" -ForegroundColor Green
