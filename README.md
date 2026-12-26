# xianyu

个人闲鱼全链路运营中枢：聚焦「虚拟资料自动发货 + 选品捡漏监控」，以锁版本开源底座搭配极薄自研中枢（监听 `127.0.0.1:18780`）与本地轻量控制台，实现单入口纳管进 `workstation` 并预留标准跨项目交接能力。

## 核心能力规划

- **市场监控与选品捡漏**：基于 `Usagi-org/ai-goofish-monitor`（Tag `2.5`），独立小号采集 + AI 筛选 + Webhook 推送至中枢。
- **卖家运营与虚拟资料交付**：基于 `Christ9038/Ydisks-Xianyu-Helper`（`v1.1.1`），覆盖多账号、卡密／网盘发货、每日擦亮、自动评价、求小红花与外部 Agent 回调。
- **上架连接与滑块兜底**：接入 `fancyboi999/goofish-cli`（`v0.10.0`）与独立 `slider-solver`（`127.0.0.1:18781`，自动过滑块 + 本机桌面人工接管）。
- **本地控制台与工作台纳管**：基于 `ui-starter` 的轻量控制台（`web/`，构建后由 Hub 在 `http://127.0.0.1:18780/` 同源托管），单入口登记至 `workstation`，并按标准交接信封与 `images`、`jisu` 联动。

## 当前状态

已完成 Phase 1 / Phase 2 后端闭环、`goofish-cli v0.10.0` 实机校准、开箱 `.env` 自动加载与只读自检、本地 `web/` 控制台以及 `workstation` 纳管登记；待按需填入真实账号 Cookie 并按实机清单灰度开启生产开关。

## 快速开始

```bash
# 1. 复制环境变量模板（按需填写本机密钥，严禁提交 .env）
cp .env.example .env

# 2. 运行离线体检（核对工具链、三底座路径、安全开关与回环端口，绝不泄露密钥）
powershell -ExecutionPolicy Bypass -File runtime/native/doctor.ps1

# 3. 启动 Hub 中枢并托管本地控制台（自动读取 .env，仅监听 127.0.0.1:18780）
powershell -ExecutionPolicy Bypass -File runtime/native/start-hub.ps1

# 4. 按需启动独立滑块服务（Windows 原生，自动读取 .env，仅监听 127.0.0.1:18781）
powershell -ExecutionPolicy Bypass -File runtime/native/start-solver.ps1

# 5. 构建前端控制台（修改 web/ 后执行）
npm --prefix web run build

# 6. 运行全量离线测试
node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs tests/hub-env-doctor-static.test.mjs
uv --project solver run pytest solver/tests/test_solver.py
```

## 相关文档

- [项目规范](AGENTS.md)
- [项目进度与验证](ROADMAP.md)
- [变更记录](CHANGELOG.md)
- [现行架构文档](docs/architecture/xianyu-hub-architecture.md)
- [开源生态调研与持续跟踪台账](docs/architecture/oss-tracking.md)
- [实机上线 5 分钟核对清单](docs/guides/live-onboarding-checklist.md)
- [虚拟资料阶梯议价示例模板](docs/templates/pricing-rules.example.json)
