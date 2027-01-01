# 闲鱼轻运营：采集端扩展化、风控门禁与趋势算法融合方案（v3.1 真实抓包定稿）

> **文档定位**：本方案为全项目唯一开发与运营交接总纲，统一收口为**零依赖 Node.js ESM（`xianyu-hub`，`127.0.0.1:18780`）**架构，融合「双模 Chrome MV3 扩展（被动旁路 + Hub 派活）」、「四维隔离风控门禁（`RiskGuard`）+ 双端探活（`probe-daemon.mjs`）」、「三大核心 MTOP 接口实测抓包协议」与「爆款斜率引擎（`trends.mjs`）+ 无感埋点校准」完整闭环。  
> **配套代码与文档**：`hub/trends.mjs`、`hub/task-queue.mjs`、`hub/probe-daemon.mjs`、`hub/hub-core.test.mjs`、`extension-worker/manifest.json`、`extension-worker/main-hook.js`、`extension-worker/content-bridge.js`、`extension-worker/sw.js`、`extension-parser.test.mjs`、`chrome_collect_profile_handoff.md`。  
> **适用规模与吞吐**：面向个人轻运营（1–3 个号），单采集出口目标吞吐为**日扫列表卡片 `2,000–3,000` 条、详情精盯 `8–15` 条（日耗详情计划 `25–35` 次、硬上限 `45` 次）**。  
> **已拍板核心决策**：① 全栈零外部依赖 Node.js ESM + append-only `.ndjson` + Windows 安全原子写 JSON；② 采集 Tab 默认后台打开，撞滑块自动切前台并自动延长租约；③ 首期仅开 `collect_1`（原生 Chrome 独立档案 + 旧手机蜂窝独立代理 + WebRTC 防泄露参数，暂不需要指纹浏览器）与卖家主号（`Ydisks` / `publish_1`，纯走家宽）；④ Hub 仅监听 `127.0.0.1:18780`，全接口 Host 白名单 + 预置强 Token 鉴权；⑤ 三大核心 MTOP 接口（搜索列表、商品详情、卖家主页列表）均已通过真实抓包验证并固化进 `main-hook.js`。  
> **标注约定**：闲鱼未公开平台规则标注**「未核实」**；工程初值与算法阈值标注**「经验初始值，待实盘校准」**；已通过 2026-12-31 真实抓包验证的接口与字段标注**「已实测锁定」**。

## 一、核心架构与四条不可突破红线

### 1. 一句话架构
用自有零依赖 Node.js Hub（`127.0.0.1:18780`）统一掌管「风控门禁、双端探活、节拍派活、租约回收、趋势算分与埋点落盘」，用双模 Chrome MV3 扩展替代易掉线的 Playwright 采集：人工逛页时自动走 `/api/ingest/passive` 顺手捡数据（规避搜索页 `bx-ua` 签名逆向），无人值守时通过 `chrome.alarms` 定时领活、后台开页抓取目标 MTOP 响应后关页回传。

```text
┌─────────────────────────── 你的 Windows 电脑 ───────────────────────────┐
│                                                                          │
│  [probe-daemon.mjs（每2分钟多源双端探活）] ──(校验家宽IP ≠ 代理IP)──┐      │
│                                                                    ▼      │
│  ┌─ Chrome 档案 A（collect_1｜绑手机蜂窝代理 127.0.0.1:18080）───┐        │
│  │  双模 MV3 扩展 worker: id=collect_1  X-Worker-Token=预置强密钥 │        │
│  │  · main-hook.js (MAIN) → content-bridge.js (ISOLATED) → sw.js  │        │
│  │  · 派活模式：30s 领活 → 立即后台开 tab（无本地 wait_ms）        │        │
│  │  · tabId→task_id 存 chrome.storage.session（防 SW 休眠丢失）   │        │
│  │  · 目标报文命中才关 tab + 回传（防无关 MTOP 包抢关标签页）       │        │
│  │  · 撞滑块：切前台 + 顺延本地/服务端租约 5 分钟 + 上报 /verify   │        │
│  │  · 被动模式：人工逛页未命中 task_id → 走 /api/ingest/passive    │        │
│  └────────────────────────┬──────────────────────────────────────┘        │
│                           │ HTTP (127.0.0.1:18780, Token + Host 校验)     │
│  ┌─ 卖家主号进程（Ydisks / publish_1｜纯走本机家宽，绝不领采集活）─┐        │
│  │  任何风控熔断（RGV587）或一键急停绝不停止或重启此进程           │        │
│  └────────────────────────┬──────────────────────────────────────┘        │
│                           ▼                                               │
│  ┌──────── 零依赖 Node.js Hub :18780（唯一控制面，原子 JSON/NDJSON）┐      │
│  │  · risk-guard.mjs：双端探活 TTL + fail-closed + 滑动窗口配额    │      │
│  │  · task-queue.mjs：due_at 控节奏 + 租约归属校验 + 失败核销预占  │      │
│  │  · trends.mjs：30min 去重 + 断档屏蔽 + 96h 过期复核 + 5态/5护栏 │      │
│  │  · eval-events：看板 Pin/忽略(自动 Tier C 停采) + 跨天懒快照    │      │
│  └────────────────────────────────────────────────────────────────┘      │
└──────────────────────────────────────────────────────────────────────────┘
```

### 2. 四条不可突破红线
1. **一窗口一独立出口（防同 IP 连坐与 WebRTC 泄露）**：每个采集窗口必须绑定独立出口 IP。`collect_1` 通过旧安卓手机（关 Wi-Fi 走 4G/5G 蜂窝）+ `adb forward tcp:18080 tcp:8080` 启动原生独立档案，强制带齐 `--user-data-dir="D:\xy-profile-collect-1" --proxy-server="http://127.0.0.1:18080" --proxy-bypass-list="127.0.0.1;localhost" --force-webrtc-ip-handling-policy=disable_non_proxied_udp`；卖家主号纯走本机家宽，**严禁共用出口或用 USB 共享网络劫持电脑默认网关**（详见 `chrome_collect_profile_handoff.md`）。
2. **严格 `fail-closed`（含 5 分钟探活 TTL + 防抖）**：本机家宽或采集出口探活连续失败（默认阈值 `2` 次防国内网络单次抖动误杀）、超过 `300s` 未刷新，或两者公网 IP 哈希重合时，Hub 立即拒派采集任务（返回 `204`），**严禁回落本机直连**。
3. **保护卖家主号**：任何风控熔断（`RGV587`）或一键全局急停，**只阻断采集派活与 Hub 主动写动作，绝不停止或重启 `Ydisks` / `publish_1`**。
4. **扩展零凭据外泄**：扩展仅只读旁路拦截 MTOP 响应并白名单抽字段，绝不读取或回传 Cookie/Token。

## 二、反风控门禁、配额漏斗与节拍设计

> **核心认知**：真 Chrome 扩展解决了**静态指纹、`bx-ua` 签名与登录态掉线**问题，但定时 `tabs.create` 空降详情页在行为上依然偏向机器访问，必须严守「搜索靠人工被动旁路、派活以卖家列表与低频详情精盯为主」的纪律。

### 1. 单出口滑动窗口硬上限（经验初始值，待实盘校准；官方阈值「未核实」）
- **列表 / 卖家主页桶**：`≤ 20 次 / 60 分钟`，`≤ 120 次 / 24 小时`（被动流 + 派活合并计数）。
- **详情页高危桶**：单轮连续 `≤ 5–8 条`，`≤ 15 条 / 60 分钟`（计划 `≤ 10/h`），**`≤ 45 条 / 24 小时`**（计划 `25–35 条/天`，跑稳 7 天零滑块再酌情上调至 `60`）。
- **非均匀节拍（全部由服务端 `due_at_ms` 控制）**：70% `6–14s` / 20% `15–28s` / 10% `45–90s`；每完成 8–12 条批次休眠 `25–45 分钟`；每日拆分为 5 个错峰窗口（`09:30` / `12:30` / `16:00` / `19:30` / `22:00`）。

### 2. 三层低耗漏斗
| 层级 | 任务类型 | 每日规模（单出口） | 详情配额消耗 | 核心目标 |
| :--- | :--- | :--- | :---: | :--- |
| **L0 广采捞苗** | 派活 `seller_list`（15–20 个同行主页）+ 人工逛搜索页 `/api/ingest/passive` | 扫 `2,000–3,000` 条原始卡片 | **`0` 次** | 发现近 7 天新发苗子，免费更新 Tier B `wantCnt`、价格与卖家已售动销（`itemStatus: 0 → 1`） |
| **L1 本地洗稿** | `trends.mjs` 30 分钟同值去重 + 5 条护栏过滤（零网络请求） | 筛出 `30–60` 条高潜苗子 | **`0` 次** | 剔除 1 元引流、清仓降价、老死品、人工 `dismiss`（Tier C） |
| **L2 重点精盯** | 派活 `item_detail` 精采 Tier A 核心品 + 异常新苗抽检 | 盯 `8–15` 条核心品 + `5` 条抽检 | **`25–35` 次**（硬顶 `45`） | 补齐精确 `browseCnt`、明文数字 `sellerId` 与卖家职业度画像，完成 `wbr24` 终审 |

### 3. 错误码分流、预占核销与持久化退避
| 上报 `error` / `risk` | 服务端动作（`task-queue.mjs` + `risk-guard.mjs`） |
| :--- | :--- |
| `shade`（轻滑块） | 切前台时由 `/api/worker/verify` 自动顺延租约 `300s`；若仍失败则退回 `pending`、`verify_miss + 1` 并**释放本次 `RiskGuard` 预占**；仅同一 worker 连续 3 次才升级硬风控冷却 |
| `RGV587` / `FAIL_SYS_USER_VALIDATE` / `x5sec` | **真风控**。立即终止该出口派活（不自动重放），按 **`1h → 6h → 24h → OPEN_MANUAL`** 落盘退避并写入 `cooldown_history`（供 `trends.mjs` 屏蔽恢复首点假斜率）；非 `OPEN_MANUAL` 冷却后连续 3 次成功恢复 `HEALTHY` |
| `login_required` | worker 标 `expired`，界面红条提示重登，同时**释放 `RiskGuard` 预占** |
| `timeout` / 租约超时 | 任务退回 `pending`（`attempts + 1`，达 3 次标 `failed`），同步**释放 `RiskGuard` 预占**；且 `completeTask` 强校验 `worker_id` 与 `lease_id`，拒绝迟到旧 Worker 覆盖新租约 |
| `gone` | 标 `status = 'delisted'` 写入 `trends.mjs` 并置 Tier C 停采，释放/核销本次预占 |

## 三、本地数据存储布局与统一 HTTP 接口（Node.js :18780）

### 1. 安全约束
- **Host 白名单**：强制校验 `req.headers.host` 仅限 `127.0.0.1:18780` 或 `localhost:18780`，防 DNS Rebinding。
- **预置强 Token 鉴权**：管理/探活/趋势/被动入库接口校验 `X-Hub-Token`，扩展派活接口校验 `X-Worker-Token`（均由 Hub 预生成 ≥ 16 位强随机密钥、`crypto.timingSafeEqual` 常量时间比对；**`/api/worker/hello` 绝不反向签发 Token**）。

### 2. 零依赖文件存储布局（全量 Windows 安全原子写）
```text
hub/data/
├── risk-guard-state.json            # 出口账本、双端探活 TTL、滑动窗口与 7 天 cooldown_history
├── workers.json                     # Worker 心跳、绑定 egress_id、token_hash 与 verify_state
├── tasks.json                       # 任务队列（自动定期裁剪 72h 前或超 500 条的终态任务防膨胀）
└── trends/
    ├── snapshots-YYYY-MM.ndjson     # 热层原始追加真源（UTC 月，30min 同值去重）
    ├── index.json                   # 热索引（近 7 天变化点 + eval + meta.lastTopSnapshotDate）
    ├── marks.json                   # Pin / 忽略 / Tier C 停采状态字典
    ├── eval-events-YYYY-MM.ndjson   # user_action + 跨天懒触发 daily_top_snapshot
    └── quarantine-corrupt.log       # 流式扫描跳过的半行损坏 JSON 留证
```

### 3. 全量 HTTP 接口清单（`127.0.0.1:18780`）

**A. 双模扩展接口（派活走 `X-Worker-Token`，被动流走 `X-Hub-Token`）**
- `POST /api/worker/hello`：校验预置 Token，更新 `workers.json` 心跳（超 3 分钟控制台标红离线）。
- `GET /api/worker/task?worker_id=collect_1`：过 `RiskGuard.checkPermit()`（急停/双端探活 TTL/冷却/滑动窗口）+ `due_at_ms <= now`；放行返回 `200`（含 `task_id`、`lease_id`、`kind`、`ref`、`url`、`lease_sec: 90`，**绝不下发 `wait_ms`**），否则返回 `204`。
- `POST /api/worker/result`：强校验 `worker_id` + `lease_id` 归属（允许已完成任务幂等重放）；先过滤无风险空包 → `RiskGuard` 核销/释放 `lease_id` 或推进退避 → 调用 `trends.ingestSnapshots({ ..., cooldownWindows })`。
- `POST /api/worker/verify`：上报 `{ worker_id, task_id, state: "waiting" | "done" | "giveup" }`；收到 `waiting` 自动延长该任务服务端租约 `300s` 并高亮提醒人工拖滑块。
- `POST /api/ingest/passive`：人工逛页被动旁路入库（未命中在途 `task_id` 时触发）；过滤无风险空包 → 先向 `RiskGuard` 记账 → 调用 `trends.ingestSnapshots({ ..., cooldownWindows })`。

**B. 探活与风控管理接口（`X-Hub-Token` 鉴权）**
- `POST /api/guard/probe/host` / `POST /api/guard/probe/egress`：由 `probe-daemon.mjs` 每 2 分钟分别直连与经 `127.0.0.1:18080` 上报公网 IP，刷新 5 分钟 TTL 并校验隔离。
- `GET /api/guard/overview` / `POST /api/guard/kill-switch` / `POST /api/guard/ack-reset`：控制台展示熔断态、滑动窗口余量、Worker 在线态、一键急停（绝不触碰 `Ydisks`）与解锁 `OPEN_MANUAL`。

**C. 趋势榜单与反馈接口（`X-Hub-Token` 鉴权）**
- `GET /api/v1/trends/ranking`：`tab=rising|demoted`、`minPrice`、`maxPrice`、`minScore`、`limit=50`、`q`；查榜时**实时复核 `maxStaleHours (96h)` 过期失效**，顺手检查跨天懒快照。
- `GET /api/v1/trends/items/:itemId`：返回近 7 天变化点、四子分明细与命中 `flags`。
- `POST /api/v1/trends/marks`：`{ item_id, action: "pin"|"unpin"|"dismiss"|"restore"|"to_draft"|"open_link"|"missed_hot", reason?, rank? }`。`dismiss` 同步置 **Tier C 停采**；`restore`/`missed_hot`/`pin` 解除停采；所有动作抄录榜单现场写入 `eval-events-YYYY-MM.ndjson`。
- `POST /api/v1/trends/rebuild`：手动流式跨月重算 `index.json`。
- `GET /api/v1/trends/detail-queue?limit=15`（Phase 2 启用）：返回同款聚类去重后的 Tier A 详情补采队列。

## 四、Chrome MV3 双模扩展设计（核心 4 文件已落地并通过联调测试）

| 文件 | 状态 | 职责与关键加固 |
| :--- | :---: | :--- |
| `manifest.json` | 已落地 | MV3；`permissions: ["alarms", "storage", "tabs"]`；`host_permissions: ["https://*.goofish.com/*", "http://127.0.0.1:18780/*"]`；静态声明 `MAIN` 与 `ISOLATED` 双世界 `document_start` 注入 |
| `main-hook.js` | 已落地 | `MAIN` world：无侵入 Hook `window.fetch` 与 `XMLHttpRequest`（闲鱼 PC 端实测主要走 XHR + baxia）；同时截获请求体（`FormData`/`URLSearchParams`）与响应文本，内置三大 MTOP 接口实测解析器、JSONP 兜底解包、中文计数清洗与风控信号识别，通过同源 `window.postMessage` 发给桥接脚本 |
| `content-bridge.js` | 已落地 | `ISOLATED` world：校验 `event.source === window` 与 `__XY_MTOP_BRIDGE_V1__` 标识后，转发 `PASSIVE_INGEST` 至 `sw.js`，静默吞掉重载时的 `runtime.lastError` |
| `sw.js` | 已落地 | ① `onInstalled` + `onStartup` 双重保活 30s `chrome.alarms`；② 领活立即后台 `tabs.create({ url, active: false })` 并存 `chrome.storage.session`；③ **目标报文过滤**：`isTargetPayloadForTask` 按 `action`（`detail`/`list`）与 `ref` 校验，防无关 MTOP 包抢关标签页；④ **撞滑块续租**：命中 `shade` 自动切前台、顺延本地/服务端租约 `300s` 并报 `/api/worker/verify`；⑤ 未命中派活走 `/api/ingest/passive` |
| `options.html`（可选） | 待按需补 | 填写 `hubBase`、`workerId`、`egressId`、`workerToken`、`hubToken`；调试阶段可直接在 SW 控制台用 `chrome.storage.local.set(...)` 写入 |

## 五、三大核心 MTOP 接口实测抓包协议与坑点清单（已实测锁定）

> 以下全部基于 2026-12-31 真实 Chrome DevTools 抓包与全量 JSON 核验，所有解析逻辑已实现于 `extension-worker/main-hook.js` 并由 `extension-parser.test.mjs` 回归锁定。

### 1. 三大接口总览与风控梯度
| 接口名（`api`） | 传输与响应格式 | `bx-ua` 风控载荷 | 对应 `sw.js` `action` | 核心产出 | 推荐采集方式 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| `mtop.taobao.idlemtopsearch.pc.search` | `POST` XHR，`type=originaljson` 纯 JSON | **有**（含 `bx-ua` + `bx_et` + `bx-umidtoken`） | `search` | 关键词商品列表（30 条/页）、价格、`wantCnt`、发布时间 | 人工逛页被动旁路为主 |
| `mtop.taobao.idle.pc.detail` | `POST` XHR，`type=originaljson` 纯 JSON | **无**（仅 `data={"itemId":"..."}`） | `detail` | 精确整数 `browseCnt` + `wantCnt`、在售状态、**明文数字 `sellerId`**、卖家职业度画像、同店 9 件商品预览 | Hub 低频后台派活补全 |
| `mtop.idle.web.xyh.item.list` | `POST` XHR，`type=originaljson` 纯 JSON | **无**（仅 `data={"needGroupInfo":true,"pageNumber":1,"userId":"...","pageSize":20}`） | `list` | 卖家主页在售/已售商品列表（`itemStatus: 0/1`）、`wantCnt` | Hub 定时竞品店铺巡检 |

### 2. 接口一：PC 搜索列表（`mtop.taobao.idlemtopsearch.pc.search`）
- **请求体特征**：Query 含 `sign`、`t`、`appKey`、`api=mtop.taobao.idlemtopsearch.pc.search`；Form data 含 `data`（JSON：`pageNumber`、`keyword`、`rowsPerPage: 30` 等）及阿里霸下反爬字段 `bx-ua`、`bx_et`、`bx-umidtoken`。
- **响应结构**：`data.resultList`（每页 30 条），单条核心对象 `main = row.data.item.main`，`args = main.clickParam.args`，`ex = main.exContent`。
- **字段映射（已实测 30/30 验证）**：
  - `item_id`：`String(ex.itemId || args.item_id)`（30/30）
  - `title`：`ex.title || ex.detailParams.title`（30/30，清洗换行）
  - `price`：`Number(args.price || ex.detailParams.soldPrice)`（30/30；`ex.price` 为富文本数组，作兜底拼接）
  - `wantCnt` / `wantRaw`：遍历 `ex.fishTags.r3.tagList`，取 `tag.data.labelId === "9"`（或 `/人想要/`）的 `content`（实测 28/30 命中，如 `"1030人想要"`；缺失的 2/30 为新发 0 想要商品，按 `0` 处理；含 `+` 或 `万` 时置 `approx_capped: true`）
  - `browseCnt`：固定 `null`（搜索列表不下发浏览数）
  - `publish_or_polish_ts`：`Number(args.publishTime)`（30/30，13 位毫秒时间戳）
  - `seller_id`：`String(args.seller_id)`（30/30，Base64 加密串）；`seller_nick`：`ex.userNickName || ex.detailParams.userNick || ""`
  - 分页与关键词：`data.resultInfo.hasNextPage`、`data.resultInfo.trackParams.rewq`、`page`
- **已踩实测坑点**：
  1. **`args.wantNum` 恒为 `"0"`（30/30 样本全为 `"0"`）**：哪怕实际有 `1030人想要`，`args.wantNum` 仍是 `"0"`，**严禁读取该字段**。
  2. **`userNickName` 存在空值（5/30 缺失）**：卖家归属必须以 `args.seller_id` 为准，不可按昵称聚合。

### 3. 接口二：PC 商品详情（`mtop.taobao.idle.pc.detail`）
- **请求体特征**：Form data 仅 `data={"itemId":"1113956728678"}`，无 `bx-ua`。
- **响应结构**：核心对象为 `data.itemDO` 与 `data.sellerDO`。
- **字段映射（已实测锁定）**：
  - `item_id`：`String(data.itemDO.itemId ?? data.trackParams.itemId)`
  - `title` / `desc`：`itemDO.title`（截断标题）/ `itemDO.desc`（完整正文）
  - `price`：`Number(itemDO.soldPrice)`
  - `browseCnt`：`itemDO.browseCnt`（精确整数，如 `13`，直接补齐 `trends.mjs` 转化率分母）
  - `wantCnt`：`itemDO.wantCnt`（精确整数，如 `1`，`approx_capped: false`）；另有 `collectCnt`、`favorCnt`、`soldCnt`
  - `status`：`itemDO.itemStatus`（`0` = 在线）与 `itemDO.itemStatusStr`（`"在线"`）映射为 `on_sale` / `sold` / `delisted`
  - `publish_or_polish_ts`：`Number(itemDO.gmtCreate)`（13 位毫秒时间戳）
  - `seller_id`：`String(data.sellerDO.sellerId)`（**明文数字 ID**，如 `"2222365006295"`，可直接用于拼接卖家主页派活 URL）
  - `seller_profile`：`nick`、`city`、`itemCount`（在售/发布总数）、`hasSoldNumInteger`（历史卖出数）、`userRegDay`（注册天数）、`newGoodRatioRate`（好评率）、`replyRatio24h`、`zhimaAuth`（用于区分职业商家与个人闲置）
- **已踩实测坑点**：
  1. **`data.b2cItemDO` 是干扰项**：普通 C2C 商品中 `data.b2cItemDO.browseCnt` 与 `wantBuyCount` 均为 `0`，必须优先读 `data.itemDO`，仅在 `itemDO` 缺失时回退 `b2cItemDO`。
  2. **跨接口 ID 类型不一致**：`pc.detail` 的 `itemDO.itemId` 和 `sellerDO.sellerId` 都是 `Number`，而 `pc.search` / `xyh.item.list` 是 `String`，解析器必须统一 `String(...)`，否则 `sw.js` 目标校验与 `trends.mjs` 索引键会失配。

### 4. 接口三：卖家主页商品列表（`mtop.idle.web.xyh.item.list`）
- **请求体特征**：Form data 仅 `data={"needGroupInfo":true,"pageNumber":1,"userId":"2222365006295","pageSize":20}`，无 `bx-ua`。
- **响应结构**：`data.cardList`（`cardType: 1003`），单条核心对象 `c = row.cardData`。
- **字段映射（已实测 13/13 验证：10 在售 + 3 已售）**：
  - `item_id`：`String(c.id || c.detailParams.itemId)`（13/13）
  - `title`：`c.title || c.detailParams.title`（13/13）
  - `price`：`Number(c.priceInfo.price || c.detailParams.soldPrice)`（13/13）
  - `status`：`c.itemStatus === 0 ? 'on_sale' : (c.itemStatus === 1 ? 'sold' : 'delisted')`（实测前 10 条为 `0`，后 3 条已售为 `1`）
  - `wantCnt` / `wantRaw`：遍历 `c.itemLabelDataVO.labelData.r3.tagList`，取 `labelId === "9"`（如 `"16人想要"`）
  - `browseCnt`：固定 `null`
  - `seller_id`：**从请求体 `data.userId` 或当前页面 URL `userId` 回填**（兜底可从 `picInfo.picUrl` 路径提取）
  - 分页标记：`data.nextPage`（`Boolean`）
- **已踩实测坑点**：
  1. **`data.totalCount` 恒为 `0`**：实测返回 13 条商品但 `totalCount: 0`，绝不可用 `totalCount` 判断空页，只看 `cardList.length` 与 `nextPage`。
  2. **响应体不带 `sellerId`**：`main-hook.js` 必须在 Hook `fetch`/`XHR` 时一并截获请求体中的 `data.userId` 透传给解析器。
  3. **已售商品（`itemStatus === 1`）的 `labelData` 为空 `{}`**：此时 `wantCnt` 必须输出 `null` 而非 `0`，防止覆盖该商品在 `trends.mjs` 中的历史想要数。

### 5. 风控与异常信号映射（`main-hook.js` → `sw.js`）
- 命中 `RGV587` / `FAIL_SYS_USER_VALIDATE` / `PUNISH` / `SHADE` 或 `data.url` 含 `punish` / `baxia` / `_____tmd_____` → 输出 `risk_signal: { code: "search.shade", ... }`，触发 `sw.js` 切前台并自动延长租约 `300s`。
- 命中 `FAIL_SYS_SESSION_EXPIRED` / `NOT_LOGIN` → 输出 `error: "login_required"`。
- 详情页命中 `ITEM_NOT_FOUND` / `ITEM_DELETED` 或非 `SUCCESS` 且无 `itemDO.itemId` → 输出 `error: "gone"`。

## 六、趋势引擎（`trends.mjs` v1 核心与 v2 按症状升级）

> **落地纪律**：v1 保持单文件零依赖 `hub/trends.mjs` 跑满 **7–14 天真实数据**，攒够 `eval-events` 后再按症状表按需开启价格带分档、Theil-Sen + MAD、标题聚类与 `gzip` 归档。

- **3 个核心指标**：`projDelta24`（`[8h, 36h]` 线性插值/近点折算）、`accel`（`[36h, 108h]` 基线对比，`accelCv=0.25`）、`wbr24`（贝叶斯平滑转化比，缺 `browseCnt` 时动态剔除权重不扣分）。
- **与实测抓包的无缝衔接**：`ingestSnapshots()` 已在 `extension-parser.test.mjs` 验证——同一商品先由 `xyh.item.list` / `pc.search` 写入（`browseCnt: null`），5 分钟内再由 `pc.detail` 补全 `browseCnt: 13` 时，因触发 `filledNull` 放行，不会被 30 分钟同值去重误吞。
- **5 条去噪护栏**：
  1. 冷启动与冷却断档（`< 20h` / `< 3` 点留置 `early_signal`；跨 `cooldownWindows` 首点标 `post_cooldown_rebaseline`）；
  2. 单点毛刺与计数器重置（暴跌重置后**截断更早脏点**并基于后续新点重新评估，不再毒害整周）；
  3. `1000+` 封顶冻结过峰、`1.2万` 步长扣除；
  4. 改价引流（`≤ 1元`）、72h 降价清仓（`≥ 20% / 35%`）与先低后高引流拦截；
  5. 高曝光低转化（`Δbrowse ≥ 200` 且 `wbr24 < 0.01`）降权。
- **工程并发与保鲜加固**：
  - `getRanking()` 与 `_maybeWriteDailyTopSnapshot()` 实时校验 `nowMs - ev.lastTs > maxStaleHours (96h)`，彻底杜绝过期品长期霸榜；
  - 启动时从 `index.json` 回填 `lastWritten`，重启不丢失 30 分钟去重窗；
  - `ingestSnapshots()` 支持可选 `indexFlushDebounceMs` 防抖落盘，并与 `rebuildIndex()` 共享写序列化防竞态。

## 七、核实进度与分期落地计划

### 1. Day 1 抓包核实清单（最新状态）
- **U-01（大数截断与计数格式）— 已部分核实**：搜索页实测 `1030人想要` 为精确整数字符串；`1000+`/`1.2万` 已在 `main-hook.js` 按 `approx_capped: true` 兼容，待实盘遇万级爆款复核。
- **U-02（`status` 全量枚举）— 已核实 2/3**：已实测锁定 `itemStatus: 0`（在售/`"在线"`）与 `itemStatus: 1`（已售，见 `xyh.item.list`）；**待联调补验**：实抓 1 条已下架/已删除商品详情的精确 `ret` 或 `itemStatus` 码。
- **U-03（传输方式与字段下发率）— 已全部核实**：三大核心接口全部走 `POST` XHR + `type=originaljson` 纯 JSON（无 `<script>` JSONP 漏采）；确认列表页不下发 `browseCnt`，仅详情页下发精确 `browseCnt` 与明文 `sellerId`；**待联调补验**：`xyh.item.list` 翻第 2 页是否触发 `bx-ua`。
- **U-04（转化基准）— 待实盘校准**：跑满 7–14 天后统计真实 `wbr24` 的 P10/P50/P90，校准先验与低转化拦截线。

### 2. 分期落地与验收矩阵
| 阶段 | 交付内容 | 硬验收标准 |
| :--- | :--- | :--- |
| **P1（控制面与 HTTP 入口）** | 补齐零依赖 `hub/server.mjs` + `risk-guard.mjs`，串联已完成的 `task-queue.mjs`、`trends.mjs` 与 `probe-daemon.mjs` | ① `node --test hub-core.test.mjs extension-parser.test.mjs` 全绿（当前 13/13 已通过）；② 未探活或双端 IP 重合时 `/api/worker/task` 返回 `204`；③ 无预置 Token 返回 `401`；④ 详情达 `45 次/天` 自动停派 |
| **P2（双模扩展真机联调）** | 将 `manifest.json` + `main-hook.js` + `content-bridge.js` + `sw.js` 加载至 `collect_1` 独立 Chrome 档案，补验下架态与翻页行为 | 被动逛页 `/api/ingest/passive` 与派活 `item_detail` / `seller_list` 均准确落盘；无关 MTOP 包不抢关 tab；SW 休眠重启不丢 `task_id` |
| **P3（滑块续租 + 极简看板）** | 接通撞 `shade` 切前台 + 5 分钟自动续租，上线双 Tab 榜单（或每日导出/推送） | 看板点击 `dismiss` 同步标 Tier C 停采并写 `eval-events`；过期 96h 商品自动下榜 |
| **P4（7–14 天基线校准）** | 按 5 个错峰窗口试跑 7–14 天（日扫 2–3 千卡片 + 25–35 次详情） | 确认零连坐 `Ydisks`、零误记账；基于 `eval-events` 校准 `TREND_DEFAULTS`，按症状决定是否开启 v2 |
