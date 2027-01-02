# xianyu ROADMAP

> 本项目进度快照源；同一事项只留一个当前状态，历史「下一步」不构成授权。

## 当前阶段

离线全栈基线已收口：Phase 1 / Phase 2 后端闭环、`goofish-cli v0.10.0` 实机校准、零依赖 `.env` 加载与只读自检、本地 `web/` 控制台（同源托管于 `127.0.0.1:18780`）、正式架构与 `CHANGELOG.md` 沉淀，以及 `workstation` 纳管登记全部完成。待有空接入真实闲鱼账号 Cookie 后按上线清单灰度校准。

## 进行中

- 无

## 待办

- 按 `docs/guides/live-onboarding-checklist.md` 复制 `.env.example` 为 `.env`、安装 `Ydisks-Xianyu-Helper-Setup.exe` 并填入独立小号 Cookie 启动 `ai-goofish-monitor`，先干跑校准再按需开启生产开关
- 按需补充 `runtime/wsl-compose/`（WSL2 原生 Docker Engine）用于平行对比验证

## 阻塞与待确认

- 无

## 最近完成

- 2027-01-02 09:34（记录人：Antigravity）：完成 `xianyu` Hub 演进路线 v1.5 第一步与第二步落地 -- 冻结 `hub/src/ingest-contract.mjs`（顶层/单条部分成功契约、超 200 条 HTTP 413、禁缺失值填 `0`、原型键拦截与有界 TTL+LRU 幂等缓存）与 5 方法 `hub/src/snapshot-store.mjs`（同批 `captured_at` 升序 30m 分层去重、有效状态/价格穿透、`unknown`/`null` 防降级与崩溃回放恢复）；上线单一前缀 `POST /api/ingest/batch` 并实现与 `risk-guard.mjs` 配额/连发计数完全解耦；零依赖 ESM 移植 `extension-worker/imgrules.mjs` 与 `extension-worker/counts.mjs`；升级 `config.mjs` / `risk-guard.mjs` / `task-queue.mjs` 落地外置非均匀节拍、按 `exit_id` 持久化原子批次休眠、凌晨休眠窗（`01:00--07:00`）、派活 30m 分层去重与冷热/僵尸分层（含 `approx_capped` 封顶豁免），补齐 4 套验收与对抗单测。

- 2027-01-01 15:43（记录人：Antigravity）：完成 `xianyu-hub v3.1` 集成与异构审计 P1 收口（`docs/plans/2026-12-31-xianyu-hub-v31-integration.md`、`docs/plans/2027-01-01-audit-p1-remediation.md` 均 13/13 已完成）-- 在既有 `hub/src/services/risk-guard.mjs` 单真源增量增强（`15/45/20/120/300s`、租约预占与 `extendLease`、非法 IP fail-closed、危险键过滤与 `meta` 上限）；落位 `trends.mjs`、`task-queue.mjs`（异步串行锁 + 双侧租约同步 + `expired` 复位门禁）、`probe-daemon.mjs`（loopback 与整数严校验 + 四阶段隔离）、`server.mjs`（Host 白名单 + 强 Token + 来源锁定 + `/api/worker/reset` + 启动依赖校验与 `start()` 重入守卫）、`extension-worker/` 双模 MV3 扩展与 `web/` 趋势榜单 / Worker 面板（竞态序号、安全时间格式、急停目标冻结）。

- 2026-12-28 22:20（记录人：Antigravity）：按 `ui-starter` 审美规范完成 `web/` 控制台全量重构（`docs/plans/2026-12-28-web-design-spec-refactor.md` 9/9）-- 同步 `#f4f6fa` 冷灰画布、`#4d5ce5` 主色、四态软底语义色与 `--image-bg` 暗色看图画布及 `<StatusBadge />` / `<ImageFrame />` 原语；全部业务面板清除零散硬编码色值，草稿箱新增自适应网格/列表双视图与大图预览弹窗，主骨架收敛侧栏至 `224px` 并支持 `Escape` 退出的全屏专注模式，新增 `tests/web-design-spec.test.mjs` 规范校验测试。

- 2026-12-26 12:05（记录人：Antigravity）：完成离线收口三连落地 -- ① 工程开箱：新增零依赖 `hub/src/env.mjs`、更新 `start-hub.ps1` / `start-solver.ps1` 自动加载 `.env`，新增 `scripts/doctor.mjs` 与 `runtime/native/doctor.ps1` 只读体检脚本，预制虚拟资料议价与评价模板及 5 分钟上线核对清单；② 正式文档与纳管：新增 `CHANGELOG.md` 与现行正式架构 `docs/architecture/xianyu-hub-architecture.md`，更新 `workstation` 预设并登记 `xianyu` 与 `ossReview`；③ 本地控制台：基于 `ui-starter` 初始化 `web/`（运行总览、阶梯议价、上架草稿箱与 Dry-Run 预览、实时事件流、运营告警与评价台账、跨项目交接）并由 `hub/src/server.mjs` 同源托管于 `127.0.0.1:18780`。

- 2026-12-26 11:40（记录人：Antigravity）：在 `runtime/native/goofish-cli/` 按官方 `uv.lock` 锁定安装 `fancyboi999/goofish-cli v0.10.0`（commit `2cfc6793591a`），完成 `hub/src/adapters/listing-adapter.mjs` 实机命令与参数映射校准（区分 `goofish.exe` 与 MCP 入口 `goofish-cli.exe`、支持单图循环上传与 `--dry-run` 预览、缓存探针结果），并补齐 `hub/src/index.mjs` 的 `execFile` 注入与启动预热。

- 2026-12-23 08:45（记录人：Antigravity）：完成 Phase 2 全量实施与收尾审计：`hub/`（`llm-client`、`pricing-agent`、`ops-enhancer`、`listing-draft-service`、`captcha-solver-adapter`、`listing-adapter`、`store` 命名空间状态与 `server` 新路由）、`solver/` Windows 原生独立滑块服务（`127.0.0.1:18781`）及 `runtime/native/start-solver.ps1`，并完成异构审计问题修复与回归锁固。

- 2026-12-20 14:48（记录人：Antigravity）：完成 Phase 1 最小闭环：`hub/`（`config`、`store`、`MonitorAdapter`、`SellerAdapter`、`HandoffService`、`RuntimeStatusService`、`server`）与 `runtime/native/` 锁版本底座（`Ydisks v1.1.1`、`ai-goofish-monitor 2.5`），并通过收尾审计。
- 2026-12-20 14:14（记录人：Antigravity）：确认统一使用 `xianyu`、双主场景并行（虚拟资料自动发货 + 选品捡漏监控），以及「先 `runtime/native/`、后 `runtime/wsl-compose/` 平行对比」的双轨运行与风控切换约束，并写入 `AGENTS.md` 与架构草案。
- 2026-12-20 14:07（记录人：Antigravity）：完成 `D:\projects\xianyu` 标准骨架初始化（`.gitignore`、`AGENTS.md`、`README.md`、`ROADMAP.md`、`docs/`）与 `git init -b main`，并同步 `AgentMemory` 项目路标卡。
- 2026-12-20 13:35（记录人：Antigravity）：完成 11 个闲鱼开源项目调研台账与中枢架构方案草案落盘。

## 最近验证

- 2027-01-02 09:16（记录人：Antigravity）：Node 全量回归 `258/258` 通过（`node --test tests/*.test.mjs`，耗时 `6.2s`，含新增 `snapshot-store.contract.test.mjs`、`ingest-batch.test.mjs`、`imgrules-counts.test.mjs`、`risk-pacing-queue.test.mjs` 与既有单测全量回归）；`node scripts/doctor.mjs --no-probe` 通过（`ok=11 info=2 warn=0 error=0`）；完成独立只读异构对抗审查（首轮检出 9 项边界问题并全部修复补测，复核裁决 `PASS`）。

- 2027-01-01 12:41（记录人：Antigravity）：Node 全量回归 `231/231` 通过，最终 fail-closed 收口后 4 组定向回归 `73/73` 通过（`hub-risk-guard` 29/29、`hub-worker-trends-e2e` 20/20、`extension-worker-parser` 7/7 含真实 `sw.js` 沙箱加载、`hub-trends-queue` 17/17 含 `runOnce` 四阶段隔离）；`python -m unittest tests/test_guard_client.py` `12/12` 通过；`npm --prefix web run typecheck && npm --prefix web run build` 通过（`8.65s`）；`node scripts/doctor.mjs --no-probe` 通过（`ok=11 info=2 warn=0 error=0`）；完成 `foxtoken-gpt/gpt-6.1-sol` 异构源码审计（14/14）与 `--verify-fix` 复审（核心 `server.mjs` / `index.mjs` / `App.tsx` / `guard-status-bar.tsx` 切片 `PASS`，其余 4 处边界缺陷已补齐并配回归，未再重跑第 4 轮复审）。

- 2026-12-28 22:20（记录人：Antigravity）：Node 全量 7 套测试 `88/88` 通过（含 `tests/web-design-spec.test.mjs` 4/4）；`uv --project solver run pytest solver/tests/test_solver.py` `38/38` 通过；`npm --prefix web run typecheck && npm --prefix web run build` 通过；Playwright + 系统 Edge 无头加载真实 `hub/` 托管页面完成总览、草稿箱网格、全屏专注模式及 `Escape` 退出视觉验收（0 console/page errors）。

- 2026-12-26 12:05（记录人：Antigravity）：`node --test` 全量 6 套测试 84/84 通过（含 `.env` 解析、脱敏 `doctor` 校验、静态控制台托管与原始路径穿越拦截）；`uv --project solver run pytest solver/tests/test_solver.py` 38/38 通过；`node scripts/doctor.mjs --no-probe` 返回 `ok=11 info=2 warn=0 error=0`；`workstation` 预设与配置测试 46/46 通过且本机注册表与 `inspectProject` 体检正常；`npm --prefix web run build`（`tsc --noEmit && vite build`）通过，经 Playwright + 系统 Edge 无头加载真实 `hub/` 托管页面完成总览、议价导入、跨项目交接转草稿端到端交互与截图视觉验收（0 console/page errors）。

- 2026-12-26 11:40（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs` 80/80 全部通过（含实机调用锁定 `goofish.exe v0.10.0` 的 `version`、TTL 缓存与 `item publish --dry-run --format json` 离线校验）；实机同时拉起 `hub/`（注入 `XY_GOOFISH_BIN`）与 `solver/` 完成 `/api/v1/status` 环回验证，`captcha_assist` 与 `listing` 均为 `reachable: true`。

- 2026-12-23 08:45（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs` 78/78 全部通过；`uv --project solver run pytest solver/tests/test_solver.py` 38/38 全部通过；实机拉起 `hub/`（`127.0.0.1:18780`）与 `solver/`（`127.0.0.1:18781`）完成双进程环回联调；`audit-night --changed` 7/7 分片初审与主控终裁修复完成。

- 2026-12-20 14:47（记录人：Antigravity）：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs` 19/19 全部通过；实机拉起 `node hub/src/index.mjs`（`127.0.0.1:18780`）完成 `/health`、`/capabilities`、`/webhooks/monitor`、`/agent/ydisks`、`/handoffs` 与 `/status` 环回联调；`ydxianyu-cli.exe version` 输出 `1.1.1` 且安装包通过 `SHA256SUMS` 校验；`ai-goofish-monitor 2.5` Python 3.12.4 `.venv` 核心依赖导入通过。
