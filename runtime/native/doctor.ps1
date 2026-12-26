$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js is required to run xianyu doctor.'
}

node scripts/doctor.mjs @args
exit $LASTEXITCODE
