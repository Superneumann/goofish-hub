param(
  [string]$FollowSellDir = '',
  [int]$Port = 0,
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  foreach ($line in Get-Content $envFile -Encoding UTF8) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    if ($trimmed -match '^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
      $key = $matches[1]
      $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
      if (-not [string]::IsNullOrWhiteSpace($existing)) { continue }
      $val = $matches[2].Trim()
      if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
        $val = $val.Substring(1, $val.Length - 2)
      }
      [Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }
  }
}

if ([string]::IsNullOrWhiteSpace($FollowSellDir)) {
  $FollowSellDir = [Environment]::GetEnvironmentVariable('XY_FOLLOW_SELL_DIR', 'Process')
}
if ([string]::IsNullOrWhiteSpace($FollowSellDir)) {
  $FollowSellDir = '..\xianyu_follow_sell'
}

if ([System.IO.Path]::IsPathRooted($FollowSellDir)) {
  $resolvedDir = [System.IO.Path]::GetFullPath($FollowSellDir)
} else {
  $resolvedDir = [System.IO.Path]::GetFullPath((Join-Path $root $FollowSellDir))
}

if (-not (Test-Path $resolvedDir -PathType Container)) {
  throw "xianyu_follow_sell directory not found: $resolvedDir (set XY_FOLLOW_SELL_DIR in .env or clone sibling repo)"
}

$serverEntry = Join-Path $resolvedDir 'run_server.py'
if (-not (Test-Path $serverEntry -PathType Leaf)) {
  throw "run_server.py not found under $resolvedDir"
}

$pythonExe = Join-Path $resolvedDir '.venv\Scripts\python.exe'
if (-not (Test-Path $pythonExe -PathType Leaf)) {
  throw "Isolated venv Python not found: $pythonExe (run uv venv .venv && uv pip install -r requirements.txt)"
}

# 安全护栏：xianyu_follow_sell 管理路由无全局 Token 校验，强制仅允许本机回环绑定
$hostVal = [Environment]::GetEnvironmentVariable('FOLLOW_SELL_HOST', 'Process')
if ([string]::IsNullOrWhiteSpace($hostVal)) {
  $hostVal = '127.0.0.1'
}
$hostLower = $hostVal.Trim().ToLowerInvariant()
if ($hostLower -ne '127.0.0.1' -and $hostLower -ne 'localhost') {
  throw "Refusing non-loopback FOLLOW_SELL_HOST='$hostVal'. Only 127.0.0.1 or localhost is permitted."
}
[Environment]::SetEnvironmentVariable('FOLLOW_SELL_HOST', $hostLower, 'Process')

if ($Port -le 0) {
  $portEnv = [Environment]::GetEnvironmentVariable('XY_FOLLOW_SELL_PORT', 'Process')
  if ([string]::IsNullOrWhiteSpace($portEnv)) {
    $portEnv = [Environment]::GetEnvironmentVariable('FOLLOW_SELL_PORT', 'Process')
  }
  if ([string]::IsNullOrWhiteSpace($portEnv)) {
    $Port = 8600
  } else {
    $parsedPort = 0
    if (-not [int]::TryParse($portEnv.Trim(), [ref]$parsedPort)) {
      throw "Invalid FOLLOW_SELL_PORT value: '$portEnv'"
    }
    $Port = $parsedPort
  }
}
if ($Port -lt 1 -or $Port -gt 65535) {
  throw "Port out of valid range (1..65535): $Port"
}
[Environment]::SetEnvironmentVariable('FOLLOW_SELL_PORT', [string]$Port, 'Process')

if ($CheckOnly) {
  Write-Output "OK: follow-sell sibling repo ready at $resolvedDir (http://${hostLower}:${Port})"
  exit 0
}

Set-Location $resolvedDir
Write-Output "Starting xianyu_follow_sell from $resolvedDir on http://${hostLower}:${Port} (loopback only, isolated from hub/Ydisks)..."
& $pythonExe $serverEntry
exit $LASTEXITCODE
