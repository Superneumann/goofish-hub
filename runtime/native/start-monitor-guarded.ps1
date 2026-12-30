param(
  [string]$HubUrl = 'http://127.0.0.1:18780',
  [string]$EgressId = $(if ([string]::IsNullOrWhiteSpace($env:XY_GUARD_MONITOR_EGRESS_ID)) { 'egress-monitor-default' } else { $env:XY_GUARD_MONITOR_EGRESS_ID }),
  [ValidateSet('list', 'detail')]
  [string]$Action = 'list',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$nativeDir = $PSScriptRoot
$guardClient = Join-Path $nativeDir 'guard_client.py'
$monitorDir = Join-Path $nativeDir 'ai-goofish-monitor'
$venvPython = Join-Path $monitorDir '.venv\Scripts\python.exe'

if (Test-Path -LiteralPath $venvPython) {
  $python = $venvPython
} else {
  $python = 'python'
}

& $python $guardClient check --hub-url $HubUrl --egress-id $EgressId --action $Action
$guardExit = $LASTEXITCODE
if ($guardExit -ne 0) {
  Write-Output "[BLOCKED] guard permit denied or hub unreachable (exit $guardExit)"
  exit $guardExit
}

if ($DryRun) {
  Write-Output '[OK] guard permit granted (dry-run)'
  exit 0
}

Write-Output '[OK] guard permit preflight passed (no monitor process started; invoke ai-goofish-monitor separately and report outcome via guard_client.py report).'
exit 0
