# xianyu 项目规范

## 项目定位与核心功能

个人闲鱼全链路运营中枢（`127.0.0.1:18780`），采用「锁版本开源底座 + 自研 Node.js/TypeScript 薄壳中枢（Hub）+ 独立 Python 滑块与 CLI 辅助」架构，覆盖虚拟资料自动发货与选品捡漏监控。

- 市场监控与 AI 选品（`Usagi-org/ai-goofish-monitor`）
- 卖家多账号运营、自动发货、擦亮／评价／求小红花（`Christ9038/Ydisks-Xianyu-Helper`）
- 程序化上架与 MCP 扩展（`fancyboi999/goofish-cli`）与独立滑块兜底（`slider-solver`）

## 核心目录结构

```text
xianyu/
├── docs/                  # 现行架构、上线清单、业务模板与阶段方案
│   ├── architecture/      # 现行架构真源与开源生态台账
│   ├── guides/            # 实机上线核对清单
│   ├── templates/         # 虚拟资料阶梯议价与运营跟进示例模板
│   └── plans/             # 阶段设计方案与实施计划
├── hub/                   # 自研极薄控制中枢、适配层与静态托管
├── web/                   # 基于 ui-starter 的本地轻量控制台（构建至 web/dist）
├── scripts/               # 离线只读自检等工程脚本
├── solver/                # 独立滑块兜底服务
└── runtime/               # 开源底座锁版本运行配置与隔离目录（不含凭据）
```

## 文档入口

- 项目说明与使用手册：`README.md`
- 当前进度与验证快照：`ROADMAP.md`
- 版本变更记录：`CHANGELOG.md`
- 现行架构真源：`docs/architecture/xianyu-hub-architecture.md`
- 开源生态调研与跟踪台账：`docs/architecture/oss-tracking.md`
- 实机上线核对清单：`docs/guides/live-onboarding-checklist.md`

## 约定与注意事项

- 绝不在开源底座源码中直接写业务：定制逻辑全部落在 `hub/` 薄适配层中，上游升级只换锁定版本与适配层验证。
- 进程生命周期隔离：`hub/` 与卖家引擎进程分离，改写或重启 `hub/` 严禁连带重启 `Ydisks-Xianyu-Helper`。
- 代码单真源：增量运营、趋势与风控能力统一复用 `hub/` 既有控制面与 `data/hub/` 状态账本，不并行新建第二套同职责服务。
- 外部样本与落盘卫生：新增或调整外部页面／扩展／CLI 解析逻辑时，先将脱敏真实样本固化至 `fixtures/` 并配离线单测（测试仅用相对路径）；`data/hub/` 下账本与队列的异步落盘须保持串行写锁防并发覆盖，依赖异常、探活超时或校验未通过时按 fail-closed 拒派，不降级污染主号。
- 若后续引入或改造 Web 控制台，统一基于 `D:\projects\kits\ui-starter` 同步演进；写 UI 前必须先读 `web/DESIGN.md` 与 `web/COMPONENTS.md`，颜色/语义态一律走 `src/index.css` CSS 变量与 `<StatusBadge />` / `<ImageFrame />`，缺基础件优先用 `shadcn` CLI 拉取，严禁手写基础控件、裸 `<table>` 或零散硬编码色值。

## 项目红线

- 严禁同一闲鱼账号同时挂载两套 WebSocket／轮询程序；监控采集必须使用独立小号 Cookie，与卖家主号物理隔离。
- 有账号登录时严禁频繁重启卖家引擎，避免高频申请登录凭证触发平台风控。
- 所有管理面板、Hub API 与滑块服务默认仅绑定 `127.0.0.1`；Cookie、Token、代理密码与 API Key 严禁入库或写入 `workstation` 配置文件。
- 开源底座严格锁定明确 Release Tag 或 `uv.lock`，严禁使用 `latest`。
- 运行模式切换约束：`runtime/native/`（单二进制 + `uv` 隔离）与 `runtime/wsl-compose/`（WSL2 原生 Docker Engine）可并排维护并共用 `127.0.0.1` 约定端口，但切换对比时**必须先彻底停止旧运行环境中的对应账号进程**，严禁同一账号在原生与容器两套环境同时在线；`slider-solver` 统一保留在 Windows 原生侧运行，便于按需弹出桌面浏览器人工接管。

## 已实测硬坑清单（禁止破坏）

- `hub/src/config.mjs` 的 `solver.baseUrl` 强制校验仅允许 loopback（`127.0.0.1` / `localhost` / `::1`）与 `http:` / `https:`，非法值直接抛 `INVALID_CONFIG`，不得放宽。
- 后续通过真实抓包、扩展样本或实机日志实锤的闲鱼字段陷阱、假零值与风控错误码，统一补录于本节并关联对应 `fixtures/` 样本与单测。

## 无感反馈与底座反哺记录

- 本地账本与趋势数据落盘：`data/hub/`（含 `data/hub/trends/` 趋势账本与 `pricing-rules.json`），均不入 Git；运行时业务状态集中落盘于此。
- 待评估下沉底座的共性能力：滑块兜底服务边界、风控熔断与串行写锁机制（第 2 个项目复现同类问题时再抽离至通用底座，通用告警／日志优先复用 `D:\projects\kits\notify-kit` 与 `log-kit`）。

## 常用命令与验证

启动 Hub 中枢（仅监听 `127.0.0.1:18780`，不连带启停卖家引擎）：

```bash
node hub/src/index.mjs
# 或：powershell -ExecutionPolicy Bypass -File runtime/native/start-hub.ps1
```

定向单元测试与 HTTP 集成测试：

```bash
node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs tests/hub-env-doctor-static.test.mjs
powershell -ExecutionPolicy Bypass -File runtime/native/doctor.ps1
npm --prefix web run build
```
