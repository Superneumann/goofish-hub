# Changelog

本项目演进记录（供人工查阅及 `workstation` `#tech` 技术档案自动采集）。

## [0.3.1] - 2026-12-28

### Changed
- 按 `ui-starter` 审美规范重构 `web/` 控制台：同步冷灰画布（`#f4f6fa`）、理性靛蓝主色（`#4d5ce5`）、四态软底语义色与暗色看图画布（`#0f172a`），引入 `StatusBadge`、`ImageFrame`、`web/DESIGN.md` 并更新 `AGENTS.md` 规范约束。
- 业务面板全面消除零散硬编码色值，采用 `.callout-accent` 左竖线提示条与 `StatusBadge`；草稿箱支持网格/列表双视图切换与大图预览弹窗；主骨架侧栏收敛至 `224px` 并新增可按 `Escape` 退出的全屏专注模式。
- 新增 `tests/web-design-spec.test.mjs` 规范与构建产物自动化校验。

## [0.3.0] - 2026-12-26

### Added
- 新增轻量本地 Web 控制台（`web/`，基于 `D:\projects\ui-starter` 的 React 19 + Tailwind CSS v4 + shadcn/ui + TanStack Table 模板），由 `xianyu-hub` 在 `http://127.0.0.1:18780/` 同源托管，提供运行状态总览（含卖家受保护常驻提示）、阶梯议价规则管理、上架草稿箱与 `--dry-run` 预览、监控/卖家事件流、告警与评价跟进台账、跨项目交接视图。
- 新增零依赖 `.env` 加载模块（`hub/src/env.mjs`），并在 `hub/src/index.mjs`、`runtime/native/start-hub.ps1`、`runtime/native/start-solver.ps1` 中支持自动安全加载（系统环境变量优先、严禁日志泄露值）。
- 新增只读离线自检脚本（`scripts/doctor.mjs` 与 `runtime/native/doctor.ps1`），自动核对工具链、`.env` 安全边界、三底座与 `solver/` 就绪态以及回环端口存活。
- 新增虚拟资料业务预制模板（`docs/templates/pricing-rules.example.json`、`docs/templates/ops-followup-templates.example.json`）与实机上线 5 分钟核对清单（`docs/guides/live-onboarding-checklist.md`）。
- 正式沉淀现行架构文档（`docs/architecture/xianyu-hub-architecture.md`）并完成 `workstation` 项目预设登记。

### Changed
- `hub/src/server.mjs` 支持只读托管 `web/dist` 静态控制台与 SPA 路由回退，并对原始请求路径与规范化路径双重拦截目录穿越。

## [0.2.1] - 2026-12-26

### Changed
- 在 `runtime/native/goofish-cli/` 按官方 `uv.lock` 锁定安装 `fancyboi999/goofish-cli v0.10.0`（commit `2cfc6793591a`）。
- 校准 `hub/src/adapters/listing-adapter.mjs` 实机命令与参数映射：明确区分 CLI 可执行文件 `goofish.exe` 与 MCP 入口 `goofish-cli.exe`，补齐单图循环上传、`--dry-run` 离线预览以及单飞 + 60s TTL 探针缓存与启动预热。

## [0.2.0] - 2026-12-23

### Added
- 完成 Phase 2 全量闭环：`PricingAgentService`（意图分类 + 阶梯议价 + 底价护栏 + LLM 降级规则兜底）、`OpsEnhancer`（评价跟进防重台账 + 擦亮/风控告警归集）、`ListingDraftService` 与 `ListingAdapter`、`CaptchaSolverAdapter` 及统一命名空间状态存储。
- 新增 Windows 原生独立滑块兜底服务 `solver/`（`127.0.0.1:18781`，HMAC 鉴权、Playwright 自动轨迹 + 本机桌面人工接管兜底、线程锁串行保护）。

## [0.1.0] - 2026-12-20

### Added
- 完成项目骨架初始化与 11 个闲鱼开源生态项目调研台账（`docs/architecture/oss-tracking.md`）。
- 完成 Phase 1 最小可用闭环：`hub/` 零依赖 Node.js 控制中枢（`127.0.0.1:18780`）、`MonitorAdapter`、`SellerAdapter`、`HandoffService`、`RuntimeStatusService` 及 `runtime/native/` 锁版本底座（`Ydisks-Xianyu-Helper v1.1.1`、`ai-goofish-monitor 2.5`）。
