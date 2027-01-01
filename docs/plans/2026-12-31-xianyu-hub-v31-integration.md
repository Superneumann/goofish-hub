# 集成 xianyu-hub v3.1（双模扩展 + 风控门禁增强 + 趋势引擎）实施计划

状态：已完成

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。
> **保护卖家主号红线**：任何风控熔断（`RGV587`）、急停开关（`kill_switch`）、解锁复位或派活失败处理，**严禁调用、停止、重启或修改 `Ydisks` / `publish_1`（`ydisks_seller_engine`）**。
> **零外部依赖红线**：`hub/` 与 `extension-worker/` 新增与改造代码仅使用 Node.js 内置模块与浏览器原生 API，严禁新增 npm 依赖。
> **保留并存红线**：严禁删除或修改 `extension-passive/` 目录及 `tests/extension-passive.test.mjs`。

## 背景与已拍板决策

1. **单真源风控合并**：直接增强现有 `hub/src/services/risk-guard.mjs`（数据落 `data/hub/state/risk_guard.json`），不新建第二套 `risk-guard-state.json` 账本。
2. **默认配额收紧至 v3.1 口径**：`detailPerHour: 15`、`detailPerDay: 45`、`listPerHour: 20`、`listPerDay: 120`、`probeTtlSec: 300`。
3. **Host 白名单与 Token 鉴权**：全量 HTTP 路由（含旧 `/api/v1/*`）强制校验 `Host` 白名单（仅放行 `127.0.0.1:<port>` 与 `localhost:<port>` 匹配当前监听端口，非法返回 `403 forbidden_host`）；新路由严格校验预置强 Token（`X-Hub-Token` 或 `X-Worker-Token`，`crypto.timingSafeEqual`）；旧 `/api/v1/guard/*`、`guard_client.py` 与 `web/` 保持向后兼容。
4. **分 Wave 落位**：Wave 1 后端核心服务与单测；Wave 2 路由挂载、入口组装与 `extension-worker/`（已预置到仓库根目录，含 `options.html` / `options.js`）；Wave 3 端到端 HTTP 集成测试与前端 API；Wave 4 趋势榜单 UI 与风控面板 Worker 展示；Wave 5 导航合入与收尾审计。
5. **预置文件说明**：交接包中的 `trends.mjs`、`task-queue.mjs`、`probe-daemon.mjs`、`fixtures/xyh-item-list.json`、`extension-worker/*`、`docs/guides/chrome-collect-profile.md`、`docs/architecture/xianyu-hub-v31-spec.md`、`tests/hub-trends-queue.test.mjs` 与 `tests/extension-worker-parser.test.mjs` 已预置到仓库内，全部子任务只在仓库内读写。

---

## Module 1 [Wave 1]：底层存储、配置、异步队列与单真源风控增强

- [x] **Task 1.1** [DS-Flash]：增强 `hub/src/store.mjs` 的 `writeJsonAtomic`（第 72-92 行），增加 `fsync` 落盘与 Windows `EPERM`/`EBUSY` 短退避重试（`50ms / 150ms / 400ms`），保持 `createJsonStore` 全部导出签名与串行队列语义不变。（wave: 1, files: hub/src/store.mjs, access: read=hub/src/store.mjs,tests/hub-store-handoff.test.mjs|cwd=.|profile=workspace-edit）
- [x] **Task 1.2** [DS-Flash]：更新 `hub/src/config.mjs`（第 139-151 行）与 `.env.example`（第 47-55 行），将 `guard` 默认配额收紧至 v3.1 口径并新增 `listPerDay`、`probeTtlSec`、`hubToken` 与 `trends.indexFlushDebounceMs`，不修改旧配置字段语义。（wave: 1, files: hub/src/config.mjs, .env.example, access: read=hub/src/config.mjs,.env.example|cwd=.|profile=workspace-edit）
- [x] **Task 1.3** [DS-Flash]：将 `hub/src/services/task-queue.mjs` 改造为异步串行写锁版（内部 promise chain `_withLock`），对齐异步 `riskGuard` 接口并导出 `createTaskQueue`，同时修复 `tests/hub-trends-queue.test.mjs` 的 import 路径与 `await` 调用并补充并发领活/回传写竞态测试。（wave: 1, files: hub/src/services/task-queue.mjs, tests/hub-trends-queue.test.mjs, access: read=hub/src/services/task-queue.mjs,hub/src/services/trends.mjs,tests/hub-trends-queue.test.mjs|cwd=.|profile=workspace-edit）
- [x] **Task 1.4** [DS-Flash]：在 `hub/src/services/risk-guard.mjs` 增量补齐探活 5 分钟 TTL、`leaseId` 预占与 `outcome: 'cancel'` 释放、`list_per_day`（`120/24h`）、近 7 天 `cooldown_history` + `getCooldownWindows` 及可选 `trendsService` 委托，同步更新 `tests/hub-risk-guard.test.mjs` 的旧默认 `80/78` 断言并补齐 4 项新能力回归测试。（wave: 1, files: hub/src/services/risk-guard.mjs, tests/hub-risk-guard.test.mjs, access: read=hub/src/services/risk-guard.mjs,tests/hub-risk-guard.test.mjs|cwd=.|profile=workspace-edit）

### Module 1 接口契约

- **Task 1.1 (`hub/src/store.mjs`)**：
  - `writeJsonAtomic(filePath, data)`：使用 `fs.promises.open(tmpPath, 'w')` → `writeFile(serialized, 'utf8')` → `sync()` → `close()` → `rename(tmpPath, filePath)`；遇 `err.code === 'EPERM' || err.code === 'EBUSY'` 按 `[50, 150, 400]` ms 退避重试，最终失败清理 `tmpPath` 并抛出原错误。
  - 严禁改变 `createJsonStore` 的方法签名与返回格式。
- **Task 1.2 (`hub/src/config.mjs` & `.env.example`)**：
  - `guard.detailPerHour` 默认 `15`（`XY_GUARD_DETAIL_PER_HOUR`）
  - `guard.detailPerDay` 默认 `45`（`XY_GUARD_DETAIL_PER_DAY`）
  - `guard.listPerHour` 默认 `20`（`XY_GUARD_LIST_PER_HOUR`）
  - `guard.listPerDay` 默认 `120`（`XY_GUARD_LIST_PER_DAY`，`min: 1, max: 5000`）
  - `guard.probeTtlSec` 默认 `300`（`XY_GUARD_PROBE_TTL_SEC`，`min: 10, max: 3600`）
  - `guard.hubToken`: 读取 `XY_HUB_TOKEN`，回退 `XIANYU_HUB_AGENT_TOKEN`（默认 `""`）
  - 新增 `trends: { indexFlushDebounceMs: readInteger(source, ["XY_TRENDS_FLUSH_DEBOUNCE_MS"], 0, { min: 0, max: 60000 }) }`
  - `.env.example` 同步更新默认注释与变量示例。
- **Task 1.3 (`hub/src/services/task-queue.mjs` & `tests/hub-trends-queue.test.mjs`)**：
  - 保留导出 `pickServerDueDelayMs`、`TaskQueue`，新增 `export function createTaskQueue(opts) { return new TaskQueue(opts); }`。
  - 内部新增 `this._lock = Promise.resolve();` 与 `_withLock(fn)` 串行 promise chain，所有会改动 `this.workers` / `this.taskStore` 或落盘的方法统一改为 `async` 并在 `_withLock` 内执行（`recordHello`、`enqueueTask`、`sweepExpiredLeases`、`leaseNextTask`、`completeTask`、`recordVerifyState`、`pruneFinishedTasks`；`registerWorker` 可保留同步或提供 `async`，建议 `async` 并于测试全部 `await`；`verifyWorkerToken` 与 `getWorkersOverview` 保持只读）。
  - 注意：`leaseNextTask` 调用 `await guard.checkPermit({ egressId: w.egress_id, action, reserve: true })`；`sweepExpiredLeases`、`completeTask` 调用 `await guard.reportOutcome({ ..., leaseId })` 与 `await guard.getCooldownWindows(w.egress_id)`（若 `guard.getCooldownWindows` 不存在则兼容回退 `[]`）。
  - `tests/hub-trends-queue.test.mjs`：import 改为 `../hub/src/services/trends.mjs`、`../hub/src/services/task-queue.mjs`、`../hub/src/services/probe-daemon.mjs`；Task 8 对 mock guard 兼容异步与 `await`；新增一条并发 `Promise.all([q.leaseNextTask(...), q.leaseNextTask(...)])` 仅有一方拿到任务、不产生双派发竞态的对抗测试。
  - 严禁修改 `hub/src/services/trends.mjs` 的既有算分公式与去重逻辑。
- **Task 1.4 (`hub/src/services/risk-guard.mjs` & `tests/hub-risk-guard.test.mjs`)**：
  - **大文件锚点**：`createEgressEntry`（233-253 行）、`policy`（269-275 行）、`trimEgressWindows`（415-464 行）、`sanitizeEgress`（514-535 行）、`updateHostProbe`（588-654 行）、`updateEgressProbe`（656-722 行）、`checkPermit`（724-785 行）、`reportOutcome`（787-885 行）、`recordPassiveSnapshots`（941-998 行）。注：以文件实际行号为准，按符号定向定位。
  - **① 默认配额**：`detail_per_hour: 15`、`detail_per_day: 45`、`list_per_hour: 20`、`list_per_day: 120`、`probe_ttl_sec: 300`、`lease_ttl_ms: 600_000`（默认 10 分钟清理失效预占）。
  - **② 探活 TTL 与单次失败 fail-closed 兼容**：`probe-daemon.mjs` 已承担连续 2 次失败防抖（`FAIL_THRESHOLD=2`），因此 `risk-guard.mjs` 收到 `ok: false` 必须**立即置 `FAIL_CLOSED`**（兼容既有 `hub-risk-guard.test.mjs` 第 442/473/657 行）；`updateEgressProbe` 新增记录 `entry.last_probed_at = new Date(now).toISOString()`；`checkPermit` 在 `entry.requires_ip_isolation !== false` 时校验 `host_network.probe_ok === true`、`host_network.last_probed_at` 与 `entry.last_probed_at` 均存在且 `now - Date.parse(ts) <= policyNow.probe_ttl_sec * 1000`，超时或缺失返回 `{ allowed: false, reason: "PROBE_STALE_OR_MISSING", retry_after_sec: 60 }`。
  - **③ `leaseId` 预占与 `cancel` 释放**：
    - `checkPermit({ egressId, action = "detail", reserve = false } = {})`：**默认 `reserve = false`**（保持 `GET /api/v1/guard/permit`、`guard_client.py` 与旧单测只读不扣配额）；当 `reserve === true` 时改用 `store.updateState` 原子校验并写入 `entry.pending_leases[leaseId] = { action, ts: now, expires_at: now + leaseTtlMs }`，返回 `{ allowed: true, lease_id: leaseId, suggested_delay_ms, remaining_detail_today }`。
    - 滑动窗口计数 = `timestamps` + 未过期的 `pending_leases` 对应 action 条数。`trimEgressWindows` 自动删除 `expires_at <= now` 的过期预占。
    - `reportOutcome({ egressId, source, action, outcome, riskCode, leaseId = null })`：
      - 若 `outcome === 'cancel'`：若传 `leaseId` 则删除 `entry.pending_leases[leaseId]`；**严禁向 `entry.timestamps` 写入计数**（不扣日/时配额），但仍记录 `event_log`（标记 `cancelled: true` 或 `outcome: 'cancel'`，不计入 `detail_reads`/`list_reads`）。
      - 若 `outcome === 'success' || outcome === 'fail' || outcome === 'risk_hit'`：若传 `leaseId` 且存在于 `pending_leases`，先删除预占再写入 `timestamps`（不重复计双份！）；无 `leaseId` 时保持原行为直接写入 `timestamps`。
  - **④ `list_per_day` 校验**：`action === 'list'` 时同时检查 `listHour >= policyNow.list_per_hour`（`LIST_HOURLY_QUOTA_EXCEEDED`）与 `listDay >= policyNow.list_per_day`（`LIST_DAILY_QUOTA_EXCEEDED`）。`getOverview()` 返回 `remaining` 与 `pending_leases_count`（在 `sanitizeEgress` 输出 `pending_leases_count`）。
  - **⑤ 近 7 天 `cooldown_history` 与 `getCooldownWindows(egressId)`**：
    - 进入 `COOLDOWN` 或 `OPEN_MANUAL` 时往 `entry.cooldown_history` 追加 `{ from: now, to: entry.cooldown_until ?? now + 24 * HOUR_MS, level: entry.backoff.level, risk_code: riskCode || null }`；退出冷却或 `ackManualReset` 时将未闭合记录的 `to` 截断到 `now`；`trimEgressWindows` 保留近 `7 * DAY_MS` 内记录。
    - 新增导出方法 `async getCooldownWindows(egressId)`，返回 `[{ from, to }, ...]`（数组，无记录返回 `[]`）。
  - **⑥ 可选 `trendsService` 注入**：`createRiskGuardService({ store, config, dataDir, trendsService = null, ... })`，`recordPassiveSnapshots` 当 `trendsService` 存在且含 `ingestSnapshots` 方法时委托 `trendsService.ingestSnapshots({ egressId: batchEgress, source: batchSource, action: 'list', items: records, cooldownWindows: await getCooldownWindows(batchEgress), nowMs: now })` 并返回 `{ ingested: res.written + res.deduped, written: res.written, deduped: res.deduped }`；否则保持原 `.ndjson` 裸追加逻辑。
  - **⑦ 保护卖家主号红线**：`PROTECTED_NEVER_RESTART = ["ydisks_seller_engine"]` 不变，严禁任何子进程调用。
  - **⑧ `tests/hub-risk-guard.test.mjs`**：更新第 126 行 `80` → `45`、第 132 行 `78` → `43`（仅针对未传自定义 `config` 的默认断言；第 89-90 行显式传入 `25/80` 的用例保持原样）；补齐 5 条对抗测试：探活 `301s` TTL 过期拒派、`reserve: true` 预占后 `outcome: 'cancel'` 释放且不扣日配额、`reserve: true` + `outcome: 'success'` 不重复计双份、`list_per_day` 达上限拒派、连续 `RGV587` 记录 `cooldown_history` 并通过 `getCooldownWindows` 返回。

### Module 1 验收命令

`node --test tests/hub-store-handoff.test.mjs tests/hub-trends-queue.test.mjs tests/hub-risk-guard.test.mjs`

---

## Module 2 [Wave 2]：入口组装、HTTP 路由挂载与双模扩展完善

- [x] **Task 2.1** [DS-Flash]：更新 `hub/src/index.mjs`（第 1-110 行），实例化 `createTrendsService` 与 `createTaskQueue`，将 `trendsService` 注入 `riskGuard`，将 `trendsService` 与 `taskQueue` 注入 `createHubServer`，并在 `shutdown()` 中调用 `trendsService.flushIndexSync()`。（wave: 2, depends: Task 1.1, Task 1.2, Task 1.3, Task 1.4, files: hub/src/index.mjs, access: read=hub/src/index.mjs,hub/src/config.mjs,hub/src/services/trends.mjs,hub/src/services/task-queue.mjs|cwd=.|profile=workspace-edit）
- [x] **Task 2.2** [DS-Flash]：更新 `hub/src/server.mjs`，为全站请求加上 `Host` 白名单校验（`403 forbidden_host`），新增预置强 Token 鉴权助手（`X-Hub-Token` / `X-Worker-Token`），完整挂载扩展派活/旁路、探活风控与趋势榜单三组新路由并保留旧 `/api/v1/*` 兼容性。（wave: 2, depends: Task 1.1, Task 1.2, Task 1.3, Task 1.4, files: hub/src/server.mjs, access: read=hub/src/server.mjs,hub/src/config.mjs,hub/src/services/task-queue.mjs,hub/src/services/trends.mjs,hub/src/services/risk-guard.mjs|cwd=.|profile=workspace-edit）
- [x] **Task 2.3** [DS-Flash]：完善 `extension-worker/`（修正 `sw.js` 心跳 `version` 读取 manifest、新增零依赖 `options.html` + `options.js` 并在 `manifest.json` 注册 `options_page`），修复 `tests/extension-worker-parser.test.mjs` 的 import/fixture 路径并补齐配置页与版本号回归测试。（wave: 2, files: extension-worker/manifest.json, extension-worker/sw.js, extension-worker/options.html, extension-worker/options.js, tests/extension-worker-parser.test.mjs, access: read=extension-worker/manifest.json,extension-worker/sw.js,tests/extension-worker-parser.test.mjs|cwd=.|profile=workspace-edit）

### Module 2 接口契约

- **Task 2.1 (`hub/src/index.mjs`)**：
  - `buildHub(env)` 中创建：
    - `trendsService = createTrendsService({ dataDir: path.join(config.dataDir, "trends"), indexFlushDebounceMs: config.trends?.indexFlushDebounceMs ?? 0 })`
    - `taskQueue = createTaskQueue({ dataDir: config.dataDir })`
    - `riskGuard = createRiskGuardService({ store, config, dataDir: config.dataDir, trendsService })`
  - 传入 `createHubServer({ ..., riskGuard, trendsService, taskQueue })`。
  - `buildHub` 返回 `{ hub, config, listingAdapter, riskGuard, trendsService, taskQueue }`。
  - `shutdown()` 在 `hub.stop()` 前或后调用 `trendsService.flushIndexSync()`。
- **Task 2.2 (`hub/src/server.mjs`)**：
  - **大文件锚点**：`createHubServer` 依赖校验（128-184 行）、`requireIngestAuth`（548-560 行）、`handleGuardOverview` / `handleIngestPassive`（568-680 行）、`route`（682-920 行）。注：按符号定向定位，严禁盲目整段覆写丢失旧路由。
  - 新增可选依赖 `trendsService = null`、`taskQueue = null`（传 `null` 时相关路由返回 `503 *_unavailable`）。
  - **Host 白名单**（在 `route()` 最顶部执行，覆盖新旧 `/api/*` 与静态托管）：
    - 解析 `req.headers.host`；仅当 `hostname` 严格为 `"127.0.0.1"` 或 `"localhost"`（大小写不敏感）且端口严格等于 `String(currentPort())` 时放行（若 `req.headers.host` 缺失、含非法字符、为其他域名或错误端口，一律抛出 `403 forbidden_host`）。
  - **Origin 校验**：`verifyLoopbackOrigin` 对 `/api/ingest/passive`、`/api/v1/ingest/passive` 以及 `/api/worker/*` 均允许 `chrome-extension:` 来源；其余写接口仍仅限 `127.0.0.1`/`localhost`。
  - **双模强 Token 鉴权（`crypto.timingSafeEqual`）**：
    - `requireHubToken(req)`：取 `config?.guard?.hubToken || config?.agentToken || ""`；为空时抛出 `503 hub_token_not_configured`；优先读取 `req.headers["x-hub-token"]`，其次解析 `Authorization: Bearer <token>`；不匹配返回 `401 unauthorized`。
    - `requirePassiveToken(req)`：允许 `X-Hub-Token`（校验 `hubToken`/`agentToken`）或 `X-Hub-Ingest-Token`（校验 `config?.guard?.ingestToken`）；若两者均未配置返回 `503 ingest_token_not_configured`，均不匹配返回 `401 invalid_ingest_token`。
    - `requireWorkerAuth(req, workerId)`：需 `taskQueue` 可用；取 `req.headers["x-worker-token"]`，为空或 `!workerId` 或 `!taskQueue.verifyWorkerToken(workerId, token)` 返回 `401 invalid_worker_token`。**`/api/worker/hello` 绝不反向签发 Token**。
  - **新增路由 A — 扩展派活与旁路**：
    - `POST /api/worker/hello`（`requireWorkerAuth`）：读取 `{ worker_id, version }` → `await taskQueue.recordHello({ worker_id, version })`，返回 `200 { ok: true, poll_sec, server_time }`。
    - `GET /api/worker/task?worker_id=...`（`requireWorkerAuth`）：调用 `await taskQueue.leaseNextTask({ worker_id, guard: riskGuard, isItemStopped: (id) => trendsService ? trendsService.isItemStopped(id) : false })`；若返回 `null` 则发送 **`204` 无响应体**；若返回任务则 `200` JSON（确保不包含 `wait_ms` 字段）。
    - `POST /api/worker/result`（`requireWorkerAuth`）：调用 `await taskQueue.completeTask({ ...payload, guard: riskGuard, trends: trendsService })`；若 `result.error === 'LEASE_MISMATCH_OR_EXPIRED'` 返回 `409`，`'TASK_OR_WORKER_NOT_FOUND'` 返回 `404`，其余返回 `200`。
    - `POST /api/worker/verify`（`requireWorkerAuth`）：调用 `await taskQueue.recordVerifyState({ worker_id, task_id, state })`，返回 `200`（`UNKNOWN_WORKER` 返回 `404`）。
    - `POST /api/ingest/passive`（`requirePassiveToken`）：兼容读取 `egress_id`（优先 body `egress_id`/`egressId`，次选 header `x-egress-id`，默认 `egress-ext-passive`）；**先过滤无风险空包**（无 `risk_signal.code` 且 `items` 为空时直接返回 `200 { ok: true, ingested: 0 }` 不计账）；有 `risk_signal.code` 调 `await riskGuard.reportOutcome({ egressId, source: "ext_passive", action, outcome: "risk_hit", riskCode })`；有 `items` 时先按 `action`（默认 `"list"`，`payload.action === "detail"` 时取 `"detail"`）向 `riskGuard.reportOutcome({ egressId, source: "ext_passive", action, outcome: "success" })` 记账，再调 `trendsService.ingestSnapshots({ egressId, source: "ext_passive", action, items, cooldownWindows: await riskGuard.getCooldownWindows(egressId) })`（若 `trendsService === null` 则回退 `riskGuard.recordPassiveSnapshots`）。
  - **新增路由 B — 探活与风控（新路径别名）**：
    - `POST /api/guard/probe/host`（`requireHubToken`）→ `riskGuard.updateHostProbe`
    - `POST /api/guard/probe/egress`（`requireHubToken`）→ `riskGuard.updateEgressProbe`
    - `GET /api/guard/overview`（`requireHubToken`）→ `{ ok: true, guard: await riskGuard.getOverview(), workers: taskQueue ? taskQueue.getWorkersOverview() : [] }`
    - `POST /api/guard/kill-switch`（`requireHubToken`）→ `riskGuard.setKillSwitch`（校验 `enabled` 为布尔值）
    - `POST /api/guard/ack-reset`（`requireHubToken`）→ 从 body 取 `egress_id`/`egressId` 调 `riskGuard.ackManualReset`
  - **新增路由 C — 趋势榜单与埋点（全部 `requireHubToken`）**：
    - `GET /api/v1/trends/ranking`：读取 `tab`（默认 `rising`）、`minPrice`、`maxPrice`、`minScore`、`limit`（默认 `50`）、`q` → `{ ok: true, items: trendsService.getRanking(...) }`
    - `GET /api/v1/trends/items/:itemId`：`trendsService.getItemDetail(decodeURIComponent(itemId))`，缺失返回 `404 trend_item_not_found`
    - `POST /api/v1/trends/marks`：`trendsService.recordMarkAction(body)`，非法 action 返回 `400`
    - `POST /api/v1/trends/rebuild`：收集所有已知 egress 的 `getCooldownWindows` 后调用 `await trendsService.rebuildIndex({ cooldownWindowsByEgress })`
  - **旧路由兼容**：`/api/v1/guard/overview` 保留无需 token 的兼容行为（供现有 `web/` 与 `tests/hub-risk-guard.test.mjs` 使用），并在响应中附带非敏感 `workers: taskQueue ? taskQueue.getWorkersOverview() : []`；`/api/v1/guard/permit`、`/api/v1/guard/host/probe`、`/api/v1/guard/egress/probe`、`/api/v1/guard/report`、`/api/v1/guard/kill-switch`、`/api/v1/guard/egress/:id/ack-reset` 与 `/api/v1/ingest/passive` 全部保持原有鉴权与响应结构不变。
- **Task 2.3 (`extension-worker/*` & `tests/extension-worker-parser.test.mjs`)**：
  - `extension-worker/sw.js` 第 77 行 `version: '0.3.1'` 改为 `(typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : '0.3.2')`。
  - `extension-worker/manifest.json` 增加 `"options_page": "options.html"`，保持 `"permissions": ["alarms", "storage", "tabs"]` 与 `"host_permissions"` 不变。
  - 新增 `extension-worker/options.html` 与 `extension-worker/options.js`：零外部依赖中文表单，读写 `chrome.storage.local` 的 `hubBase`（默认 `http://127.0.0.1:18780`）、`workerId`、`egressId`、`workerToken`（`type="password"`）、`hubToken`（`type="password"`），保存后展示简短状态提示，不向控制台打印 Token。
  - 严禁修改 `extension-worker/main-hook.js` 中三大 MTOP 解析规则（`pc.search` 忽略 `wantNum`、`pc.detail` 优先 `itemDO` 并统一 `String` ID、`xyh.item.list` 请求体 `userId` 回填与已售 `wantCnt: null`）。
  - `tests/extension-worker-parser.test.mjs` 将 `./trends.mjs` 改为 `../hub/src/services/trends.mjs`、fixture 路径改为 `../hub/src/fixtures/xyh-item-list.json`；新增测试断言 `manifest.options_page === 'options.html'`、`options.html` / `options.js` 存在且含全部 5 个字段名、`sw.js` 不再硬编码 `'0.3.1'`。

### Module 2 验收命令

`node --test tests/extension-worker-parser.test.mjs tests/extension-passive.test.mjs tests/hub-api.test.mjs tests/hub-risk-guard.test.mjs`

---

## Module 3 [Wave 3]：端到端 HTTP 集成测试与前端 API 类型层

- [x] **Task 3.1** [DS-Flash]：新增 `tests/hub-worker-trends-e2e.test.mjs`，完整覆盖 Host 白名单 `403`、无 Token `401`、未探活/TTL 过期/IP 重合返回 `204`、`cancel` 释放预占不扣日配额、被动旁路入库 + 派活 `detail` 补全 `browseCnt`、`dismiss` 触发 Tier C 停采、急停阻断采集且保护卖家主号、详情日配额 `45` 停派不影响 `list` 任务及迟到旧 `lease_id` 拒收 `409`。（wave: 3, depends: Task 2.1, Task 2.2, files: tests/hub-worker-trends-e2e.test.mjs, access: read=hub/src/index.mjs,hub/src/server.mjs,hub/src/services/task-queue.mjs,hub/src/services/trends.mjs,hub/src/services/risk-guard.mjs|cwd=.|profile=workspace-edit）
- [x] **Task 3.2** [DS-Flash]：更新 `web/src/lib/api.ts`，新增 `WorkerOverview`、`TrendItem`、`TrendItemDetail`、`TrendMarkAction` 类型与 `hubApi.getTrendsRanking`、`getTrendItemDetail`、`postTrendMark`、`rebuildTrends` 方法，并在 `getGuardOverview` 响应类型补齐可选 `workers?: WorkerOverview[]`。（wave: 3, depends: Task 2.2, files: web/src/lib/api.ts, access: read=web/src/lib/api.ts,hub/src/server.mjs|cwd=.|profile=workspace-edit）

### Module 3 接口契约

- **Task 3.1 (`tests/hub-worker-trends-e2e.test.mjs`)**：
  - 使用独立 `fs.mkdtempSync` 临时目录与 `port: 0`，每个测试 `t.after` 清理 `hub.stop()` 与临时目录。
  - 使用 `node:http` 发送自定义 `Host` 头以真实验证 `403 forbidden_host`（因 `fetch` 会忽略手动 `Host` 头）。
  - 验证 `/api/worker/hello` 响应体不包含 `token` / `worker_token` 字段。
  - 覆盖详情 `45/d` 停派后 `list` 仍可继续派发、错误 `lease_id` 回传返回 `409`。
  - 覆盖被动入库空包 `{ items: [] }` 不消耗 `list` 配额。
- **Task 3.2 (`web/src/lib/api.ts`)**：
  - 保留全部既有导出与方法签名不变。
  - `getGuardOverview` 返回类型改为 `Promise<{ ok: boolean; guard: GuardOverviewResponse; workers?: WorkerOverview[] }>`。
  - `getTrendsRanking(params, token)` → `GET /api/v1/trends/ranking?...`（带 `Authorization: Bearer <token>` 或 `X-Hub-Token`）。
  - `getTrendItemDetail(itemId, token)` → `GET /api/v1/trends/items/:itemId`。
  - `postTrendMark(payload, token)` → `POST /api/v1/trends/marks`。
  - `rebuildTrends(token)` → `POST /api/v1/trends/rebuild`。

### Module 3 验收命令

`node --test tests/hub-worker-trends-e2e.test.mjs && npm --prefix web run typecheck`

---

## Module 4 [Wave 4]：爆款趋势榜单 UI 与风控面板 Worker 展示

- [x] **Task 4.1** [DS-Flash]：新增 `web/src/components/trends-panel.tsx`，按 `web/DESIGN.md` 与 `web/COMPONENTS.md` 规范实现双 Tab 爆款趋势榜单（`rising` / `demoted`）、筛选栏、操作按钮（Pin / 忽略自动 Tier C 停采 / 恢复 / 详情弹窗与四子分明细）以及未配置 Token 引导态。（wave: 4, depends: Task 3.2, files: web/src/components/trends-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/lib/api.ts,web/src/components/pricing-panel.tsx|cwd=.|profile=workspace-edit）
- [x] **Task 4.2** [DS-Flash]：增强 `web/src/components/guard-ledger-panel.tsx`（第 47-55 行 `Props` 与渲染区），新增可选 `workers?: WorkerOverview[]` 在线态卡片与滑块验证等待高亮提示，并补齐出口 `list_per_day`（`120`）进度条展示，保持现有探针上报与人工解锁弹窗不变。（wave: 4, depends: Task 3.2, files: web/src/components/guard-ledger-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/components/guard-ledger-panel.tsx,web/src/lib/api.ts|cwd=.|profile=workspace-edit）

### Module 4 接口契约

- **Task 4.1 (`web/src/components/trends-panel.tsx`)**：
  - 导出 `TrendsPanel({ agentToken, onOpenTokenDialog }: { agentToken: string; onOpenTokenDialog: () => void })`。
  - 必须导入并使用 `@/components/ui/status-badge`（`<StatusBadge />`）、`@/components/ui/card`、`@/components/ui/tabs`、`@/components/ui/input`、`@/components/ui/button`、`@/components/ui/table`、`@/components/ui/dialog`。
  - **禁止**出现 `bg-emerald-600`、`bg-indigo-600`、`border-amber-200`、`bg-amber-5/70`、`bg-slate-950` 等 `tests/web-design-spec.test.mjs` 禁用类。
  - 点击「忽略」调用 `postTrendMark({ item_id, action: 'dismiss', rank })`，并提示「已移入 Tier C 停采」；遇 `401` / `503` 展示左竖线 `.callout-accent` 提醒并提供「配置会话 Token」按钮。
- **Task 4.2 (`web/src/components/guard-ledger-panel.tsx`)**：
  - 新增可选 `workers?: WorkerOverview[]` prop，无数据时展示「暂无已注册采集 Worker」占位文本。
  - 当某 Worker `verify_state?.state === 'waiting'` 时，使用 `<StatusBadge tone="warning">待拖滑块</StatusBadge>` 高亮提示。
  - 出口行进度条在原有 `detail` 1h/24h 与 `list` 1h 之外补齐 `list` 24h（上限 `policy?.list_per_day ?? 120`）。
  - 禁止引入 `tests/web-design-spec.test.mjs` 禁用类。

### Module 4 验收命令

`npm --prefix web run typecheck`

---

## Module 5 [Wave 5]：控制台导航接线与收尾审计

- [x] **Task 5.1** [DS-Flash]：更新 `web/src/App.tsx` 与 `web/src/components/overview-panel.tsx`，在 `NAV_ITEMS` 新增「爆款趋势」（`trends`）入口并渲染 `<TrendsPanel />`，同时将 `/api/v1/guard/overview` 返回的 `workers` 透传给 `OverviewPanel` / `GuardLedgerPanel`。（wave: 5, depends: Task 4.1, Task 4.2, files: web/src/App.tsx, web/src/components/overview-panel.tsx, access: read=web/src/App.tsx,web/src/components/overview-panel.tsx,web/src/components/trends-panel.tsx,web/src/components/guard-ledger-panel.tsx|cwd=.|profile=workspace-edit）
- [x] **Task 5.2** [Architect]：执行全量后端 Node 测试、`npm --prefix web run build`、`tests/web-design-spec.test.mjs`、`node scripts/doctor.mjs --no-probe`，完成异构收尾审计与修复，并更新本计划顶部状态为 `状态：已完成`。（wave: 5, depends: Task 5.1, files: docs/plans/2026-12-31-xianyu-hub-v31-integration.md, access: read=docs/plans/2026-12-31-xianyu-hub-v31-integration.md|cwd=.|profile=workspace-edit）

### Module 5 接口契约

- `web/src/App.tsx`：`NavKey` 增加 `"trends"`，`NAV_ITEMS` 增加 `{ key: "trends", label: "爆款趋势", icon: TrendingUp }`；新增 `const [guardWorkers, setGuardWorkers] = React.useState<WorkerOverview[]>([]);`，在 `fetchGuardOnly` 中同步 `setGuardWorkers(Array.isArray(guardRes?.workers) ? guardRes.workers : [])`；透传给 `<OverviewPanel workers={guardWorkers} ... />`。
- `web/src/components/overview-panel.tsx`：`OverviewPanelProps` 新增 `workers?: WorkerOverview[]`，传给 `<GuardLedgerPanel workers={workers} ... />`。

### Module 5 验收命令

`npm --prefix web run typecheck && npm --prefix web run build && node --test tests/web-design-spec.test.mjs tests/hub-worker-trends-e2e.test.mjs`
