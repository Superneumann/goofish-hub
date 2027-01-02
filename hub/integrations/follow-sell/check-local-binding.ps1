param(
  [int]$Port = 8600
)

$ErrorActionPreference = "Stop"
$scriptPath = Join-Path $PSScriptRoot "check-local-binding.mjs"
node $scriptPath --port $Port
exit $LASTEXITCODE
