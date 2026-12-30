# xianyu 安全红线与增量审计修复计划

状态：已完成

> **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。

---

## Module 1 [Wave 1]：后端鉴权、跨站防护与 CLI 参数边界加固

### Task 1.1：Hub 写接口鉴权与跨站请求校验

- **涉及文件路径**：`hub/src/server.mjs`（目标函数区间：`readJsonBody` 87-98、`handleUpsertHandoff` 376-381、`handleCaptchaSolve` 426-449、`handleCreateDraft`/`handleImportDraft`/`handlePrepareDraft`/`handlePublishDraft` 456-487、`route` 520-628）
- **接口契约**：
  1. 新增辅助函数 `requireWriteAuth(req)`：调用 `sellerAdapter.verifyBearer(req.headers.authorization)`，未通过抛出 `httpError(401, "unauthorized")`。在 `handleUpsertHandoff`、`handleCaptchaSolve`、`handleCreateDraft`、`handleImportDraft`、`handlePrepareDraft`、`handlePublishDraft` 入口执行 `requireWriteAuth(req)`（注意 `handleMonitorWebhook` 保持免 Bearer，供本地 `ai-goofish-monitor` webhook 回调；`handleAgentCallback` 与 `handleUpsertPricingRule` 维持现有 `verifyBearer`；`handleSellerWebhook` 维持 HMAC 签名校验）。
  2. 新增辅助函数 `verifyLoopbackOrigin(req)`：读取 `req.headers.origin` 与 `req.headers.referer`；若均为空则放行（兼容 curl / Node / PowerShell 本机调用）；若存在非空值，解析其 `URL`，仅允许 `hostname === "127.0.0.1" || hostname === "localhost"`（不限端口），否则抛出 `httpError(403, "forbidden_origin")`。在所有 `POST` / `PUT` / `PATCH` / `DELETE` 接口进入业务处理前校验。
  3. 修改 `readJsonBody(req)`：先读取 `raw = await readBody(req)`；若 `raw.trim() === ""` 返回 `{}`；若非空，检查 `req.headers["content-type"]`（大小写无关），必须包含 `application/json`，否则抛出 `httpError(415, "content_type_must_be_json")`，再执行 `JSON.parse(raw)`。
  4. **默认态与红线禁忌**：严禁修改 `server.listen(port, LOOPBACK_HOST)` 的 `127.0.0.1` 绑定；严禁在错误响应或日志中打印 `req.headers.authorization` 或 `cookies_patch`。
- **单行终端验收命令**：`node --check hub/src/server.mjs && node --test tests/hub-env-doctor-static.test.mjs`

- [x] **Task 1.1** [DS-Flash]：为 `hub/src/server.mjs` 的写接口补齐 Bearer 鉴权、`application/json` 校验与回环 `Origin`/`Referer` 校验（wave: 1, files: hub/src/server.mjs, access: read=hub/src/server.mjs,hub/src/adapters/seller-adapter.mjs|forbid=D:/projects/ui-starter|cwd=.|profile=workspace-edit）

### Task 1.2：Listing Adapter CLI 参数注入边界加固

- **涉及文件路径**：`hub/src/adapters/listing-adapter.mjs`（目标函数区间：`buildPublishArgs` 109-181、`uploadMedia` 313-341、`recommendCategory` 343-369）
- **接口契约**：
  1. 新增参数安全校验辅助函数 `hasUnsafeCliValue(value, { allowLeadingDash = false } = {})`：若字符串包含 `\0`、`\r`、`\n` 返回 `true`；若 `!allowLeadingDash && value.startsWith("-")` 返回 `true`。
  2. `buildPublishArgs(draft, { dryRun })`：
     - `title`、`desc` 若 `hasUnsafeCliValue(val)`（含前导 `-` 或控制字符），返回 `{ error: failure("DRAFT_INVALID", "draft_cli_arg_invalid") }`。
     - `localImages` 中每一项若 `hasUnsafeCliValue(entry)`（含前导 `-` 或控制字符），返回 `{ error: failure("MEDIA_PATH_INVALID", "media_path_cli_arg_invalid") }`。
     - `draft.attrs` 中每一项若 `hasUnsafeCliValue(attr)`（含前导 `-` 或控制字符），返回 `{ error: failure("DRAFT_INVALID", "draft_attr_cli_arg_invalid") }`。
  3. `uploadMedia(filePaths)`：对每个 `filePath` 校验 `hasUnsafeCliValue(filePath)`，命中则返回 `failure("MEDIA_PATH_INVALID")`。
  4. `recommendCategory(request)`：对 `title` 校验 `hasUnsafeCliValue(title)`，命中则返回 `failure("TITLE_INVALID")`。
  5. **默认态禁忌**：严禁将 `execFile` 改为 `exec` 或启用 `shell: true`；保持既有 `livePublishEnabled === true` 默认关闭闸门不变。
- **单行终端验收命令**：`node --check hub/src/adapters/listing-adapter.mjs && node --test tests/hub-listing-captcha.test.mjs`

- [x] **Task 1.2** [DS-Flash]：在 `hub/src/adapters/listing-adapter.mjs` 的 `buildPublishArgs`、`uploadMedia`、`recommendCategory` 中拦截前导 `-` 与控制字符参数注入（wave: 1, files: hub/src/adapters/listing-adapter.mjs, access: read=hub/src/adapters/listing-adapter.mjs|forbid=D:/projects/ui-starter|cwd=.|profile=workspace-edit）

---

## Module 2 [Wave 2]：前端写接口 Token 透传与 API 客户端对齐

### Task 2.1：Web 控制台写接口透传内存会话 Token

- **涉及文件路径**：
  - `web/src/lib/api.ts`（179-247 行 `hubApi`）
  - `web/src/App.tsx`（280-335 行面板渲染传参）
  - `web/src/components/drafts-panel.tsx`（33-36 行 `DraftsPanelProps` 及所有 `hubApi.*Draft` 调用）
  - `web/src/components/handoffs-panel.tsx`（24-28 行 `HandoffsPanelProps` 及 `hubApi.upsertHandoff` 调用）
- **接口契约**：
  1. `web/src/lib/api.ts`：`hubApi.createDraft(payload, token?)`、`hubApi.importDraftFromHandoff(handoffId, token?)`、`hubApi.prepareDraft(draftId, token?)`、`hubApi.publishDraft(draftId, confirm, token?)`、`hubApi.upsertHandoff(record, token?)` 均接收可选 `token?: string` 并透传给 `requestJson(..., { token })`。
  2. `DraftsPanelProps` 与 `HandoffsPanelProps` 新增可选属性 `token?: string`，并在面板内部所有写操作调用 `hubApi.*` 时传入 `token`。
  3. `web/src/App.tsx` 在渲染 `<DraftsPanel />` 与 `<HandoffsPanel />` 时传入 `token={agentToken}`。
  4. **红线禁忌**：严禁将 `agentToken` 写入 `localStorage`、`sessionStorage` 或 Cookie，保持仅存 React 内存状态；严禁修改 `web/src/index.css` 或视觉组件样式。
- **单行终端验收命令**：`npm --prefix web run typecheck && npm --prefix web run build`

- [x] **Task 2.1** [DS-Flash]：更新 `web/src/lib/api.ts`、`App.tsx`、`drafts-panel.tsx`、`handoffs-panel.tsx` 使写接口透传内存 `agentToken`（wave: 2, depends: Task 1.1, files: web/src/lib/api.ts, web/src/App.tsx, web/src/components/drafts-panel.tsx, web/src/components/handoffs-panel.tsx, access: read=web/src/lib/api.ts,web/src/App.tsx,web/src/components/drafts-panel.tsx,web/src/components/handoffs-panel.tsx|forbid=D:/projects/ui-starter|cwd=web|profile=workspace-edit）

---

## Module 3 [Wave 3]：定向安全测试与对抗边界单测补齐

### Task 3.1：补齐鉴权、跨站防护与 CLI 参数注入对抗边界测试

- **涉及文件路径**：
  - `tests/hub-api.test.mjs`
  - `tests/hub-phase2-api.test.mjs`
  - `tests/hub-listing-captcha.test.mjs`
- **接口契约**：
  1. 在 `tests/hub-api.test.mjs` 中为 `POST /api/v1/handoffs` 补全 `authorization: AGENT_TOKEN`（当测试服务端配置了 `agentToken` 时），并新增对抗用例：未带 Token 返回 `401`、携带非 JSON `content-type: text/plain` 返回 `415`、携带非本机 `origin: https://evil.example` 返回 `403`。
  2. 在 `tests/hub-phase2-api.test.mjs` 中为 `POST /api/v1/captcha/solve` 与 `POST /api/v1/listings/drafts*` 补全 `authorization` 头，并新增对抗用例：未带 Token 访问 `/api/v1/captcha/solve`、`/api/v1/listings/drafts`、`/api/v1/listings/drafts/:id/publish` 均返回 `401`，确保 `cookies_patch` 不会对未鉴权请求泄露；携带非本机 `Origin` 返回 `403`。
  3. 在 `tests/hub-listing-captcha.test.mjs` 中新增对抗用例：向 `createDraft` / `prepareDraft` / `uploadMedia` / `recommendCategory` 传入 `--dry-run`、`-bad-path.png` 或含 `\n`/`\0` 的标题/属性，验证被安全拦截且不触发 `execFileImpl` 调用。
  4. **测试隔离约束**：全部使用内存 store、临时目录与随机端口 `0`，不得依赖外部真实进程或系统目录字面量。
- **单行终端验收命令**：`node --test tests/hub-api.test.mjs tests/hub-phase2-api.test.mjs tests/hub-listing-captcha.test.mjs`

- [x] **Task 3.1** [DS-Flash]：更新 `hub-api`、`hub-phase2-api`、`hub-listing-captcha` 测试并补齐 401/403/415 与 CLI 注入对抗边界用例（wave: 3, depends: Task 1.1, Task 1.2, files: tests/hub-api.test.mjs, tests/hub-phase2-api.test.mjs, tests/hub-listing-captcha.test.mjs, access: read=tests/hub-api.test.mjs,tests/hub-phase2-api.test.mjs,tests/hub-listing-captcha.test.mjs,hub/src/server.mjs,hub/src/adapters/listing-adapter.mjs|forbid=D:/projects/ui-starter|cwd=.|profile=workspace-edit）

---

## Module 4 [Wave 4]：全量回归验证与计划收口

### Task 4.1：收尾验证、分级审计与状态更新

- **涉及文件路径**：`docs/plans/2026-12-29-security-redline-hardening.md`
- **接口契约**：
  1. 运行全量 Node 测试（`node --test tests/*.test.mjs`）、`npm --prefix web run typecheck && npm --prefix web run build`、`node scripts/doctor.mjs --no-probe`。
  2. 执行收尾分级审计（异构初审 + 主控快裁），确认 P0/P1 清零。
  3. 将本计划顶部状态更新为 `状态：已完成`，并勾选本任务。
- **单行终端验收命令**：`node --test tests/*.test.mjs && npm --prefix web run typecheck && npm --prefix web run build && node scripts/doctor.mjs --no-probe`

- [x] **Task 4.1** [Architect]：运行全量回归与自检，完成收尾分级审计并更新计划状态为已完成（wave: 4, depends: Task 2.1, Task 3.1, files: docs/plans/2026-12-29-security-redline-hardening.md, access: read=docs/plans/2026-12-29-security-redline-hardening.md,ROADMAP.md|forbid=D:/projects/ui-starter|cwd=.|profile=workspace-edit）
