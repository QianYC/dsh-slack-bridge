# Keeps the dsh-slack-bridge bot running.
# Started at logon by the Windows scheduled task "dsh-slack-bridge".
# - Restarts `slack run` whenever it exits (with back-off when it keeps failing right away).
# - Watchdog: `slack run` stays alive when the bot process (node app.js) exits or crashes,
#   so if app.js has been gone for 30 s the whole `slack run` tree is killed and restarted.
#   app.js exits on purpose after state\restart-request (idle restart to load new code).
# - An app.js this runner did not start (orphaned after its `slack run` died, or left over from a
#   previous runner) is asked to exit while idle via state\restart-request before a fresh start,
#   so there is never a second Socket Mode connection and no in-flight reply is cut off.
# - Each `slack run` writes its own console log, logs\run-<yyyyMMdd-HHmmss>.log (newest 10 kept).
#   A shared log file was inherited and held open by app.js, so after an orphaned app.js every new
#   `slack run` failed on the redirect and the runner restarted it every 12 s for days.
# Logs: logs\run-*.log (CLI + bot console), logs\bot.log (bot events), logs\runner.log (this watchdog).

$ErrorActionPreference = 'Continue'
$proj     = $PSScriptRoot
$slack    = "$env:USERPROFILE\AppData\Local\slack-cli\bin\slack.exe"
$logDir   = Join-Path $proj 'logs'
$stateDir = Join-Path $proj 'state'
New-Item -ItemType Directory -Force $logDir, $stateDir | Out-Null

# Slack app id for `slack run --app`: DSH_BOT_SLACK_APP_ID, else "slackAppId" in bot.config.json.
$appId = $env:DSH_BOT_SLACK_APP_ID
$configFile = Join-Path $proj 'bot.config.json'
if (-not $appId -and (Test-Path $configFile)) { $appId = (Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json).slackAppId }
if (-not $appId) { Write-Host 'Set DSH_BOT_SLACK_APP_ID or "slackAppId" in bot.config.json'; exit 1 }

# Single instance: a second copy exits immediately.
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\dsh-slack-bridge-runner', [ref]$created)
if (-not $created) { Write-Host 'dsh-slack-bridge runner is already active; exiting'; exit 0 }

function Write-RunLog([string]$msg) {
  $runnerLog = Join-Path $logDir 'runner.log'
  if ((Test-Path $runnerLog) -and (Get-Item $runnerLog).Length -gt 1MB) { Move-Item $runnerLog "$runnerLog.old" -Force }
  Add-Content -Path $runnerLog -Value "$(Get-Date -Format o) $msg" -ErrorAction SilentlyContinue
}

function Get-BotProcess {
  # The Slack CLI start hook launches exactly: node <proj>\app.js
  $appJs = [regex]::Escape((Join-Path $proj 'app.js'))
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match "^`"?node(\.exe)?`"?\s+.*$appJs`"?\s*$" }
}

function Get-SlackRunProcess {
  # `slack run` for this app only; the Slack desktop app is also named slack.exe.
  Get-CimInstance Win32_Process -Filter "Name='slack.exe'" |
    Where-Object { $_.ExecutablePath -like '*\slack-cli\bin\slack.exe' -and $_.CommandLine -match "\srun\s.*$([regex]::Escape($appId))" }
}

function Wait-ForeignBot {
  # Called before every start: any app.js alive now was not started by the upcoming `slack run`.
  $bot = @(Get-BotProcess)
  if ($bot.Count -eq 0) { return }
  Write-RunLog "app.js still running without a live slack run of this runner (pid $(($bot | ForEach-Object ProcessId) -join ',')); requesting idle restart"
  New-Item -ItemType File -Force (Join-Path $stateDir 'restart-request') | Out-Null
  $since = Get-Date
  while (Get-BotProcess) {
    Start-Sleep -Seconds 5
    if (((Get-Date) - $since).TotalMinutes -ge 30) {
      # Unfinished messages are kept in state\pending.json and replayed after the restart.
      Write-RunLog 'app.js did not exit within 30 min of the restart request; killing it'
      Get-BotProcess | ForEach-Object { & taskkill.exe /pid $_.ProcessId /T /F | Out-Null }
      Start-Sleep -Seconds 3
      break
    }
  }
  Write-RunLog 'previous app.js has exited'
}

function Stop-StaleSlackRun {
  foreach ($p in @(Get-SlackRunProcess)) {
    Write-RunLog "killing stale slack run (pid $($p.ProcessId))"
    & taskkill.exe /pid $p.ProcessId /T /F | Out-Null
  }
}

function New-RunLogPath {
  # Keep the 9 newest per-run logs; the new one makes 10. A log still held open is skipped.
  Get-ChildItem $logDir -Filter 'run-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 9 |
    Remove-Item -Force -ErrorAction SilentlyContinue
  Join-Path $logDir ('run-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
}

Set-Location $proj
$backoff = 10
while ($true) {
  Wait-ForeignBot
  Stop-StaleSlackRun
  $log = New-RunLogPath
  Write-RunLog "starting slack run (log: $(Split-Path $log -Leaf))"
  $cmdLine = "/d /c `"`"$slack`" run --app $appId --manifest-source local --hide-triggers --no-activity --skip-update --no-color >> `"$log`" 2>&1`""
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdLine -WorkingDirectory $proj -WindowStyle Hidden -PassThru

  $started = Get-Date
  $missingSince = $null
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds 10
    if (((Get-Date) - $started).TotalSeconds -lt 60) { continue }   # startup grace period
    if (Get-BotProcess) { $missingSince = $null; continue }
    if (-not $missingSince) { $missingSince = Get-Date; continue }
    if (((Get-Date) - $missingSince).TotalSeconds -ge 30) {
      Write-RunLog 'bot process (app.js) is gone; killing slack run tree to restart'
      & taskkill.exe /pid $proc.Id /T /F | Out-Null
      break
    }
  }
  $ranFor = ((Get-Date) - $started).TotalSeconds
  # A run that dies within 2 minutes is a failure: back off 10 s -> 20 -> 40 ... up to 5 min.
  if ($ranFor -lt 120) { $wait = $backoff; $backoff = [Math]::Min($backoff * 2, 300) } else { $wait = 10; $backoff = 10 }
  Start-Sleep -Seconds 2
  Write-RunLog ('slack run stopped after {0:N0}s; restarting in {1}s' -f $ranFor, $wait)
  Start-Sleep -Seconds $wait
}
