# 闲鱼个人运营中枢架构方案草案

- **状态**：已归档参考（2026-12-26；Phase 1 / Phase 2 已落地，现行正式架构请以 [xianyu 运营中枢现行架构](../architecture/xianyu-hub-architecture.md) 为准）
- **关联台账**：[开源生态调研与持续跟踪台账](../architecture/oss-tracking.md)
- **目标定位**：以「锁版本开源底座 + 自研极薄业务中枢（Hub）+ 独立滑块兜底服务」快速搭建个人闲鱼全链路运营系统，支持上游平滑升级、低风险纳管进 `workstation`，并预留与 `images`、`jisu` 及其他项目的标准化交接能力。

---

## 一、设计原则与核心约束

1. **绝不在上游源码中写业务**：不 Fork 改造开源主程序内部代码，所有定制逻辑（议价策略、监控转上架、跨项目交接、统一聚合接口）全部落在自研薄壳（Hub）中，保证上游发版时只换 Tag 不解冲突。
2. **契约先行、底盘可换**：Hub 内部通过标准化 Adapter 隔离各开源底座；即使未来把 `Ydisks-Xianyu-Helper` 替换为 `xianyu-auto-reply-fix` 或第三方「闲管家」开放 API，上层页面、`workstation` 和关联项目均无感。
3. **风控隔离优先**：
   - **账号隔离**：监控抓取（`ai-goofish-monitor`）固定使用独立小号 Cookie，卖家运营（`Ydisks-Xianyu-Helper`）使用主卖号，严禁同一账号同时挂载两套 WebSocket／轮询程序。
   - **进程生命周期隔离**：`Ydisks-Xianyu-Helper` 有账号在线时严禁频繁重启（每次重启会重新申请登录凭证，高频易触发风控）；Hub 胶水服务与卖家核心进程彻底分离，改写 Hub 代码或重启 Hub 不影响卖家引擎长连接。
4. **安全与本地边界**：所有管理面板、Hub API 与远程过滑块服务默认仅绑定 `127.0.0.1`；Cookie、Token、大模型 API Key 仅放本机 `.env` 或系统凭据，严禁进入 Git 仓库或 `workstation` 项目配置文件。

---

## 二、总体分层架构

```mermaid
flowchart TB
    subgraph External["外部调用方与协作项目"]
        WS["workstation 个人工作台<br/>(项目启停 / 健康态 / #tech / 交接视图)"]
        IMG["images 生图工作台<br/>(批量商品主图)"]
        JISU["jisu 选品平台<br/>(选品与商品资料)"]
        AGENT["本地 AI Agent<br/>(MCP / CLI 调用)"]
    end

    subgraph Hub["自研极薄中枢 xianyu-hub (127.0.0.1:18780)"]
        API["统一控制与聚合 API / 轻量控制台"]
        HO["HandoffService<br/>(对齐 workstation 交接契约)"]
        PA["PricingAgentService<br/>(多专家路由 + 阶梯议价<br/>借鉴 XianyuAutoAgent)"]
        OPS["OpsEnhancer<br/>(评价感谢跟进 / 告警归集 / 节流策略)"]
        subgraph Adapters["薄适配层 (随时可替换)"]
            MA["MonitorAdapter"]
            SA["SellerAdapter"]
            LA["ListingAdapter"]
            CA["CaptchaSolverAdapter"]
        end
    end

    subgraph Runtime["锁版本开源底座与独立工具 (独立生命周期)"]
        MON["ai-goofish-monitor (v2.5)<br/>独立小号 · 定时监控 + AI 筛选"]
        YD["Ydisks-Xianyu-Helper (v1.1.1)<br/>主卖号常驻 · 客服/发货/擦亮/评价/小红花"]
        CLI["goofish-cli (v0.10.0)<br/>按需短任务 · 发布/传图/类目/MCP"]
        SOLVER["slider-solver 独立滑块服务<br/>借鉴 xianyu-auto-reply-fix<br/>Playwright + DrissionPage + 人工接管"]
    end

    WS -->|"单入口纳管 & 只读交接"| API
    IMG -->|"handoff 清单 / result_refs"| HO
    JISU <-->|"选品与情报双向交接"| HO
    AGENT -->|"MCP / CLI"| CLI
    AGENT -->|"API / CLI"| API

    MON -->|"Webhook 推送"| MA
    YD <-->|"外部 Agent 协议 v1 / 事件推送 / ydxianyu-cli"| SA
    SA --> PA
    SA --> OPS
    LA -->|"JSON CLI 调用"| CLI
    LA -->|"模板/Excel 导入"| YD
    CA -->|"HMAC 鉴权 HTTP"| SOLVER
    MON -.->|"遇 punish 触发"| CA
    YD -.->|"遇风控告警人工/滑块协助"| OPS
```

---

## 三、细碎运营功能吸收与落地设计

结合对 `Ydisks-Xianyu-Helper` 与 `GuDong2003/xianyu-auto-reply-fix` 源码的逐项核对，4 项高频细碎运营能力按 **「能复用原生绝不重造，缺口能力独立补齐」** 的原则拆分：

### 1. 自动擦亮（原生复用 + 中枢监控）

- **底层执行**：直接启用 `Ydisks-Xianyu-Helper` 原生的「账号自动任务 -> 按北京时间每日擦亮」，享受其内置幂等记录与**风控后账号级自动暂停阻断**。
- **Hub 增强**：汇总各账号每日擦亮成功／失败／风控暂停状态，在统一概览页呈现，并将连续失败或风控阻断事件推送至告警渠道。

### 2. 自动评价 + 评价后感谢跟进（原生复用 + 事件补齐）

- **底层执行**：启用 `Ydisks-Xianyu-Helper` 原生的「确认收货自动评价」「评价后赠品」与「超时未评价提醒」。
- **吸收 `xianyu-auto-reply-fix` 增强项**：在 Hub 的 `OpsEnhancer` 中订阅 `Ydisks` 的带签名 Agent 订单／评价事件，补齐类似 `auto_rate_task.py` 中的 **评价后感谢跟进（`rate_followup`）** 与可配置冷却窗口（如每单仅触发一次、支持自定义感谢文案与复购引导）。

### 3. 自动求小红花（原生复用）

- **底层执行**：直接启用 `Ydisks-Xianyu-Helper` 原生的「每单一次自动求小红花」与幂等保护，共用其账号级 MTOP 节流和风控熔断，不在外部再重复调用 MTOP 写接口，最大化降低风控面。

### 4. 远程／独立过滑块服务（核心新增，吸收自 `xianyu-auto-reply-fix`）

`Ydisks` 自带本地浏览器滑块能力，但监控抓取（`ai-goofish-monitor`）与跨机器／无头环境遇到 `punish` 验证链接时，仍需要一套统一的解滑块与人工接管通道。参考 `xianyu-auto-reply-fix` 的 `api_captcha_remote.py`，将其抽离为**独立轻量模块 `slider-solver`**：

- **接口契约**：
  - 路由：`POST /api/captcha/slider-solve`（默认仅监听 `127.0.0.1` 内部端口，不暴露公网）
  - 鉴权：Header 或请求体携带 `secret_key`，服务端以 `hmac.compare_digest` 校验本机环境变量 `XY_SLIDER_REMOTE_SECRET`
  - 入参：`url`（punish 目标链接）、`account_id`（仅脱敏别名）、`browser_timeout`（默认 60s）、`mode`（`auto` / `manual_fallback`）
  - 出参：`{ success, status: "solved" | "need_manual" | "timeout" | "failed", cookies_patch?, message }`
- **双阶段兜底策略**：
  1. **阶段一（自动尝试）**：以 Playwright 为主、DrissionPage 为兜底执行拟人轨迹滑动，严格限制单账号冷却与重试次数（失败即停，避免死循环加重处罚）。
  2. **阶段二（人工无痛接管）**：自动失败时，在主人本机桌面按需唤起可见浏览器窗口（`show_browser: true`）并发送桌面／企微／飞书提醒，人工顺手划完即自动回收凭证继续流程；绝不将 VNC/noVNC 端口裸露公网。

### 5. 多专家阶梯议价（吸收自 `XianyuAutoAgent`）

- 不运行 `XianyuAutoAgent` 进程，而是将其核心「意图分类 -> 议价专家／技术咨询专家／常规客服」路由逻辑与阶梯底价规则实现在 Hub 的 `PricingAgentService` 中。
- 通过 `Ydisks-Xianyu-Helper` 原生的 **外部 HTTP Agent 协议（v1）** 挂接：买家未命中关键词时，`Ydisks` 将合并后的买家消息与本地订单阶段转发给 Hub -> Hub 结合商品底价配置与历史轮次返回回复文本／图片 -> Hub 异常时由 `Ydisks` 自动回退内置 AI 或默认回复，保障 7x24 不掉线。

---

## 四、对接 `workstation` 方案

严格遵循 `D:\projects\workstation` 现行规范（`workstation-structure.md`、`project-profile.mjs`、`project-presets.mjs`）：

### 1. 单一项目卡片纳管

在 `workstation` 中将本项目登记为一个独立的 `local` 项目，不把底层多个开源仓库拆散成多张卡片：

- **建议端口**：`127.0.0.1:18780`（与现有 `workstation:4173`、`images:3456`、`jisu:18768` 错开）
- **配置边界**：只登记 `id`、`name`、`kind: "local"`、`workingDirectory`、`command`、`args`、`openTarget: "http://127.0.0.1:18780/"` 与 `ossReview`；**绝不保存闲鱼 Cookie、代理密码或模型 API Key**。
- **启动语义解耦（防误重启风控）**：
  - `workstation` 的启停按钮默认只控制 **Hub 中枢服务**；
  - Hub 控制台内部以独立受控卡片展示「监控底座」「卖家核心」「滑块服务」的运行与健康态；对 `Ydisks` 卖家引擎提供显式「受保护常驻」提示，**默认不随 Hub 重启而重启**，仅在主人显式确认时才执行启停或升级。

### 2. 中性语义与 `#tech` 技术档案对接

- Hub 对外返回的状态与能力清单只使用中性业务语义（`monitor` 市场监控、`seller_ops` 卖家运营、`listing` 商品上架、`captcha_assist` 验证协助、`handoff` 跨项目交接），不在 `workstation` 展示层硬编码 `Ydisks`、`Playwright` 等实现名。
- 项目根目录维护规范的 `ROADMAP.md` 与 `CHANGELOG.md`，配合卡片中的 `ossReview`，让 `workstation` 的 `#tech` 页自动采集演进记录并支撑每季度开源依赖巡检。

---

## 五、跨项目对接契约（对接 `images`、`jisu` 及未来项目）

完全对齐 `workstation/docs/architecture/project-handoff-contract.md` 的候选逻辑契约，**项目间只传递交接记录与产物引用，不互连数据库、不复制大文件、不共享凭据**。

### 1. 标准交接信封（Handoff Envelope）

所有出入本项目的跨项目任务均采用同一数据结构：

```json
{
  "handoff_id": "ho_20261220_0001",
  "source_project_id": "images",
  "target_project_id": "xianyu",
  "status": "succeeded",
  "revision": 2,
  "updated_at": "2026-12-20T13:30:00+08:00",
  "result_refs": [
    "file:///D:/projects/images/outputs/batch-20261220/manifest.json"
  ],
  "summary": "生成闲鱼商品主图 6 张与详情图 3 张",
  "error": null
}
```

- **幂等与乱序保护**：按 `handoff_id` 去重，以 `revision` 单调递增判定新旧（不靠 `updated_at` 排序），非法或缺失状态按 `unknown`/`invalid` 显式标记而不静默丢弃。
- **双轨本地传输**：
  - **实时触发轨**：本机 `127.0.0.1:18780/api/v1/handoffs`（JSON HTTP API，供脚本或项目间即时推送）。
  - **批次与只读审计轨**：写入本机数据目录的标准化交接 JSON 文件（原子重命名写入），便于 `workstation` 后续直接以只读方式聚合展示跨项目交接流转。

### 2. 预留的 3 条典型跨项目链路

- **`images` -> `xianyu`（视觉素材直通铺货）**：`images` 批量生成商品主图／规格图后输出带 `result_refs` 的交接清单 -> Hub 读取图片清单并结合商品文案模板，生成草稿，经主人确认后通过 `goofish-cli` 或 `Ydisks` 资源库批量发布。
- **`jisu` <-> `xianyu`（选品与市场行情互喂）**：`jisu` 的选品结果可作为商品草稿交接给 `xianyu` 上架测试；反之，`ai-goofish-monitor` 捕获的热门低价／高热度品类信号经 Hub 清洗汇总后，可作为情报交接包反哺 `jisu` 或自媒体内容选题。
- **未来任意新项目 <-> `xianyu`**：只需按上述标准交接信封和 `127.0.0.1` HTTP 接口接入，无需改造闲鱼底层任何开源底座。

---

## 六、建议技术栈与分阶段落地路线

### 技术栈建议

- **Hub 中枢与适配层**：推荐 **Node.js + TypeScript**（与 `workstation`、`jisu`、`images` 同栈，复用同一套开发／测试／跑批工作流，未来补前端控制台可直接用本地母库 `D:\projects\ui-starter` 同步 React + Tailwind + shadcn/ui）。
- **独立滑块服务 & CLI 自动化**：保持 **Python** 独立轻量环境（直接复用 Playwright / DrissionPage 与 `goofish-cli`，与 Hub 通过本地 HTTP / JSON 子进程通信）。
- **开源底座双轨运行策略（先原生、后容器对比）**：
  - **轨道 A -- `runtime/native/`（Phase 1 首选）**：`Ydisks-Xianyu-Helper` 直接使用官方 Release Windows 单二进制 + 内置 SQLite（免 PostgreSQL 容器），`ai-goofish-monitor` 与 `goofish-cli` 使用本机 `uv` 按 `uv.lock` 锁死独立 `.venv`；零容器开销、省 2--4 GB 内存且最快出活。
  - **轨道 B -- `runtime/wsl-compose/`（后续平行对比）**：在 WSL2 内使用原生 Docker Engine + Compose（不装 Docker Desktop），锁定明确 Tag 运行，供稳定后对比内存占用、升级回滚速度与隔离性。
  - **双轨切换与滑块硬约束**：两套轨道只将服务暴露到 `127.0.0.1` 的同一约定端口，对 `hub/` 与 `workstation` 透明；但**切换测试时必须先彻底停止旧环境中对应账号的进程**（严禁同一账号在两套环境同时挂载 WebSocket 或短时间重复重登），且 **`slider-solver` 统一固定在 Windows 原生侧运行**，确保需要人工过滑块时能直接弹出桌面浏览器接管。

### 分阶段实施计划

- **Phase 0：拍板与标准初始化**
  - 确认项目命名、首期主场景、Docker vs 原生运行方式；按 `project-init.md` 初始化 `AGENTS.md`、`README.md`、`ROADMAP.md`、`.gitignore` 与 Git 仓库，并在 `workstation` 登记卡片与 `ossReview`。
- **Phase 1：最小可用闭环（MVP）**
  - 锁版本跑通 `Ydisks-Xianyu-Helper`（多账号、发货模板、开启原生擦亮／评价／求小红花）与 `ai-goofish-monitor`（独立小号、配置 Webhook 指向 Hub）；
  - 搭建 `xianyu-hub`（`127.0.0.1:18780`）：接收监控 Webhook、承接 `Ydisks` Agent 事件、提供统一健康检查与状态聚合接口，打通 `workstation` 一键拉起与状态观测。
- **Phase 2：AI 议价 + 远程滑块 + CLI/MCP 上架**
  - 上线 `PricingAgentService` 接入 `Ydisks` 外部 HTTP Agent v1；
  - 落地独立 `slider-solver` 滑块服务（自动 + 本机人工接管）与评价感谢跟进（`rate_followup`）；
  - 接入 `goofish-cli`（锁定 `v0.10.0`），打通程序化传图、类目识别与上架草稿流。
- **Phase 3：跨项目交接与轻控制台**
  - 落地标准 `HandoffService`，跑通第一条真实跨项目链路（优先 `images` -> `xianyu` 或 `ai-goofish-monitor` -> 选品情报）；
  - 按需用 `D:\projects\ui-starter` 生成聚合看板 UI。

---

## 七、待拍板事项（确认后即可开工）

1. **项目正式名称与目录**：当前目录为 `D:\projects\xainyu`（拼写为 `xainyu`），后续登记到 `workstation` 与跨项目交接时，是统一更正为 `xianyu`（或新建 `xianyu` 目录），还是沿用 `xainyu`？
2. **首期 MVP 优先链路**：Phase 1 是「监控 + 卖家运营」两条同时拉起，还是先集中跑通其中一条（例如先跑卖家自动发货与擦亮／评价／求小红花，或先跑监控选品）？
3. **开源底座运行方式**：更偏好 **Docker Compose 锁版本容器**（最稳、最方便升级回滚），还是 **Windows 原生进程／二进制**（省去开 Docker Desktop）？
4. **跨项目记忆库同步**：项目正式初始化后，是否同步在 `D:\Obsidian\AgentMemory\projects\` 新增本项目路标卡片？
