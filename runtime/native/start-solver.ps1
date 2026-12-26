$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  throw 'uv is required to run xianyu-slider-solver.'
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

Write-Output 'Starting xianyu-slider-solver on http://127.0.0.1:18781 (Windows native, loopback only)...'
uv --project solver run python solver/src/main.py
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
