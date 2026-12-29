#Requires -Version 5.1
<#
.SYNOPSIS
    Restart the DSH interactive web worker by restarting its Windows scheduled task.

.DESCRIPTION
    T8.1 dev workflow helper. Restarts the scheduled task that supervises the DSH
    web worker (default: "DeepSeek Harness Web Interactive") WITHOUT hard-coded
    process ids:

      1. Stop-ScheduledTask stops the supervisor.
      2. Worker processes are found dynamically by command line
         (DeepSeek Harness.exe with "dsh-desktop-host" and "--profile <Profile>");
         if any survive the stop timeout they are force-stopped by their
         discovered ids.
      3. Start-ScheduledTask starts the supervisor again.
      4. The script waits for a fresh worker process and for the task to report
         Running, then logs the dynamic pid and start time.

    Use it from a separate PowerShell when the change did not hot-reload:
        edit code -> plugin_manager set_plugin (include:presentation-studio, enabled:true)
        -> still old behaviour? -> scripts/restart-dsh-worker.ps1

    The DSH profile, decks, history and build/pack are not touched. The login
    URL/token in %USERPROFILE%\.dsh\remote\interactive\login-url.txt changes on
    restart; old tabs with the previous token are no longer valid.

    -WhatIf prints the planned actions (task state and dynamically discovered
    worker pids) and performs nothing: no task stop/start, no process stop, no
    log file write.

.PARAMETER TaskName
    Scheduled task name. Default: "DeepSeek Harness Web Interactive".

.PARAMETER Profile
    DSH profile the worker must run (matched in the worker command line).
    Default: "web".

.PARAMETER LogPath
    Append-only log file for real runs. Default:
    %USERPROFILE%\.dsh\remote\restart-dsh-worker.log.

.PARAMETER StopTimeoutSec
    Seconds to wait for the worker process to exit after Stop-ScheduledTask
    before the discovered leftover processes are force-stopped. Default: 25.

.PARAMETER StartTimeoutSec
    Seconds to wait for a new worker process after Start-ScheduledTask.
    Default: 60.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-dsh-worker.ps1 -WhatIf

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-dsh-worker.ps1

.EXAMPLE
    # Dry run with the default task and a custom timeout:
    .\scripts\restart-dsh-worker.ps1 -WhatIf -StopTimeoutSec 10
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [string]$TaskName = 'DeepSeek Harness Web Interactive',
    [string]$Profile = 'web',
    [string]$LogPath = (Join-Path $env:USERPROFILE '.dsh\remote\restart-dsh-worker.log'),
    [ValidateRange(1, 600)][int]$StopTimeoutSec = 25,
    [ValidateRange(1, 600)][int]$StartTimeoutSec = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Log {
    param([string]$Message, [string]$Level = 'INFO')
    $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    Write-Host $line
    if (-not $WhatIfPreference -and $LogPath) {
        try {
            $dir = Split-Path -Parent $LogPath
            if ($dir -and -not (Test-Path -LiteralPath $dir)) {
                New-Item -ItemType Directory -Path $dir -Force | Out-Null
            }
            Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
        } catch {
            Write-Warning ("cannot write log '{0}': {1}" -f $LogPath, $_.Exception.Message)
        }
    }
}

# Dynamic worker discovery: no pid constants anywhere. The worker is the
# DeepSeek Harness.exe process that runs the DSH desktop host CLI with our
# profile; runners for subprocess tools and the GUI process do not match both.
function Get-WorkerProcesses {
    $profilePattern = '--profile\s+' + [regex]::Escape($Profile) + '(\s|$)'
    # Get-CimInstance is read-only, but loading the CimCmdlets module prints
    # "What if: Performing the operation Set Alias" lines under -WhatIf; mute
    # WhatIfPreference only for this read so the dry-run plan stays readable.
    $savedWhatIf = $WhatIfPreference
    $WhatIfPreference = $false
    try {
        @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction SilentlyContinue |
            Where-Object {
                $_.CommandLine -and
                $_.CommandLine -match 'dsh-desktop-host' -and
                $_.CommandLine -match $profilePattern
            } | Sort-Object ProcessId)
    } finally {
        $WhatIfPreference = $savedWhatIf
    }
}

function Format-Workers {
    param($Workers)
    if (-not $Workers -or $Workers.Count -eq 0) { return '(none)' }
    return (($Workers | ForEach-Object {
        $started = if ($_.CreationDate) { ([datetime]$_.CreationDate).ToString('yyyy-MM-dd HH:mm:ss') } else { '?' }
        'pid {0}, started {1}' -f $_.ProcessId, $started
    }) -join '; ')
}

function Get-TaskState {
    try {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        return [string]$task.State
    } catch {
        return 'NotFound'
    }
}

function Wait-WorkersGone {
    param([int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        $workers = @(Get-WorkerProcesses)
        if ($workers.Count -eq 0) { return @() }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    return @(Get-WorkerProcesses)
}

function Wait-NewWorker {
    param([datetime]$NotBefore, [int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        $workers = @(Get-WorkerProcesses)
        $fresh = @($workers | Where-Object { $_.CreationDate -and ([datetime]$_.CreationDate) -ge $NotBefore.AddSeconds(-2) })
        if ($fresh.Count -gt 0) { return $fresh }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    return @()
}

Write-Log ("restart requested: task='{0}' profile='{1}' whatIf={2}" -f $TaskName, $Profile, [bool]$WhatIfPreference)

# Preconditions (read-only, also in -WhatIf).
$task = $null
try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
} catch {
    Write-Log ("scheduled task '{0}' was not found; nothing to restart" -f $TaskName) 'ERROR'
    exit 1
}
$before = @(Get-WorkerProcesses)
Write-Log ("task '{0}': state={1}; worker before: {2}" -f $TaskName, [string]$task.State, (Format-Workers $before))

if ($WhatIfPreference) {
    Write-Log ("WhatIf plan for task '{0}':" -f $TaskName)
    Write-Log ("  1. Stop-ScheduledTask -TaskName '{0}'  (stops the supervisor)" -f $TaskName)
    Write-Log ("  2. wait up to {0}s for worker process(es) to exit: {1}; force-stop only dynamically discovered leftovers" -f $StopTimeoutSec, (Format-Workers $before))
    Write-Log ("  3. Start-ScheduledTask -TaskName '{0}'" -f $TaskName)
    Write-Log ("  4. wait up to {0}s for a fresh 'DeepSeek Harness.exe' worker with 'dsh-desktop-host' and '--profile {1}', require State=Running, log its dynamic pid and start time" -f $StartTimeoutSec, $Profile)
    Write-Log ("  5. append log lines to '{0}' (not written in -WhatIf)" -f $LogPath)
    Write-Log 'WhatIf: no task, process, or file was changed.'
    exit 0
}

# 1. Stop the supervisor task.
if (-not $PSCmdlet.ShouldProcess("scheduled task '$TaskName'", 'Stop-ScheduledTask (stops the DSH web supervisor)')) {
    Write-Log 'WhatIf: stop skipped' 'WARN'
    exit 0
}
try {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    Write-Log ("Stop-ScheduledTask '{0}' completed" -f $TaskName)
} catch {
    Write-Log ("Stop-ScheduledTask '{0}' failed: {1}" -f $TaskName, $_.Exception.Message) 'ERROR'
    exit 1
}

# 2. Wait for the worker to exit; force-stop dynamically discovered leftovers.
$leftover = @(Wait-WorkersGone -TimeoutSec $StopTimeoutSec)
if ($leftover.Count -gt 0) {
    Write-Log ("worker still alive after {0}s: {1}; force-stopping discovered pids" -f $StopTimeoutSec, (Format-Workers $leftover)) 'WARN'
    foreach ($worker in $leftover) {
        $pidText = [string]$worker.ProcessId
        if ($PSCmdlet.ShouldProcess("worker process pid $pidText", 'Stop-Process -Force')) {
            try {
                Stop-Process -Id $worker.ProcessId -Force -ErrorAction Stop
                Write-Log ("force-stopped worker pid {0}" -f $pidText)
            } catch {
                Write-Log ("could not force-stop worker pid {0}: {1}" -f $pidText, $_.Exception.Message) 'WARN'
            }
        }
    }
    Start-Sleep -Seconds 3
    $stillAlive = @(Get-WorkerProcesses)
    if ($stillAlive.Count -gt 0) {
        Write-Log ("worker process(es) still alive after force-stop: {0}" -f (Format-Workers $stillAlive)) 'ERROR'
        exit 1
    }
} else {
    Write-Log 'worker process(es) exited after Stop-ScheduledTask'
}

# 3. Start the supervisor again.
$startedAt = Get-Date
if (-not $PSCmdlet.ShouldProcess("scheduled task '$TaskName'", 'Start-ScheduledTask (starts the DSH web supervisor)')) {
    Write-Log 'WhatIf: start skipped' 'WARN'
    exit 0
}
try {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    Write-Log ("Start-ScheduledTask '{0}' requested" -f $TaskName)
} catch {
    Write-Log ("Start-ScheduledTask '{0}' failed: {1}" -f $TaskName, $_.Exception.Message) 'ERROR'
    exit 1
}

# 4. Wait for a fresh worker and State=Running.
$fresh = @(Wait-NewWorker -NotBefore $startedAt -TimeoutSec $StartTimeoutSec)
if ($fresh.Count -eq 0) {
    Write-Log ("no fresh worker appeared within {0}s (task state: {1})" -f $StartTimeoutSec, (Get-TaskState)) 'ERROR'
    exit 1
}
$state = 'Unknown'
$deadline = (Get-Date).AddSeconds([Math]::Min(30, $StartTimeoutSec))
do {
    $state = Get-TaskState
    if ($state -eq 'Running') { break }
    Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)
Write-Log ("task '{0}': state={1}; worker after: {2}" -f $TaskName, $state, (Format-Workers $fresh))
if ($state -ne 'Running') {
    Write-Log ("task '{0}' did not reach Running (state={1})" -f $TaskName, $state) 'ERROR'
    exit 1
}

# 5. Extra context: login URL file is rewritten by the worker on start; never print the token itself.
$loginUrlFile = Join-Path $env:USERPROFILE '.dsh\remote\interactive\login-url.txt'
if (Test-Path -LiteralPath $loginUrlFile) {
    $stamp = (Get-Item -LiteralPath $loginUrlFile).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
    Write-Log ("login-url.txt last written: {0} (new token; old tabs are invalid)" -f $stamp)
}
Write-Log 'restart done'
exit 0
