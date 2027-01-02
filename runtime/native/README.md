# runtime/native（锁版本原生运行环境）

本目录用于存放 Phase 1 锁版本的原生底座与受控启动脚本，与 `hub/` 进程生命周期完全解耦。

## 已锁定底座

- **卖家主引擎**：`Christ9038/Ydisks-Xianyu-Helper` `v1.1.1`
  - 位置：`runtime/native/ydisks-xianyu-helper/`
  - 包含：`Ydisks-Xianyu-Helper-Setup.exe`（Windows 桌面安装版，内置 SQLite）与 `cli/ydxianyu-cli.exe`（已通过 `SHA256SUMS` 校验）
  - 注意：安装并登录卖家主号后，**切忌频繁重启**；`hub/` 重启不会连带影响本进程。
- **市场监控底座**：`Usagi-org/ai-goofish-monitor` Tag `2.5`
  - 位置：`runtime/native/ai-goofish-monitor/`
  - 环境：Python 3.12.4 独立 `.venv`（由 `uv` 安装并冻结至 `requirements-runtime.lock.txt`）
  - 注意：务必使用独立小号 Cookie，Webhook 指向 `http://127.0.0.1:18780/api/v1/webhooks/monitor`。
- **程序化上架与 CLI 连接器**：`fancyboi999/goofish-cli` Tag `v0.10.0`（commit `2cfc6793591a7ede8031a99f8fd20488b7a4e1b1`）
  - 位置：`runtime/native/goofish-cli/`
  - 环境：独立 `.venv`（通过 `uv --project runtime/native/goofish-cli sync --frozen --no-dev` 按官方 `uv.lock` 锁死依赖）
  - 注意：CLI 可执行文件为 `runtime/native/goofish-cli/.venv/Scripts/goofish.exe`（`goofish-cli.exe` 为 MCP stdio Server 入口）；通过 `XY_GOOFISH_BIN` 注入 Hub。

## 受控启动

仅启动 `hub/` 中枢（不触碰卖家引擎）：

```powershell
powershell -ExecutionPolicy Bypass -File runtime/native/start-hub.ps1
```

按需启动 Windows 原生独立滑块服务（仅监听 `127.0.0.1:18781`）：

```powershell
powershell -ExecutionPolicy Bypass -File runtime/native/start-solver.ps1
```

按需启动独立兄弟仓库 `xianyu_follow_sell`（默认路径 `../xianyu_follow_sell`，强制仅监听 `127.0.0.1:8600`，不放入 `runtime/native/` 以便独立二开与同步上游更新）：

```powershell
powershell -ExecutionPolicy Bypass -File runtime/native/start-follow-sell.ps1
```
