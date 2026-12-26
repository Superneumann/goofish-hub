# xianyu 运营中枢现行架构

- **状态**：现行正式真源（2026-12-26，沉淀自 Phase 1 / Phase 2 落地实践与 `goofish-cli v0.10.0` 实机校准）
- **关联台账**：[开源生态调研与持续跟踪台账](./oss-tracking.md)

## 1. 架构定位与红线

本项目采用「锁版本开源底座 + 零依赖 Node.js 薄壳中枢（`hub/`）+ Windows 原生独立滑块服务（`solver/`）+ 轻量本地控制台（`web/`）」分层架构：

- **业务不进上游源码**：所有议价策略、告警归集、草稿流转与跨项目交接均位于 `hub/`，上游发版只切换锁定版本并校验适配层。
- **账号物理隔离**：`ai-goofish-monitor` 强制使用独立小号 Cookie，`Ydisks-Xianyu-Helper` 使用卖家主号；严禁同一账号同时挂载两套 WebSocket／轮询程序。
- **生命周期隔离**：`hub/` 与 `web/` 的重启、升级严禁连带启停 `Ydisks-Xianyu-Helper`，避免高频重登触发风控。
- **本地回环与凭据安全**：Hub（`127.0.0.1:18780`）与 Solver（`127.0.0.1:18781`）仅绑定回环地址；凭据仅放本机 `.env` 或底座隔离配置，严禁入 Git 或写入 `workstation` 配置。

## 2. 模块职责与已锁定版本

| 模块 | 目录 / 端口 | 职责与锁定版本 |
| --- | --- | --- |
| 控制中枢 | `hub/` · `127.0.0.1:18780` | 聚合状态探测、Webhook/Agent 承接、阶梯议价、运营增强、草稿管理、跨项目交接、静态托管 `web/dist` |
| 轻量控制台 | `web/`（构建至 `web/dist`） | 基于 `ui-starter` 的单页管理界面，使用中性业务语义，内置卖家受保护常驻提示 |
| 独立滑块服务 | `solver/` · `127.0.0.1:18781` | Python 独立环境（`uv.lock`），HMAC 鉴权，自动滑块失败时唤起本机桌面浏览器人工接管 |
| 卖家运营底座 | `runtime/native/ydisks-xianyu-helper/` | `Christ9038/Ydisks-Xianyu-Helper v1.1.1`（Windows 单二进制 + SQLite + `ydxianyu-cli.exe`） |
| 市场监控底座 | `runtime/native/ai-goofish-monitor/` | `Usagi-org/ai-goofish-monitor 2.5`（Python 3.12 独立 `.venv`） |
| 程序化上架 CLI | `runtime/native/goofish-cli/` | `fancyboi999/goofish-cli v0.10.0`（commit `2cfc6793591a`；CLI 入口为 `goofish.exe`，`goofish-cli.exe` 为 MCP 入口） |

## 3. 核心 API 契约（`127.0.0.1:18780`）

- **健康与能力**：`GET /api/v1/health`、`GET /api/v1/capabilities`、`GET /api/v1/status`
- **市场监控**：`POST /api/v1/webhooks/monitor`、`GET /api/v1/monitor/events`
- **卖家运营**：`POST /api/v1/agent/ydisks`（Bearer 鉴权）、`POST /api/v1/webhooks/seller`（HMAC 签名校验）、`GET /api/v1/seller/events`
- **阶梯议价**：`GET /api/v1/pricing/rules`、`POST /api/v1/pricing/rules`（Bearer 鉴权）
- **运营增强**：`GET /api/v1/ops/alerts`、`GET /api/v1/ops/followups`
- **验证协助**：`POST /api/v1/captcha/solve`
- **草稿与上架**：`GET /api/v1/listings/drafts`、`POST /api/v1/listings/drafts`、`POST /api/v1/listings/drafts/from-handoff`、`POST /api/v1/listings/drafts/:id/prepare`、`POST /api/v1/listings/drafts/:id/publish`
- **跨项目交接**：`GET /api/v1/handoffs`、`POST /api/v1/handoffs`（按 `handoff_id` 去重、`revision` 单调递增）

## 4. 关键实机校准决策

- **`goofish-cli` 探针缓存**：`goofish.exe` 冷启动约 4.4s，适配层采用单飞合并 + 60s TTL 缓存，并在 Hub 启动后异步预热，防止 `/api/v1/status` 超时。
- **滑块并发锁**：`solver/` 采用 `threading.Lock` 替代跨事件循环的 `asyncio.Lock`，避免高并发请求下事件循环冲突。
- **默认安全护栏**：`XY_PRICING_ENABLED=false`、`XY_RATE_FOLLOWUP_ENABLED=false`、`XY_RATE_FOLLOWUP_DRY_RUN=true`、`XY_LISTING_LIVE_PUBLISH_ENABLED=false`，未完成真实事件校准前绝不触发真实写入。
