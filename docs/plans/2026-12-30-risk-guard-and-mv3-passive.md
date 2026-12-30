# xianyu 风控熔断状态机与 MV3 被动采集实施计划

状态：已完成

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。
>
> **项目红线**：`hub/` 维持零外部依赖 Node.js ESM（`.mjs`）；所有服务仅绑定 `127.0.0.1`；严禁修改上游开源底座源码（`runtime/native/`）；熔断绝不启停 `Ydisks-Xianyu-Helper`；代理/隔离出口异常强制 `fail-closed`（严禁回落本机直连）；扩展零凭据提取（严禁读取或回传 Cookie / Token / localStorage）；绝不写入任何仓库外或 `.env` 文件。

---

## Module 1 [Wave 1]：配置透传与持久化熔断核心服务

### Task 1.1：新增 `guard` 配置项与环境变量模板说明

- **涉及文件路径**：`hub/src/config.mjs`（100-144 行）、`.env.example`（末尾追加）
- **接口契约**：
  1. `loadHubConfig(env)` 返回对象新增 `guard` 字段：
     - `ingestToken`: `readString(source, ["XY_INGEST_TOKEN"], "")`（默认空串；路由层遇空串强制 `fail-closed` 返回 `503`）
     - `ipHashSalt`: `readString(source, ["XY_GUARD_IP_HASH_SALT"], "")`（默认空串；留空时由 `risk-guard` 服务生成并持久化随机盐）
     - `detailPerHour`: `readInteger(source, ["XY_GUARD_DETAIL_PER_HOUR"], 25, { min: 1, max: 500 })`
     - `detailPerDay`: `readInteger(source, ["XY_GUARD_DETAIL_PER_DAY"], 80, { min: 1, max: 5000 })`
     - `listPerHour`: `readInteger(source, ["XY_GUARD_LIST_PER_HOUR"], 20, { min: 1, max: 500 })`
     - `maxIngestBatch`: `readInteger(source, ["XY_GUARD_MAX_INGEST_BATCH"], 200, { min: 1, max: 1000 })`
  2. `.env.example` 末尾追加 `XY_INGEST_TOKEN=`、`XY_GUARD_IP_HASH_SALT=`、`XY_GUARD_DETAIL_PER_HOUR=25`、`XY_GUARD_DETAIL_PER_DAY=80`、`XY_GUARD_LIST_PER_HOUR=20` 与简要中文注释（明确留空 `XY_INGEST_TOKEN` 时被动采集入口默认拒绝写入）。
  3. **默认态禁忌**：不得改动任何现有配置项名称与默认值；不得读取或修改本机 `.env`。
- **单行终端验收命令**：`node --check hub/src/config.mjs && node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 1.1** [DS-Flash]：在 `hub/src/config.mjs` 和 `.env.example` 新增 `guard` 熔断配额与被动采集 Token 配置项（wave: 1, files: hub/src/config.mjs, .env.example, access: read=hub/src/config.mjs,.env.example|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

### Task 1.2：新建持久化风控熔断服务 `hub/src/services/risk-guard.mjs`

- **涉及文件路径**：`hub/src/services/risk-guard.mjs`（新建）
- **接口契约**：
  1. 导出 `createRiskGuardService({ store, config = {}, dataDir, nowImpl = () => Date.now(), randomImpl = () => Math.random() })`：
     - 参数校验：`store` 必须具备 `readState`、`updateState` 函数；状态命名空间固定为 `"risk_guard"`（复用 `store.updateState` 串行队列与原子写盘，杜绝并发丢更新与另起 `.tmp`）。
     - 若 `dataDir` 为非空字符串，被动快照按月追加至 `path.join(path.resolve(dataDir), "trends", "snapshots-YYYY-MM.ndjson")`；若未传 `dataDir` 则仅返回计数值而不落盘。
     - 盐值策略：优先使用 `config.guard?.ipHashSalt`（非空）；否则在状态对象首次初始化时用 `crypto.randomBytes(16).toString("hex")` 写入 `state.ip_hash_salt` 并持久化，禁止硬编码固定公用盐。
  2. 风险正则与退避常量：`RISK_CODE_RE = /(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i`；`BACKOFF_HOURS = [1, 6, 24]`。
  3. `maskIp(ip)`：IPv4 返回 `a.b.*.*`；IPv6（含 `:`）保留前 2 段并掩码为 `p1:p2:*:*`（或规范简写含 `*`）；非法/空值返回 `"unknown"`。
  4. **滑动时间戳窗口（彻底堵死整点突刺）**：
     - 每个出口维护 `timestamps.detail` 与 `timestamps.list`（升序毫秒时间戳数组，实时裁切 `ts > nowMs - 86_400_000`）。
     - 小时计数 = `ts > nowMs - 3_600_000` 数量；日计数 = `ts > nowMs - 86_400_000` 数量。
     - 同时维护 `counters.window_1h` 与 `counters.window_24h`（含 `success`、`fail`、`risk_hit`、`detail_reads`、`list_reads`）供总览直读，均由滑动事件记录/窗口数组计算。
  5. 导出的异步方法（所有写操作走 `store.updateState("risk_guard", ...)`）：
     - `getOverview()`：返回脱敏状态视图（**绝不暴露** `ip_hash_salt` 原文），包含 `schema_version`、`updated_at`、`policy`、`global_guard`（`kill_switch`、`kill_reason`、`kill_triggered_at`、`circuit_state`: `CLOSED|COOLDOWN|FAIL_CLOSED|KILL_SWITCH`、`protected_never_restart: ["ydisks_seller_engine"]`）、`host_network`、`egress_ledger`（各出口脱敏信息）、`recent_events`（最多 50 条）。
     - `updateHostProbe({ publicIp, ok = true })`：更新 `host_network`（`direct_public_ip_masked`、`direct_public_ip_hash`、`last_probed_at`、`probe_ok`）。
     - `updateEgressProbe({ egressId, ok, publicIp, meta = {} })`：验证 `egressId` 为非空字符串（匹配 `/^[A-Za-z0-9_.:-]{1,64}$/`，否则抛 `400`）；`!ok || !publicIp` 置 `isolation_ok = false`、`health_status = "FAIL_CLOSED"`；与 `host_network.direct_public_ip_hash` 重合且 `requires_ip_isolation !== false` 时置 `isolation_ok = false`、`health_status = "FAIL_CLOSED"` 并记 `IP_ISOLATION_VIOLATION`；隔离通过时，若当前为 `OPEN_MANUAL` / `COOLDOWN` 则保持对应冷却状态（不被探活绕过），否则置 `HEALTHY`。
     - `checkPermit({ egressId, action = "detail" })`：先读状态并按 `nowMs` 裁切窗口；若 `kill_switch` 返回 `{ allowed: false, reason: "GLOBAL_KILL_SWITCH", retry_after_sec: 3600 }`；若出口不存在、`health_status === "FAIL_CLOSED"` 或 `(requires_ip_isolation && !isolation_ok)` 返回 `{ allowed: false, reason: "EGRESS_FAIL_CLOSED_OR_UNISOLATED", retry_after_sec: 600 }`；若 `OPEN_MANUAL` 或 `requires_manual_ack` 返回 `{ allowed: false, reason: "OPEN_MANUAL_ACK_REQUIRED", retry_after_sec: 86400 }`；若 `cooldown_until > nowMs` 返回 `{ allowed: false, reason: "COOLDOWN_ACTIVE", retry_after_sec }`；按滑动窗口校验 `detail_per_hour` / `detail_per_day` / `list_per_hour`；允许则返回 `{ allowed: true, suggested_delay_ms, remaining_detail_today }`（`suggested_delay_ms` 按 70% `6000..14000` / 20% `15000..28000` / 10% `45000..90000` 使用 `randomImpl()` 生成）。
     - `reportOutcome({ egressId, source = "unknown", action = "detail", outcome = "success", riskCode = null })`：计入对应滑动窗口（单次调用只记一次）；`isRisk = outcome === "risk_hit" || RISK_CODE_RE.test(String(riskCode || ""))`；命中风险时清零 `post_cooldown_ok_streak`、`backoff.level += 1`：超过 3 级置 `requires_manual_ack = true`、`cooldown_until = null`、`health_status = "OPEN_MANUAL"`，否则按 `[1, 6, 24]` 小时设 `cooldown_until` 并置 `health_status = "COOLDOWN"`；非风险 `success` 在冷却期已过后累计 `post_cooldown_ok_streak >= 3` 时恢复 `level = 0`、`cooldown_until = null`、`health_status = "HEALTHY"`（前提仍满足 `isolation_ok`）。
     - `setKillSwitch(enabled, reason = null)`：切换全局急停并重算 `circuit_state`。
     - `ackManualReset({ egressId, note = "" })`：重置 `backoff` 与 `requires_manual_ack = false`；若 `isolation_ok` 置 `HEALTHY`，否则保持 `UNKNOWN`（仍会被 `checkPermit` `fail-closed` 拒绝直到重新探活）。
     - `recordPassiveSnapshots({ items = [], source = "ext_passive", egressId = "egress-ext-passive", maxBatch })`：校验 `items` 为数组且长度不超过 `maxBatch`（超限抛 `400`）；逐条按白名单脱敏抽取 `{ ts, source, egress_id, item_id, title, price, wantCnt, browseCnt, status }`（丢弃一切未知字段如 `cookie`/`token`/`headers`/`authorization`；`item_id` 须非空且 `<= 64` 字符，`title` 截断 `<= 80` 字符，数值非有限值归 `0`）；仅追加合法项至按月 `.ndjson` 文件并返回 `{ ingested }`。
  6. `_recomputeGlobalState()` 优先级：`KILL_SWITCH` -> `FAIL_CLOSED` -> `COOLDOWN`（含 `OPEN_MANUAL`） -> `CLOSED`。注意：存在 `requires_ip_isolation && !isolation_ok && health_status !== "UNKNOWN"` 视为 `FAIL_CLOSED`。
- **单行终端验收命令**：`node --check hub/src/services/risk-guard.mjs`

- [x] **Task 1.2** [DS-Pro]：新建 `hub/src/services/risk-guard.mjs` 实现基于 `store.updateState` 的滑动窗口配额、指数退避熔断状态机与脱敏快照落盘（wave: 1, files: hub/src/services/risk-guard.mjs, access: read=hub/src/store.mjs|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：挂载 Hub API 路由与服务装配

### Task 2.1：将 `riskGuard` 装配进 `hub/src/index.mjs` 与 `hub/src/server.mjs`

- **涉及文件路径**：
  - `hub/src/index.mjs`（1-90 行）
  - `hub/src/server.mjs`（127-170 行 `createHubServer` 依赖校验、382-425 行鉴权辅助、530-690 行 `route`）
- **接口契约**：
  1. `hub/src/index.mjs`：`buildHub(env)` 中调用 `createRiskGuardService({ store, config, dataDir: config.dataDir })`，传入 `createHubServer({ ..., riskGuard })`。
  2. `hub/src/server.mjs`：`createHubServer` 新增可选参数 `riskGuard = null`（保持向后兼容既有测试！）；若 `riskGuard !== null`，校验必需方法 `["getOverview", "updateHostProbe", "updateEgressProbe", "checkPermit", "reportOutcome", "setKillSwitch", "ackManualReset", "recordPassiveSnapshots"]`。
  3. 新增路由（全部挂在 `/api/v1/` 下，受现有 `verifyLoopbackOrigin` 和 `readJsonBody` 的 `application/json` 保护；未装配 `riskGuard` 时抛出 `503 risk_guard_unavailable`）：
     - `GET /api/v1/guard/overview` -> `200 { ok: true, guard }`
     - `GET /api/v1/guard/permit?egress_id=...&action=detail|list` -> 允许 `200 { ok: true, ...result }`，拒绝 `429 { ok: false, ...result }`
     - `POST /api/v1/guard/host/probe` -> `requireWriteAuth(req)` -> `200 { ok: true, host_network }`
     - `POST /api/v1/guard/egress/probe` -> `requireWriteAuth(req)` -> `200 { ok: true, egress }`
     - `POST /api/v1/guard/report` -> `requireWriteAuth(req)` -> `200 { ok: true, egress }`
     - `POST /api/v1/guard/kill-switch` -> `requireWriteAuth(req)` -> `200 { ok: true, global_guard }`
     - `POST /api/v1/guard/egress/:id/ack-reset` -> `requireWriteAuth(req)` -> `decodeURIComponent` 后校验非法编码返回 `400` -> `200 { ok: true, egress }`
     - `POST /api/v1/ingest/passive` -> 新增独立校验函数 `requireIngestAuth(req)`：读取 `config.guard?.ingestToken`；**若为空或非字符串，强制抛出 `503 ingest_token_not_configured`（绝不无鉴权放行！）**；读取 `req.headers["x-hub-ingest-token"]`，使用 `crypto.timingSafeEqual`（先比较 `Buffer.byteLength`）校验，失败抛 `401 invalid_ingest_token`。若请求体含 `risk_signal`（对象且含非空 `code`），先调用 `riskGuard.reportOutcome({ egressId, source: "ext_passive", action, outcome: "risk_hit", riskCode })`；若含 `items` 数组，调用 `riskGuard.recordPassiveSnapshots({ items, source: "ext_passive", egressId })`。返回 `200 { ok: true, ingested }`。
  4. **红线禁忌**：严禁改动 `LOOPBACK_HOST` 绑定与现有任何 API 路径行为；严禁在响应或日志中打印 `x-hub-ingest-token`、`authorization` 或完整未脱敏 IP。
- **单行终端验收命令**：`node --check hub/src/index.mjs && node --check hub/src/server.mjs && node --test tests/hub-api.test.mjs tests/hub-phase2-api.test.mjs`

- [x] **Task 2.1** [DS-Flash]：装配 `riskGuard` 至 `hub/src/index.mjs` 与 `hub/src/server.mjs`，挂载 `/api/v1/guard/*` 和强鉴权 `/api/v1/ingest/passive`（wave: 2, depends: Task 1.1, Task 1.2, files: hub/src/index.mjs, hub/src/server.mjs, access: read=hub/src/index.mjs,hub/src/server.mjs,hub/src/config.mjs,hub/src/services/risk-guard.mjs|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

---

## Module 3 [Wave 3]：第一步行为与对抗边界单测

### Task 3.1：新增 `tests/hub-risk-guard.test.mjs` 全面覆盖正常路径与对抗边界

- **涉及文件路径**：`tests/hub-risk-guard.test.mjs`（新建）
- **接口契约**：
  1. 全部用例使用 `fs.mkdtemp(path.join(os.tmpdir(), "xy-guard-"))` 独立临时目录与 `port: 0` 随机回环端口，结束清理临时目录。
  2. 必须覆盖以下用例（真实调用函数与 HTTP 接口，禁用 grep/字符串假断言）：
     - **正常路径**：主机探活 + 隔离出口探活通过 -> `permit` 返回 `allowed: true` 及 `6000..90000` 范围 `suggested_delay_ms` -> `reportOutcome` 累计配额 -> `POST /api/v1/ingest/passive` 落盘 `.ndjson` 并确认 `cookie`/`token`/`headers` 脏字段被彻底剥离。
     - **对抗边界 1（滑动窗口抗整点突刺）**：固定 `nowImpl`，在 `16:59:50` 上报 `detailPerHour` 次后，推进时间至 `17:00:10`（跨整点仅 20 秒），确认 `checkPermit` 仍返回 `allowed: false`（`DETAIL_HOURLY_QUOTA_EXCEEDED`）；推进至 `18:00:00` 后恢复放行。
     - **对抗边界 2（fail-closed、IP 重合与鉴权缺省拒绝）**：未探活默认 `UNKNOWN` 拒绝放行；本机 IP 与出口 IP 重合置 `FAIL_CLOSED` 并拒绝；IPv4/IPv6 `maskIp` 均正确掩码且不泄露原文及 `ip_hash_salt`；`POST /api/v1/ingest/passive` 在未配 `XY_INGEST_TOKEN` 时返回 `503`、错 Token 返回 `401`、对 Token 返回 `200`；`POST /api/v1/guard/report` 与 `kill-switch` 在配置 `agentToken` 下无 Bearer 返回 `401`。
     - **对抗边界 3（并发重入、退避持久化与脏数据）**：并发触发多个 `reportOutcome` 不丢计数；遇 `RGV587` / `FAIL_SYS_USER_VALIDATE` 按 `1h -> 6h -> 24h -> OPEN_MANUAL` 递增，**重新实例化 `createRiskGuardService`（模拟进程重启）后冷却态不丢失**；冷却期满连续 3 次 `success` 恢复 `HEALTHY`；超大批次 `items` 返回 `400`；`ackManualReset` 在未隔离出口上仍保持 `UNKNOWN` 且被 `checkPermit` 拒绝。
- **单行终端验收命令**：`node --test tests/hub-risk-guard.test.mjs tests/hub-store-handoff.test.mjs tests/hub-api.test.mjs tests/hub-pricing-ops.test.mjs tests/hub-listing-captcha.test.mjs tests/hub-phase2-api.test.mjs tests/hub-env-doctor-static.test.mjs`

- [x] **Task 3.1** [DS-Flash]：编写 `tests/hub-risk-guard.test.mjs` 覆盖滑动窗口、fail-closed、鉴权缺失、并发重入与重启持久化退避（wave: 3, depends: Task 2.1, files: tests/hub-risk-guard.test.mjs, access: read=hub/src/services/risk-guard.mjs,hub/src/server.mjs,hub/src/index.mjs|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：第二步 -- 极薄 Chrome MV3 被动采集扩展

### Task 4.1：创建 `extension-passive/` 零构建 MV3 扩展

- **涉及文件路径**：
  - `extension-passive/manifest.json`（新建）
  - `extension-passive/main-hook.js`（新建）
  - `extension-passive/isolated-bridge.js`（新建）
  - `extension-passive/sw.js`（新建）
  - `extension-passive/README.md`（新建）
- **接口契约**：
  1. `manifest.json`：`manifest_version: 3`，仅申请 `permissions: ["storage"]` 与 `host_permissions: ["https://*.goofish.com/*", "http://127.0.0.1:18780/*"]`；严禁 `cookies`、`webRequest`、`<all_urls>`；注册 `main-hook.js`（`world: "MAIN"`, `run_at: "document_start"`）和 `isolated-bridge.js`（`world: "ISOLATED"`, `run_at: "document_start"`）。
  2. `main-hook.js`：
     - 仅只读旁路监听匹配 `h5api\.m\.goofish\.com\/h5\/mtop\.` 的 `fetch` 与 `XMLHttpRequest` 响应；兼容 JSONP 去壳（`mtopjsonp\d*\((.*)\);?$`）。
     - 捕获 `(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)` 时构造 `{ risk_signal: { code, action: "list", url: url.slice(0, 120) }, items: [] }`。
     - 抽取白名单商品字段：`{ item_id, title, price, wantCnt, browseCnt, status: "on_sale" }`，绝不读取 `document.cookie`、`localStorage` 或请求头。
     - **修复隐患**：`window.postMessage` 目标源严禁使用 `"*"`，统一传 `window.location.origin`；XHR `load` 回调必须用 `try/catch` 包裹，且仅在 `responseType === "" || responseType === "text"` 时读 `this.responseText`，在 `responseType === "json"` 时读 `this.response`。
  3. `isolated-bridge.js`：
     - 严格校验 `event.source === window && event.origin === window.location.origin && event.data?.channel === "__XY_PASSIVE_INGEST_V1__"`。
     - 仅转发结构合规的 `{ risk_signal?, items }` 白名单对象（限制单批 `items.length <= 200`）至 `chrome.runtime.sendMessage`。
  4. `sw.js`：
     - 目标地址固定为 `http://127.0.0.1:18780/api/v1/ingest/passive`。
     - 增加轻量内存队列与 `500ms` 节流合并发送（避免瞬间并发轰炸 Hub）；仅当 `chrome.storage.local` 存在非空 `ingestToken` 时发送。
     - 收到 `401` / `403` / `429` / `503` 时将状态写入 `chrome.storage.local.set({ lastSyncStatus: { status, ts, reason } })` 并暂停自动连发（`pausedUntil` / 等待配置刷新或下一次明确信号），严禁死循环重试。
  5. `README.md`：说明在监控小号独立 Chrome Profile 加载方法、`chrome.storage.local.set({ ingestToken, clientId, egressId })` 初始化步骤、本地实抓一次真实 MTOP 响应对齐 `main-hook.js` 字段路径的提醒，以及 monkey-patch 抗检测与 JSONP `<script>` 盲区说明。
- **单行终端验收命令**：`node --check extension-passive/main-hook.js && node --check extension-passive/isolated-bridge.js && node --check extension-passive/sw.js`

- [x] **Task 4.1** [DS-Flash]：创建零构建、最小权限、修完 origin/XHR/节流隐患的 `extension-passive/` MV3 扩展（wave: 4, depends: Task 3.1, files: extension-passive/manifest.json, extension-passive/main-hook.js, extension-passive/isolated-bridge.js, extension-passive/sw.js, extension-passive/README.md, access: read=hub/src/server.mjs|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

### Task 4.2：编写 `tests/extension-passive.test.mjs` 沙箱行为单测

- **涉及文件路径**：`tests/extension-passive.test.mjs`（新建）
- **接口契约**：
  1. 使用 Node `node:vm` 创建受控沙箱加载 `extension-passive/main-hook.js`、`isolated-bridge.js`、`sw.js`，真实执行事件回调（严禁仅做字符串 grep 断言）。
  2. 必须覆盖：
     - JSONP 包裹的 MTOP `fetch` 响应成功提取脱敏商品数组且 `postMessage` 传入 `window.location.origin`（非 `"*"`）。
     - `RGV587` / `FAIL_SYS_USER_VALIDATE` 返回时发出 `risk_signal`。
     - XHR `responseType = "json"` 时正常提取不抛 `InvalidStateError`；`responseType = "arraybuffer"` 静默跳过不抛异常。
     - `isolated-bridge.js` 丢弃跨 origin 消息、非 `window` source 消息与脏字段；截断或拒绝超长 `items`。
     - `sw.js` 合并短时连发消息并在 `401`/`429`/`503` 时记录 `lastSyncStatus` 停止连发。
     - 沙箱监控确认全程未读取 `document.cookie` / `localStorage`。
- **单行终端验收命令**：`node --test tests/extension-passive.test.mjs`

- [x] **Task 4.2** [DS-Flash]：编写 `tests/extension-passive.test.mjs` 用 `node:vm` 沙箱验证 MV3 双世界拦截、origin 校验、XHR 安全与 SW 节流退避（wave: 4, depends: Task 4.1, files: tests/extension-passive.test.mjs, access: read=extension-passive/main-hook.js,extension-passive/isolated-bridge.js,extension-passive/sw.js,extension-passive/manifest.json|forbid=runtime/native,.env|cwd=.|profile=workspace-edit）

---

## Module 5 [Wave 5]：收尾审计与状态更新

- [x] **Task 5.1** [Architect]：执行全量相关测试与收尾分级审计（高风险模块：状态机、配额、鉴权、MV3 跨世界消息），确认无 P0/P1 问题后将本计划顶部 `状态：进行中` 更新为 `状态：已完成`（wave: 5, depends: Task 4.2, files: docs/plans/2026-12-30-risk-guard-and-mv3-passive.md, access: read=hub/src/services/risk-guard.mjs,hub/src/server.mjs,extension-passive/main-hook.js,extension-passive/isolated-bridge.js,extension-passive/sw.js|forbid=.env|cwd=.|profile=workspace-edit）

