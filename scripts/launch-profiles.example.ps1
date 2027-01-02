<#
.SYNOPSIS
双轨双扩展物理隔离 Chrome 启动示例脚本（无凭据模板）

.DESCRIPTION
为人工逛店专职扩展（extension-passive/）与主动保底专职扩展（extension-worker/）
分配完全独立的 --user-data-dir 目录，并仅在主动采集侧预留独立 --proxy-server 占位符。

安全红线：
1. 严禁在 extension-passive/ 与 extension-worker/ 之间共享 --user-data-dir 或代理出口。
2. 严禁将卖家主号（如 Ydisks）登录进任一采集 Chrome Profile。
3. 严禁在脚本或 Git 仓库中硬编码真实 Token、Cookie 或代理账密。
#>
param(
  [string]$ChromePath = "C:\Program Files\Google\Chrome\Application\chrome.exe",
  [string]$PassiveUserDataDir = "$env:LOCALAPPDATA\XianyuProfiles\chrome-passive-browse",
  [string]$WorkerUserDataDir = "$env:LOCALAPPDATA\XianyuProfiles\chrome-worker-collect",
  # 采集侧独立干净代理出口占位符（例如 http://127.0.0.1:7890；严禁写入真实账密）
  [string]$WorkerProxyServer = "",
  [switch]$LaunchPassive,
  [switch]$LaunchWorker,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-NormalizedPath([string]$InputPath) {
  if ([string]::IsNullOrWhiteSpace($InputPath)) {
    throw "Profile 目录路径不能为空。"
  }
  return [System.IO.Path]::GetFullPath($InputPath).TrimEnd('\', '/').ToLowerInvariant()
}

$passiveNorm = Resolve-NormalizedPath $PassiveUserDataDir
$workerNorm = Resolve-NormalizedPath $WorkerUserDataDir

# 物理隔离防呆校验：严禁同名目录或父子目录嵌套共享
if ($passiveNorm -eq $workerNorm) {
  throw "ISOLATION_VIOLATION: PassiveUserDataDir 与 WorkerUserDataDir 禁止相同（$PassiveUserDataDir）"
}
if ($passiveNorm.StartsWith("$workerNorm\") -or $workerNorm.StartsWith("$passiveNorm\")) {
  throw "ISOLATION_VIOLATION: PassiveUserDataDir 与 WorkerUserDataDir 禁止互相嵌套共享目录"
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$passiveExtDir = Join-Path $repoRoot "extension-passive"
$workerExtDir = Join-Path $repoRoot "extension-worker"

if (-not $LaunchPassive -and -not $LaunchWorker) {
  Write-Host "请指定 -LaunchPassive 和/或 -LaunchWorker（可配合 -DryRun 仅打印启动命令）。"
  exit 0
}

if ($LaunchPassive) {
  $passiveArgs = @(
    "--user-data-dir=$PassiveUserDataDir",
    "--load-extension=$passiveExtDir",
    "--no-first-run",
    "https://www.goofish.com/"
  )
  Write-Host "[Passive] 仅加载 extension-passive（只读旁路、直连日常逛店，不配置采集代理）："
  Write-Host "  `"$ChromePath`" $($passiveArgs -join ' ')"
  if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $PassiveUserDataDir | Out-Null
    Start-Process -FilePath $ChromePath -ArgumentList $passiveArgs
  }
}

if ($LaunchWorker) {
  $workerArgs = @(
    "--user-data-dir=$WorkerUserDataDir",
    "--load-extension=$workerExtDir",
    "--no-first-run"
  )
  if (-not [string]::IsNullOrWhiteSpace($WorkerProxyServer)) {
    if ($WorkerProxyServer -match "@") {
      throw "SECURITY_VIOLATION: 严禁在命令行参数中写入含账密的代理 URL，请改用本机无账密转发端口。"
    }
    $workerArgs += "--proxy-server=$WorkerProxyServer"
  }
  Write-Host "[Worker] 仅加载 extension-worker（主动保底任务专职，使用独立 Profile 与独立代理出口）："
  Write-Host "  `"$ChromePath`" $($workerArgs -join ' ')"
  if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $WorkerUserDataDir | Out-Null
    Start-Process -FilePath $ChromePath -ArgumentList $workerArgs
  }
}
