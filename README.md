# xianyu

个人闲鱼全链路运营中枢：聚焦「虚拟资料自动发货 + 选品捡漏监控」，以锁版本开源底座搭配极薄自研中枢（规划监听 `127.0.0.1:18780`），实现单入口纳管进 `workstation` 并预留标准跨项目交接能力。

## 核心能力规划

- **市场监控与选品捡漏**：基于 `Usagi-org/ai-goofish-monitor`，独立小号采集 + AI 筛选 + Webhook 推送至中枢。
- **卖家运营与虚拟资料交付**：基于 `Christ9038/Ydisks-Xianyu-Helper`，覆盖多账号、卡密／网盘发货、每日擦亮、自动评价、求小红花与外部 Agent 回调。
- **上架连接与滑块兜底**：接入 `fancyboi999/goofish-cli`（CLI / MCP）与独立 `slider-solver`（自动过滑块 + 本机桌面人工接管）。
- **工作台与跨项目交接**：单一本地入口接入 `workstation`，并按标准交接信封与 `images`、`jisu` 联动。

## 当前状态

已完成 Phase 1 与 Phase 2 核心闭环：`hub/` 零依赖 Node.js 中枢（`127.0.0.1:18780`，含 `PricingAgentService`、`OpsEnhancer`、`ListingDraftService`、`CaptchaSolverAdapter` 与 `ListingAdapter`）、`solver/` Windows 原生独立滑块服务（`127.0.0.1:18781`）以及 `runtime/native/` 锁版本底座（`Ydisks-Xianyu-Helper v1.1.1`、`ai-goofish-monitor 2.5`）均已落地并通过全量离线测试与双进程环回冒烟。

## 快速开始

```bash
# 1. 复制环境变量模板（按需填写本机密钥，严禁提交 .env）
cp .env.example .env

# 2. 启动 Hub 中枢（仅监听 127.0.0.1:18780）
node hub/src/index.mjs

# 3. 按需启动独立滑块服务（Windows 原生，仅监听 127.0.0.1:18781）
powershell -ExecutionPolicy Bypass -File runtime/native/start-solver.ps1

# 4. 运行全量测试
node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs
uv --project solver run pytest solver/tests/test_solver.py
```

## 相关文档

- [项目规范](AGENTS.md)
- [项目进度与验证](ROADMAP.md)
- [开源生态调研与持续跟踪台账](docs/architecture/oss-tracking.md)
- [架构方案草案](docs/plans/2026-12-20-xianyu-hub-architecture-draft.md)
