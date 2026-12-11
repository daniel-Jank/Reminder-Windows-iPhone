<#
  Obsidian Reminder -> Windows Task Scheduler Bridge : NOTIFY
  --------------------------------------------------------------
  This is the ONLY thing Windows launches at the due time.
  It shows a native Windows notification (and optionally pushes to Bark),
  then exits. No process is left running.

  ASCII-ONLY source file on purpose: Windows PowerShell 5.1 reads .ps1 files
  as ANSI unless they carry a UTF-8 BOM. All user text comes from the JSON.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Payload,
  [switch]$DryRun,
  [switch]$BarkOnly
)

$ErrorActionPreference   = 'Stop'
$ProgressPreference     = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Read-JsonFile([string]$p) {
  $raw = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
  return ($raw | ConvertFrom-Json)
}
function Append-NotifyLog([string]$msg, [string]$logPath) {
  if ([string]::IsNullOrWhiteSpace($logPath)) { return }
  try {
    $line = '[' + (Get-Date).ToString('s') + '] [ps-notify] ' + ($msg -replace '[\r\n]+', ' | ')
    [System.IO.File]::AppendAllText($logPath, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Ensure-Aumid([string]$aumid, [string]$appName) {
  # A Win32 app needs its own AppUserModelId registered under HKCU.
  # This is user-level: no administrator rights required.
  $key = 'HKCU:\Software\Classes\AppUserModelId\' + $aumid
  if (-not (Test-Path $key)) {
    New-Item -Path $key -Force | Out-Null
    New-ItemProperty -Path $key -Name 'DisplayName' -Value $appName -PropertyType String -Force | Out-Null
    $icon = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    New-ItemProperty -Path $key -Name 'IconUri' -Value $icon -PropertyType String -Force | Out-Null
  }
  return $key
}

function Show-Toast($p) {
  Ensure-Aumid ([string]$p.aumid) ([string]$p.appName) | Out-Null

  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

  $t = [System.Security.SecurityElement]::Escape([string]$p.title)
  $b = [System.Security.SecurityElement]::Escape([string]$p.body)
  $xml = '<toast scenario="reminder" duration="long">' +
         '<visual><binding template="ToastGeneric">' +
         '<text>' + $t + '</text>' +
         '<text>' + $b + '</text>' +
         '</binding></visual>' +
         '<audio src="ms-winsoundevent:Notification.Reminder"/>' +
         '</toast>'

  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification($doc)

  if (-not $DryRun) {
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier([string]$p.aumid)
    $notifier.Show($toast)
  }
  return $true
}

function Show-Popup($p) {
  if ($DryRun) { return $true }
  $text = ([string]$p.title) + "`r`n`r`n" + ([string]$p.body)
  $sec = [int]$p.popupTimeoutSec
  if ($sec -lt 5) { $sec = 5 }
  $ws = New-Object -ComObject WScript.Shell
  [void]$ws.Popup($text, $sec, ([string]$p.appName), 64)
  return $true
}

function Send-Bark($p) {
  $b = $p.bark
  if (-not $b) { return 'skipped-disabled' }
  $en = [string]$b.enabled
  if ($en -ne 'True' -and $en -ne 'true' -and $en -ne '1') { return 'skipped-disabled' }

  $key = [string]$b.deviceKey
  if ([string]::IsNullOrWhiteSpace($key)) { return 'skipped-no-key' }

  $server = [string]$b.server
  if ([string]::IsNullOrWhiteSpace($server)) { $server = 'https://api.day.app/push' }

  # Bark title = the due time only, e.g. "13:30".
  $timeStr = [string]$p.time
  $m = [regex]::Match($timeStr, '(\d{1,2}):(\d{2})')
  if ($m.Success) {
    $barkTitle = ('{0:D2}:{1}' -f [int]$m.Groups[1].Value, $m.Groups[2].Value)
  } else {
    $barkTitle = $timeStr
  }

  # Bark body = the full reminder text. p.title already holds the cleaned
  # task text (tags / dates stripped); p.body is the local-Toast line.
  $barkBody = [string]$p.title
  if ([string]::IsNullOrWhiteSpace($barkBody)) { $barkBody = [string]$p.body }
  $extra = [string]$p.barkBodyExtra
  if ($extra -eq 'True' -or $extra -eq 'true' -or $extra -eq '1') {
    $barkBody = $barkBody + "`n" + 'Note: ' + [string]$p.file + ' | Due: ' + $timeStr
  }

  $obj = [ordered]@{
    device_key = $key
    title      = $barkTitle
    body       = $barkBody
  }
  $grp = [string]$b.group
  if (-not [string]::IsNullOrWhiteSpace($grp)) { $obj['group'] = $grp }
  # `ttl` is deliberately NOT sent. Omitting it means Bark keeps the message
  # until it is delivered instead of deleting it after N seconds.

  $json = $obj | ConvertTo-Json -Compress -Depth 5
  if ($DryRun) {
    # Write straight to stdout, NOT to the PowerShell output stream: anything
    # emitted there becomes part of this function's return value.
    [Console]::Out.WriteLine('BARK_DRYRUN ' + $json)
    return 'dryrun'
  }

  # Send raw UTF-8 bytes: PowerShell 5.1 would otherwise encode the body as
  # ANSI and mangle Chinese reminder text.
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $resp = Invoke-RestMethod -Uri $server -Method Post -Body $bytes `
    -ContentType 'application/json' -TimeoutSec 20
  if ($resp.code -and ([int]$resp.code -ne 200)) {
    throw ('Bark returned code ' + $resp.code + ' ' + [string]$resp.message)
  }
  return 'sent'
}

try {
  $p = Read-JsonFile $Payload
  $logPath = [string]$p.logPath
  Append-NotifyLog ('fire task=' + [string]$p.taskName + ' time=' + [string]$p.time) $logPath

  # -BarkOnly: used by the settings "send test push" button. No local popup.
  if ($BarkOnly) {
    try {
      $r = Send-Bark $p
      Append-NotifyLog ('bark ' + $r) $logPath
      if ($r -eq 'sent' -or $r -eq 'dryrun') { Write-Output ('BARK_OK ' + $r); exit 0 }
      Write-Output ('BARK_SKIPPED ' + $r)
      exit 0
    } catch {
      Append-NotifyLog ('bark failed: ' + $_.Exception.Message) $logPath
      Write-Output ('BARK_FAIL ' + $_.Exception.Message)
      exit 1
    }
  }

  $mode = [string]$p.notificationMode
  if ([string]::IsNullOrWhiteSpace($mode)) { $mode = 'toast' }
  $toastOk = $false

  if ($mode -eq 'toast' -or $mode -eq 'both') {
    try { $toastOk = Show-Toast $p }
    catch {
      Append-NotifyLog ('Toast failed: ' + $_.Exception.Message) $logPath
      $toastOk = $false
    }
  }

  if ($mode -eq 'popup' -or $mode -eq 'both' -or ($mode -eq 'toast' -and -not $toastOk)) {
    try { [void](Show-Popup $p) }
    catch { Append-NotifyLog ('Popup failed: ' + $_.Exception.Message) $logPath }
  }

  # A failed push must never suppress the local Windows notification.
  try {
    $r = Send-Bark $p
    Append-NotifyLog ('bark ' + $r) $logPath
  } catch { Append-NotifyLog ('bark failed: ' + $_.Exception.Message) $logPath }

  Append-NotifyLog ('done toast=' + $toastOk + ' dryRun=' + [bool]$DryRun) $logPath
  Write-Output ('NOTIFY_OK ' + [string]$p.taskName)
  exit 0
}
catch {
  $msg = 'FATAL: ' + $_.Exception.Message
  try { Append-NotifyLog $msg ([string]$p.logPath) } catch { }
  Write-Output $msg
  exit 1
}
