# 控制台「全局熔断横幅 + 出口健康账本」实施计划

状态：已完成

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。
>
> **项目红线**：严禁修改 `ai-goofish-monitor`、`Ydisks-Xianyu-Helper`、`goofish-cli` 任何上游源码；严禁新增 npm 依赖、打包构建工具或外部 CDN 资源；严禁触发重启/停止 `ydisks_seller_engine`；会话 Token 仅存于 React 内存，严禁写入 `localStorage` / `sessionStorage` / Cookie 或 URL Query；不开发 `trends.mjs` 或榜单页。
>
> **前置基线**：本计划保留工作区已有未提交改动（`docs/plans/2026-12-30-risk-guard-active-wiring.md` 产出的 `guard-status-bar.tsx`、`web/src/App.tsx`、`web/src/lib/api.ts` 等），在其上做向后兼容增量升级，不回滚既有进度。

---

## 一、实码核对结论与默认适配方案

1. **前端底座**：`hub/` 下不存在原生零框架 HTML/CSS/JS 页面，`127.0.0.1:18780` 由 `hub/src/server.mjs` 托管 `web/dist`（现有 React 19 + Vite + Tailwind v4 + shadcn/ui 控制台，`tests/web-design-spec.test.mjs` 强校验构建产物、设计令牌与 `<StatusBadge />`）。本计划**直接复用现有 `web/` 控制台**，零新增 npm 依赖、零外部 CDN，核心状态与格式化逻辑抽离为无 DOM 的 `web/src/lib/guard-view.mjs` 供 `node --test` 直跑。
2. **探活接口语义陷阱（高危防误触）**：`POST /api/v1/guard/egress/probe`（`hub/src/server.mjs:596-608`）当前只是**写入探针结果**的接口，不会由服务端主动探测公网 IP；空参数调用 `{ egress_id }` 会判定 `probeOk = false` 并把健康出口误置为 `FAIL_CLOSED`。本计划默认**禁止**前端直接发空探活请求：本机基线与出口行提供「刷新状态」按钮，以及显式填写 `ok` / `public_ip` / `latency_ms` 的「上报探针结果」轻量弹窗（如后续需真正服务端主动探活，需另行确认探测端点与网络策略）。
3. **`GET /api/v1/guard/overview` 鉴权与脱敏**：
   - 脱敏已核实：`overview` 不含原始完整公网 IP、`XY_INGEST_TOKEN` 或 Cookie，仅返回 `direct_public_ip_masked` / `public_ip_masked` 与带盐 SHA-256 hash。
   - 鉴权现状：`hub/src/server.mjs:567-571` 目前未调用 `requireWriteAuth(req)`，`tests/hub-risk-guard.test.mjs` 多处用例直接断言无鉴权返回 `200`。本计划默认**保持现有回环无鉴权只读行为**（前端仍预留 `401/403` 自动停轮询与鉴权提示分支；若主人拍板要改为强制 `401`，将在 Task 1.1 中一并切换并同步更新既有测试）。
4. **字段差异向后兼容映射**：
   - `egress_ledger`：实码为对象字典 `{ [egress_id]: entry }`，非数组；前端统一 `Object.values()` 转数组并按 `egress_id` 排序。
   - 脱敏 IP：实码为 `public_ip_masked`（兼容兜底读取 `verified_public_ip_masked`）。
   - 缺失可选展示字段（`label` / `type` / `role` / `meta.latency_ms`）：优先读取 `entry[field]` 与 `entry.meta[field]`，缺失时优雅降级显示 `egress_id` 或 `—`。
   - `paused_scopes` 与 `cookie_updated`：在 `risk-guard.mjs` 做最小向后兼容补充（详见 Task 1.1）。

---

## Module 1 [Wave 1]：后端最小兼容补齐、无 DOM 纯函数与前端 API 契约

### Task 1.1：`hub/src/services/risk-guard.mjs` 与 `hub/src/server.mjs` 最小只读/兼容扩展

- **涉及文件路径**：
  - `hub/src/services/risk-guard.mjs`（`getOverview` 483-520 行、`ackManualReset` 846-876 行）
  - `hub/src/server.mjs`（`handleGuardAckReset` 637-644 行）
- **接口契约**：
  1. 新增纯辅助函数 `computePausedScopes(state)`，在 `getOverview()` 返回对象中新增只读字段 `paused_scopes`（不改变任何既有字段名与含义）：
     - 固定 5 个受控能力键：`monitor_crawl`（监控采集）、`ext_auto_refresh`（扩展自动刷新）、`draft_publish`（草稿发布）、`rate_followup`（评后跟进）、`auto_pricing`（自动议价）。
     - 判定规则：当 `global_guard.kill_switch === true` 或 `circuit_state === "FAIL_CLOSED"` 时全部为 `true`（已暂停）；当存在 `OPEN_MANUAL` 或 `COOLDOWN` 出口时，`monitor_crawl` / `ext_auto_refresh` / `draft_publish` 为 `true`，`rate_followup` / `auto_pricing` 保持 `false`（仅阻断采集与发布链路，绝不触碰 `ydisks_seller_engine`）；其余 `CLOSED` 态全部为 `false`（运行中）。
     - 若主人确认将 `GET /api/v1/guard/overview` 切为强制 Bearer 鉴权，则同步在 `handleGuardOverview` 加 `requireWriteAuth(req)`（默认不改）。
  2. `ackManualReset({ egressId, note = "", cookieUpdated = false })`：
     - 可选接收 `cookieUpdated`（`server.mjs` 兼容读取 `source.cookie_updated ?? source.cookieUpdated`），按 `Boolean(...)` 规范化后写入 `ACK_MANUAL_RESET` 事件的 `cookie_updated` 字段；未传时默认 `false`，完全向后兼容既有调用。
  3. **默认态禁忌**：不得放宽 `checkPermit` 拦截条件；不得修改 `maskIp`、IP hash 盐值逻辑或 `PROTECTED_NEVER_RESTART`；`overview` 严禁暴露完整真实 IP 或任何 Token。
- **单行终端验收命令**：`node --check hub/src/services/risk-guard.mjs && node --check hub/src/server.mjs && node --test tests/hub-risk-guard.test.mjs`

- [x] **Task 1.1** [DS-Flash]：在 `risk-guard.mjs` 与 `server.mjs` 中向后兼容补充只读 `paused_scopes` 与可选 `cookie_updated` 事件记录（wave: 1, files: hub/src/services/risk-guard.mjs, hub/src/server.mjs, access: read=hub/src/services/risk-guard.mjs,hub/src/server.mjs|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

### Task 1.2：新建无 DOM 纯函数模块 `web/src/lib/guard-view.mjs` 及类型声明

- **涉及文件路径**：
  - `web/src/lib/guard-view.mjs`（新建）
  - `web/src/lib/guard-view.d.ts`（新建，供 TypeScript 零配置引用）
- **接口契约**：
  1. 严禁引用 DOM API、`window`、`document` 或任何 npm 包，确保 `node --test` 与 Vite 均可直接导入。
  2. 导出纯函数清单：
     - `BACKOFF_LEVEL_LABELS`：`{ 1: "L1: 1h", 2: "L2: 6h", 3: "L3: 24h" }`。
     - `SCOPE_META`：5 个受控范围键与中文标签映射。
     - `escapeHtml(value)`：严格转义 `&`、`<`、`>`、`"`、`'`（非字符串先安全转字符串，`null`/`undefined` 返回 `""`）。
     - `normalizeEgressList(ledger)`：兼容对象字典或数组，过滤非法项并按 `egress_id` 升序排列。
     - `getBannerSeverity(guard, nowMs)`：按严格优先级返回 `{ level: "critical" | "manual" | "cooldown" | "normal", tone: "danger" | "warning" | "success", title, detail, primaryEgressId, cooldownUntil, backoffLevel, lastRiskCode, triggeredAt }`：
       1. `kill_switch === true` 或存在 `FAIL_CLOSED`（或 `requires_ip_isolation !== false && isolation_ok === false && health_status !== "UNKNOWN"`）→ `critical` / `danger`
       2. 存在 `OPEN_MANUAL` 或 `requires_manual_ack === true` → `manual` / `danger`（携带锚点 `primaryEgressId`）
       3. 存在 `COOLDOWN` 或 `cooldown_until > nowMs` → `cooldown` / `warning`（取最晚/最高退避出口的 `backoffLevel`、`cooldownUntil` 与最近风控码）
       4. 其余 `CLOSED` → `normal` / `success`
     - `formatCountdown(targetMs, nowMs)`：归零/非数值/过期返回 `{ text: "00:00", remainingMs: 0, expired: true }`；`< 1h` 返回 `mm:ss`；`>= 1h` 返回 `Xh Ym`（补零分钟）。
     - `calcQuotaUsage(used, limit)`：安全处理 `0` / 负数 / `NaN` / 超额边界，返回 `{ used, limit, percent, level: "normal" | "warning" | "danger" }`（`>= 100%` 为 `danger`，`>= 80%` 为 `warning`，其余 `normal`；`percent` 展示封顶 `100` 用于进度条宽度，另带 `rawPercent` 或直接 `used / limit` 文案显示超额）。
     - `normalizePausedScopes(guard)`：优先读取 `guard.paused_scopes`，缺失时按 `getBannerSeverity` 同源规则前端兜底推导，返回 5 项 `{ key, label, paused }`。
     - `getIsolationMeta(entry)`：返回 `{ tone: "success" | "danger" | "neutral", label }`（`isolation_ok === true` → 绿「已与主号隔离」；`isolation_ok === false && health_status !== "UNKNOWN"` 且已有探活 IP → 红「与主号本机 IP 重合 · 已禁止采集」或「探活失败」；否则灰「未探活 / 未知」）。
     - `findLastRiskCode(recentEvents, egressId)`：从 `recent_events` 倒序查找指定出口（或全局）最近一条非空 `risk_code`。
     - `formatClockTime(msOrIso)`：输出 `HH:MM:SS` 本地时间戳（无效值返回 `--:--:--`）。
     - `normalizeRecentEvents(events, limit = 20)`：倒序取最近 `limit` 条并规范化为 `{ key, timeText, egressId, source, action, outcome, detail, isRisk }`（全部纯文本字段，无 HTML 拼接）。
- **单行终端验收命令**：`node --check web/src/lib/guard-view.mjs`

- [x] **Task 1.2** [DS-Flash]：新建无 DOM 纯函数模块 `web/src/lib/guard-view.mjs` 与 `web/src/lib/guard-view.d.ts`（wave: 1, files: web/src/lib/guard-view.mjs, web/src/lib/guard-view.d.ts, access: read=hub/src/services/risk-guard.mjs,web/src/lib/api.ts,web/tsconfig.json|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

### Task 1.3：`web/src/lib/api.ts` 扩展类型、`ackGuardReset` 与探针上报方法

- **涉及文件路径**：`web/src/lib/api.ts`（155-185 行风控类型、355-375 行 `hubApi`）
- **接口契约**：
  1. 扩展 `GuardOverviewResponse`：新增可选字段 `paused_scopes?: Record<string, boolean>`；扩展 `GuardEgressEntry` 可选字段 `verified_public_ip_masked?: string`、`label?: string`、`type?: string`、`role?: string`。
  2. `hubApi.ackGuardReset(egressId, note, token?, cookieUpdated?)`：向 `POST /api/v1/guard/egress/:id/ack-reset` 发送 `{ note, cookie_updated: Boolean(cookieUpdated) }`（向后兼容旧的 3 参数调用）。
  3. 新增 `hubApi.reportEgressProbe(payload, token?)`：显式要求传入 `{ egress_id, ok, public_ip, meta? }`，并在调用前校验 `typeof payload.ok === "boolean"`（防止空参数误打死出口）。
  4. **默认态禁忌**：不得更改 `requestJson` 的内存 Token 鉴权封装，不得将 Token 拼入 URL Query。
- **单行终端验收命令**：`npm --prefix web run typecheck`

- [x] **Task 1.3** [DS-Flash]：在 `web/src/lib/api.ts` 补充 `paused_scopes` 类型、`cookie_updated` 参数与显式探针上报方法（wave: 1, files: web/src/lib/api.ts, access: read=web/src/lib/api.ts|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：全局熔断横幅、出口健康账本组件与纯函数单测

### Task 2.1：升级 `web/src/components/guard-status-bar.tsx` 为 4 级全局熔断横幅

- **涉及文件路径**：`web/src/components/guard-status-bar.tsx`
- **接口契约**：
  1. 严格遵循 `web/DESIGN.md` 与 `web/COMPONENTS.md`：仅用 `@/components/ui/*`（`Button`、`Dialog`、`Input`、`StatusBadge`、`Badge`、`Checkbox`）与语义 CSS 变量／`.callout-accent`，严禁淘汰硬编码色类，严禁使用 `dangerouslySetInnerHTML` / `innerHTML`。
  2. Props 扩展（向后兼容现有 `App.tsx`）：
     - `guard`、`guardError`、`guardAuthError`、`lastUpdatedAt`、`refreshing`、`agentToken`、`nowMs`（可选，由外层 1s ticker 驱动避免重复定时器）、`onRefresh`、`onJumpToEgress`（可选锚点跳转回调）、`onOpenTokenDialog`。
  3. 4 级状态横幅（调用 `getBannerSeverity(guard, nowMs)`）：
     - **优先级 1（`critical` 强红）**：`kill_switch === true` 或存在 `FAIL_CLOSED`，展示明确阻断原因与触发时间；提供 `[刷新状态]` 与（急停态下）`[解除急停]` 按钮。
     - **优先级 2（`manual` 深橙/红）**：存在 `OPEN_MANUAL` 出口，提示「存在需人工接管解锁的出口（连续风控已达上限）」，并提供锚点跳转按钮滚动定位至对应出口行。
     - **优先级 3（`cooldown` 琥珀黄）**：存在 `COOLDOWN` 出口，展示退避档位（`L1: 1h` / `L2: 6h` / `L3: 24h`）、`1s` 本地实时倒计时（`mm:ss` / `Xh Ym`）及最近风控码（如 `RGV587`）。
     - **优先级 4（`normal` 浅绿）**：显示「风控门禁正常 · 配额与出口隔离保护中」，提供 `[一键急停]` 按钮。
  4. 任意状态下常驻展示：
     - **受控范围徽章（`paused_scopes`）**：清晰区分「监控采集 / 扩展自动刷新 / 草稿发布 / 评后跟进 / 自动议价」的「运行中」或「已暂停」。
     - **静默护栏提示**：`卖家主引擎（Ydisks）物理隔离，中枢熔断不连带重启`。
     - **鉴权失效提示**：当 `guardAuthError` 非空时醒目提示 Bearer 鉴权失效并提供「配置会话 Token」入口。
  5. **二次确认弹窗**：`[一键急停]` 与 `[解除急停]` 均弹出 `<Dialog>`，要求填写简短原因（`reason`，前端非空校验防误触）后再提交 `POST /api/v1/guard/kill-switch`。
- **单行终端验收命令**：`npm --prefix web run typecheck && node --test tests/web-design-spec.test.mjs`

- [x] **Task 2.1** [DS-Flash]：升级 `web/src/components/guard-status-bar.tsx` 实现 4 级全局熔断横幅、受控范围徽章与必填原因二次确认急停弹窗（wave: 2, depends: Task 1.2, Task 1.3, files: web/src/components/guard-status-bar.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/components/guard-status-bar.tsx,web/src/lib/guard-view.d.ts,web/src/lib/api.ts|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

### Task 2.2：新建 `web/src/components/guard-ledger-panel.tsx`（本机基线 + 出口健康账本 + 近期风控事件折叠区）

- **涉及文件路径**：`web/src/components/guard-ledger-panel.tsx`（新建）
- **接口契约**：
  1. 严格复用 `@/components/ui/*`：`Card`、`Table`、`Button`、`Dialog`、`Input`、`Checkbox`、`StatusBadge`、`Accordion`、`Badge`；全部动态字符串均走 React JSX 自动转义渲染，严禁 `dangerouslySetInnerHTML`。
  2. **本机直连基线信息条**：展示 `host_network.direct_public_ip_masked`、`last_probed_at`、`probe_ok` 状态徽章，以及 `[刷新账本]` 按钮（说明：不盲发空探活请求避免误触发 `FAIL_CLOSED`）。
  3. **出口健康账本表格**（每行 `id="guard-egress-row-<egress_id>"` 支持锚点跳转高亮，外层容器 `overflow-x-auto` 保证桌面不溢出、窄屏可横滚）：
     - 出口标识与角色：别名（优先 `label`/`meta.label`）、`egress_id`、类型（`type`/`meta.type`）、角色（`role`/`meta.role`）。
     - 脱敏出口 IP 与隔离校验：`public_ip_masked`（兜底 `verified_public_ip_masked`）+ `getIsolationMeta()` 三态徽章（绿「已与主号隔离」/ 红「与主号本机 IP 重合 · 已禁止采集」/ 灰或红「未探活 / 探活失败」）。
     - 健康态与退避状态：`health_status`、`backoff.level`、本地 `1s` 实时倒计时；`requires_manual_ack === true` 时显式标注「需人工解锁」。
     - 滑动窗口统计：`1h` 与 `24h` 的 `成功 / 失败 / 风控命中`（`risk_hit > 0` 红字高亮）及 `meta.latency_ms`（缺失显示 `—`）。
     - 详情配额进度条：`1h 详情数 / policy.detail_per_hour` 与 `24h 详情数 / policy.detail_per_day`（调用 `calcQuotaUsage`：80% 标黄，100% 及超额标红）。
     - 单行受控操作：
       - `[上报探针]`（受控弹窗，显式选择探针成功/失败、填写脱敏确认的 IP 与可选延迟 ms，调用 `hubApi.reportEgressProbe`，请求期间置灰防连点）。
       - `[人工解锁]`：在 `COOLDOWN` / `OPEN_MANUAL` / `FAIL_CLOSED` / `requires_manual_ack` 时启用；弹窗要求**必填 `note`** 并勾选 **「已确认完成人工验证或更换小号 Cookie（`cookie_updated`）」**，提交 `hubApi.ackGuardReset` 后立即刷新账本。
     - 空态：`egress_ledger` 为空时显示清晰的空状态提示，无 JS 异常。
  4. **近期风控事件折叠区**：默认折叠或展开的 `<Accordion>`，展示最近 20 条规范化脱敏事件（时间、出口、来源、动作、结果、风控码/原因），无事件时显示空状态提示。
- **单行终端验收命令**：`npm --prefix web run typecheck && node --test tests/web-design-spec.test.mjs`

- [x] **Task 2.2** [DS-Flash]：新建 `web/src/components/guard-ledger-panel.tsx` 实现本机基线信息条、出口健康账本表格、人工解锁弹窗与近期风控事件折叠区（wave: 2, depends: Task 1.2, Task 1.3, files: web/src/components/guard-ledger-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/lib/guard-view.d.ts,web/src/lib/api.ts,web/src/components/ui/table.tsx,web/src/components/ui/checkbox.tsx,web/src/components/ui/accordion.tsx,web/src/components/ui/dialog.tsx,web/src/components/ui/status-badge.tsx|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

### Task 2.3：新建 `tests/guard-view.test.mjs` 纯函数与 XSS 防护单元测试

- **涉及文件路径**：`tests/guard-view.test.mjs`（新建）
- **接口契约**：
  1. 使用 Node 原生 `node:test` 与 `node:assert/strict` 直接导入 `web/src/lib/guard-view.mjs`。
  2. 必须覆盖：
     - `getBannerSeverity`：`CLOSED`、`COOLDOWN (L1/L2/L3)`、`OPEN_MANUAL`、`FAIL_CLOSED`、`KILL_SWITCH` 及混合多出口最高优先级裁决。
     - `formatCountdown`：`> 1h`、`mm:ss`、恰好归零、负数过期、`null`/`NaN` 边界。
     - `calcQuotaUsage`：`0%`、`79%`、`80%`、`100%`、`150%` 超额、`limit = 0` / 非法值边界。
     - `escapeHtml`：`<img src=x onerror=alert(1)>`、`"><script>alert(1)</script>`、单引号与 `&` 完整转义。
     - `normalizeEgressList` / `getIsolationMeta` / `normalizePausedScopes` / `normalizeRecentEvents`：空账本、`isolation_ok: false` 冲突红标、缺失字段脏数据兜底、最近 20 条倒序截断。
- **单行终端验收命令**：`node --test tests/guard-view.test.mjs`

- [x] **Task 2.3** [DS-Flash]：编写 `tests/guard-view.test.mjs` 覆盖状态优先级、倒计时、配额边界、XSS 转义与脏数据兜底（wave: 2, depends: Task 1.2, files: tests/guard-view.test.mjs, access: read=web/src/lib/guard-view.mjs|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

---

## Module 3 [Wave 3]：总览页挂载、安全轮询解耦与后端脱敏回归测试

### Task 3.1：`web/src/components/overview-panel.tsx` 与 `web/src/App.tsx` 接入账本与轮询状态机

- **涉及文件路径**：
  - `web/src/components/overview-panel.tsx`（210-264 行底座健康卡片下方）
  - `web/src/App.tsx`（60-200 行状态与轮询、260-325 行主内容区）
- **接口契约**：
  1. **轮询与倒计时彻底解耦**：
     - `App.tsx` 单独维护 `fetchGuardOnly()`、`guardOverview`、`guardError`、`guardAuthError`、`guardLastUpdatedAt`、`guardPollingPaused`、`nowMs`。
     - 每 `15s` 静默轮询 `GET /api/v1/guard/overview`（不连带刷其余总览/事件接口，避免无谓请求）。
     - 监听 `document.visibilityState`：切后台暂停 `15s` 轮询，切回 `visible` 时立即补刷 1 次并恢复定时器。
     - **`401/403` 鉴权熔断**：遇 `HubApiError` 且状态码为 `401` 或 `403`，立即停止自动轮询、置 `guardAuthError` 明确提示重新配置会话 Token（禁止死循环刷请求）；用户更新 `agentToken` 后自动解除暂停并补刷 1 次。
     - **`500/503`/断网降级**：仅更新 `guardError` 在风控区块展示降级告警，绝不拖垮总览页其他既有模块。
     - 轻量 `1s` `setInterval` 仅更新 `nowMs` 驱动本地倒计时渲染；检测到任一 `COOLDOWN` 出口刚从 `> 0` 跨越归零时，触发 **1 次** `fetchGuardOnly()` 同步服务端真实状态（使用 ref 记录已触发归零的 `egress_id:cooldown_until`，避免反复连刷）。
  2. **锚点跳转**：在 `GuardStatusBar` 点击「查看待解锁出口」时切到 `overview` tab 并滚动高亮对应 `#guard-egress-row-<egress_id>`。
  3. **挂载位置**：`OverviewPanel` 在现有「子能力运行态」底座卡片下方渲染 `<GuardLedgerPanel />`（接收外层状态与回调）。
  4. **默认态禁忌**：不得破坏 `focusMode` `Escape` 退出逻辑与 Token 仅内存态约束。
- **单行终端验收命令**：`npm --prefix web run typecheck && npm --prefix web run build && node --test tests/web-design-spec.test.mjs`

- [x] **Task 3.1** [DS-Flash]：在 `App.tsx` 与 `OverviewPanel` 中接入 15s 可见性感知轮询、401/403 停轮询、1s 本地倒计时归零补刷与出口账本面板挂载（wave: 3, depends: Task 2.1, Task 2.2, files: web/src/App.tsx, web/src/components/overview-panel.tsx, access: read=web/src/App.tsx,web/src/components/overview-panel.tsx,web/src/components/guard-status-bar.tsx,web/src/components/guard-ledger-panel.tsx,web/src/lib/guard-view.d.ts|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

### Task 3.2：`tests/hub-risk-guard.test.mjs` 补齐 `overview` 脱敏、`paused_scopes` 与 `cookie_updated` 回归测试

- **涉及文件路径**：`tests/hub-risk-guard.test.mjs`
- **接口契约**：
  1. 校验 `GET /api/v1/guard/overview` 响应文本中**绝不包含**探针传入的完整原始 IP（如 `"203.0.113.10"`、`"198.51.100.20"`）、`XY_INGEST_TOKEN` 或 `agent-secret`。
  2. 校验 `paused_scopes` 在 `CLOSED`、`COOLDOWN`、`FAIL_CLOSED`、`KILL_SWITCH` 四态下的准确布尔值，且 `protected_never_restart` 恒包含 `ydisks_seller_engine`。
  3. 校验 `POST /api/v1/guard/egress/:id/ack-reset` 传入 `cookie_updated: true` 时，`ACK_MANUAL_RESET` 事件准确记录 `cookie_updated: true`，未传时默认 `false`。
- **单行终端验收命令**：`node --test tests/hub-risk-guard.test.mjs`

- [x] **Task 3.2** [DS-Flash]：在 `tests/hub-risk-guard.test.mjs` 新增 `overview` 脱敏、`paused_scopes` 状态映射与 `cookie_updated` 回归测试（wave: 3, depends: Task 1.1, files: tests/hub-risk-guard.test.mjs, access: read=tests/hub-risk-guard.test.mjs,hub/src/services/risk-guard.mjs,hub/src/server.mjs|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：全量回归验证、本地联调与计划收口

### Task 4.1：回归测试、构建验收与计划状态更新

- **涉及文件路径**：`docs/plans/2026-12-30-guard-console-ui.md`
- **接口契约**：
  1. 运行全量 Node 测试（包含 `tests/guard-view.test.mjs`、`tests/hub-risk-guard.test.mjs`、`tests/web-design-spec.test.mjs` 及其余 `hub/` 单测）+ `npm --prefix web run typecheck && npm --prefix web run build`。
  2. 本地启动 `hub/`（隔离临时目录与端口）完成以下 5 步联调自检：
     - 打开 `127.0.0.1:18780` 确认「全局熔断横幅 + 出口健康账本 + 近期风控事件」正常渲染，Console 零报错；
     - `[一键急停]` 填原因后刷新确认强红急停态持久化，再 `[解除急停]` 恢复；
     - 模拟上报 1 次 `RGV587` 风控事件，确认横幅切琥珀黄并开始 `L1: 1h` 倒计时、计数 +1、近期事件可见；
     - 弹窗勾选 `cookie_updated` 并填 `note` 执行 `[人工解锁]`，确认退避归零并恢复正常；
     - 模拟 `isolation_ok: false` 与空 `egress_ledger` 场景，确认标红告警与空态显示正常、无 JS 异常。
  3. 完工回报须按「修改/新增文件清单、与 `risk-guard.mjs` 核对差异及兼容方式、测试命令与通过结果、仍需真机浏览器人工确认项」4 节输出，并将本计划顶部更新为 `状态：已完成`。
- **单行终端验收命令**：`node --test tests/*.test.mjs && npm --prefix web run typecheck && npm --prefix web run build`

- [x] **Task 4.1** [Architect]：执行全量测试、构建与联调验收并更新计划状态为已完成（wave: 4, depends: Task 2.3, Task 3.1, Task 3.2, files: docs/plans/2026-12-30-guard-console-ui.md, access: read=docs/plans/2026-12-30-guard-console-ui.md|forbid=.env,runtime/native/ai-goofish-monitor,runtime/native/ydisks-xianyu-helper,runtime/native/goofish-cli|cwd=.|profile=workspace-edit）
