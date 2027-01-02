$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js is required to run xianyu-hub.'
}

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

# 注意：启用 XY_STORAGE_BACKEND=sqlite 时，Node 22.x / 部分 24.x 导入内置 node:sqlite 默认会向 stderr 输出 ExperimentalWarning，
# 守护或巡检脚本切勿仅因该 stderr 告警误判进程异常。
Write-Output 'Starting xianyu-hub on http://127.0.0.1:18780 (seller runtime stays isolated)...'
node hub/src/index.mjs
