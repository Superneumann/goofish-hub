# 风控熔断业务链路接线与控制台急停计划

状态：进行中

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。
>
> **项目红线**：`hub/` 维持零外部依赖 Node.js ESM（`.mjs`）；所有服务与客户端仅允许 loopback（`127.0.0.1` / `localhost` / `::1`）；**严禁修改上游开源底座源码（`runtime/native/ai-goofish-monitor/`、`runtime/native/goofish-cli/`、`runtime/native/ydisks-xianyu-helper/`）**；急停绝不启停 `ydisks_seller_engine`；风控检查缺失/不可达默认 `fail-closed`；会话 Token 仅存于 React 内存，严禁写入 `localStorage`/`sessionStorage`/Cookie；严禁修改 `.env`。

---

## Module 1 [Wave 1]：配置扩展、服务接线、监控守卫客户端与前端 API

### Task 1.1：`hub/src/config.mjs` 新增默认出口 ID 配置

- **涉及文件路径**：`hub/src/config.mjs`（139-148 行 `guard` 字段）
- **接口契约**：
  1. 在 `loadHubConfig(env)` 返回对象的 `guard` 下新增两个字符串字段（不改任何现有字段名与默认值）：
     - `sellerEgressId`: `readString(source, ["XY_GUARD_SELLER_EGRESS_ID"], "egress-seller-default")`
     - `monitorEgressId`: `readString(source, ["XY_GUARD_MONITOR_EGRESS_ID"], "egress-monitor-default")`
  2. **默认态禁忌**：不得改动现有 `guard.ingestToken`、`ipHashSalt`、配额默认值或任何其他配置项。
- **单行终端验收命令**：`node --check hub/src/config.mjs && node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 1.1** [DS-Flash]：在 `hub/src/config.mjs` 的 `guard` 配置中新增 `sellerEgressId` 与 `monitorEgressId` 默认值（wave: 1, files: hub/src/config.mjs, access: read=hub/src/config.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 1.2：`hub/src/services/ops-enhancer.mjs` 收到 `risk_triggered` 自动上报退避熔断

- **涉及文件路径**：`hub/src/services/ops-enhancer.mjs`（155-205 行初始化、510-530 行 `processRiskTriggered`）
- **接口契约**：
  1. `createOpsEnhancer(options)` 新增可选参数：
     - `riskGuard`: 若为对象且具备 `typeof source.riskGuard.reportOutcome === "function"` 则启用，否则 `null`（保持向后兼容既有测试与无风控调用）。
     - `defaultEgressId`: 字符串，校验匹配 `/^[A-Za-z0-9_.:-]{1,64}$/`，否则回退 `"egress-seller-default"`。
  2. 新增 `resolveEgressId(event, payload)`：优先读取 `["egressId", "egress_id"]`，仅当匹配 `/^[A-Za-z0-9_.:-]{1,64}$/` 时采纳，否则返回 `defaultEgressId`（避免非法字符导致 `reportOutcome` 抛 400 阻断熔断）。
  3. `processRiskTriggered(event, payload)`：
     - 构造 `alert` 后、调用 `dispatchAlert(alert)` 前，若 `riskGuard !== null`：
       - `riskCode = readField(event, payload, ["riskCode", "risk_code", "code"]) || "risk_triggered"`
       - `action = readField(event, payload, ["action"]) === "list" ? "list" : "detail"`
       - 调用 `await riskGuard.reportOutcome({ egressId, source: "ops_enhancer", action, outcome: "risk_hit", riskCode })`；包裹在 `try/catch` 内，成功记 `guardReport = { ok: true, egressId }`，失败记 `guardReport = { ok: false, egressId, error: "risk_guard_report_failed" }`，**绝不吞掉或阻断告警落盘与通知**。
     - 将返回值由 `{ action: "alert_recorded", reason: "risk_triggered" }` 扩展为 `{ action: "alert_recorded", reason: "risk_triggered", ...(guardReport ? { guardReport } : {}) }`（未注入 `riskGuard` 时保持原字段完全兼容）。
  4. **默认态禁忌**：不得更改 `processRateFollowup`、`processPolishFailed`、`processPolishSuccess` 现有锁、占位与干跑默认态。
- **单行终端验收命令**：`node --check hub/src/services/ops-enhancer.mjs && node --test tests/hub-pricing-ops.test.mjs`

- [x] **Task 1.2** [DS-Flash]：在 `hub/src/services/ops-enhancer.mjs` 的 `processRiskTriggered` 中自动调用 `riskGuard.reportOutcome` 触发退避熔断（wave: 1, files: hub/src/services/ops-enhancer.mjs, access: read=hub/src/services/ops-enhancer.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 1.3：`hub/src/services/listing-draft-service.mjs` 发布前主动查询 `checkPermit` 拦截流量

- **涉及文件路径**：`hub/src/services/listing-draft-service.mjs`（150-175 行初始化、325-400 行 `confirmAndPublish`）
- **接口契约**：
  1. `createListingDraftService(options)` 新增可选参数：
     - `riskGuard`: 若为对象且具备 `typeof riskGuard.checkPermit === "function"` 则启用，否则 `null`（保持向后兼容既有测试）。
     - `defaultEgressId`: 非空且匹配 `/^[A-Za-z0-9_.:-]{1,64}$/` 时采纳，否则回退 `"egress-seller-default"`。
  2. `confirmAndPublish(draftId, options)`：
     - 保持 `draftId` 校验、`confirmed === true` 校验与 `listingAdapter.publishItem` 可用性校验在前。
     - **在将草稿置为 `status: "publishing"` 之前**，若 `riskGuard !== null`：
       - `egressId` 优先取 `options.egressId ?? options.egress_id`（合法字符串匹配正则），否则取 `defaultEgressId`。
       - 调用 `await riskGuard.checkPermit({ egressId, action: "detail" })`：
         - 若 `checkPermit` 抛异常，**fail-closed** 抛出 `httpError(503, "RISK_GUARD_UNAVAILABLE", "risk_guard_check_failed")`。
         - 若返回值非对象或 `permit.allowed !== true`，**不修改草稿状态**，抛出 `httpError(429, "RISK_GUARD_BLOCKED", reason)`（`reason` 为非空字符串 `permit?.reason || "blocked_by_risk_guard"`），并在错误对象上附带 `error.reason = reason` 与 `error.retryAfterSec = Number.isFinite(permit?.retry_after_sec) ? permit.retry_after_sec : 600`。
  3. **默认态禁忌**：不得绕过 `confirmed === true` 校验；不得在被风控拦截时写入 `publishing` 租约或调用 `listingAdapter.publishItem`。
- **单行终端验收命令**：`node --check hub/src/services/listing-draft-service.mjs && node --test tests/hub-phase2-api.test.mjs`

- [x] **Task 1.3** [DS-Flash]：在 `hub/src/services/listing-draft-service.mjs` 的 `confirmAndPublish` 认领租约前接入 `riskGuard.checkPermit` fail-closed 拦截（wave: 1, files: hub/src/services/listing-draft-service.mjs, access: read=hub/src/services/listing-draft-service.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 1.4：新增零依赖监控守卫客户端 `runtime/native/guard_client.py` 与受控启动器 `runtime/native/start-monitor-guarded.ps1`

- **涉及文件路径**：
  - `runtime/native/guard_client.py`（新建）
  - `runtime/native/start-monitor-guarded.ps1`（新建）
- **接口契约**：
  1. **严禁修改 `runtime/native/ai-goofish-monitor/` 上游源码**；守卫客户端放在 `runtime/native/` 根下（受 Git 跟踪）。
  2. `runtime/native/guard_client.py`（仅使用 Python 标准库：`argparse`、`json`、`os`、`re`、`sys`、`urllib`）：
     - `RISK_CODE_RE = re.compile(r"(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)", re.IGNORECASE)`。
     - `validate_loopback_hub_url(url)`：仅允许 `http`/`https` 协议且 host 属于 `{"127.0.0.1", "localhost", "::1"}`，否则抛 `ValueError("hub_url must be loopback")`。
     - 使用自定义 `_NoRedirectHandler(urllib.request.HTTPRedirectHandler)` 禁用跳转，避免请求被重定向出回环。
     - `detect_risk_code(text)`：命中 `RISK_CODE_RE` 返回匹配文本，否则返回 `None`。
     - `check_permit(hub_url="http://127.0.0.1:18780", egress_id="egress-monitor-default", action="detail", timeout_sec=3.0)`：
       - `action` 规范化为 `"list"` 或 `"detail"`；请求 `GET /api/v1/guard/permit?egress_id=...&action=...`。
       - HTTP `200` 且 JSON 为 dict 且 `data.get("allowed") is True` -> 返回 `{ "allowed": True, "suggested_delay_ms": ..., "remaining_detail_today": ... }`。
       - HTTP `429` -> 解析 JSON 返回 `{ "allowed": False, "reason": data.get("reason", "BLOCKED"), "retry_after_sec": data.get("retry_after_sec", 600), "http_status": 429 }`。
       - 其他非 200、JSON 解析失败、超时或网络异常 -> **fail-closed** 返回 `{ "allowed": False, "reason": "HUB_UNREACHABLE_FAIL_CLOSED", "retry_after_sec": 600 }`。
     - `report_outcome(hub_url="http://127.0.0.1:18780", egress_id="egress-monitor-default", source="ai_goofish_monitor", action="detail", outcome="success", risk_code=None, agent_token="", timeout_sec=3.0)`：
       - `POST /api/v1/guard/report` JSON 体（蛇形字段：`egress_id`、`source`、`action`、`outcome`、`risk_code`），若 `agent_token` 非空加 `Authorization: Bearer <token>`；返回 `{ "ok": True/False, "status": ..., "data": ... }`。
     - CLI 入口（`argparse`）：
       - `check --hub-url ... --egress-id ... --action detail|list --timeout 3.0`：打印 JSON；允许退出码 `0`，阻断退出码 `2`。
       - `report --hub-url ... --egress-id ... --source ... --action detail|list --outcome ... [--risk-code ...]`（优先读取环境变量 `XIANYU_HUB_AGENT_TOKEN`，不在命令行参数要求明文密钥）：打印 JSON；成功退出码 `0`，失败退出码 `1`。
  3. `runtime/native/start-monitor-guarded.ps1`：
     - 参数：`-HubUrl`（默认 `http://127.0.0.1:18780`）、`-EgressId`（默认 `$env:XY_GUARD_MONITOR_EGRESS_ID` 或 `egress-monitor-default`）、`-Action`（默认 `list`）、`-DryRun`（switch）。
     - 自动定位 `runtime/native/ai-goofish-monitor/.venv/Scripts/python.exe`（不存在则回退 `python`）。
     - 启动前执行 `guard_client.py check --hub-url ... --egress-id ... --action ...`；若退出码非 `0` 则输出阻断原因并 `exit $LASTEXITCODE`（绝不启动监控进程）。
     - 若 `-DryRun` 仅输出 `[OK] guard permit granted (dry-run)` 并 `exit 0`；否则提示用户监控底座入口并按 `runtime/native/ai-goofish-monitor` 启动（仅启动监控侧，绝不触碰卖家引擎）。
- **单行终端验收命令**：`uv --project solver run python -m py_compile runtime/native/guard_client.py`

- [x] **Task 1.4** [DS-Flash]：新增零依赖 `runtime/native/guard_client.py` 与 `runtime/native/start-monitor-guarded.ps1`（wave: 1, files: runtime/native/guard_client.py, runtime/native/start-monitor-guarded.ps1, access: read=runtime/native/start-hub.ps1,hub/src/server.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 1.5：`web/src/lib/api.ts` 新增风控总览、急停开关与人工复位 API 类型与方法

- **涉及文件路径**：`web/src/lib/api.ts`（120-160 行错误映射、215-285 行 `hubApi`）
- **接口契约**：
  1. 新增导出类型：
     - `GuardCircuitState = "CLOSED" | "COOLDOWN" | "FAIL_CLOSED" | "KILL_SWITCH"`
     - `GuardPolicy`、`GuardGlobalState`、`GuardHostNetwork`、`GuardEgressEntry`、`GuardOverviewResponse`（字段严格对齐 `hub/src/services/risk-guard.mjs` `getOverview()` 输出，蛇形键名如 `kill_switch`、`kill_reason`、`circuit_state`、`direct_public_ip_masked`、`probe_ok`、`egress_ledger`、`requires_manual_ack`、`health_status`、`isolation_ok`、`cooldown_until`、`backoff`）。
  2. `ERROR_TEXT_MAP` 增补：`RISK_GUARD_BLOCKED`、`GLOBAL_KILL_SWITCH`、`EGRESS_FAIL_CLOSED_OR_UNISOLATED`、`OPEN_MANUAL_ACK_REQUIRED`、`COOLDOWN_ACTIVE`、`enabled_boolean_required`、`risk_guard_unavailable` 友好中文文案。
  3. `hubApi` 新增三个方法：
     - `getGuardOverview: () => requestJson<{ ok: boolean; guard: GuardOverviewResponse }>("/api/v1/guard/overview")`
     - `setGuardKillSwitch: (enabled: boolean, reason: string | null, token?: string) => requestJson<{ ok: boolean; global_guard: GuardGlobalState }>("/api/v1/guard/kill-switch", { method: "POST", body: { enabled, reason }, token })`
     - `ackGuardReset: (egressId: string, note: string, token?: string) => requestJson<{ ok: boolean; egress: GuardEgressEntry }>(\`/api/v1/guard/egress/${encodeURIComponent(egressId)}/ack-reset\`, { method: "POST", body: { note }, token })`
  4. **默认态禁忌**：不得更改 `token` 仅内存态约束。
- **单行终端验收命令**：`npm --prefix web run typecheck`

- [x] **Task 1.5** [DS-Flash]：在 `web/src/lib/api.ts` 补齐风控熔断总览、急停开关、人工复位 API 方法与错误文案（wave: 1, files: web/src/lib/api.ts, access: read=web/src/lib/api.ts,hub/src/services/risk-guard.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：中枢装配、控制台熔断状态栏与 Python 守卫单测

### Task 2.1：`hub/src/index.mjs` 将 `riskGuard` 装配至 `opsEnhancer` 与 `listingDraftService`

- **涉及文件路径**：`hub/src/index.mjs`（30-88 行 `buildHub`）
- **接口契约**：
  1. 在 `buildHub(env)` 中将 `const riskGuard = createRiskGuardService({ store, config, dataDir: config.dataDir });` 提前至 `opsEnhancer` 与 `listingDraftService` 创建之前。
  2. 传给 `createOpsEnhancer({ config, store, riskGuard, defaultEgressId: config.guard.sellerEgressId })`。
  3. 传给 `createListingDraftService({ store, listingAdapter, handoffService, riskGuard, defaultEgressId: config.guard.sellerEgressId })`。
  4. 保持 `createHubServer({ ..., riskGuard })`、`buildHub` 返回值 `{ hub, config, listingAdapter }` 与 `main()` 启动流程不变。
- **单行终端验收命令**：`node --check hub/src/index.mjs && node --test tests/hub-risk-guard.test.mjs`

- [x] **Task 2.1** [DS-Flash]：在 `hub/src/index.mjs` 将 `riskGuard` 与 `sellerEgressId` 注入 `opsEnhancer` 与 `listingDraftService`（wave: 2, depends: Task 1.1, Task 1.2, Task 1.3, files: hub/src/index.mjs, access: read=hub/src/index.mjs,hub/src/config.mjs,hub/src/services/ops-enhancer.mjs,hub/src/services/listing-draft-service.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 2.2：新建 `web/src/components/guard-status-bar.tsx` 熔断状态栏与急停开关组件

- **涉及文件路径**：`web/src/components/guard-status-bar.tsx`（新建）
- **接口契约**：
  1. 严格遵循 `web/DESIGN.md` 与 `web/COMPONENTS.md`：仅使用 `@/components/ui/*`（`Button`、`Dialog`、`Input`、`StatusBadge`）与语义 CSS 变量／`.callout-accent`，**严禁出现 `bg-emerald-600`、`bg-indigo-600`、`border-amber-200`、`bg-amber-50/70`、`bg-slate-950` 等淘汰硬编码色类**。
  2. Props 接口：
     ```ts
     export interface GuardStatusBarProps {
       guard: GuardOverviewResponse | null;
       agentToken: string;
       onRefresh: () => Promise<void> | void;
       onOpenTokenDialog: () => void;
     }
     ```
  3. 展示内容：
     - 根据 `guard?.global_guard.circuit_state` 映射 `<StatusBadge />`：
       - `CLOSED` -> `tone="success"`（`"熔断闭合 · 正常"`）
       - `COOLDOWN` -> `tone="warning"`（`"退避冷却中"`）
       - `FAIL_CLOSED` -> `tone="danger"`（`"隔离异常 · 阻断"`）
       - `KILL_SWITCH` -> `tone="danger"`（`"全局急停已开启"`）
       - `null` -> `tone="neutral"`（`"风控未加载"`）
     - 显示脱敏本机出口 IP（`host_network.direct_public_ip_masked`）与出口台账统计（总数 / 隔离健康 / 冷却或待人工确认）。
     - 若 `kill_switch` 为 `true` 且有 `kill_reason`，在栏内以 `text-xs` 显示原因。
     - 当存在 `health_status === "OPEN_MANUAL"` 或 `requires_manual_ack === true` 的出口时，渲染紧凑「人工复位」入口按钮（点击打开轻量 `<Dialog>` 填写备注后调用 `hubApi.ackGuardReset`）。
     - 右侧常驻明确操作按钮：
       - 未急停时：`variant="destructive"` 或描边危险态按钮「全局急停」；
       - 已急停时：`variant="outline"` 按钮「解除急停」。
       - 点击均弹出 `<Dialog>` 确认（开启时支持填写可选原因，明示「卖家主引擎 `ydisks_seller_engine` 受保护不重启」）；调用 `hubApi.setGuardKillSwitch(enabled, reason, agentToken)`；遇 `HubApiError` 且 `status === 401` 时 toast 提示并调用 `onOpenTokenDialog()`；成功后 toast 并 `await onRefresh()`。
  4. **默认态禁忌**：不得写入 `localStorage`/`sessionStorage`；`guard === null` 时按钮禁用避免误调用。
- **单行终端验收命令**：`npm --prefix web run typecheck && node --test tests/web-design-spec.test.mjs`

- [x] **Task 2.2** [DS-Flash]：按 `ui-starter` 规范新建 `web/src/components/guard-status-bar.tsx` 熔断状态栏与急停/人工复位弹窗（wave: 2, depends: Task 1.5, files: web/src/components/guard-status-bar.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/lib/api.ts,web/src/components/ui/status-badge.tsx,web/src/components/ui/dialog.tsx,web/src/components/ui/button.tsx,web/src/components/ui/input.tsx|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 2.3：新建 `tests/test_guard_client.py` 守卫客户端行为与对抗单测

- **涉及文件路径**：`tests/test_guard_client.py`（新建）
- **接口契约**：
  1. 仅使用 Python 标准库（`unittest`、`http.server`、`threading`、`subprocess`、`sys`、`json`），通过 `127.0.0.1` 随机端口 `0` 起真实 mock Hub 服务。
  2. 必须覆盖：
     - `check_permit` 在 HTTP `200 { allowed: true, ... }` 下返回 `allowed: True`。
     - `check_permit` 在 HTTP `429 { allowed: false, reason: "COOLDOWN_ACTIVE", retry_after_sec: 3600 }` 下返回 `allowed: False` 与准确 reason。
     - `check_permit` 在不可达端口 / 非 200（如 `500`） / 非法 JSON 下均 **fail-closed** 返回 `allowed: False` 与 `HUB_UNREACHABLE_FAIL_CLOSED`。
     - `validate_loopback_hub_url` 拒绝非回环域名与非 http/https 协议，抛 `ValueError`。
     - `report_outcome` 发送蛇形 JSON 且携带 `Authorization: Bearer <token>`。
     - `detect_risk_code` 命中大小写 `rgv587`、`FAIL_SYS_USER_VALIDATE`、`x5sec`，未命中返回 `None`。
     - CLI 子进程调用 `guard_client.py check`：允许退出码 `0`，阻断/不可达退出码 `2`；`report` 使用环境变量 `XIANYU_HUB_AGENT_TOKEN` 成功退出码 `0`。
- **单行终端验收命令**：`uv --project solver run python -m unittest tests/test_guard_client.py`

- [x] **Task 2.3** [DS-Flash]：编写 `tests/test_guard_client.py` 覆盖 `guard_client.py` 正常放行、429 拦截、fail-closed、非回环拒绝、上报与 CLI 退出码（wave: 2, depends: Task 1.4, files: tests/test_guard_client.py, access: read=runtime/native/guard_client.py|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

---

## Module 3 [Wave 3]：控制台集成与业务链路对抗边界测试

### Task 3.1：`web/src/App.tsx` 挂载 `<GuardStatusBar />` 与风控状态刷新

- **涉及文件路径**：`web/src/App.tsx`（60-180 行状态与 `refreshAll`、260-325 行主内容区）
- **接口契约**：
  1. 在 `App` 中新增 `const [guardOverview, setGuardOverview] = React.useState<GuardOverviewResponse | null>(null);`。
  2. 在 `refreshAll` 中并行拉取 `hubApi.getGuardOverview()`（失败时降级设为 `null`，不阻断其余面板加载）；成功时 `setGuardOverview(guardRes.guard ?? null)`。
  3. 在 `<main>` 顶部（`focusMode` 为 `true` 时隐藏，与顶栏一致）挂载 `<GuardStatusBar guard={guardOverview} agentToken={agentToken} onRefresh={() => refreshAll(true)} onOpenTokenDialog={() => { setTokenDraft(agentToken); setTokenDialogOpen(true); }} />`。
  4. **默认态禁忌**：不得改动 `focusMode` `Escape` 退出逻辑与 `token` 内存态约束。
- **单行终端验收命令**：`npm --prefix web run typecheck && npm --prefix web run build && node --test tests/web-design-spec.test.mjs`

- [x] **Task 3.1** [DS-Flash]：在 `web/src/App.tsx` 接入 `getGuardOverview` 刷新并挂载常驻 `<GuardStatusBar />`（wave: 3, depends: Task 1.5, Task 2.2, files: web/src/App.tsx, access: read=web/src/App.tsx,web/src/components/guard-status-bar.tsx,web/src/lib/api.ts|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 3.2：补齐 `ops-enhancer` 与 `listing-draft-service` 风控联动对抗单测

- **涉及文件路径**：`tests/hub-pricing-ops.test.mjs`、`tests/hub-phase2-api.test.mjs`
- **接口契约**：
  1. `tests/hub-pricing-ops.test.mjs` 新增用例：
     - `ops-enhancer` 注入 `riskGuard` 时收到 `risk.triggered` 自动调用 `reportOutcome`（`outcome: "risk_hit"`，校验默认 `egressId`、显式合法 `egressId`、非法 `egressId` 回退默认值）。
     - `riskGuard.reportOutcome` 抛异常时仍正常写入告警并触发 `notifyFn`，返回 `guardReport.ok === false`。
  2. `tests/hub-phase2-api.test.mjs` 新增用例：
     - `listing-draft-service` 注入 `riskGuard` 时，`checkPermit` 返回 `{ allowed: false, reason: "COOLDOWN_ACTIVE", retry_after_sec: 3600 }` 会抛出 `429 RISK_GUARD_BLOCKED`，草稿保持原状态且不调用 `listingAdapter.publishItem`。
     - `checkPermit` 抛异常时 fail-closed 抛出 `503 RISK_GUARD_UNAVAILABLE`，草稿保持原状态且不调用 `listingAdapter.publishItem`。
     - `checkPermit` 返回 `{ allowed: true }` 时正常走完发布流程。
- **单行终端验收命令**：`node --test tests/hub-pricing-ops.test.mjs tests/hub-phase2-api.test.mjs`

- [x] **Task 3.2** [DS-Flash]：补充 `ops-enhancer` 自动上报与 `listing-draft-service` `checkPermit` 拦截/fail-closed 异常对抗测试（wave: 3, depends: Task 1.2, Task 1.3, files: tests/hub-pricing-ops.test.mjs, tests/hub-phase2-api.test.mjs, access: read=tests/hub-pricing-ops.test.mjs,tests/hub-phase2-api.test.mjs,hub/src/services/ops-enhancer.mjs,hub/src/services/listing-draft-service.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

### Task 3.3：在 `tests/hub-risk-guard.test.mjs` 补齐 `buildHub` 全链路「告警 -> 退避 -> 拦截 -> 急停」集成测试

- **涉及文件路径**：`tests/hub-risk-guard.test.mjs`
- **接口契约**：
  1. 使用 `fs.mkdtemp` 独立临时目录与 `XIANYU_HUB_PORT: "0"` 调真实 `buildHub(env)` 并 `hub.start()`（结束 `hub.stop()` 并清理临时目录）。
  2. 端到端验证：
     - 未探活状态下调用 `POST /api/v1/listings/drafts/:id/publish`（带 `confirmed: true`）返回 `429 RISK_GUARD_BLOCKED`（`EGRESS_FAIL_CLOSED_OR_UNISOLATED`）。
     - 完成 `host/probe` 与 `egress/probe`（针对 `egress-seller-default`）隔离通过后，向 `POST /api/v1/webhooks/seller` 发送 `risk.triggered` -> `GET /api/v1/guard/overview` 确认 `egress-seller-default` 进入 `COOLDOWN` -> 再次调用 `publish` 返回 `429` 且 `error: "COOLDOWN_ACTIVE"`、`code: "RISK_GUARD_BLOCKED"`。
     - 调用 `POST /api/v1/guard/kill-switch` `{ enabled: true, reason: "manual_stop" }` 后，`GET /api/v1/guard/permit` 返回 `429 GLOBAL_KILL_SWITCH`，`publish` 也返回 `429 GLOBAL_KILL_SWITCH`。
- **单行终端验收命令**：`node --test tests/hub-risk-guard.test.mjs`

- [x] **Task 3.3** [DS-Flash]：在 `tests/hub-risk-guard.test.mjs` 新增 `buildHub` 全链路「risk.triggered -> 退避熔断 -> publish 拦截 -> 急停拦截」集成测试（wave: 3, depends: Task 2.1, files: tests/hub-risk-guard.test.mjs, access: read=tests/hub-risk-guard.test.mjs,hub/src/index.mjs,hub/src/server.mjs,hub/src/services/risk-guard.mjs|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：全量回归验证、二次审查与收口

### Task 4.1：全量回归、分级审计、视觉验收与计划状态更新

- **涉及文件路径**：`docs/plans/2026-12-30-risk-guard-active-wiring.md`
- **接口契约**：
  1. 运行全量 Node 测试、Python `solver` 与 `guard_client` 测试、`web` `typecheck` + `build`、`doctor.mjs --no-probe`。
  2. 完成收尾分级审计（异构初审 + 主控终裁），并验证控制台 `GuardStatusBar` 渲染无报错。
  3. 检查 `.tmp/handoffs/run-plan-alerts-latest.md`（若生成）并汇报降级告警。
  4. 将本计划顶部状态更新为 `状态：已完成`，并勾选 `[x]`。
- **单行终端验收命令**：`node --test tests/*.test.mjs && uv --project solver run pytest solver/tests/test_solver.py && uv --project solver run python -m unittest tests/test_guard_client.py && npm --prefix web run typecheck && npm --prefix web run build && node scripts/doctor.mjs --no-probe`

- [ ] **Task 4.1** [Architect]：运行全量回归、分级审计与控制台验收并更新计划状态为已完成（wave: 4, depends: Task 2.3, Task 3.1, Task 3.2, Task 3.3, files: docs/plans/2026-12-30-risk-guard-active-wiring.md, access: read=docs/plans/2026-12-30-risk-guard-active-wiring.md|forbid=.env,runtime/native/ai-goofish-monitor|cwd=.|profile=workspace-edit）
