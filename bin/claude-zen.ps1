# Zen Claude launcher for Windows - the PowerShell counterpart of bin/claude-zen.
# One command: starts zen-proxy if it is not running, maps Claude Code's model
# tiers onto Zen models, and cleans up on exit.
# Arguments are read from $args and never declared as script parameters: with
# [CmdletBinding()] PowerShell parses them itself, and under 7 `-p` (Claude
# Code's print flag) is ambiguous against the new common parameter
# -ProgressAction. Everything after the script path belongs to claude.

$ErrorActionPreference = "Stop"
$ClaudeArgs = @($args)

# The installer copies this next to zen-proxy, so $PSScriptRoot is the real location.
$here = $PSScriptRoot
$root = Split-Path $here -Parent

function Fail([string]$msg) { [Console]::Error.WriteLine($msg); exit 1 }

# ---- 1. Claude Code must be installed --------------------------------------
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Fail @"
zen-claude: Claude Code is not installed.

  Install it, then run zen-claude again:
    npm install -g @anthropic-ai/claude-code
    (or: https://claude.com/claude-code)

  If it is installed but not on your PATH, open a new terminal.
"@
}

# ---- 2. Locate the proxy and its config -----------------------------------
# install.ps1 COPIES this file into ~/.local/bin (unlike install.sh, which
# symlinks and lets the shell launcher resolve the link), so $root above is
# ~/.local there and holds no zen-proxy.mjs. Fall back to the installer's own
# locations: an explicit ZEN_PROXY_DIR, then the default install dir.
$roots = @($root, (Split-Path $root -Parent))
if ($env:ZEN_PROXY_DIR) { $roots += $env:ZEN_PROXY_DIR }
if ($HOME) { $roots += (Join-Path $HOME ".zen-proxy") }
$main = $null
foreach ($r in $roots) {
    $c = Join-Path $r "zen-proxy.mjs"
    if (Test-Path $c) { $main = $c; break }
}
if (-not $main) { Fail "zen-claude: could not find zen-proxy.mjs" }

$config = $env:ZEN_PROXY_CONFIG
if (-not $config) {
    foreach ($r in $roots) {
        $c = Join-Path $r "zen-proxy.json"
        if (Test-Path $c) { $config = $c; break }
    }
}
$port = 8181
if ($config -and (Test-Path $config)) {
    try {
        $parsed = Get-Content $config -Raw | ConvertFrom-Json
        if ($parsed.port) { $port = [int]$parsed.port }
    } catch {}
}

function Test-ZenProxy {
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 -UseBasicParsing
        return $r.StatusCode -eq 200
    } catch { return $false }
}

# ---- 3. Start the proxy if it is not already up ----------------------------
$proc = $null
$log = $null
if (-not (Test-ZenProxy)) {
    [Console]::Error.WriteLine("zen-claude: starting zen-proxy on port $port ...")
    $log = Join-Path $env:TEMP ("zen-proxy." + [guid]::NewGuid().ToString() + ".log")
    $proc = Start-Process -FilePath "node" -ArgumentList $main -PassThru -NoNewWindow `
        -RedirectStandardOutput $log -RedirectStandardError "$log.err"
    $ok = $false
    for ($i = 0; $i -lt 40; $i++) {
        if (Test-ZenProxy) { $ok = $true; break }
        Start-Sleep -Milliseconds 250
        if ($proc.HasExited) { break }
    }
    if (-not $ok) {
        [Console]::Error.WriteLine("zen-claude: zen-proxy failed to start. Log:")
        if (Test-Path $log) { Get-Content $log -Tail 20 | ForEach-Object { [Console]::Error.WriteLine($_) } }
        if ($proc -and -not $proc.HasExited) { $proc.Kill() }
        Fail "zen-claude: zen-proxy did not come up."
    }

    # Watch the proxy for as long as Claude Code runs. A proxy that dies
    # mid-session leaves the agent talking to a closed port, and the only symptom
    # is a connection error with nothing to explain it. $runFlag is how the
    # watcher knows Claude Code is still going.
    $runFlag = Join-Path $env:TEMP ("zen-claude-run." + [guid]::NewGuid().ToString() + ".flag")
    Set-Content -Path $runFlag -Value "1"
    # Start-Job, not Start-ThreadJob: ThreadJob ships with PowerShell 7 only, and
    # Windows PowerShell 5.1 is still what `powershell` resolves to on a stock
    # Windows box. Under 5.1 Start-ThreadJob throws, which with $ErrorActionPreference
    # = "Stop" killed the launcher before Claude Code ever started.
    $watcher = Start-Job -ScriptBlock {
        param($Main, $Port, $Log, $RunFlag)
        $restarts = 0
        while (Test-Path $RunFlag) {
            Start-Sleep -Seconds 2
            if (-not (Test-Path $RunFlag)) { break }
            try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing } catch { $r = $null }
            if ($r) { continue }
            $restarts++
            if ($restarts -gt 10) {
                [Console]::Error.WriteLine("zen-claude: zen-proxy kept dying; giving up on restarts.")
                break
            }
            [Console]::Error.WriteLine("zen-claude: zen-proxy stopped, restarting ($restarts/10)...")
            Start-Process -FilePath "node" -ArgumentList $Main -NoNewWindow `
                -RedirectStandardOutput $Log -RedirectStandardError "$Log.err" | Out-Null
            for ($i = 0; $i -lt 40; $i++) {
                try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing; break } catch { }
                Start-Sleep -Milliseconds 250
            }
        }
    } -ArgumentList $main, $port, $log, $runFlag
}

# ---- 4. Build settings that point at this proxy ---------------------------
$settings = Join-Path $env:TEMP ("zen-claude-settings." + [guid]::NewGuid().ToString() + ".json")
$maker = Join-Path $here "make-settings.mjs"
if (-not (Test-Path $maker)) {
    foreach ($r in $roots) {
        $c = Join-Path $r "bin\make-settings.mjs"
        if (Test-Path $c) { $maker = $c; break }
    }
}

# A first boot creates the config beside zen-proxy.mjs and mints the key into
# it, so look again now: a launcher that found nothing before starting the proxy
# would otherwise hand make-settings an empty path and no credential.
if (-not $config) {
    foreach ($r in $roots) {
        $c = Join-Path $r "zen-proxy.json"
        if (Test-Path $c) { $config = $c; break }
    }
}

try {
    & node $maker $port $settings $config
} catch { }
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $settings)) {
    Remove-Item $settings -ErrorAction SilentlyContinue
    Fail "zen-claude: could not build the settings file (see the message above)."
}

try {
    & claude --settings $settings @ClaudeArgs
} finally {
    if ($runFlag) { Remove-Item $runFlag -ErrorAction SilentlyContinue }
    if ($watcher) {
        # Give the watcher a moment to stop its proxy before we delete its log.
        try { $watcher | Wait-Job -Timeout 4 | Out-Null } catch { }
        Remove-Job $watcher -Force -ErrorAction SilentlyContinue
    }
    Remove-Item $settings -ErrorAction SilentlyContinue
    if ($log) { Remove-Item $log, "$log.err" -ErrorAction SilentlyContinue }
    if ($proc -and -not $proc.HasExited) { $proc.Kill() }
}
exit $LASTEXITCODE