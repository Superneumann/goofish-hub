# 全仓夜跑体检实锤 P1 分批修复计划

状态：已完成

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。

> **范围与豁免说明**：
> - `web/package.json` 已安装 `"cn": "^0.5.2"`，审计报告中 `import { cn } from "cn"` 属误报，跳过不改。
> - `hub/src/adapters/seller-adapter.mjs` 的无密钥本地开发回环放行被 `tests/hub-env-doctor-static.test.mjs` 与 `tests/hub-pricing-ops.test.mjs` 作为零配置默认态依赖，本计划暂不改为硬性 fail-closed，避免破坏既有零配置测试与本地开发态。
> - 严禁修改 `runtime/` 上游开源底座源码、`.env` 或连带重启卖家引擎。

---

## Module 1 [Wave 1]：核心工具、风控熔断、被动扩展与前端 API 修复

### Task 1.1：`hub/src/env.mjs` 解析顺序与转义修复

- **涉及文件路径**：`hub/src/env.mjs`
- **接口契约**：
  1. 导出签名保持 `parseDotEnv(content)` 与 `loadDotEnvFile(filePath, targetEnv = process.env, { override = false } = {})` 不变。
  2. 先识别引号包裹值（`KEY="value" # comment` 或 `KEY='value' # comment`）：双引号/单引号闭合后才允许忽略尾随空白和 `#` 行内注释；不再因存在尾随 `# comment` 而保留引号。
  3. 双引号值内的反斜杠转义改为**单次扫描**解析（识别 `\\`、`\"`、`\n`、`\r`、`\t`），确保 `KEY="a\\nb"` 得到字面量 `a\nb` 而非换行，且偶数个反斜杠前的 `"` 正常闭合引号。
  4. **默认态禁忌**：保持 `ENOENT` 返回 `{ loaded: false, path: resolved, keys: [] }` 与 `override = false` 时跳过已有非空环境变量行为不变。
- **单行终端验收命令**：`node --check hub/src/env.mjs && node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 1.1** [DS-Flash]：修复 `hub/src/env.mjs` 引号+行内注释解析、反斜杠奇偶判定与单次扫描转义（wave: 1, files: hub/src/env.mjs, access: read=hub/src/env.mjs|cwd=.|profile=workspace-edit）

### Task 1.2：`hub/src/store.mjs` 防 `undefined` 损坏与非数组静默清空修复

- **涉及文件路径**：`hub/src/store.mjs`
- **接口契约**：
  1. `writeState(namespace, value)` 与 `updateState(namespace, updater, fallbackValue)`：写入前检查 `value === undefined`（或 updater 返回 `undefined`），若为 `undefined` 立即抛出 `TypeError("state value must not be undefined")` 且不调用 `writeJsonAtomic`，避免写入字面量 `undefined` 导致 `STORE_STATE_CORRUPT`。
  2. `appendEvent(channel, event, maxItems)`：若 `readJsonFile` 读到的既有内容不是数组，抛出带 `code = "STORE_STATE_CORRUPT"` 与 `statusCode = 500` 的错误，严禁静默重置为 `[]` 覆盖历史记录。
  3. `readJsonFile` 的 JSON 解析失败分支补充 `wrapped.code = "STORE_JSON_CORRUPT"`（保持 `statusCode = 500`）。
  4. **默认态禁忌**：保持 `ENOENT` 返回 `fallback` / `fallbackValue` 及单命名空间串行队列语义不变。
- **单行终端验收命令**：`node --check hub/src/store.mjs && node --test tests/hub-store-handoff.test.mjs`

- [x] **Task 1.2** [DS-Flash]：加固 `hub/src/store.mjs` 拦截 `undefined` 写状态与 `appendEvent` 非数组静默覆写（wave: 1, files: hub/src/store.mjs, access: read=hub/src/store.mjs|cwd=.|profile=workspace-edit）

### Task 1.3：`hub/src/services/risk-guard.mjs` IPv4-mapped IPv6 与探针状态机保护

- **涉及文件路径**：`hub/src/services/risk-guard.mjs`（目标区间：`expandIpv6`/`normalizeIp`/`maskIp` 26-119、`getOverview` 431-464、`updateHostProbe`/`updateEgressProbe` 466-589、`checkPermit` 591-648）
- **接口契约**：
  1. `expandIpv6(raw)` 与 `normalizeIp(ip)`：支持 IPv4-mapped / 嵌入 IPv6（如 `::ffff:1.2.3.4` 归一化为 `0:0:0:0:0:0:ffff:0102:0304` 的标准 8 组形式或等价 `1.2.3.4`，关键是与裸 `1.2.3.4` 在 `hashIp` 时产出完全一致的哈希，从而拦截主出口同 IP 伪装）；IPv4 各八位组去掉前导零（如 `001.002.003.004` -> `1.2.3.4`，仅当 4 段均为 `0..255` 数字时生效）。
  2. `updateHostProbe` 与 `updateEgressProbe`：主机探针失败或命中 IP 重叠时，将 `isolation_ok` 置 `false`；仅当原状态不是 `OPEN_MANUAL` 且不是 `COOLDOWN` 时才改为 `FAIL_CLOSED`（不得覆写 `OPEN_MANUAL` 或 `COOLDOWN`，避免后续出口探针成功把未到期冷却/待人工确认洗白成 `HEALTHY`）。`updateEgressProbe` 恢复时除检查 `OPEN_MANUAL`/`COOLDOWN` 外，若 `entry.requires_manual_ack === true` 或 `typeof entry.cooldown_until === "number" && entry.cooldown_until > now` 同样不得改为 `HEALTHY`。
  3. `getOverview` 与 `checkPermit`：对读取到的 `state` 与 `entry` 做深克隆（如 `structuredClone`）后再调用 `trimEgressWindows`，确保读路径永不原地改写缓存对象。
  4. `checkPermit` 入口校验 `requireEgressId(egressId)`，非法或缺失 `egressId` 抛出 `400` 错误。
  5. **默认态禁忌**：不得放宽 IP 隔离 Fail-Closed 默认策略；不得移除 `protected_never_restart: ["ydisks_seller_engine"]`。
- **单行终端验收命令**：`node --check hub/src/services/risk-guard.mjs && node --test tests/hub-risk-guard.test.mjs`

- [x] **Task 1.3** [DS-Flash]：修复 `hub/src/services/risk-guard.mjs` IPv4-mapped IPv6/前导零归一化、探针保留冷却与人工态、读路径克隆及 `checkPermit` 入口校验（wave: 1, files: hub/src/services/risk-guard.mjs, access: read=hub/src/services/risk-guard.mjs|cwd=.|profile=workspace-edit）

### Task 1.4：`hub/src/services/pricing-agent.mjs` 底线违例语义与议价轮次修复

- **涉及文件路径**：`hub/src/services/pricing-agent.mjs`（目标区间：`buildReply` 350-385、`evaluateReply` 387-436）
- **接口契约**：
  1. `buildReply` 的 `catch (error)` 分支：若 `error && error.code === "LLM_FLOOR_VIOLATION"`，不得伪报为 `llm_unavailable_passthrough`；当 `pricingConfig.llmFallbackToRule === false` 时返回 `{ handled: false, reason: "llm_floor_violation" }`，当开启规则兜底时正常回退规则文案并标注 `reason: "llm_floor_violation_fallback_rule"`（`degraded: true`）。
  2. `evaluateReply` 中非 `bargain` 意图不再把 `round` 推进为 `1`：`const round = intent === "bargain" ? previousRound + 1 : previousRound;`（仅 `bargain` 消息递增轮次，确保先 tech 后 bargain 从第 1 轮开始；`computeStepPrice` 入参在 `round <= 0` 时沿用第 1 轮或 `rule.floorPrice` 既有口径）。
  3. 读取 `rules[itemId]` 与 `sessions[sessionKey]` 使用 `Object.prototype.hasOwnProperty.call(...)` 防止 `__proto__`/`constructor` 原型键误命中。
- **单行终端验收命令**：`node --check hub/src/services/pricing-agent.mjs && node --test tests/hub-pricing-ops.test.mjs`

- [x] **Task 1.4** [DS-Flash]：修复 `hub/src/services/pricing-agent.mjs` 保留 `LLM_FLOOR_VIOLATION` 语义、非 bargain 不误推 `round` 及原型键防御（wave: 1, files: hub/src/services/pricing-agent.mjs, access: read=hub/src/services/pricing-agent.mjs|cwd=.|profile=workspace-edit）
  > 注（Architect 接管）：已同步 `tests/hub-pricing-ops.test.mjs:312` 断言为 `llm_floor_violation_fallback_rule`，29/29 通过。

### Task 1.5：`extension-passive/sw.js` 置锁次序与暂停/失败恢复调度

- **涉及文件路径**：`extension-passive/sw.js`
- **接口契约**：
  1. `flushOnce`：在 `await storageGet(...)` **之前**同步检查并设置 `flushing = true`（若 `pausedUntil > now` 或队列为空直接返回；`storageGet` 返回 token 为空时在 `finally` 复位 `flushing = false`），彻底消除并发重入窗口。
  2. `scheduleFlush(delay)`：保持已有定时器不重复覆盖；但在 `401/403/429/503` 写入 `pausedUntil = Date.now() + pauseMs` 后，主动调用 `scheduleFlush(pauseMs)` 以便暂停窗口到期后自动恢复重试。
  3. 其他非 `ok` 状态码及 `catch` 网络错误分支：记录 `lastSyncStatus` 后调用 `scheduleFlush(PAUSE_RATE_MS)`（若仍有待发队列），避免消息静默挂起。
  4. **默认态禁忌**：保持 `400/413/415` 丢弃语义不变，不得引入持久化明文 token 到非 `chrome.storage.local` 区域。
- **单行终端验收命令**：`node --check extension-passive/sw.js && node --test tests/extension-passive.test.mjs`

- [x] **Task 1.5** [DS-Flash]：修复 `extension-passive/sw.js` 同步置锁前移、`pausedUntil` 定时恢复与失败分支退避重调度（wave: 1, files: extension-passive/sw.js, access: read=extension-passive/sw.js|cwd=.|profile=workspace-edit）

### Task 1.6：`extension-passive/main-hook.js` 风控大小写、XHR 复用与脏数据防御

- **涉及文件路径**：`extension-passive/main-hook.js`
- **接口契约**：
  1. `RISK_PATTERN` 增加 `i` 标志：`/(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i`，与 `hub/src/services/risk-guard.mjs` 对齐。
  2. `normalizeItem`：若 `typeof rawId === "number" && !isFinite(rawId)` 返回 `null`（禁止 `NaN`/`Infinity` 变 `"NaN"` 通过校验）。
  3. `collectItems`：`seen` 改用 `Object.create(null)`，防止 `item_id` 为 `"constructor"` / `"__proto__"` 被误判重复丢弃。
  4. `xhrProto.send`：对同一 XHR 实例重复调用 `open/send` 时，先用 `xhr.removeEventListener("load", xhr.__xyPassiveLoadHandler)` 移除上一次监听器，再绑定并缓存新的 `xhr.__xyPassiveLoadHandler`，防止多次复用导致重复/错配 URL 上报。
- **单行终端验收命令**：`node --check extension-passive/main-hook.js && node --test tests/extension-passive.test.mjs`

- [x] **Task 1.6** [DS-Flash]：修复 `extension-passive/main-hook.js` 正则大小写、`NaN` 过滤、`Object.create(null)` 去重与 XHR 监听器复用清理（wave: 1, files: extension-passive/main-hook.js, access: read=extension-passive/main-hook.js|cwd=.|profile=workspace-edit）

### Task 1.7：`web/src/lib/api.ts` 错误码对齐/超时与 `skeleton.tsx` 导入修复

- **涉及文件路径**：`web/src/lib/api.ts`、`web/src/components/ui/skeleton.tsx`
- **接口契约**：
  1. `ERROR_TEXT_MAP` 新增 `CONFIRMATION_REQUIRED: "发布操作需要显式确认"`（保留 `CONFIRM_REQUIRED` 兼容）；`formatHubError` 查找改用 `Object.prototype.hasOwnProperty.call(ERROR_TEXT_MAP, key)` 防命中 `toString`/`constructor`。
  2. `requestJson` 新增可选 `timeoutMs?: number`（默认 `30_000`），通过 `AbortController` + `setTimeout` 实现超时并在 `finally` 清理定时器，超时抛出 `HubApiError(0, "REQUEST_TIMEOUT", "请求超时，请检查 Hub 服务状态")`。
  3. `requestJson` 对 `JSON.parse(text)` 结果校验为非 null 非数组纯对象后才读取 `data.code`/`data.error`；非 JSON 文本错误截断至前 200 字符。
  4. `web/src/components/ui/skeleton.tsx` 顶部补 `import * as React from "react"`。
  5. **默认态禁忌**：不得更改 `token` 仅存 React 内存状态的约束，严禁写入 `localStorage`/`sessionStorage`/Cookie。
- **单行终端验收命令**：`npm --prefix web run typecheck && npm --prefix web run build`

- [x] **Task 1.7** [DS-Flash]：修复 `web/src/lib/api.ts` 错误码对齐、请求超时、JSON 保护及 `skeleton.tsx` 缺失 React 导入（wave: 1, files: web/src/lib/api.ts, web/src/components/ui/skeleton.tsx, access: read=web/src/lib/api.ts,web/src/components/ui/skeleton.tsx|cwd=.|profile=workspace-edit）

### Task 1.8：`scripts/doctor.mjs` `.gitignore` 规则解析修复

- **涉及文件路径**：`scripts/doctor.mjs`
- **接口契约**：
  1. 重写 `checkGitignoreProtectsEnv(rootDir)`：逐行解析（忽略空行与 `#` 注释，去首尾空白），按顺序维护布尔状态 `ignored`：命中 `.env`、`/.env`、`.env.*`、`*.env`（精确匹配这些模式）置 `ignored = true`；命中 `!.env`、`!/.env` 置 `ignored = false`。返回最终 `ignored` 值。
  2. 保持 `runDoctor`、`mergeEnvForInspection` 与脱敏输出格式不变。
- **单行终端验收命令**：`node --check scripts/doctor.mjs && node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 1.8** [DS-Flash]：修复 `scripts/doctor.mjs` 的 `checkGitignoreProtectsEnv` 支持否定规则与锚定/通配模式（wave: 1, files: scripts/doctor.mjs, access: read=scripts/doctor.mjs|cwd=.|profile=workspace-edit）

### Task 1.9：`hub/src/adapters/monitor-adapter.mjs` 空值转 `0` 修复

- **涉及文件路径**：`hub/src/adapters/monitor-adapter.mjs`
- **接口契约**：
  1. `toOptionalNumber(value)`：仅接受有限 `number` 或去掉首尾空白后非空的数字 `string`；对 `null`、`undefined`、`""`、空白串、布尔值、对象/数组统一返回 `null`，不再误转为 `0`。
  2. 移除未使用的死函数 `isNonEmptyString`。
- **单行终端验收命令**：`node --check hub/src/adapters/monitor-adapter.mjs && node --test tests/hub-api.test.mjs`

- [x] **Task 1.9** [DS-Flash]：修复 `hub/src/adapters/monitor-adapter.mjs` 的 `toOptionalNumber` 拒绝空值与布尔值误转 `0`（wave: 1, files: hub/src/adapters/monitor-adapter.mjs, access: read=hub/src/adapters/monitor-adapter.mjs|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：服务端守卫、发布租约、跟进幂等与 Solver 引擎修复

### Task 2.1：`hub/src/server.mjs` `kill-switch` 显式布尔与 `guard/permit` 防护

- **涉及文件路径**：`hub/src/server.mjs`（目标区间：`handleGuardPermit` 573-582、`handleGuardKillSwitch` 624-632、`route` 824-832）
- **接口契约**：
  1. `handleGuardKillSwitch(req, res)`：校验 `typeof source.enabled === "boolean"`；缺失或非布尔时抛出 `httpError(400, "enabled_boolean_required")`，严禁用 `Boolean(source.enabled)` 默认 `false` 解除熔断。
  2. `handleGuardPermit(res, url)`（调整签名为 `handleGuardPermit(req, res, url)`）：入口调用 `verifyLoopbackOrigin(req)` 阻断跨站 Origin/Referer；响应体改为 `{ ...result, ok: statusCode === 200 }` 避免 `...result` 覆盖外层 `ok`。
  3. **默认态禁忌**：保持 `server.listen(port, LOOPBACK_HOST)` 仅绑 `127.0.0.1` 不变；保持 `handleIngestPassive` 放行 `chrome-extension://` Origin 与强制 `x-hub-ingest-token` 校验不变。
- **单行终端验收命令**：`node --check hub/src/server.mjs && node --test tests/hub-risk-guard.test.mjs tests/hub-api.test.mjs`

- [x] **Task 2.1** [DS-Flash]：修复 `hub/src/server.mjs` 强制 `kill-switch` 显式布尔并保护 `/api/v1/guard/permit` Origin 与 `ok` 字段（wave: 2, depends: Task 1.3, files: hub/src/server.mjs, access: read=hub/src/server.mjs|cwd=.|profile=workspace-edit）

### Task 2.2：`hub/src/services/listing-draft-service.mjs` `publishing` 租约超时恢复

- **涉及文件路径**：`hub/src/services/listing-draft-service.mjs`（目标区间：`createListingDraftService` 选项与 `confirmAndPublish` 320-400）
- **接口契约**：
  1. `createListingDraftService` 新增可选配置 `publishingTimeoutMs`（默认 `5 * 60_000`）与 `now`（默认 `Date.now`），不影响既有调用。
  2. `confirmAndPublish` 置 `status: "publishing"` 时同步记录 `publishingStartedAt: toIso(claimedAt)`。
  3. 若当前状态为 `"publishing"`，检查 `publishingStartedAt` 距今是否超过 `publishingTimeoutMs`：未超时（或无时间且刚创建）保持抛出 `409 DRAFT_ALREADY_PROCESSING_OR_PUBLISHED`；已超时则先将该记录回退标记为 `"failed"`（`lastError: { code: "PUBLISH_STALE_TIMEOUT", message: "previous publishing attempt timed out" }`）并允许本次重新进入或直接抛 `409 DRAFT_PUBLISH_STALE_RESET` 提示人工核对远端状态后重试（优先直接标 `failed` 并抛出 `409` 带 `code: "PUBLISH_STALE_TIMEOUT"`，既解开永久死锁又避免盲目自动二次上架）。
- **单行终端验收命令**：`node --check hub/src/services/listing-draft-service.mjs && node --test tests/hub-phase2-api.test.mjs`

- [x] **Task 2.2** [DS-Flash]：为 `hub/src/services/listing-draft-service.mjs` 增加 `publishingStartedAt` 租约与超时回退解锁机制（wave: 2, files: hub/src/services/listing-draft-service.mjs, access: read=hub/src/services/listing-draft-service.mjs|cwd=.|profile=workspace-edit）

### Task 2.3：`hub/src/services/ops-enhancer.mjs` 同账号冷却锁与外发占位去重

- **涉及文件路径**：`hub/src/services/ops-enhancer.mjs`（目标区间：`createOpsEnhancer` 155-215、`processRateFollowup` 335-430）
- **接口契约**：
  1. `appendAlert`：当无 `store.appendEvent` 且无 `store.updateState` 时，回退为 `store.readState` + `store.writeState`（不得直接调用不存在的 `store.updateState` 抛 `TypeError`）。
  2. `processRateFollowup`：将并发锁改为按 `accountId` 串行锁（防止同账号两个不同订单并发穿透 cooldown 检查）。
  3. 正式外发 `sendFn` **之前**先在账本写入 `status: "pending"` 占位与 `triggeredAt: nowMs`（若 `sendFn` 明确返回 `ok: false` 再改为 `send_failed`；若 `sendFn` 抛异常不确定是否已发出则保留 `pending_uncertain` 并写入审计，阻止自动重入重复外发）。
- **单行终端验收命令**：`node --check hub/src/services/ops-enhancer.mjs && node --test tests/hub-pricing-ops.test.mjs`

- [x] **Task 2.3** [DS-Flash]：修复 `hub/src/services/ops-enhancer.mjs` 兼容无 `updateState` 的 store、按账号串行冷却锁与外发前 `pending` 占位防重发（wave: 2, files: hub/src/services/ops-enhancer.mjs, access: read=hub/src/services/ops-enhancer.mjs|cwd=.|profile=workspace-edit）

### Task 2.4：`solver/src/engine.py` 超时总预算、防 `NaN`、`aclose` 与清理修复

- **涉及文件路径**：`solver/src/engine.py`
- **接口契约**：
  1. `_resolve_timeout`：增加 `not math.isfinite(value)` 检查，`NaN`/`inf` 统一回退 `DEFAULT_BROWSER_TIMEOUT`。
  2. `aclose()`：不再清空仍在被持锁的账号状态条目；只删除当前未被持锁（`not state.lock.locked()`）的空闲条目，防止破坏在途账号互斥与冷却计数。
  3. 总预算贯穿：`_solve_locked` 计算单一 `deadline = self._now() + browser_timeout`，`_run_auto_phase` 与 `_run_manual_phase` 每步使用 `remaining = deadline - self._now()`（`remaining <= 0` 立即按超时结束，不再叠加 2×/3× 超时）。
  4. `_run_manual_phase`：调用 `open` 前标记 `attempted_open = True`，若 `open` 抛异常仍尽力执行 `_close_manual`（忽略关闭错误）；`_close_manual` 中吞掉内部清理前的取消中断风险（用 `asyncio.shield` 保护 close task），确保不泄漏可见浏览器窗口。
- **单行终端验收命令**：`uv --project solver run pytest solver/tests/test_solver.py`

- [x] **Task 2.4** [DS-Flash]：修复 `solver/src/engine.py` `NaN`/`inf` 超时、`aclose` 锁安全、共享总预算及 manual 异常/取消清理（wave: 2, files: solver/src/engine.py, access: read=solver/src/engine.py|cwd=.|profile=workspace-edit）
  > 注（Architect 接管）：未配置 auto driver 时跳过自动阶段 `self._now()` 读取并复用 `initial_remaining` 给 `open` 与首轮 `poll`（兼容单步推进的 `FakeClock`），38/38 通过。

### Task 2.5：`solver/src/app.py` 并发 WSGI 与超限 413 修复

- **涉及文件路径**：`solver/src/app.py`
- **接口契约**：
  1. 新增 `class _ThreadingWSGIServer(ThreadingMixIn, WSGIServer): daemon_threads = True`，`make_loopback_server` 使用该类作为 `server_class` 传入 `make_server`，确保慢 solve 不阻塞 `/health` 探测。
  2. `__call__` 解析 `CONTENT_LENGTH`：若原始 `length > _MAX_BODY_BYTES`，立即返回 `413 Payload Too Large` JSON 响应 `{"ok": false, "error": "payload_too_large"}`，不再静默截断解析；在 `_STATUS_REASONS` 补齐 `413: "Payload Too Large"`。
  3. **默认态禁忌**：保持严格校验 `config.host == LOOPBACK_HOST`（`127.0.0.1`），不得改为 `0.0.0.0` 或移除密钥校验。
- **单行终端验收命令**：`uv --project solver run pytest solver/tests/test_solver.py`

- [x] **Task 2.5** [DS-Flash]：修复 `solver/src/app.py` 为多线程 WSGI 避免阻塞 `/health` 并对超 64KB 请求返回 `413`（wave: 2, files: solver/src/app.py, access: read=solver/src/app.py|cwd=.|profile=workspace-edit）

### Task 2.6：`hub/src/adapters/captcha-solver-adapter.mjs` 超时对齐与错误语义统一

- **涉及文件路径**：`hub/src/adapters/captcha-solver-adapter.mjs`（目标区间：130-208）
- **接口契约**：
  1. 计算 `effectiveTimeoutMs = Math.max(timeoutMs, Math.ceil(browserTimeout * 1000) + 5000)` 并传给 `AbortSignal.timeout(effectiveTimeoutMs)`，防止 `browserTimeout` 略大时客户端提前中止而服务端仍继续运行。
  2. `AbortError` / `TimeoutError` 返回 `{ success: false, status: "timeout", message: "solver_timeout" }`（不再与不可达混淆为 `"unavailable"`）。
  3. `!response.ok` 分支尽力调用 `response.body?.cancel?.().catch(() => {})` 释放连接资源。
- **单行终端验收命令**：`node --check hub/src/adapters/captcha-solver-adapter.mjs && node --test tests/hub-listing-captcha.test.mjs`

- [x] **Task 2.6** [DS-Flash]：修复 `hub/src/adapters/captcha-solver-adapter.mjs` 超时对齐、`timeout` 状态语义与失败响应体释放（wave: 2, files: hub/src/adapters/captcha-solver-adapter.mjs, access: read=hub/src/adapters/captcha-solver-adapter.mjs|cwd=.|profile=workspace-edit）

---

## Module 3 [Wave 3]：对抗边界单测补齐

### Task 3.1：补齐 `env.mjs` 与 `doctor.mjs` 对抗边界测试

- **涉及文件路径**：`tests/hub-env-doctor-static.test.mjs`
- **接口契约**：在独立临时目录中新增用例，覆盖：`KEY="value" # comment` 剥离注释与引号、`KEY="a\\nb"` 保留字面量 `\n`、偶数反斜杠结尾引号正常闭合；`doctor.mjs` 识别 `/.env`、`.env.*`、注释行，以及 `.env` 后接 `!.env` 时正确判 `error`。
- **单行终端验收命令**：`node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 3.1** [DS-Flash]：在 `tests/hub-env-doctor-static.test.mjs` 补充 `env.mjs` 与 `doctor.mjs` 对抗边界用例（wave: 3, depends: Task 1.1, Task 1.8, files: tests/hub-env-doctor-static.test.mjs, access: read=tests/hub-env-doctor-static.test.mjs,hub/src/env.mjs,scripts/doctor.mjs|cwd=.|profile=workspace-edit）

### Task 3.2：补齐 `store.mjs` 对抗边界测试

- **涉及文件路径**：`tests/hub-store-handoff.test.mjs`
- **接口契约**：在独立临时目录中新增用例，覆盖：`writeState(ns, undefined)` 与 `updateState(ns, () => undefined)` 抛 `TypeError` 且原状态文件仍完好可读；预置非数组 `events/*.json` 后调用 `appendEvent` 抛 `STORE_STATE_CORRUPT` 且不覆盖原文件内容。
- **单行终端验收命令**：`node --test tests/hub-store-handoff.test.mjs`

- [x] **Task 3.2** [DS-Flash]：在 `tests/hub-store-handoff.test.mjs` 补充 `store.mjs` 防 `undefined` 与非数组保护用例（wave: 3, depends: Task 1.2, files: tests/hub-store-handoff.test.mjs, access: read=tests/hub-store-handoff.test.mjs,hub/src/store.mjs|cwd=.|profile=workspace-edit）

### Task 3.3：补齐 `risk-guard.mjs` 与 `server.mjs` 对抗边界测试

- **涉及文件路径**：`tests/hub-risk-guard.test.mjs`、`tests/hub-api.test.mjs`
- **接口契约**：
  1. `tests/hub-risk-guard.test.mjs`：覆盖 `::ffff:1.2.3.4` 与 `1.2.3.4` 冲突拦截、前导零 IPv4 归一化、`COOLDOWN`/`OPEN_MANUAL` 状态下先后执行主机探针与出口探针仍保持锁定、`checkPermit` 非法 `egressId` 抛 400、以及 HTTP `POST /api/v1/guard/kill-switch` 缺 `enabled` 字段返回 400 不解禁、`GET /api/v1/guard/permit` 跨站 `Origin` 返回 403。
  2. `tests/hub-api.test.mjs`：覆盖 `monitor-adapter` 接收 `price: null`、`price: ""`、`price: true` 时均归一化为 `null`。
- **单行终端验收命令**：`node --test tests/hub-risk-guard.test.mjs tests/hub-api.test.mjs`

- [x] **Task 3.3** [DS-Flash]：在 `tests/hub-risk-guard.test.mjs` 与 `tests/hub-api.test.mjs` 补充风控 IP/探针、`kill-switch`、`permit` Origin 与 `monitor` 空值用例（wave: 3, depends: Task 1.3, Task 1.9, Task 2.1, files: tests/hub-risk-guard.test.mjs, tests/hub-api.test.mjs, access: read=tests/hub-risk-guard.test.mjs,tests/hub-api.test.mjs,hub/src/services/risk-guard.mjs,hub/src/server.mjs,hub/src/adapters/monitor-adapter.mjs|cwd=.|profile=workspace-edit）

### Task 3.4：补齐 `pricing-agent`、`ops-enhancer`、`listing-draft-service`、`captcha-solver-adapter` 对抗边界测试

- **涉及文件路径**：`tests/hub-pricing-ops.test.mjs`、`tests/hub-phase2-api.test.mjs`、`tests/hub-listing-captcha.test.mjs`
- **接口契约**：
  1. `tests/hub-pricing-ops.test.mjs`：覆盖 `LLM_FLOOR_VIOLATION` 在 `llmFallbackToRule: false` 时返回 `reason: "llm_floor_violation"`、先 tech 后 bargain 时首个 bargain `round === 1`、`ops-enhancer` 同账号不同订单并发受冷却限制、外发抛错保留 `pending_uncertain` 防重发、无 `updateState` 的 store 触发 `appendAlert` 不抛 `TypeError`。
  2. `tests/hub-phase2-api.test.mjs`：覆盖 `listing-draft-service` 的 `publishing` 租约超时后解锁并抛 `PUBLISH_STALE_TIMEOUT`。
  3. `tests/hub-listing-captcha.test.mjs`：覆盖 `captcha-solver-adapter` 在 `AbortError` 下返回 `status: "timeout"` 且 `browserTimeout > timeoutMs/1000` 时自动放大请求超时。
- **单行终端验收命令**：`node --test tests/hub-pricing-ops.test.mjs tests/hub-phase2-api.test.mjs tests/hub-listing-captcha.test.mjs`

- [x] **Task 3.4** [DS-Flash]：补充议价底线/轮次、运营冷却锁/占位、发布租约超时与滑块超时语义对抗测试（wave: 3, depends: Task 1.4, Task 2.2, Task 2.3, Task 2.6, files: tests/hub-pricing-ops.test.mjs, tests/hub-phase2-api.test.mjs, tests/hub-listing-captcha.test.mjs, access: read=tests/hub-pricing-ops.test.mjs,tests/hub-phase2-api.test.mjs,tests/hub-listing-captcha.test.mjs,hub/src/services/pricing-agent.mjs,hub/src/services/ops-enhancer.mjs,hub/src/services/listing-draft-service.mjs,hub/src/adapters/captcha-solver-adapter.mjs|cwd=.|profile=workspace-edit）

### Task 3.5：补齐 `extension-passive` 对抗边界测试

- **涉及文件路径**：`tests/extension-passive.test.mjs`
- **接口契约**：覆盖：`sw.js` 在 `chrome.storage.local.get` 延迟 resolve 下并发触发仅 POST 一次、`429`/`401` 触发 `pausedUntil` 后定时自动恢复、网络 reject / 500 触发退避重调度；`main-hook.js` 识别小写 `rgv587`/`x5sec`、同一 XHR 实例复用发两次请求仅用最新 URL 上报一次、`item_id: "constructor"` 不被误丢、`rawId: NaN` 被过滤。
- **单行终端验收命令**：`node --test tests/extension-passive.test.mjs`

- [x] **Task 3.5** [DS-Flash]：在 `tests/extension-passive.test.mjs` 补充 `sw.js` 重入/恢复与 `main-hook.js` 小写风控/XHR 复用/脏数据对抗用例（wave: 3, depends: Task 1.5, Task 1.6, files: tests/extension-passive.test.mjs, access: read=tests/extension-passive.test.mjs,extension-passive/sw.js,extension-passive/main-hook.js|cwd=.|profile=workspace-edit）

### Task 3.6：补齐 `solver` 对抗边界测试

- **涉及文件路径**：`solver/tests/test_solver.py`
- **接口契约**：覆盖：`app.py` 并发执行慢 solve 时 `/health` 仍快速返回 200、超过 64KB 请求体返回 413 `payload_too_large`；`engine.py` 传入 `float("nan")`/`float("inf")` 回退默认超时、`aclose()` 不破坏在途账号锁、auto+manual 共享单一总预算不翻倍、`open()` 抛异常后仍尽力调用 `close()`。
- **单行终端验收命令**：`uv --project solver run pytest solver/tests/test_solver.py`

- [x] **Task 3.6** [DS-Flash]：在 `solver/tests/test_solver.py` 补充多线程 `/health`、413 超限、超时总预算、`aclose` 锁安全与 `open` 异常清理用例（wave: 3, depends: Task 2.4, Task 2.5, files: solver/tests/test_solver.py, access: read=solver/tests/test_solver.py,solver/src/app.py,solver/src/engine.py|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：全量回归验证与分级审计收口

### Task 4.1：收尾回归、异构审计与状态更新

- **涉及文件路径**：`docs/plans/2026-12-30-audit-p1-fixes.md`
- **接口契约**：
  1. 运行全量 Node 测试（`node --test tests/*.test.mjs`）、`uv --project solver run pytest solver/tests/test_solver.py`、`npm --prefix web run typecheck && npm --prefix web run build`、`node scripts/doctor.mjs --no-probe`。
  2. 执行收尾分级审计（异构初审 + 主控快裁），确认本轮 P0/P1 清零。
  3. 检查 `.tmp/handoffs/run-plan-alerts-latest.md` 是否有降级/余额告警。
  4. 将本计划顶部状态更新为 `状态：已完成`，并勾选本任务。
- **单行终端验收命令**：`node --test tests/*.test.mjs && uv --project solver run pytest solver/tests/test_solver.py && npm --prefix web run typecheck && npm --prefix web run build && node scripts/doctor.mjs --no-probe`

- [x] **Task 4.1** [Architect]：运行全量回归与自检，完成收尾分级审计并更新计划状态为已完成（wave: 4, depends: Task 1.7, Task 3.1, Task 3.2, Task 3.3, Task 3.4, Task 3.5, Task 3.6, files: docs/plans/2026-12-30-audit-p1-fixes.md, access: read=docs/plans/2026-12-30-audit-p1-fixes.md,ROADMAP.md|cwd=.|profile=workspace-edit）
  > 收口结论：异构零记忆二次对抗审查首轮 `REJECT`（命中 11 项阻塞项）后已全部完成最小修复并补齐回归测试，复核裁决 `PASS`（0 阻塞项）。全量回归：Node `154/154`（含二次审查新增测试，前序 `149/149` + 复跑 `extension-passive` & `hub-pricing-ops` `67/67`）、Python `45/45`、`web` `typecheck` + `build` 通过、`doctor --no-probe` `ok=11 info=2 warn=0 error=0`。
