<#
  Obsidian Reminder -> Windows Task Scheduler Bridge : SYNC
  --------------------------------------------------------------
  Called by main.js ONLY when the reminder source actually changed.
  It is a short-lived process: it reconciles the scheduled tasks and exits.
  It never runs in the background and never polls.

  Normal mode reads a small local index (state/index.json) and touches ONLY
  the tasks that actually changed. No enumeration of all scheduled tasks.

  ASCII-ONLY source file on purpose: Windows PowerShell 5.1 reads .ps1 files
  as ANSI unless they carry a UTF-8 BOM. All user text lives in JSON payloads.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Payload,
  [Parameter(Mandatory = $true)][string]$Config,
  [switch]$Full,
  [switch]$RemoveAll
)

$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

function Read-JsonFile([string]$p) {
  $raw = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
  return ($raw | ConvertFrom-Json)
}
function Write-JsonFile([string]$p, $obj) {
  $json = $obj | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::WriteAllText($p, $json, (New-Object System.Text.UTF8Encoding($false)))
}
function Append-SyncLog([string]$msg, [string]$logPath) {
  if ([string]::IsNullOrWhiteSpace($logPath)) { return }
  try {
    $line = '[' + (Get-Date).ToString('s') + '] [ps-sync] ' + ($msg -replace '[\r\n]+', ' | ')
    [System.IO.File]::AppendAllText($logPath, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}
function Get-Sha1([string]$s) {
  $sha   = [System.Security.Cryptography.SHA1]::Create()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($s)
  return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
}
function ConvertTo-Hashtable($obj) {
  $h = @{}
  if ($null -eq $obj) { return $h }
  foreach ($p in $obj.PSObject.Properties) { $h[$p.Name] = $p.Value }
  return $h
}

$errors  = New-Object System.Collections.ArrayList
$created = 0
$updated = 0
$deleted = 0
$kept    = 0

try {
  $cfg     = Read-JsonFile $Config
  $desired = Read-JsonFile $Payload
  $logPath = [string]$cfg.logPath
  $prefix  = [string]$cfg.prefix
  $stateDir = [string]$cfg.stateDir
  $payloadDir = Join-Path $stateDir 'payloads'
  $indexPath  = Join-Path $stateDir 'index.json'
  if (-not (Test-Path $payloadDir)) { New-Item -ItemType Directory -Path $payloadDir -Force | Out-Null }

  # ---- no-window launcher ------------------------------------------------
  # "-WindowStyle Hidden" is applied only AFTER powershell.exe has started,
  # so the Task Scheduler still creates (and briefly flashes) a console
  # window on the desktop. conhost.exe --headless (Windows 10 1809+ / 11)
  # creates a console with NO visible window at all, removing the flash.
  $headlessExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $osBuild = 0
  try { $osBuild = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild } catch { }
  $useHeadless = (Test-Path $headlessExe) -and ($osBuild -ge 17763)
  Append-SyncLog ('launcher=' + $(if ($useHeadless) { 'conhost-headless' } else { 'powershell-hidden' }) + ' build=' + $osBuild) $logPath

  # ---- load local index (taskName -> {id,sig,time}) ----
  $index = @{}
  if (Test-Path $indexPath) {
    try { $index = ConvertTo-Hashtable (Read-JsonFile $indexPath) } catch { $index = @{} }
  }

  # ---- RemoveAll: explicit maintenance command ----
  if ($RemoveAll) {
    $managed = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like ($prefix + '*') })
    foreach ($t in $managed) {
      try {
        Unregister-ScheduledTask -TaskName $t.TaskName -Confirm:$false -ErrorAction Stop
        $deleted++
      } catch { [void]$errors.Add('remove ' + $t.TaskName + ': ' + $_.Exception.Message) }
    }
    Get-ChildItem -Path $payloadDir -Filter '*.json' -File -ErrorAction SilentlyContinue | ForEach-Object {
      Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
    }
    Write-JsonFile $indexPath ([ordered]@{})
    Append-SyncLog ("RemoveAll deleted=" + $deleted) $logPath
    Write-Output ('RESULT ' + ([ordered]@{ created=0; updated=0; deleted=$deleted; kept=0; errors=@($errors.ToArray()) } | ConvertTo-Json -Compress))
    exit 0
  }

  # ---- Full reconcile (manual command): one-time enumeration ----
  if ($Full) {
    $existing = @{}
    Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like ($prefix + '*') } | ForEach-Object {
      $existing[$_.TaskName] = $true
    }
    foreach ($n in $existing.Keys) {
      if (-not $index.ContainsKey($n)) {
        $index[$n] = [ordered]@{ id=''; sig='__ADOPTED__'; time='' }
      }
    }
    foreach ($n in @($index.Keys)) {
      if (-not $existing.ContainsKey($n)) { $index.Remove($n) }
    }
    Append-SyncLog ("Full reconcile: existing managed tasks=" + $existing.Count) $logPath
  }

  $list = @()
  if ($desired.reminders) { $list = @($desired.reminders) }
  $desiredNames = @{}

  # ---- create / update ----
  foreach ($r in $list) {
    $name = [string]$r.taskName
    $desiredNames[$name] = $true

    $sigInput = @(
      [string]$r.time, [string]$r.title, [string]$r.body,
      [string]$r.notificationMode, [string]$r.popupTimeoutSec,
      [string]$r.barkEnabled, [string]$r.barkServer, [string]$r.barkDeviceKey,
      [string]$r.barkGroup, [string]$r.barkBodyExtra, [string]$cfg.aumid, [string]$cfg.appName,
      'launcher-v2-headless'
    ) -join '|'
    $sig = Get-Sha1 $sigInput

    if ($index.ContainsKey($name) -and ([string]$index[$name].sig -eq $sig) -and (-not $Full)) {
      $kept++
      continue
    }

    # Never register a task whose trigger time is already in the past:
    # Task Scheduler would fire it instantly and produce duplicate popups.
    if ([bool]$r.past) {
      $kept++
      continue
    }

    try {
      $payloadFile = Join-Path $payloadDir ($name + '.json')
      $pobj = [ordered]@{
        id                = [string]$r.id
        taskName          = $name
        title             = [string]$r.title
        body              = [string]$r.body
        time              = [string]$r.time
        file              = [string]$r.file
        vault             = [string]$cfg.vaultPath
        notificationMode  = [string]$r.notificationMode
        popupTimeoutSec   = [int]$r.popupTimeoutSec
        aumid             = [string]$cfg.aumid
        appName           = [string]$cfg.appName
        logPath           = $logPath
        bark              = [ordered]@{
                              enabled   = [bool]$r.barkEnabled
                              server    = [string]$r.barkServer
                              deviceKey = [string]$r.barkDeviceKey
                              group     = [string]$r.barkGroup
                            }
        barkBodyExtra     = [bool]$r.barkBodyExtra
      }
      Write-JsonFile $payloadFile $pobj

      $dt  = [datetime]::ParseExact([string]$r.time, 'yyyy-MM-dd HH:mm', [Globalization.CultureInfo]::InvariantCulture)
      $psExe  = [string]$cfg.powershellExe
      $psArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Payload "{1}"' -f ([string]$cfg.notifyScript), $payloadFile
      if ($useHeadless) {
        $act = New-ScheduledTaskAction -Execute $headlessExe -Argument ('--headless "' + $psExe + '" ' + $psArgs)
      } else {
        $act = New-ScheduledTaskAction -Execute $psExe -Argument $psArgs
      }
      $trg = New-ScheduledTaskTrigger -Once -At $dt
      $prn = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited
      $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
      $desc = 'Obsidian Reminder | ' + [string]$r.time + ' | ' + (([string]$r.title) -replace '[\r\n]+', ' ')
      if ($desc.Length -gt 240) { $desc = $desc.Substring(0, 240) }

      Register-ScheduledTask -TaskName $name -Action $act -Trigger $trg -Principal $prn -Settings $set -Description $desc -Force | Out-Null

      if ($index.ContainsKey($name)) { $updated++ } else { $created++ }
      $index[$name] = [ordered]@{ id = [string]$r.id; sig = $sig; time = [string]$r.time }
    } catch {
      [void]$errors.Add('upsert ' + $name + ': ' + $_.Exception.Message)
      Append-SyncLog ('ERROR upsert ' + $name + ': ' + $_.Exception.Message) $logPath
    }
  }

  # ---- delete tasks whose reminder disappeared (completed / edited / muted) ----
  foreach ($n in @($index.Keys)) {
    if ($desiredNames.ContainsKey($n)) { continue }
    try {
      Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction Stop
    } catch {
      # task was already removed externally -> still clean up our bookkeeping
    }
    $pf = Join-Path $payloadDir ($n + '.json')
    if (Test-Path $pf) { Remove-Item $pf -Force -ErrorAction SilentlyContinue }
    $index.Remove($n)
    $deleted++
  }

  $outObj = [ordered]@{}
  foreach ($k in ($index.Keys | Sort-Object)) { $outObj[$k] = $index[$k] }
  Write-JsonFile $indexPath $outObj

  Append-SyncLog ("done created=$created updated=$updated deleted=$deleted kept=$kept desired=" + $list.Count) $logPath
  Write-Output ('RESULT ' + ([ordered]@{ created=$created; updated=$updated; deleted=$deleted; kept=$kept; errors=@($errors.ToArray()) } | ConvertTo-Json -Compress))
  exit 0
}
catch {
  $msg = 'FATAL: ' + $_.Exception.Message
  try { Append-SyncLog $msg ([string]$cfg.logPath) } catch { }
  Write-Output ('RESULT ' + ([ordered]@{ created=0; updated=0; deleted=0; kept=0; errors=@($msg) } | ConvertTo-Json -Compress))
  exit 1
}
