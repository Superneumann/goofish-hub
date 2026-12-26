$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  throw 'uv is required to run xianyu-slider-solver.'
}

Write-Output 'Starting xianyu-slider-solver on http://127.0.0.1:18781 (Windows native, loopback only)...'
uv --project solver run python solver/src/main.py
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
