# UI 零件索引（src/components/ui）

> 写 UI 前必查本表；遵循「查 -- 拉 -- 拼」三步，严禁重复造轮子，严禁手写裸 `<table>` 或一次性内联样式重造基础控件。

| 零件 | 导入路径 | 来源与用途 |
| --- | --- | --- |
| Button | `@/components/ui/button` | shadcn；主/次/描边/幽灵/危险按钮 |
| Card | `@/components/ui/card` | shadcn；标准卡片容器（Header/Title/Description/Content/Footer） |
| Input | `@/components/ui/input` | shadcn；单行文本/密码/数值输入 |
| Textarea | `@/components/ui/textarea` | shadcn；多行文本输入 |
| Checkbox | `@/components/ui/checkbox` | shadcn (Radix)；复选框 |
| Switch | `@/components/ui/switch` | shadcn (Radix)；受控开关 |
| Select | `@/components/ui/select` | shadcn (Radix)；下拉选择菜单 |
| Badge | `@/components/ui/badge` | shadcn；状态与分类胶囊 |
| Separator | `@/components/ui/separator` | shadcn (Radix)；水平/垂直分割线 |
| Skeleton | `@/components/ui/skeleton` | shadcn；加载骨架屏占位 |
| Sidebar | `@/components/ui/sidebar` | shadcn；响应式后台侧边栏布局（配套 `@/hooks/use-mobile`） |
| Sheet | `@/components/ui/sheet` | shadcn (Radix)；侧滑抽屉面板 |
| Dialog | `@/components/ui/dialog` | shadcn (Radix)；模态弹窗（含焦点管理与 ESC 关闭） |
| DropdownMenu | `@/components/ui/dropdown-menu` | shadcn (Radix)；下拉操作菜单 |
| Popover | `@/components/ui/popover` | shadcn (Radix)；轻量浮层卡片 |
| Tooltip | `@/components/ui/tooltip` | shadcn (Radix)；悬浮提示（已在 `main.tsx` 挂载 Provider） |
| Toaster (Sonner) | `@/components/ui/sonner` | shadcn (Sonner)；全局 Toast 通知（业务页直接 `import { toast } from "sonner"`） |
| Tabs | `@/components/ui/tabs` | shadcn (Radix)；标签页切换 |
| Accordion | `@/components/ui/accordion` | shadcn (Radix)；折叠面板 |
| Table | `@/components/ui/table` | shadcn；静态语义表格原语 |
| DataTable | `@/components/ui/data-table` | TanStack Table；搜索、吸顶滚动（`max-h-[340px]`）、自动分页 |
| StatusBadge | `@/components/ui/status-badge` | 自研通用原语；四态软底语义胶囊（neutral/info/success/warning/danger） |
| ImageFrame | `@/components/ui/image-frame` | 自研通用原语；暗色画布看图容器（#0f172a 底、加载降级、点击放大） |

## 三条铁律

1. **先查再写**：业务页所有基础交互控件必须直接从上表 `import`，严禁自造按钮/弹窗/表格/抽屉。
2. **缺件用 CLI 拉**：需要新基础件（如 `calendar`/`command`/`alert-dialog`/`chart`/`resizable`）时，直接执行 `npx shadcn@latest add <name>` 拉取社区源码并补入本表，严禁 AI 从零手写。
3. **统一样式合并**：用 `@/lib/utils` 的 `cn()` 组合类名，视觉色板统一改 `src/index.css` 的 CSS 变量，禁止写死零散色值。
