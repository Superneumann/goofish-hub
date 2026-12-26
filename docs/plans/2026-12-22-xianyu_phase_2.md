# xianyu Phase 2（AI 议价、独立滑块、评价跟进与 CLI 上架）开发计划

状态：已完成

> 协作纪律：每次会话仅领取 1--2 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 2 次未过立即停止并回流主控。
> 项目红线：`hub/` 维持零外部依赖 Node.js ESM（`.mjs`）；所有服务默认仅绑定 `127.0.0.1`；严禁改动开源底座源码；改写或重启 `hub/` 严禁连带重启 `Ydisks-Xianyu-Helper`；严禁同一闲鱼账号同时挂载两套程序；`solver/` 固定留在 Windows 原生侧运行且严禁暴露 VNC/noVNC；Cookie、Token、代理密码与 API Key 严禁入库或写入 `workstation` 配置。

---

## Module 1 [Wave 1]：配置存储扩展、外部薄适配底座与 `solver/` 工程骨架

- **涉及文件路径**：
  - `hub/src/config.mjs`（既有文件，具体行数与 `loadHubConfig` 行号区间 `[未核实]`）
  - `.env.example`（既有文件，现有键名列表 `[未核实]`）
  - `hub/src/store.mjs`（既有文件，具体行数与 `createJsonStore` 行号区间 `[未核实]`）
  - `hub/src/services/llm-client.mjs`（新建）
  - `hub/src/adapters/captcha-solver-adapter.mjs`（新建）
  - `hub/src/adapters/listing-adapter.mjs`（新建）
  - `solver/pyproject.toml`（新建）
  - `solver/src/config.py`（新建）
  - `solver/src/auth.py`（新建）
- **接口契约**：
  - **`hub/src/config.mjs`**：在既有 `loadHubConfig(env = process.env)` 返回对象中增量扩展（原字段保持向后兼容，原默认开关状态 `[未核实]`）：
    - `llm: { baseUrl: string, apiKey: string, model: string, timeoutMs: number }`（默认 `timeoutMs = 8000`，支持通过 `.env` 指向 DeepSeek / MiniMax / 远期 Meta Model API `https://api.meta.ai/v1`，未配置 `baseUrl` 或 `apiKey` 时 `available = false`）
    - `pricing: { enabled: boolean, rulesPath: string, maxRounds: number, llmFallbackToRule: boolean }`（**生产默认开关：`XY_PRICING_ENABLED=false`**，关闭时提前 `return` 透传回退 `Ydisks` 内置 AI）
    - `ops: { rateFollowupEnabled: boolean, rateFollowupDryRun: boolean, rateFollowupCooldownSec: number, ydisksApiToken: string, alertWebhookUrl: string }`（**生产默认开关：`XY_RATE_FOLLOWUP_ENABLED=false`、`XY_RATE_FOLLOWUP_DRY_RUN=true`**，防止未校准前误发消息；`ydisksApiToken` 与 `alertWebhookUrl` 绝不打印日志）
    - `solver: { baseUrl: string, secret: string, timeoutMs: number }`（默认 `baseUrl = "http://127.0.0.1:18781"`，强校验仅允许 `127.0.0.1` / `localhost` / `::1`，否则抛配置错误；默认 `timeoutMs = 65000`）
    - `listing: { goofishBin: string, livePublishEnabled: boolean, cliTimeoutMs: number }`（**生产默认开关：`XY_LISTING_LIVE_PUBLISH_ENABLED=false`**，仅允许草稿/预览/导出）
  - **`hub/src/store.mjs`**：在既有 `createJsonStore(dataDir)` 基础上增量暴露：
    - `readState(namespace: string, fallbackValue: unknown): Promise<unknown>`
    - `writeState(namespace: string, value: unknown): Promise<void>`
    - `updateState(namespace: string, updater: (current: unknown) => unknown, fallbackValue: unknown): Promise<unknown>`
    - 约束：`namespace` 严格校验 `/^[a-z0-9_-]{1,64}$/` 防止路径穿越；按 `namespace` 维护独立内存串行队列防止并发写竞态；临时文件 + `rename` 原子落盘；损坏 JSON 时记录错误并抛出可识别异常（不静默覆盖原始损坏文件）；禁止在请求链路中使用同步 `fs.*Sync` 阻塞事件循环（测试初始化除外）。
  - **`hub/src/services/llm-client.mjs`**：
    - `createOpenAiCompatibleClient({ baseUrl, apiKey, model, timeoutMs = 8000, fetchImpl = fetch })` -> `{ isConfigured(), completeChat({ messages, temperature?, maxTokens?, responseFormat? }) -> Promise<{ text: string, model: string, usage?: object }> }`
    - 约束：仅用 Node.js 内置 `fetch` + `AbortSignal.timeout(timeoutMs)`；未配置时提前 `return` 或抛 `LLM_NOT_CONFIGURED`；超时、网络错误、非 `2xx`、空内容或非法 JSON 抛带 `code`（`LLM_TIMEOUT` / `LLM_HTTP_ERROR` / `LLM_INVALID_RESPONSE`）的脱敏错误，严禁在错误对象或日志中包含 `apiKey`、`Authorization` 头或完整原始响应体。
  - **`hub/src/adapters/captcha-solver-adapter.mjs`**：
    - `createCaptchaSolverAdapter({ baseUrl, secret, timeoutMs = 65000, fetchImpl = fetch })` -> `{ probeHealth(timeoutMs = 800), requestSolve({ url, accountId, browserTimeout = 60, mode = "manual_fallback" }) -> Promise<{ success: boolean, status: "solved" | "need_manual" | "timeout" | "failed" | "unavailable", cookies_patch?: object, message: string }> }`
    - 约束：强校验 `baseUrl` 仅限 loopback；未配置 `secret` 时提前 `return { success: false, status: "unavailable", message: "solver_secret_missing" }`；校验 `url` 必须为 `http:`/`https:` 且 `accountId` 为脱敏别名（不含 Cookie/路径）；Header 发送 `X-Slider-Secret`（同时兼容契约约定 `[未核实]`）；请求超时或服务不可达返回 `status: "unavailable"`，不抛出未捕获异常阻断主流程。
  - **`hub/src/adapters/listing-adapter.mjs`**：
    - `createListingAdapter({ goofishBin, livePublishEnabled = false, cliTimeoutMs = 30000, execFileImpl })` -> `{ probeCli(), uploadMedia(filePaths), recommendCategory({ title, description }), publishItem(draft, { confirmed = false }), exportYdisksDraftRow(draft) }`
    - 约束：统一通过 `execFile`（禁用 `shell: true`）调用锁定 `v0.10.0` 的 `goofish-cli`；确切子命令参数与 JSON 输出格式在接入本地真实二进制前标注 `[未核实]` 并隔离在单处参数映射表；`publishItem` 当 `!livePublishEnabled || !confirmed` 时必须提前 `return` 拒绝并返回 `{ ok: false, code: "PUBLISH_NOT_CONFIRMED" }`；严禁在异常或返回值中泄露宿主绝对路径或凭据。
  - **`solver/pyproject.toml`、`solver/src/config.py`、`solver/src/auth.py`**：
    - 声明独立 Python 项目与锁依赖占位（依赖精确版本号 `[未核实]`，由 `uv.lock` 锁定）；`load_solver_config(env)` 强制校验 `host` 仅限 `127.0.0.1`，默认端口 `18781`，加载 `XY_SLIDER_REMOTE_SECRET`、`XY_SOLVER_COOLDOWN_SEC`（默认 `180`）、`XY_SOLVER_MAX_AUTO_RETRIES`（默认 `2`）、`XY_SOLVER_NOTIFY_WEBHOOK`；`verify_secret(provided: str | None, expected: str) -> bool` 使用 `hmac.compare_digest`，`expected` 为空时一律拒绝返回 `False`。
- **模块验收命令**：`node -e "Promise.all([import('./hub/src/config.mjs'),import('./hub/src/store.mjs'),import('./hub/src/services/llm-client.mjs'),import('./hub/src/adapters/captcha-solver-adapter.mjs'),import('./hub/src/adapters/listing-adapter.mjs')]).then(([c,s,l,ca,la])=>console.log(c.loadHubConfig().pricing.enabled, typeof s.createJsonStore, typeof l.createOpenAiCompatibleClient, typeof ca.createCaptchaSolverAdapter, typeof la.createListingAdapter))"`

- [x] **Task 1.1** [DS-Flash]：扩展 `hub/src/config.mjs` 与 `.env.example`，补齐 Phase 2 的 LLM、议价、评价跟进、滑块与 `goofish-cli` 配置加载及安全默认关闭开关（wave: 1, files: hub/src/config.mjs, .env.example, access: read=AGENTS.md,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md,docs/plans/2026-12-20-phase1-mvp.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 1.2** [DS-Flash]：扩展 `hub/src/store.mjs`，新增带命名空间白名单校验、按空间串行队列与原子重命名的 `readState` / `writeState` / `updateState` 方法（wave: 1, files: hub/src/store.mjs, access: read=AGENTS.md,docs/plans/2026-12-20-phase1-mvp.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 1.3** [DS-Flash]：新增零依赖 OpenAI 兼容模型客户端 `hub/src/services/llm-client.mjs`，支持按 `.env` 切换 DeepSeek / MiniMax / Meta Model API 并实现超时控制与密钥脱敏（wave: 1, files: hub/src/services/llm-client.mjs, access: read=AGENTS.md,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 1.4** [DS-Flash]：新增 `hub/src/adapters/captcha-solver-adapter.mjs` 与 `hub/src/adapters/listing-adapter.mjs` 薄适配层，分别实现 loopback HMAC 滑块请求与 `goofish-cli` `execFile` 受控封装（含人工确认护栏与 Mock 注入点）（wave: 1, files: hub/src/adapters/captcha-solver-adapter.mjs, hub/src/adapters/listing-adapter.mjs, access: read=AGENTS.md,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md,docs/architecture/oss-tracking.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 1.5** [DS-Flash]：初始化独立滑块模块 `solver/pyproject.toml`、`solver/src/config.py` 与 `solver/src/auth.py`，落实仅绑定 `127.0.0.1`、冷却配置与 `hmac.compare_digest` 鉴权（wave: 1, files: solver/pyproject.toml, solver/src/config.py, solver/src/auth.py, access: read=AGENTS.md,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：Hub 领域服务层与 `solver/` 滑块核心状态机（depends: Module 1）

- **涉及文件路径**：
  - `hub/src/services/pricing-agent.mjs`（新建）
  - `hub/src/services/ops-enhancer.mjs`（新建）
  - `hub/src/services/listing-draft-service.mjs`（新建）
  - `solver/src/engine.py`（新建）
- **接口契约**：
  - **`hub/src/services/pricing-agent.mjs`**：
    - `createPricingAgentService({ config, store, llmClient })` -> `{ upsertItemRule(rule), listItemRules(), getSessionState(sessionKey), evaluateReply(callbackPayload) -> Promise<{ handled: boolean, replyText?: string, intent?: "bargain" | "tech" | "general", round?: number, floorPrice?: number, offeredPrice?: number, degraded?: boolean, reason: string }> }`
    - 规则与护栏：
      - **生产默认关闭**：`!config.pricing.enabled` 时立即提前 `return { handled: false, reason: "pricing_disabled" }`。
      - 脏数据防御：缺失 `sessionId`/`buyerId` 或 `message` 为空时返回 `{ handled: false, reason: "invalid_payload" }`；`floorPrice <= 0` 或 `listPrice < floorPrice` 在写入规则时直接抛 `400 INVALID_PRICE_RULE`。
      - 多专家意图路由（吸收 `XianyuAutoAgent`）：规则优先分类为 `bargain`（议价）/ `tech`（技术与发货咨询）/ `general`（常规客服）；`bargain` 按 `round`（1..`maxRounds`）计算本轮阶梯底价 `stepPrice >= floorPrice`。
      - **底价硬护栏**：当调用 `llmClient` 生成话术后，必须用数字提取器核验回复中的建议成交价不得低于 `stepPrice` / `floorPrice`；若模型越线、超时或未配置，则按 `llmFallbackToRule` 降级为确定性阶梯模板回复或提前 `return { handled: false, reason: "llm_unavailable_passthrough" }` 回退 `Ydisks` 内置 AI。
      - **并发与锁禁忌**：按 `sessionKey` 使用内存 Promise 链串行化同一买家的连续消息，防止轮次计数并发覆盖；严禁在持锁期间同步阻塞 I/O，LLM 请求必须受 `timeoutMs` 约束并在 `finally` 释放队列节点。
  - **`hub/src/services/ops-enhancer.mjs`**：
    - `createOpsEnhancer({ config, store, ydisksClient?, notifyFn? })` -> `{ processSellerEvent(event) -> Promise<{ action: "rate_followup_sent" | "rate_followup_dry_run" | "rate_followup_skipped" | "alert_recorded" | "ignored", reason: string, orderId?: string }>, listAlerts(limit = 50), listFollowupLedger(limit = 50) }`
    - 规则与护栏：
      - 仅消费 `Ydisks` 推送的已验签事件（精确事件类型名如 `order.rated` / `polish.failed` / `risk.triggered` 待本地对照 `Ydisks` 文档校准，当前标 `[未核实]`，先支持可配置事件名映射）。
      - **评价后感谢跟进（`rate_followup`）**：`!config.ops.rateFollowupEnabled` 时提前 `return { action: "rate_followup_skipped", reason: "disabled" }`；以 `orderId` 为唯一键在 `store` 持久化幂等账本，**每单至多触发一次**，且遵循账号级 `rateFollowupCooldownSec` 冷却窗口；`rateFollowupDryRun === true` 时只落盘审计与模拟文案不触发外发；实发仅允许走 `Ydisks` 官方受控 `chat:send` API（路径 `[未核实]`），严禁直接调用闲鱼 MTOP 写接口。
      - **告警归集**：捕获每日擦亮连续失败或账号风控熔断事件，写入 `alerts` 频道，并在配置 `notifyFn` 时做异步去重告警（告警发送失败不阻断事件落盘）。
  - **`hub/src/services/listing-draft-service.mjs`**：
    - `createListingDraftService({ store, listingAdapter, handoffService? })` -> `{ createDraft(input), importFromHandoff(handoffId), listDrafts(limit = 50), getDraft(draftId), prepareDraft(draftId), confirmAndPublish(draftId, { confirmed: boolean }) }`
    - 约束：状态枚举固定 `draft` / `prepared` / `publishing` / `published` / `failed`；`confirmAndPublish` 未显式传 `confirmed: true` 时返回 `400 CONFIRMATION_REQUIRED`；同一 `draftId` 处于 `publishing` 或 `published` 时并发重入直接返回 `409 DRAFT_ALREADY_PROCESSING_OR_PUBLISHED` 防止重复上架。
  - **`solver/src/engine.py`**（`[DS-Pro]` 核心并发状态机）：
    - `class SliderSolverEngine`: 接收 `config`、可注入的 `playwright_driver`、`drission_driver`、`manual_driver`、`notifier`、`clock`（供离线测试注入可控时钟与假驱动）。
    - `async def solve(self, req: SolveRequest) -> SolveResult`：
      - **账号级互斥与冷却熔断**：以 `account_id` 维护 `asyncio.Lock`（不可重入竞争直接返回 `status="failed", message="account_busy"` 或排队超时，不并发拉起多个浏览器实例）；单账号失败后进入 `cooldown_sec` 冷却期并累计连续失败次数，超过 `max_auto_retries` 立即熔断阶段一自动尝试，直接降级至阶段二人工接管或返回失败（防止死循环加重风控）。
      - **阶段一（自动尝试）**：仅当 `mode in ("auto", "manual_fallback")` 且未熔断时，先调用 Playwright 拟人轨迹驱动（在独立线程池运行同步驱动避免阻塞事件循环），失败后最多尝试一次 DrissionPage 兜底。
      - **阶段二（Windows 原生桌面人工接管）**：仅当 `mode == "manual_fallback"` 且阶段一失败/熔断时，以 `show_browser=True` 唤起可见桌面浏览器并通过 `notifier` 发送脱敏提醒，在 `browser_timeout`（默认 60s）内轮询完成状态并回收 `cookies_patch`；超时则可靠关闭浏览器进程并在 `finally` 释放账号锁、记录冷却时间戳。
      - **返回契约**：严格返回 `{ success: bool, status: "solved" | "need_manual" | "timeout" | "failed", cookies_patch?: dict, message: str }`，日志与返回值严禁输出 `secret_key` 或无关路径。
- **模块验收命令**：`node -e "Promise.all([import('./hub/src/services/pricing-agent.mjs'),import('./hub/src/services/ops-enhancer.mjs'),import('./hub/src/services/listing-draft-service.mjs')]).then(([p,o,l])=>console.log(typeof p.createPricingAgentService, typeof o.createOpsEnhancer, typeof l.createListingDraftService))"`

- [x] **Task 2.1** [DS-Flash]：实现 `hub/src/services/pricing-agent.mjs`，完成多专家意图路由、阶梯底价规则管理、LLM 底价硬校验、同会话串行锁与异常透传回退（wave: 2, depends: Task 1.1, Task 1.2, Task 1.3, files: hub/src/services/pricing-agent.mjs, access: read=hub/src/config.mjs,hub/src/store.mjs,hub/src/services/llm-client.mjs,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 2.2** [DS-Flash]：实现 `hub/src/services/ops-enhancer.mjs`，完成 `Ydisks` 订单评价后感谢跟进 `rate_followup` 的每单一次幂等账本、冷却窗口、干跑护栏与擦亮/风控告警归集（wave: 2, depends: Task 1.1, Task 1.2, files: hub/src/services/ops-enhancer.mjs, access: read=hub/src/config.mjs,hub/src/store.mjs,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 2.3** [DS-Flash]：实现 `hub/src/services/listing-draft-service.mjs`，完成商品草稿持久化、从 `HandoffService` 导入草稿、防重复上架状态机与受控发布调用（wave: 2, depends: Task 1.2, Task 1.4, files: hub/src/services/listing-draft-service.mjs, access: read=hub/src/store.mjs,hub/src/adapters/listing-adapter.mjs,hub/src/services/handoff-service.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 2.4** [DS-Pro]：实现 `solver/src/engine.py` 双阶段滑块核心状态机（账号级互斥锁、冷却与重试熔断器、Playwright 主轨 + DrissionPage 兜底非阻塞调度、Windows 桌面可见浏览器人工接管与超时清理）（wave: 2, depends: Task 1.5, files: solver/src/engine.py, access: read=solver/src/config.py,solver/src/auth.py,docs/plans/2026-12-20-xianyu-hub-architecture-draft.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）

---

## Module 3 [Wave 3]：Hub 既有适配器接线与 `solver/` HTTP 入口（depends: Module 2）

- **涉及文件路径**：
  - `hub/src/adapters/seller-adapter.mjs`（既有文件，具体行数与目标函数行号区间 `[未核实]`）
  - `hub/src/services/runtime-status.mjs`（既有文件，具体行数与目标函数行号区间 `[未核实]`）
  - `solver/src/app.py`（新建）
  - `solver/src/main.py`（新建）
- **接口契约**：
  - **`hub/src/adapters/seller-adapter.mjs`**：
    - 签名向后兼容扩展：`createSellerAdapter({ store, agentToken, webhookSecret, pricingAgent = null, opsEnhancer = null })`。
    - `handleAgentCallback(payload)`：保留既有输入校验（脏输入抛 `400`）；当 `pricingAgent` 注入且启用时调用 `await pricingAgent.evaluateReply(payload)`；若 `pricingAgent` 缺失、关闭或抛任何异常，必须捕获记录并提前 `return { handled: false, reason: "passthrough_to_builtin_ai" }`，绝不导致 `Ydisks` 回调 500 阻断客服。
    - `handleSellerEvent(payload)`：保留既有事件落盘；若注入 `opsEnhancer`，调用 `await opsEnhancer.processSellerEvent(payload)` 并将处置摘要返回（`opsEnhancer` 异常时降级记录不丢失原始事件）。
  - **`hub/src/services/runtime-status.mjs`**：
    - `createRuntimeStatusService({ config, captchaSolverAdapter = null, listingAdapter = null })`：
    - `getCapabilities()`：仅返回中性能力语义列表（固定包含 `monitor`、`seller_ops`、`handoff`，当对应适配器已配置时追加 `pricing_assist`、`captcha_assist`、`listing`），严禁暴露 `Ydisks`、`Playwright`、`goofish-cli` 等实现名或本机绝对路径。
    - `getStatus()`：并行以短超时（`800ms`）探测 `monitorUrl`、`ydisksUrl`、`solver` 健康态及 `listingAdapter.probeCli()`，任一探测失败只标记该子项 `reachable: false`，不拖垮整体响应。
  - **`solver/src/app.py` & `solver/src/main.py`**：
    - 暴露 `create_app(config, engine)`：
      - `GET /health` -> `200 {"ok": true, "service": "xianyu-slider-solver", "mode": "windows-native"}`
      - `POST /api/captcha/slider-solve`：校验 Header `X-Slider-Secret` 或请求体 `secret_key`（经 `verify_secret` 常量时间比对，失败返 `401`）；校验入参 `url`（限 `http`/`https`）、`account_id`（脱敏别名）、`browser_timeout`（`5..300`，默认 `60`）、`mode`（`auto` | `manual_fallback`），非法入参返 `400`/`422`；调用 `engine.solve(req)` 并返回契约 JSON。
    - `solver/src/main.py` 强制仅绑定 `127.0.0.1`（拒绝 `0.0.0.0`），不暴露任何 VNC/noVNC 端口。
- **模块验收命令**：`node -e "Promise.all([import('./hub/src/adapters/seller-adapter.mjs'),import('./hub/src/services/runtime-status.mjs')]).then(([s,r])=>console.log(typeof s.createSellerAdapter, typeof r.createRuntimeStatusService))"`

- [x] **Task 3.1** [DS-Flash]：更新 `hub/src/adapters/seller-adapter.mjs`，将 `handleAgentCallback` 接入 `pricingAgent`（异常/关闭安全回退透传）并将 `handleSellerEvent` 接入 `opsEnhancer`（wave: 3, depends: Task 2.1, Task 2.2, files: hub/src/adapters/seller-adapter.mjs, access: read=hub/src/services/pricing-agent.mjs,hub/src/services/ops-enhancer.mjs,docs/plans/2026-12-20-phase1-mvp.md|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 3.2** [DS-Flash]：更新 `hub/src/services/runtime-status.mjs`，补充 `solver` 与 `listing` 短超时只读探测并按中性能力语义输出，严禁暴露实现名、路径与凭据（wave: 3, depends: Task 1.1, Task 1.4, files: hub/src/services/runtime-status.mjs, access: read=hub/src/config.mjs,hub/src/adapters/captcha-solver-adapter.mjs,hub/src/adapters/listing-adapter.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 3.3** [DS-Flash]：实现 `solver/src/app.py` 与 `solver/src/main.py`，提供仅监听 `127.0.0.1` 的 `GET /health` 与 `POST /api/captcha/slider-solve` 接口（含 HMAC 鉴权与入参校验）（wave: 3, depends: Task 1.5, Task 2.4, files: solver/src/app.py, solver/src/main.py, access: read=solver/src/config.py,solver/src/auth.py,solver/src/engine.py|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：Hub 服务总装与领域/滑块离线对抗单测（depends: Module 3）

- **涉及文件路径**：
  - `hub/src/server.mjs`（既有文件，具体行数与路由分发区行号 `[未核实]`）
  - `hub/src/index.mjs`（既有文件，具体行数 `[未核实]`）
  - `tests/hub-pricing-ops.test.mjs`（新建）
  - `tests/hub-listing-captcha.test.mjs`（新建）
  - `solver/tests/test_solver.py`（新建）
- **接口契约**：
  - **`hub/src/server.mjs` & `hub/src/index.mjs`**：
    - `createHubServer` 兼容 Phase 1 调用方式（Phase 2 服务参数可选注入），新增路由：
      - `GET /api/v1/pricing/rules` & `POST /api/v1/pricing/rules`（受 `verifyBearer` 保护，如 `agentToken` 非空）
      - `GET /api/v1/ops/alerts` & `GET /api/v1/ops/followups`
      - `POST /api/v1/captcha/solve`（代理转发至 `captchaSolverAdapter.requestSolve`，仅接受脱敏 `accountId` 与合法 URL）
      - `GET /api/v1/listings/drafts`、`POST /api/v1/listings/drafts`、`POST /api/v1/listings/drafts/from-handoff`、`POST /api/v1/listings/drafts/:id/prepare`、`POST /api/v1/listings/drafts/:id/publish`（发布必须显式携带 `{ confirmed: true }`）
    - 保持仅监听 `127.0.0.1`、请求体上限 `1MB`（`413`）、非法 JSON（`400`）、未知路由（`404`）；`hub/src/index.mjs` 装配完整 Phase 2 模块，优雅退出不触碰 `Ydisks` 进程。
  - **测试边界硬要求（三类对抗边界全覆盖）**：
    - `tests/hub-pricing-ops.test.mjs`：覆盖（1）LLM 异步超时与未配置降级/竞态；（2）同一会话并发议价消息串行计数、同一 `orderId` 评价事件并发重投仅触发一次 `rate_followup`；（3）空消息、负数底价、LLM 越过底价红线回复拦截、损坏 JSON 状态文件。
    - `tests/hub-listing-captcha.test.mjs`：覆盖（1）`solver` 服务未启动/超时不可达与 `goofish-cli` 慢返回；（2）同一草稿并发双击 `confirmAndPublish` 防重复上架；（3）非 loopback `solver.baseUrl` 拒绝、非 JSON CLI 输出、非法状态字段与通过 `fs.mkdtempSync` 动态构造的越界命名空间负向安全测试（严禁写死宿主绝对路径）。
    - `solver/tests/test_solver.py`：使用 Python 临时目录与 Mock 驱动覆盖（1）异步驱动未就绪/人工接管超时清理；（2）同 `account_id` 并发重入拒绝、连续失败触发冷却熔断、阶段一自动失败切阶段二桌面人工接管；（3）缺失/错误 HMAC 密钥 `401`、非法 URL 协议与空字段 `400`、禁止 `0.0.0.0` 绑定断言。
- **模块验收命令**：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs`

- [x] **Task 4.1** [DS-Flash]：更新 `hub/src/server.mjs` 与 `hub/src/index.mjs`，装配 Phase 2 服务并接线 `/api/v1/pricing/*`、`/api/v1/ops/*`、`/api/v1/captcha/solve`、`/api/v1/listings/drafts*` 路由（wave: 4, depends: Task 2.1, Task 2.2, Task 2.3, Task 3.1, Task 3.2, files: hub/src/server.mjs, hub/src/index.mjs, access: read=hub/src/config.mjs,hub/src/store.mjs,hub/src/adapters/seller-adapter.mjs,hub/src/adapters/captcha-solver-adapter.mjs,hub/src/adapters/listing-adapter.mjs,hub/src/services/pricing-agent.mjs,hub/src/services/ops-enhancer.mjs,hub/src/services/listing-draft-service.mjs,hub/src/services/runtime-status.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 4.2** [DS-Flash]：编写 `tests/hub-pricing-ops.test.mjs`，覆盖 `llm-client`、`pricing-agent`、`ops-enhancer` 与 `seller-adapter` 的三类边界单测（独立临时目录，零外网调用）（wave: 4, depends: Task 1.3, Task 2.1, Task 2.2, Task 3.1, files: tests/hub-pricing-ops.test.mjs, access: read=hub/src/services/llm-client.mjs,hub/src/services/pricing-agent.mjs,hub/src/services/ops-enhancer.mjs,hub/src/adapters/seller-adapter.mjs,hub/src/store.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 4.3** [DS-Flash]：编写 `tests/hub-listing-captcha.test.mjs`，覆盖 `captcha-solver-adapter`、`listing-adapter`、`listing-draft-service` 与 `runtime-status` 的三类边界与动态临时目录负向安全测试（wave: 4, depends: Task 1.4, Task 2.3, Task 3.2, files: tests/hub-listing-captcha.test.mjs, access: read=hub/src/adapters/captcha-solver-adapter.mjs,hub/src/adapters/listing-adapter.mjs,hub/src/services/listing-draft-service.mjs,hub/src/services/runtime-status.mjs,hub/src/store.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
- [x] **Task 4.4** [DS-Flash]：编写 `solver/tests/test_solver.py`，用 Mock 驱动覆盖 `solver/` 的 HMAC 鉴权、账号锁重入、冷却熔断、双阶段降级、超时回收与 `127.0.0.1` 绑定校验（wave: 4, depends: Task 1.5, Task 2.4, Task 3.3, files: solver/tests/test_solver.py, access: read=solver/src/config.py,solver/src/auth.py,solver/src/engine.py,solver/src/app.py|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）

---

## Module 5 [Wave 5]：Hub Phase 2 HTTP 集成测试（depends: Module 4）

- **涉及文件路径**：
  - `tests/hub-phase2-api.test.mjs`（新建；保留既有 `tests/hub-api.test.mjs` 不破坏 Phase 1 回归基线）
- **接口契约**：
  - 使用 `node:test` + `fs.mkdtempSync` 独立临时目录 + 临时随机端口 `0`（仅绑定 `127.0.0.1`），配合本地 Mock HTTP 上游（模拟 OpenAI 兼容 LLM 端点与 `solver` 端点）和 Mock `goofish-cli` Runner。
  - 覆盖全量 Phase 2 路由真实 `fetch` 闭环：议价规则 CRUD → `POST /api/v1/agent/ydisks` 命中阶梯议价 / 超时回退透传；`POST /api/v1/webhooks/seller` 触发 `rate_followup` 干跑与重复投递幂等；`POST /api/v1/captcha/solve` 成功与不可达降级；`POST /api/v1/listings/drafts` 未确认拒绝与确认后发布及重复发布 `409`；`GET /api/v1/capabilities` 与 `/api/v1/status` 中性输出且无本机绝对路径或密钥泄露。
- **模块验收命令**：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs`

- [x] **Task 5.1** [DS-Flash]：编写 `tests/hub-phase2-api.test.mjs`，完成 Phase 2 全路由回环 HTTP 集成与并发/脏数据/脱敏边界验收（wave: 5, depends: Task 4.1, files: tests/hub-phase2-api.test.mjs, access: read=hub/src/server.mjs,hub/src/config.mjs,tests/hub-api.test.mjs|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）

---

## Module 6 [Wave 6]：本地协议校准、锁版本落盘与收尾状态更新（depends: Module 5）

- **涉及文件路径**：
  - `runtime/native/`（本地新增 `goofish-cli` `v0.10.0` `uv` 隔离配置与 `solver/` 启动脚本，具体脚本名 `[未核实]`）
  - `README.md`
  - `AGENTS.md`
  - `ROADMAP.md`
  - `docs/architecture/oss-tracking.md`
  - `docs/plans/2026-12-22-phase2-smart-ops-and-cli.md`
- **接口契约**：
  - 本地逐项核实本计划所有 `[未核实]` 项：对照本机 `Ydisks-Xianyu-Helper v1.1.1` OpenAPI 校准外部 Agent v1 回调字段与 `chat:send` 路径；在独立 `uv` 环境锁定 `fancyboi999/goofish-cli v0.10.0`（含 `uv.lock`，严禁 `latest`）并实测 `--help` / JSON 输出契约；在 Windows 原生侧初始化 `solver/.venv`（锁版本）。
  - 执行 Node.js 全量测试 + Python `solver` 全量测试 + `hub/` 与 `solver/` 双进程 `127.0.0.1` 环回冒烟（确认不连带重启 `Ydisks`、不泄露凭据与本地路径）。
  - 全部通过后更新 `README.md`、`AGENTS.md`、`ROADMAP.md`、`docs/architecture/oss-tracking.md`，并将本计划顶部更新为 `状态：已完成`。
- **模块验收命令**：`node --test tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs && uv --project solver run pytest solver/tests/test_solver.py`

- [x] **Task 6.1** [Architect]：核查本地未核实协议细节与锁版本运行环境（`goofish-cli v0.10.0`、`solver/`），执行全量 Node/Python 验收与环回冒烟，同步文档并将本计划顶部更新为 `状态：已完成`（wave: 6, depends: Task 4.2, Task 4.3, Task 4.4, Task 5.1, files: README.md, AGENTS.md, ROADMAP.md, docs/architecture/oss-tracking.md, docs/plans/2026-12-22-phase2-smart-ops-and-cli.md, access: read=.|forbid=D:/projects/workstation,D:/projects/images|cwd=.|profile=workspace-edit）
