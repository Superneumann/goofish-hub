$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js is required to run xianyu-hub.'
}

Write-Output 'Starting xianyu-hub on http://127.0.0.1:18780 (seller runtime stays isolated)...'
node hub/src/index.mjs
