<#
  Obsidian Reminder Bridge : SELF TEST
  --------------------------------------------------------------
  Run from a normal PowerShell window (no admin needed):

    powershell -ExecutionPolicy Bypass -File .\self-test.ps1
    powershell -ExecutionPolicy Bypass -File .\self-test.ps1 -ShowTest
    powershell -ExecutionPolicy Bypass -File .\self-test.ps1 -BarkTest

  -ShowTest additionally fires ONE real Windows notification so you can
  confirm the whole Toast path visually.
  -BarkTest sends ONE real Bark push to the phone (uses the configured
  device key, or pass -BarkKey YOUR_KEY). Everything else is read-only or
  creates and immediately removes a temporary scheduled task.

  ASCII-ONLY source file on purpose (PowerShell 5.1 ANSI default).
#>
[CmdletBinding()]
param([switch]$ShowTest, [switch]$BarkTest, [string]$BarkKey = '')

$ErrorActionPreference = 'Continue'
$ProgressPreference   = 'SilentlyContinue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here

function Say($ok, $label, $detail) {
  $mark = if ($ok) { '[ OK ]' } else { '[FAIL]' }
  $color = if ($ok) { 'Green' } else { 'Red' }
  Write-Host ($mark + '  ' + $label) -ForegroundColor $color -NoNewline
  if ($detail) { Write-Host ('  ->  ' + $detail) } else { Write-Host '' }
}

Write-Host ''
Write-Host '=== Obsidian Reminder -> Windows Task Scheduler : self test ===' -ForegroundColor Cyan
Write-Host ('plugin folder : ' + $root)
Write-Host ('PowerShell    : ' + $PSVersionTable.PSVersion.ToString())
Write-Host ''

# 1. platform / module
Say ($PSVersionTable.PSVersion.Major -ge 5) 'PowerShell 5.1+'
$mod = Get-Module -ListAvailable -Name ScheduledTasks
Say ([bool]$mod) 'ScheduledTasks module available'

# 2. required files
$sync = Join-Path $here 'sync-tasks.ps1'
$noti = Join-Path $here 'notify.ps1'
Say (Test-Path $sync) 'sync-tasks.ps1 present' $sync
Say (Test-Path $noti) 'notify.ps1 present' $noti

# 3. runtime state
$stateDir = Join-Path $root 'state'
$cfgPath  = Join-Path $stateDir 'config.json'
$desPath  = Join-Path $stateDir 'desired.json'
$idxPath  = Join-Path $stateDir 'index.json'
Say (Test-Path $cfgPath) 'config.json written by plugin' $cfgPath

if (Test-Path $desPath) {
  try {
    $d = [System.IO.File]::ReadAllText($desPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $future = @($d.reminders | Where-Object { -not $_.past }).Count
    Say $true ('desired.json: ' + [int]$d.count + ' reminders, ' + $future + ' future') ('generated ' + [string]$d.generatedAt)
  } catch { Say $false 'desired.json readable' $_.Exception.Message }
} else {
  Say $false 'desired.json not found (open Obsidian and run "sync now" first)'
}
if (Test-Path $idxPath) {
  try {
    $i = [System.IO.File]::ReadAllText($idxPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $n = @($i.PSObject.Properties).Count
    Say $true ('index.json: ' + $n + ' managed task records')
  } catch { Say $false 'index.json readable' $_.Exception.Message }
}

# 4. WinRT toast types + XML build (no notification is shown here)
try {
  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml('<toast scenario="reminder"><visual><binding template="ToastGeneric"><text>test</text><text>test</text></binding></visual></toast>')
  $t = New-Object Windows.UI.Notifications.ToastNotification($doc)
  $nt = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Obsidian.Reminder.Bridge')
  Say $true 'WinRT Toast API + notifier' $nt.GetType().FullName
} catch {
  Say $false 'WinRT Toast API' $_.Exception.Message
}

# 5. register + immediately remove a temporary one-time task
$tmpName = 'ObsRem_SelfTest_' + (Get-Date -Format 'yyyyMMddHHmmss')
try {
  # Headless console host for the throwaway task too: running the self test
  # must never flash a command window on the desktop.
  $headlessExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
  if (Test-Path $headlessExe) {
    $act = New-ScheduledTaskAction -Execute $headlessExe -Argument '--headless powershell.exe -NoProfile -Command exit'
  } else {
    $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -Command exit'
  }
  $trg = New-ScheduledTaskTrigger -Once -At ([datetime]'2099-01-01 09:00:00')
  $prn = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited
  $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
  Register-ScheduledTask -TaskName $tmpName -Action $act -Trigger $trg -Principal $prn -Settings $set -Description 'self test' -Force | Out-Null
  $chk = Get-ScheduledTask -TaskName $tmpName -ErrorAction Stop
  Say ($chk.State -eq 'Ready') 'Register one-time task without admin' ('state=' + $chk.State + ' trigger=' + $chk.Triggers[0].StartBoundary)
  Unregister-ScheduledTask -TaskName $tmpName -Confirm:$false | Out-Null
  Say $true 'Unregister task'
} catch {
  Say $false 'Scheduled task round-trip' $_.Exception.Message
  try { Unregister-ScheduledTask -TaskName $tmpName -Confirm:$false -ErrorAction SilentlyContinue } catch { }
}

# 6. optional: dry-run notify.ps1 with a real payload file
if (Test-Path $cfgPath) {
  $cfg = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $sample = Join-Path $stateDir 'selftest-payload.json'
  $obj = [ordered]@{
    id='selftest'; taskName='ObsRem_SelfTest'; title='Self test'; body='Bridge self test';
    time=(Get-Date).ToString('yyyy-MM-dd HH:mm'); file='selftest.md'; vault=[string]$cfg.vaultPath;
    notificationMode='toast'; popupTimeoutSec=5; aumid=[string]$cfg.aumid; appName=[string]$cfg.appName;
    logPath=[string]$cfg.logPath;
    bark=[ordered]@{ enabled=$false; server='https://api.day.app/push'; deviceKey=''; group='' }
    barkBodyExtra=$false
  }
  [System.IO.File]::WriteAllText($sample, ($obj | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $noti -Payload $sample -DryRun 2>&1
  Say ($LASTEXITCODE -eq 0) 'notify.ps1 dry run' (($out | Select-Object -Last 1) -join '')
  Remove-Item $sample -Force -ErrorAction SilentlyContinue
}

# 7. optional: fire one real notification
if ($ShowTest) {
  Write-Host ''
  Write-Host 'Firing one real Windows notification...' -ForegroundColor Yellow
  $sample = Join-Path $stateDir 'selftest-show.json'
  $obj = [ordered]@{
    id='selftest'; taskName='ObsRem_SelfTest'; title='Obsidian Reminder bridge is working';
    body='If you can read this card, Windows notifications are configured correctly.';
    time=(Get-Date).ToString('yyyy-MM-dd HH:mm'); file='selftest.md'; vault='';
    notificationMode='toast'; popupTimeoutSec=10; aumid='Obsidian.Reminder.Bridge'; appName='Obsidian Reminder';
    logPath=(Join-Path $stateDir 'bridge.log');
    bark=[ordered]@{ enabled=$false; server='https://api.day.app/push'; deviceKey=''; group='' }
    barkBodyExtra=$false
  }
  [System.IO.File]::WriteAllText($sample, ($obj | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $noti -Payload $sample 2>&1
  Say ($LASTEXITCODE -eq 0) 'real toast fired' (($out | Select-Object -Last 1) -join '')
  Remove-Item $sample -Force -ErrorAction SilentlyContinue
}

# 8. optional: send ONE real Bark test push (no local notification)
if ($BarkTest) {
  Write-Host ''
  Write-Host 'Sending ONE real Bark test push...' -ForegroundColor Yellow
  $key = $BarkKey
  if ([string]::IsNullOrWhiteSpace($key) -and (Test-Path $desPath)) {
    try {
      $d = [System.IO.File]::ReadAllText($desPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      $first = @($d.reminders)[0]
      if ($first) { $key = [string]$first.barkDeviceKey }
    } catch { }
  }
  if ([string]::IsNullOrWhiteSpace($key) -and (Test-Path (Join-Path $root 'data.json'))) {
    try {
      $pd = [System.IO.File]::ReadAllText((Join-Path $root 'data.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      $key = [string]$pd.barkDeviceKey
    } catch { }
  }
  if ([string]::IsNullOrWhiteSpace($key)) {
    Say $false 'Bark test push' 'no device key found; use -BarkTest -BarkKey YOUR_KEY'
  } else {
    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    $sample = Join-Path $stateDir 'selftest-bark.json'
    $obj = [ordered]@{
      id='selftest'; taskName='ObsRem_BarkSelfTest'; title='Bark push test: bridge is working';
      body='Sent by Obsidian Reminder bridge self test';
      time=(Get-Date).ToString('yyyy-MM-dd HH:mm'); file='selftest.md'; vault='';
      notificationMode='toast'; popupTimeoutSec=10; aumid='Obsidian.Reminder.Bridge'; appName='Obsidian Reminder';
      logPath=(Join-Path $stateDir 'bridge.log');
      bark=[ordered]@{ enabled=$true; server='https://api.day.app/push'; deviceKey=$key; group='Obsidian Reminder' }
      barkBodyExtra=$false
    }
    [System.IO.File]::WriteAllText($sample, ($obj | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
    $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $noti -Payload $sample -BarkOnly 2>&1
    Say ($LASTEXITCODE -eq 0 -and ($out -match 'BARK_OK')) 'Bark test push' (($out | Select-Object -Last 1) -join '')
    Remove-Item $sample -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ''
Write-Host 'Done. To inspect tasks:  Win+R  ->  taskschd.msc  ->  look for ObsRem_*' -ForegroundColor Cyan
Write-Host ''
