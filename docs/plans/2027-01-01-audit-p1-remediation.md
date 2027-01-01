# 闲鱼中枢 v3.1 异构审计 P1 修复计划

状态：已完成

## 协作纪律

每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。

- 严禁修改任何开源底座源码或重启/停止受保护卖家引擎（`ydisks_seller_engine` / `Ydisks-Xianyu-Helper`）。
- 严禁放宽 `solver.baseUrl` / `hubBase` 的 loopback 约束或向日志/代码写入密钥。
- 严禁弱化、跳过或删除既有断言以掩盖失败；新增/修改的测试必须覆盖真实故障路径与边界条件。
- `hub/` 与 `extension-worker/` 保持零新增 npm 依赖。
- 本计划所有 `[DS-Flash]` 任务严格在项目目录 `D:\projects\xianyu` 内执行，严禁访问仓库外目录。

## 问题来源

基于 2027-01-01 双路异构只读审计（`foxtoken-gpt/gpt-6.1-sol`）：
- `.tmp/audits/2027-01-01-verify-fix.md`（退出码 `2`，`REJECT`：7 条补丁闭环阻塞项）
- `.tmp/audits/2027-01-01-audit-changed.md`（14/14 切片：选入与 v3.1 主链路直接相关的 P1 缺陷）

## Module 1 [Wave 1]：后端核心与扩展独立模块修复

本模块 4 个任务的文件集严格零交集，可并行执行。

- [x] **Task 1.1** [DS-Flash]：修复 `risk-guard.mjs` 的 IP 合法性 fail-closed 校验、危险键恢复过滤、`meta` 尺寸上限、`recordPassiveSnapshots` 时间戳区间清洗及 `extendLease` 续租接口（wave: 1, files: hub/src/services/risk-guard.mjs, access: read=hub/src/services/risk-guard.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 1.2** [DS-Flash]：修复 `probe-daemon.mjs` 的 `XY_HUB_BASE` loopback 强校验、数值环境变量严格校验、`probeWithFallback` 单源异常容错及 `runOnce` host/egress 探测与上报全阶段隔离（wave: 1, files: hub/src/services/probe-daemon.mjs, access: read=hub/src/services/probe-daemon.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 1.3** [DS-Flash]：修复 `trends.mjs` 的主指标新鲜度 `lastTs` 计算、`demoted` 排除 `stale_expired` 及 `marks.json` 损坏备份与防覆盖保护（wave: 1, files: hub/src/services/trends.mjs, access: read=hub/src/services/trends.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 1.4** [DS-Flash]：修复 `extension-worker/main-hook.js` 与 `extension-worker/sw.js` 的风控码补充、异常计数、`verify` 错误上报及 `seller_list` `ref` 匹配（wave: 1, files: extension-worker/main-hook.js, extension-worker/sw.js, access: read=extension-worker/main-hook.js,extension-worker/sw.js|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `hub/src/services/risk-guard.mjs`（1230 行，局部读取锚点：`100-145`、`345-380`、`610-745`、`870-925`、`1130-1230`）：
   - `normalizeIp(ip)` 保持对有效 IPv4/IPv6 的归一化，对**无法解析的非法 IP 字符串**返回 `""`（严禁原样返回 `trimmed`），并使 `updateHostProbe` 与 `updateEgressProbe` 仅在 `Boolean(ok) && normalizeIp(publicIp) !== ""` 时判 `probeOk = true`；否则一律按失败路径进入 `FAIL_CLOSED`。
   - `normalizeState()` 过滤 `egress_ledger` 中的危险键（`__proto__`、`constructor`、`prototype`），避免历史脏键导致 `updateHostProbe` 整体抛错。
   - `updateEgressProbe()` 对 `meta` 对象做序列化尺寸保护（`JSON.stringify(meta).length <= 4096`，超限或不可序列化时仅保留 `{ truncated: true }` 或抛 400 `invalid_probe_meta` -- 优先保留安全裁剪后的 `{}` 并设上限，确保账本不膨胀）。
   - `recordPassiveSnapshots()` 增加时间戳区间清洗：`minTs = Date.UTC(2020, 0, 1)`，`maxTs = now + 86400_000`，非法或越界 `item.ts` 回退为 `now`（与 `trends.mjs` 一致）。
   - 新增并导出 `extendLease({ egressId, leaseId, extendMs, nowMs })` 方法：校验 `egressId` 与非空 `leaseId`，若对应 `entry.pending_leases[leaseId]` 存在则将 `expires_at = Math.max(expires_at, now + Math.max(0, Math.min(extendMs, 3600_000)))` 并持久化，返回 `{ ok: true, extended: true, expires_at }`；不存在时返回 `{ ok: true, extended: false, expires_at: null }`（绝不抛出阻断流程）。
   - 保持 `ydisks_seller_engine` 不变、`checkPermit` 默认 `reserve = false` 契约不变。

2. `hub/src/services/probe-daemon.mjs`（236 行，可全读）：
   - 新增并导出 `validateHubBase(raw)`：仅允许 `http:` / `https:` 且 hostname 为 `127.0.0.1`、`localhost`、`::1`（含 `[::1]`）的 URL，非法直接抛 `Error('INVALID_HUB_BASE')`；`main()` 启动前强校验，非法退出码 1。
   - 新增并导出 `parsePositiveIntEnv(raw, fallback, { min = 1, max = 86_400_000 })`：`raw` 为空时返回 `fallback`；否则严格校验 `/^\d+$/` 与 `[min, max]` 区间，非法立即抛错，彻底消除 `FAIL_THRESHOLD = NaN` fail-open。`main()` 阶段校验 `INTERVAL_MS`、`TIMEOUT_MS`、`FAIL_THRESHOLD`、`PROXY_PORT`。
   - `probeWithFallback(urls, probeFn)` 循环内加逐源 `try/catch`，单个 URL reject 或 throw（含 `new URL()` 非法地址）继续尝试后续源。
   - `runOnce()` 将 `probeWithFallback(urls, probeDirectOnce)` 与 `probeWithFallback(urls, probeViaHttpProxyOnce)` 分别纳入各自独立的 `try/catch` 块内，确保 `host` 探测抛错时仍正常执行 `egress` 探测与上报。
   - 保持 `XY_HUB_TOKEN` 回退 `XIANYU_HUB_AGENT_TOKEN`、`MAX_RESPONSE_BYTES = 64 * 1024`、默认 `DEFAULT_PROBE_URLS` 不变。

3. `hub/src/services/trends.mjs`（1025 行，局部读取锚点：`230-360`、`520-560`、`585-625`、`895-940`、`990-1025`）：
   - 主指标确定后，若 `wantPts` 存在但 `newestWant.ts` 已超过 `maxStaleHours` 且 `browsePts` 仍新鲜，或通用规则：`lastTs` 用于新鲜度判定的时间以实际参与评分的 `newestM.ts` 为准；若 `metricPts.length > 0` 且 `(nowMs - newestM.ts) / HOUR_MS > cfg.maxStaleHours`，必须标记 `stale_expired`（`stage: 'stale_or_noise'`, `trendScore: 0`），严禁仅凭新 `browseCnt` 给陈旧 `wantCnt` 续命；同时混合状态下 `wantNowEff` 不得混用旧 want 速度与不同指标的当前量（当 `metricField === 'wantCnt'` 且 `!isNum(latest.wantCnt)` 时使用 `newestM.wantCnt`）。
   - `getRanking()` 的 `demoted`（非 `rising`、非 `stopped`）分支在 `!isDemoted` 前先加 `if (flags.includes('stale_expired')) continue;`。
   - `_loadJson()` 若文件存在但 `JSON.parse` 失败，将原损坏文件复制备份为 `${filePath}.corrupt-${Date.now()}`；对 `marks.json` 单独记录 `this._marksCorrupt = true`，在 `recordMarkAction` 写入前拒绝覆盖损坏原文件（抛 `statusCode: 503` / `code: 'MARKS_STORE_CORRUPT'` 的 Error），避免永久丢失人工标记。

4. `extension-worker/main-hook.js`（626 行，锚点：`195-255`、`525-550`）与 `extension-worker/sw.js`（300 行，可全读）：
   - `main-hook.js`：`detectRiskOrError()` 在硬风控正则中补充 `x5sec`（仍输出 `code: 'risk.rgv587'` 或保持 `error: 'forbidden'` 风格，具体让 `RGV587|FAIL_SYS_USER_VALIDATE|x5sec` 均走硬风控）；在登录态失效正则中补充 `FAIL_SYS_TOKEN_EMPTY`（输出 `error: 'login_required'`）。`handleCaptured()` 的 `catch` 不再完全静默，改为自增 `window.__XY_MTOP_PARSE_ERRORS__` 计数（仅整数，不抛错、不泄露数据）。**注意**：保留 `parsePcSearch` 现有 `wantCnt` 逻辑以免无依据破坏既有测试（如需改动将在收尾评估真实抓包）。
   - `sw.js`：`recordWorkerError()` 内的 `chrome.storage.local.set(...)` 追加 `.catch(() => {})`（避免未处理 rejection）。A1 与 A4 两处 `/api/worker/verify` 请求失败时调用 `recordWorkerError('verify', ...)` 而非空 `catch`。`isTargetPayloadForTask()` 的 `seller_list` 分支：当 `taskMeta.ref` 非空且条目包含非空 `seller_id` 时，要求至少一条 `String(it.seller_id) === String(taskMeta.ref)`（若条目全部缺失 `seller_id` 则兼容放行，避免误杀无 `seller_id` 的旧 fixture）。

### 【单行终端验收命令】

```bash
node --check hub/src/services/risk-guard.mjs hub/src/services/probe-daemon.mjs hub/src/services/trends.mjs extension-worker/main-hook.js extension-worker/sw.js
```

## Module 2 [Wave 2]：跨服务契约接线（依赖 Wave 1）

本模块 2 个任务的文件集严格零交集，与 Module 3 文件集也严格零交集。

- [x] **Task 2.1** [DS-Flash]：修复 `task-queue.mjs` 的 `recordVerifyState` 联动 RiskGuard `extendLease` 及 `recordHello` 原型键过滤（wave: 2, files: hub/src/services/task-queue.mjs, depends: Task 1.1, access: read=hub/src/services/task-queue.mjs,hub/src/services/risk-guard.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 2.2** [DS-Flash]：修复 `server.mjs` 的依赖校验、被动入库来源锁定、旧路由校验同步、`handleGuardReport` 透传 `leaseId`、`handleWorkerVerify` 传 `guard`、新增 `POST /api/worker/reset` 管理路由及 `start()` 重入守卫（wave: 2, files: hub/src/server.mjs, depends: Task 1.1, Task 1.3, access: read=hub/src/server.mjs,hub/src/services/task-queue.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `hub/src/services/task-queue.mjs`（620 行，锚点：`150-215`、`570-605`）：
   - `recordHello()` 开头校验 `FORBIDDEN_KEYS.has(worker_id)`（含 `__proto__`、`constructor`、`prototype`），命中时返回 `{ ok: false, error: 'INVALID_WORKER_ID' }`；同样校验 `resetWorkerState()` 与 `recordVerifyState()`。
   - `recordVerifyState({ worker_id, task_id, state, guard = null, nowMs = Date.now() })`：在 `_withLock` 内延长 `task.lease_until_ms` 时记下 `{ egressId: w.egress_id, leaseId: task.lease_id, extendMs: this.verifyGraceSec * 1000 }`；释放锁后（严禁锁内执行未知异步阻塞）或若确定无重入则异步调用 `await guard.extendLease({ egressId, leaseId, extendMs, nowMs })`（包 `try/catch`，仅记录 `console.warn`，不吞主状态更新）。

2. `hub/src/server.mjs`（1471 行，锚点：`170-195`、`718-795`、`840-935`、`1220-1255`、`1420-1460`）：
   - `requireDependency("riskGuard", riskGuard, [...])` 增加 `"getCooldownWindows"`。
   - `handleGuardReport()` 透传 `leaseId: pickField(source, "lease_id", "leaseId") ?? null` 给 `service.reportOutcome(...)`。
   - `handleIngestPassiveV31()`：`egressId = headerEgress || "egress-ext-passive"`（严禁采用客户端 body 的 `egress_id` / `egressId` 覆盖请求头）；`riskSignal.action` 收敛为 `riskSignal.action === "detail" ? "detail" : "list"`。
   - `handleIngestPassive()`（旧 `/api/v1/ingest/passive`）：同步补充 `maxBatch`（默认 `200`，超限抛 `400`）与 `item_id` 合法性过滤（非空字符串且长度 ≤ 64），无有效风险码且无有效条目时短路返回 `{ ok: true, ingested: 0 }`；`riskSignal.action` 同理收敛。
   - `handleWorkerVerify()`：向 `taskQueue.recordVerifyState(...)` 传入 `guard: riskGuard`（当 `riskGuard !== null` 时）。
   - 新增路由 `POST /api/worker/reset`（非 POST 返回 `405`）：调用 `requireHubToken(req)`，从 body 读取 `worker_id`（非空字符串，否则抛 `400`），调用 `taskQueue.resetWorkerState(workerId)`；若 `!result.ok`（`UNKNOWN_WORKER`）返回 `404`，否则返回 `200`。
   - `start()` 增加 `startPromise` / `listening` 重入保护：已在监听时直接返回当前地址；启动中重复调用复用同一 `startPromise`；`server.listen` 同步抛错时在 `catch` 清理提前挂载的 `error` / `listening` 监听器。

### 【单行终端验收命令】

```bash
node --check hub/src/services/task-queue.mjs hub/src/server.mjs
```

## Module 3 [Wave 2]：Web 控制台稳定性与竞态修复（与 Module 2 并行）

本模块 3 个任务的文件集严格零交集，可与 Wave 2 后端任务并行。

- [x] **Task 3.1** [DS-Flash]：修复 `trends-panel.tsx` 的榜单/详情请求竞态、脏时间戳 render 崩溃、503 与 401 错误语义混淆及价格交叉校验（wave: 2, files: web/src/components/trends-panel.tsx, access: read=web/src/components/trends-panel.tsx,web/DESIGN.md,web/COMPONENTS.md|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 3.2** [DS-Flash]：修复 `guard-status-bar.tsx` 打开急停弹窗时冻结目标动作，消除刷新竞态反转操作方向（wave: 2, files: web/src/components/guard-status-bar.tsx, access: read=web/src/components/guard-status-bar.tsx|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 3.3** [DS-Flash]：修复 `guard-view.mjs` 的 `formatCountdown` 缺省 `nowMs` 契约及 `findLastRiskCode` 全局事件误归因（wave: 2, files: web/src/lib/guard-view.mjs, access: read=web/src/lib/guard-view.mjs,web/src/lib/guard-view.d.ts|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `web/src/components/trends-panel.tsx`（602 行，锚点：`105-225`、`240-265`、`425-460`）：
   - 增加 `rankingSeqRef = React.useRef(0)` 与 `detailSeqRef = React.useRef(0)`：`loadRanking` 仅在 `seq === rankingSeqRef.current` 时提交 `setItems` / `setErrorMessage` / `setAuthBlocked` / `setLoading(false)`；`openDetail` 同理（并在弹窗关闭时递增 `detailSeqRef.current` 防止迟到响应写回）。
   - 新增安全时间格式化辅助函数 `formatPointTime(ts: unknown): string`，`Number.isFinite(parsedMs)` 为真才返回 ISO 或 `formatTime` 字符串，否则返回 `"-"`，严禁直接 `new Date(point.ts).toISOString()`。
   - `handleError` 仅在 `error instanceof HubApiError && error.status === 401` 时置 `authBlocked = true`；`503` 仅展示 `errorMessage`（服务暂不可用），不引导用户改 Token。
   - `applyFilter` 若 `minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice`，用 `setErrorMessage` 提示并阻止发起矛盾查询。

2. `web/src/components/guard-status-bar.tsx`（282 行，锚点：`60-110`、`235-282`）：
   - 新增 `const [killTargetEnabled, setKillTargetEnabled] = React.useState<boolean>(false);`，在 `openKillDialog()` 时冻结为 `!killSwitchActive`；弹窗标题、提示文案、提交按钮文案与 `handleKillSwitchSubmit` 中 `hubApi.setGuardKillSwitch(killTargetEnabled, ...)` 全部使用冻结后的 `killTargetEnabled`，杜绝弹窗打开期间后台刷新导致方向反转。

3. `web/src/lib/guard-view.mjs`（484 行，锚点：`120-148`、`240-260`）：
   - `formatCountdown(targetMs, nowMs)` 当 `nowMs === undefined` 时默认 `Date.now()`，对齐 `guard-view.d.ts` 中 `nowMs?: number` 声明。
   - `findLastRiskCode(events, egressId)` 当传入非空 `target` 时，严格要求 `eventId === target`（去掉 `if (eventId && ...)` 的漏放条件），避免无 `egress_id` 的全局事件误归因给指定出口。

### 【单行终端验收命令】

```bash
npm --prefix web run typecheck
```

## Module 4 [Wave 3]：对抗边界单测与回归闭环（依赖 Wave 1/2）

本模块 3 个任务的文件集严格零交集。所有测试须使用内存/独立临时目录与随机端口 `0`，覆盖正常与失败/对抗边界路径。

- [x] **Task 4.1** [DS-Flash]：补充 `hub-risk-guard.test.mjs` 与 `hub-trends-queue.test.mjs` 对抗边界单测（wave: 3, files: tests/hub-risk-guard.test.mjs, tests/hub-trends-queue.test.mjs, depends: Task 1.1, Task 1.2, Task 1.3, Task 2.1, access: read=tests/hub-risk-guard.test.mjs,tests/hub-trends-queue.test.mjs,hub/src/services/risk-guard.mjs,hub/src/services/probe-daemon.mjs,hub/src/services/trends.mjs,hub/src/services/task-queue.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 4.2** [DS-Flash]：补充 `extension-worker-parser.test.mjs` 对 `x5sec` 与 `FAIL_SYS_TOKEN_EMPTY` 的解析回归测试（wave: 3, files: tests/extension-worker-parser.test.mjs, depends: Task 1.4, access: read=tests/extension-worker-parser.test.mjs,extension-worker/main-hook.js,extension-worker/sw.js|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
- [x] **Task 4.3** [DS-Flash]：补充 `hub-worker-trends-e2e.test.mjs` 的跨端 HTTP 对抗回归测试（wave: 3, files: tests/hub-worker-trends-e2e.test.mjs, depends: Task 2.2, Task 3.1, Task 3.2, Task 3.3, access: read=tests/hub-worker-trends-e2e.test.mjs,hub/src/server.mjs|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）

### 【测试覆盖清单】

- **Task 4.1**：
  - `risk-guard.mjs`：两个不同非法 IP 字符串（`"invalid-host-ip"` vs `"invalid-egress-ip"`）仍判 `FAIL_CLOSED`；含 `"constructor"` 脏键的历史 ledger 不导致 `updateHostProbe` 抛错；`extendLease` 同步延长有效预占且对不存在 lease 返回 `extended: false`；`recordPassiveSnapshots` 极端 `ts`（1999 年 / +10 年）回退 `now`；`updateEgressProbe` 超大 `meta` 被截断不膨胀。
  - `probe-daemon.mjs`：`validateHubBase` 拒绝非 loopback URL 并接受 `127.0.0.1` / `localhost` / `[::1]`；`parsePositiveIntEnv` 拒绝 `"abc"` / `0` / 负数；`probeWithFallback` 在首源 throw/reject 时仍继续下一个源并成功。
  - `trends.mjs`：持续新 `browseCnt` 快照不会给陈旧 `wantCnt`（> 96h）续命；`demoted` 榜单排除 `stale_expired`；`marks.json` 损坏后保留 `.corrupt-*` 备份且 `recordMarkAction` 拒绝静默覆盖。
  - `task-queue.mjs`：`recordVerifyState({ state: 'waiting', guard })` 同步调用 `guard.extendLease`；`recordHello({ worker_id: '__proto__' })` 返回 `INVALID_WORKER_ID`。
- **Task 4.2**：
  - `main-hook.js`：`x5sec` 命中硬风控；`FAIL_SYS_TOKEN_EMPTY` 命中 `login_required`。
- **Task 4.3**：
  - `POST /api/ingest/passive` 同时传 `X-Egress-Id: egress-a` 与 body `egress_id: egress-b`，断言服务端锁定 `egress-a` 且忽略 body 伪造的 `action`。
  - `POST /api/v1/ingest/passive` 超 `maxBatch` 返回 `400`、极端 `ts` 回退正常时间。
  - `POST /api/v1/guard/report` 透传 `lease_id` 立即核销 `pending_leases`（不双计数）。
  - `POST /api/worker/reset` 完整闭环：`login_required -> expired -> 无 Token 401 -> 带 Token 200 -> 可再次领取任务`。
  - `createHubServer` 注入缺少 `getCooldownWindows` 的 `riskGuard` 立即抛错；`start()` 连续两次调用幂等且不重复挂监听器。

### 【单行终端验收命令】

```bash
node --test tests/hub-risk-guard.test.mjs tests/hub-trends-queue.test.mjs tests/extension-worker-parser.test.mjs tests/hub-worker-trends-e2e.test.mjs
```

## Module 5 [Wave 4]：收尾验证与异构复审

- [x] **Task 5.1** [Architect]：执行全量后端测试、`web` typecheck 与 build、`doctor --no-probe`，复跑 `audit-night --verify-fix` 异构二次对抗审查确认核心阻塞项清零，检查 `.tmp/handoffs/run-plan-alerts-latest.md`，并将计划顶部状态更新为 `状态：已完成`（wave: 4, files: docs/plans/2027-01-01-audit-p1-remediation.md, depends: Task 4.1, Task 4.2, Task 4.3, access: read=docs/plans/2027-01-01-audit-p1-remediation.md|forbid=D:/下载/xianyu-hub-clean|cwd=.|profile=workspace-edit）
