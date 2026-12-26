# xianyu ROADMAP

> 本项目进度快照源；同一事项只留一个当前状态，历史「下一步」不构成授权。

## 当前阶段

Phase 2 核心闭环与 `goofish-cli v0.10.0` 实机锁定校准已完成（`hub/` + `solver/` + `runtime/native/goofish-cli`）；待按需在本机接入真实账号 Cookie 并校准 `Ydisks` 线上事件后，按需开启生产开关或登记 `workstation`。

## 进行中

- 无

## 待办

- 按需在本机安装 `runtime/native/ydisks-xianyu-helper/Ydisks-Xianyu-Helper-Setup.exe` 并填入独立小号 Cookie 启动 `ai-goofish-monitor`
- 授权后将 `xianyu` 登记到 `workstation`
- 按需补充 `runtime/wsl-compose/`（WSL2 原生 Docker Engine）用于平行对比验证

## 阻塞与待确认

- 无

## 最近完成

- 2026-12-26 11:40（记录人：Antigravity）：在 `runtime/native/goofish-cli/` 按官方 `uv.lock` 锁定安装 `fancyboi999/goofish-cli v0.10.0`（commit `2cfc6793591a`），完成 `hub/src/adapters/listing-adapter.mjs` 实机命令与参数映射校准（区分 `goofish.exe` 与 MCP 入口 `goofish-cli.exe`、支持单图循环上传与 `--dry-run` 预览、缓存探针结果），并补齐 `hub/src/index.mjs` 的 `execFile` 注入与启动预热。

- 2026-12-23 08:45（记录人：Antigravity）：完成 Phase 2 全量实施与收尾审计：`hub/`（`llm-client`、`pricing-agent`、`ops-enhancer`、`listing-draft-service`、`captcha-solver-adapter`、`listing-adapter`、`store` 命名空间状态与 `server` 新路由）、`solver/` Windows 原生独立滑块服务（`127.0.0.1:18781`）及 `runtime/native/start-solver.ps1`，并完成异构审计问题修复与回归锁固。

- 2026-12-20 14:48（记录人：Antigravity）：完成 Phase 1 最小闭环：`hub/`（`config`、`store`、`MonitorAdapter`、`SellerAdapter`、`HandoffService`、`RuntimeStatusService`、`server`）与 `runtime/native/` 锁版本底座（`Ydisks v1.1.1`、`ai-goofish-monitor 2.5`），并通过收尾审计。
- 2026-12-20 14:14（记录人：Antigravity）：确认统一使用 `xianyu`、双主场景并行（虚拟资料自动发货 + 选品捡漏监控），以及「先 `runtime/native/`、后 `runtime/wsl-compose/` 平行对比」的双轨运行与风控切换约束，并写入 `AGENTS.md` 与架构草案。
- 2026-12-20 14:07（记录人：Antigravity）：完成 `D:\projects\xianyu` 标准骨架初始化（`.gitignore`、`AGENTS.md`、`README.md`、`ROADMAP.md`、`docs/`）与 `git init -b main`，并同步 `AgentMemory` 项目路标卡。
- 2026-12-20 13:35（记录人：Antigravity）：完成 11 个闲鱼开源项目调研台账与中枢架构方案草案落盘。

## 最近验证

- 2026-12-26 11:40（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs` 80/80 全部通过（含实机调用锁定 `goofish.exe v0.10.0` 的 `version`、TTL 缓存与 `item publish --dry-run --format json` 离线校验）；实机同时拉起 `hub/`（注入 `XY_GOOFISH_BIN`）与 `solver/` 完成 `/api/v1/status` 环回验证，`captcha_assist` 与 `listing` 均为 `reachable: true`。

- 2026-12-23 08:45（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs` 78/78 全部通过；`uv --project solver run pytest solver/tests/test_solver.py` 38/38 全部通过；实机拉起 `hub/`（`127.0.0.1:18780`）与 `solver/`（`127.0.0.1:18781`）完成双进程环回联调；`audit-night --changed` 7/7 分片初审与主控终裁修复完成。

- 2026-12-20 14:47（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs` 19/19 全部通过；实机拉起 `node hub/src/index.mjs`（`127.0.0.1:18780`）完成 `/health`、`/capabilities`、`/webhooks/monitor`、`/agent/ydisks`、`/handoffs` 与 `/status` 环回联调；`ydxianyu-cli.exe version` 输出 `1.1.1` 且安装包通过 `SHA256SUMS` 校验；`ai-goofish-monitor 2.5` Python 3.12.4 `.venv` 核心依赖导入通过。
