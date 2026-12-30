# xianyu Web 控制台审美规范重构计划

- **状态**：已完成（2026-12-28）
- **依据规范**：[web/DESIGN.md](../../web/DESIGN.md)、[web/COMPONENTS.md](../../web/COMPONENTS.md)
- **协作纪律**：每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。禁止修改或读取仓库外目录。

---

## 背景与前置同步

已由主控从 `ui-starter` 同步最新视觉令牌与通用原语至 `web/`：
- `web/src/index.css`：冷灰画布 `--background: #f4f6fa`、主色 `--primary: #4d5ce5`、圆角 `0.75rem`、四态软底语义色、`--image-bg: #0f172a`、全局 `tabular-nums` 及 `.callout-accent` 左竖线提示类。
- `web/src/components/ui/status-badge.tsx`：`<StatusBadge tone="neutral|info|success|warning|danger" />`
- `web/src/components/ui/image-frame.tsx`：`<ImageFrame src alt emptyText onClick />`
- `web/DESIGN.md` 与 `web/COMPONENTS.md`：前端审美与零件索引单一真源。

---

## Module 1 [Wave 1]：通用面板视觉令牌与 StatusBadge 改造

### 涉及文件路径
- `web/src/components/overview-panel.tsx`
- `web/src/components/pricing-panel.tsx`
- `web/src/components/ops-panel.tsx`
- `web/src/components/handoffs-panel.tsx`
- `web/src/components/events-panel.tsx`

### 接口契约
- **保留全部现有 Props 接口与导出组件名**：`OverviewPanel`、`PricingPanel`、`OpsPanel`、`HandoffsPanel`、`EventsPanel` 的 Props 类型与回调签名保持 100% 向后兼容，不得破坏 `App.tsx` 调用。
- **零散硬编码色值清零**：严禁在业务组件中写死 `bg-emerald-600`、`bg-indigo-600`、`border-amber-200`、`bg-amber-50/70`、`bg-slate-950` 等硬编码颜色类；所有状态胶囊统一改用 `@/components/ui/status-badge` 的 `<StatusBadge tone="..." />`。
- **左竖线告警与紧凑 KPI 条**：
  - `OverviewPanel` 顶部风控隔离提示改用 `.callout-accent .callout-accent--warning` 紧凑提示条（替换原高占用 `Card`）。
  - `PricingPanel` 的 Bearer Token 鉴权提示改用 `.callout-accent .callout-accent--danger`，底价护栏改用 `<StatusBadge tone="info">`。
  - `OpsPanel` 的告警类型改用 `<StatusBadge tone="danger">`、干跑态改用 `<StatusBadge tone="neutral">`、已执行改用 `<StatusBadge tone="success">`，并补充干跑说明 `.callout-accent`。
  - `HandoffsPanel` 的状态改用 `<StatusBadge>`（`conflict` -> `danger`、`succeeded` -> `success`、`running` -> `info`、`failed` -> `danger`、其余 -> `neutral`），摘要保留 `line-clamp-2`。
  - `EventsPanel` 的事件类型改用 `<StatusBadge tone="info">`，事件详情 `<pre>` 改用 `bg-[var(--image-bg)] text-slate-100`，摘要保持 `line-clamp-2`。

### 单行终端验收命令
```bash
npm --prefix web run typecheck
```

- [x] **Task 1.1** [DS-Flash]：重构 `web/src/components/overview-panel.tsx`（风控横幅改 `.callout-accent--warning`、探针状态改 `<StatusBadge />`、移除硬编码色值、保持紧凑高密度布局）（wave: 1, files: web/src/components/overview-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）
- [x] **Task 1.2** [DS-Flash]：重构 `web/src/components/pricing-panel.tsx`（Token 提示改 `.callout-accent--danger`、底价护栏改 `<StatusBadge tone="info" />`、补充紧凑规则统计条）（wave: 1, files: web/src/components/pricing-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）
- [x] **Task 1.3** [DS-Flash]：重构 `web/src/components/ops-panel.tsx`（告警与评价台账状态改 `<StatusBadge />`、移除硬编码 `bg-emerald-600`、补充紧凑干跑提示条 `.callout-accent`）（wave: 1, files: web/src/components/ops-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）
- [x] **Task 1.4** [DS-Flash]：重构 `web/src/components/handoffs-panel.tsx`（交接状态改 `<StatusBadge />`、移除硬编码色值、摘要采用 `line-clamp-2`）（wave: 1, files: web/src/components/handoffs-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）
- [x] **Task 1.5** [DS-Flash]：重构 `web/src/components/events-panel.tsx`（事件类型改 `<StatusBadge />`、详情代码块改用 `var(--image-bg)` 变量、摘要采用 `line-clamp-2`）（wave: 1, files: web/src/components/events-panel.tsx, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）

---

## Module 2 [Wave 2]：草稿箱双视图看图改造与主骨架专注模式

### 涉及文件路径
- `web/src/components/drafts-panel.tsx`
- `web/src/App.tsx`

### 接口契约
- **`DraftsPanel` 双视图与 `ImageFrame` 集成**：
  - 保持导出签名 `DraftsPanel({ drafts, onRefresh }: DraftsPanelProps)` 不变。
  - 新增本地视图模式状态 `viewMode: "grid" | "table"`（默认 `"grid"`），顶部工具栏提供紧凑「网格 / 列表」切换按钮与关键词过滤输入框。
  - 网格视图使用自适应卡片网格 `grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4`，每张卡片顶部嵌入 `<ImageFrame src={firstImageSrc} alt={draft.title} emptyText="无封面图" onClick={...} />`，标题使用 `line-clamp-2`，状态使用 `<StatusBadge />`（`prepared` -> `info`、`published` -> `success`、`failed` -> `danger`、其余 -> `neutral`）。
  - 支持点击 `<ImageFrame />` 弹出 `<Dialog>` 大图预览舞台（同样基于 `bg-[var(--image-bg)]` 暗色画布）；详情 `<Sheet>` 中若存在 `lastError` 则使用 `.callout-accent .callout-accent--danger` 呈现，JSON 代码块使用 `bg-[var(--image-bg)] text-slate-100`。
  - 严禁在 `src` 中直接传非 HTTP/同源路径导致无法加载时崩溃：`<ImageFrame />` 自带 `onError` 降级为「图片加载失败」占位。
- **`App.tsx` 主骨架与全屏专注模式**：
  - 在 `SidebarProvider` 注入 `style={{ "--sidebar-width": "14rem" } as React.CSSProperties}`（`224px`，严格落在 `212px--244px` 规范区间）。
  - 新增 `focusMode: boolean`（默认 `false`），在顶栏右侧提供「专注模式」按钮（快捷键 `Escape` 可退出专注模式），开启后隐藏侧栏与顶栏并在页面右上角悬浮紧凑「退出专注」按钮，方便审图/草稿批处理。
  - 侧栏底部连接态改用 `<StatusBadge tone={hubOnline ? "success" : "neutral"} />`。

### 单行终端验收命令
```bash
npm --prefix web run build
```

- [x] **Task 2.1** [DS-Flash]：重构 `web/src/components/drafts-panel.tsx`（实现网格/列表双视图切换、集成 `<ImageFrame />` 与大图预览弹窗、`<StatusBadge />` 状态映射、`.callout-accent--danger` 错误条与 `line-clamp-2` 截断）（wave: 2, files: web/src/components/drafts-panel.tsx, depends: Task 1.1, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/components/ui/image-frame.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）
- [x] **Task 2.2** [DS-Flash]：优化 `web/src/App.tsx`（收敛侧栏宽度至 `14rem`、新增全屏专注模式切换与 `Escape` 退出、连接态改用 `<StatusBadge />`）（wave: 2, files: web/src/App.tsx, depends: Task 1.1, Task 1.2, Task 1.3, Task 1.4, Task 1.5, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/components/ui/status-badge.tsx,web/src/lib/api.ts | forbid=D:/projects/ui-starter | cwd=web | profile=workspace-edit）

---

## Module 3 [Wave 3]：规范静态回归测试与收尾审计验收

### 涉及文件路径
- `tests/web-design-spec.test.mjs`
- `docs/plans/2026-12-28-web-design-spec-refactor.md`
- `ROADMAP.md`
- `CHANGELOG.md`

### 接口契约
- `tests/web-design-spec.test.mjs` 使用 `node:test` 验证：
  1. `web/src/index.css` 包含核心设计令牌（`--background: #f4f6fa`、`--primary: #4d5ce5`、`--image-bg: #0f172a`、`.callout-accent`、`tabular-nums`）。
  2. `web/src/components/` 与 `web/src/App.tsx` 不包含被淘汰的硬编码颜色类（`bg-emerald-600`、`bg-indigo-600`、`border-amber-200`、`bg-amber-50/70`、`bg-slate-950`）。
  3. 关键业务面板正确导入并使用 `StatusBadge` 与 `ImageFrame`。
  4. 执行真实 `vite` 构建产物检查（验证 `web/dist/index.html` 与资源文件存在，或运行真实类型检查）。
- 收尾由 `[Architect]` 执行真实 `npm --prefix web run build`、无头浏览器视觉截图验收（含草稿箱网格/列表切换与专注模式），更新计划状态为 `已完成` 并同步 `ROADMAP.md` 与 `CHANGELOG.md`。

### 单行终端验收命令
```bash
node --test tests/web-design-spec.test.mjs && npm --prefix web run build
```

- [x] **Task 3.1** [DS-Flash]：编写 `tests/web-design-spec.test.mjs` 规范校验与构建产物验证测试并跑通（wave: 3, files: tests/web-design-spec.test.mjs, depends: Task 2.1, Task 2.2, access: read=web/DESIGN.md,web/COMPONENTS.md,web/src/index.css,web/src/App.tsx,web/src/components/drafts-panel.tsx,web/src/components/overview-panel.tsx | forbid=D:/projects/ui-starter | profile=workspace-edit）
- [x] **Task 3.2** [Architect]：执行全量测试、Playwright 无头视觉截图验收（总览、草稿箱网格/大图预览、专注模式）、完成收尾分级审计并将本计划更新为 `状态：已完成` 后同步 `ROADMAP.md` 与 `CHANGELOG.md`（wave: 3, files: docs/plans/2026-12-28-web-design-spec-refactor.md, ROADMAP.md, CHANGELOG.md, depends: Task 3.1, access: read=web/DESIGN.md,web/COMPONENTS.md | profile=workspace-edit）
