# `follow-sell` 本地 HTTP 插件桥接（v1.5 第四步）

本目录为 `xianyu` Hub（`127.0.0.1:18780`）对接外部独立仓库 `xianyu_follow_sell`（`127.0.0.1:8600`）的唯一胶水层，完全与 `hub/src/` 核心底座解耦，零外部 npm 依赖。

## 1. 先验核实结论

- **Hub 现网插槽前缀**：
  - 上游批量入库：`POST /api/ingest/batch`
  - 下游爆款榜：`GET /api/v1/trends/ranking`
  - 下游状态回写：`POST /api/v1/trends/marks`（`action: "adopt"` 触发 Tier C 停采与 `eval-events` 无感埋点）
  - 明星店列表：`GET /api/v1/sellers/star?enabled=true`
- **`:8600` 只读快照接口核实与降级裁决**：
  - `xianyu_follow_sell-master` 仅在 SQLite 内部维护 `hot_snapshots` 表，FastAPI 未暴露任何历史快照只读 GET 接口，无 `since`/`after_id` 增量游标；`GET /api/hot` 未采 `seller_id`（`HOT_WANT` 缺失），且 `hot_items`/`new_items` 对缺失数值默认填 `0`。
  - 按 v1.5 Fail-Closed 规范，上游 `upstream-puller.mjs` 自动降级关闭，启动与执行时记录 `upstream_pull_disabled_no_readonly_api` 并跳过拉取循环，零污染 Hub 数据。
- **`:8600` 绑定与 CORS 核查**：
  - 默认配置 `HOST = os.getenv("FOLLOW_SELL_HOST", "127.0.0.1")`，`PORT = 8600`；`main.py` 未配置 `CORSMiddleware`（无 `allow_origins=["*"]`），但管理路由无全局 Token 与 Host 校验。

## 2. 安全护栏与一键切回纯自研模式

- **默认关闭**：`follow_sell.enabled` 默认 `false`；设为 `false` 时，立即停止所有定时器，所有桥接调用返回 `{ skipped: true, reason: "integration_disabled" }`，零请求发往 `:8600`。
- **回环强校验**：仅允许 `http://127.0.0.1` 或 `http://localhost`，拒绝 `0.0.0.0`、内网 IP、公网域名、带 `userinfo@` URL 及任何 `3xx` 重定向（`redirect: "error"`）。
- **Deny-by-Default 白名单**：仅放行 `POST /api/hot/batch`、`POST /api/sellers`、`GET /api/health`、`GET /api/hot/stats`、`GET /api/sellers`；直接拦截 `/api/system/shutdown`、`/api/accounts`、自动发布路由与路径穿越尝试。
- **本机端口核查**：

```powershell
powershell -ExecutionPolicy Bypass -File hub/integrations/follow-sell/check-local-binding.ps1 -Port 8600
```

## 3. 兄弟仓库管理与运行

`xianyu_follow_sell` 作为独立兄弟仓库维护（默认路径 `../xianyu_follow_sell`，远端 `origin` 指向 `https://gitee.com/liuyuwen12/xianyu_follow_sell`），不放入 `runtime/native/`：

- 协作者日常在 `dev` 或短功能分支开发，`master` 跟踪 `origin/master`（同步远端更新：`git checkout master && git pull --ff-only && git checkout dev && git rebase master`；推送变更：`git push -u origin dev` 或合并至 `master` 后推送）。
- 通过受控启动脚本强制回环启动 `:8600`（不触碰 Hub 与卖家主引擎）：

```powershell
powershell -ExecutionPolicy Bypass -File runtime/native/start-follow-sell.ps1
```

复制 `config.example.json` 为本地未入库的 `config.local.json`（已由本目录 `.gitignore` 忽略），并通过环境变量注入 Hub Token：

```powershell
$env:XY_HUB_TOKEN = "<your-local-hub-token>"
$env:XY_FOLLOW_SELL_ENABLED = "true"
node hub/integrations/follow-sell/index.mjs --once
```
