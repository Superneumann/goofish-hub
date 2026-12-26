# 闲鱼开源生态调研与持续跟踪台账

- **状态**：现行文档（持续维护）
- **建档日期**：2026-12-20
- **上次巡检**：2026-12-20（记录人：Antigravity）
- **治理基线**：遵循跨项目规范「选型做体检 + 上线锁版本 + 架构套薄壳 + 被动提醒／按季巡检」

---

## 一、选型结论快照

本项目不从零重复造轮子，也不将多个重叠的开源项目强行混装到同一闲鱼账号上。首期采用 **「三底座分工 + 思路借鉴 + 自研薄壳」** 策略：

- **市场监控与选品底座（必选）**：`Usagi-org/ai-goofish-monitor`（MIT，独立运行，Webhook 向外推送命中情报）
- **卖家运营与自动发货主引擎（首选）**：`Christ9038/Ydisks-Xianyu-Helper`（Apache-2.0，Go + React，多账号、自动发货、擦亮／评价／求小红花、批量铺货、原生外部 Agent HTTP 协议与 `ydxianyu-cli`）
- **AI Agent 与跨项目上架连接器（推荐增补）**：`fancyboi999/goofish-cli`（Apache-2.0，Python，原生 CLI + MCP + Skill，用于程序化发布、传图与类目识别）
- **重点吸收模块（不跑完整主程序）**：
  - 从 `GuDong2003/xianyu-auto-reply-fix` 吸收 **远程／独立过滑块接口设计（`POST /api/captcha/slider-solve`，Playwright + DrissionPage 双兜底 + 人工介入）** 与 **评价后感谢跟进（`rate_followup`）**。
  - 从 `shaxiu/XianyuAutoAgent` 吸收 **意图路由 + 多专家阶梯议价 Prompt 架构**，挂接到 `Ydisks` 的外部 Agent 回调中执行。

> **关键事实纠偏（2026-12-20 源码核对）**：实测核对 `Ydisks-Xianyu-Helper` 仓库后确认，其原生已内置**每日定时擦亮、确认收货自动评价、每单一次自动求小红花、风控后账号级自动阻断、本地浏览器滑块能力**以及官方 `ydxianyu-cli` 与带签名的 Agent 事件推送。因此，不需要为了擦亮／评价／小红花引入第二套卖家主程序（避免同一账号双 WebSocket 互踢触发风控）。

---

## 二、候选项目全景台账（2026-12-20 核对）

| 仓库 | Stars | 技术栈 | 协议 | 最近推送 | 最新 Release | 角色定位 | 关键优缺点与风控备注 | 本项目结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Usagi-org/ai-goofish-monitor](https://github.com/Usagi-org/ai-goofish-monitor) | 22,508 | Python + Playwright + Web UI | MIT | 2026-12-18 | `2.5` | 市场监控／竞品侦察／AI 选品捡漏 | 社区最活跃、MIT 友好、支持多渠道与 Webhook 推送、提供 Docker 与 Windows 一键包；采集需用独立小号 Cookie 隔离风险 | **采纳（核心底座）** |
| [Christ9038/Ydisks-Xianyu-Helper](https://github.com/Christ9038/Ydisks-Xianyu-Helper) | 2,749 | Go + React + SQLite/MySQL/PG | Apache-2.0 | 2026-12-19 | `v1.1.1` | 卖家多账号运营／客服／自动发货／批量铺货 | Go 单体轻量、Apache-2.0 无传染风险、工程规范（AES-256-GCM 加密、账号级代理失败即停、原生擦亮／评价／求小红花、外部 HTTP Agent v1 回调、`ydxianyu-cli`）；注意：**有账号登录时切忌频繁重启，以免高频申请凭证触发风控** | **采纳（核心底座）** |
| [fancyboi999/goofish-cli](https://github.com/fancyboi999/goofish-cli) | 594 | Python | Apache-2.0 | 2026-12-14 | `v0.10.0` | 闲鱼 CLI + 原生 MCP + Skill | 17 个命令覆盖发布、下架、传图、AI 类目识别、IM 收发，带 VNC 沙箱模式；极适合 AI Agent 与跨项目脚本调用 | **采纳（增补连接器）** |
| [GuDong2003/xianyu-auto-reply-fix](https://github.com/GuDong2003/xianyu-auto-reply-fix) | 3,217 | Python + FastAPI + Playwright | AGPL-3.0 | 2026-12-19 | `v2.2.0` | 卖家自动回复／发货／擦亮／远程过滑块 | 更新极勤、细碎运营完整，亮点是独立远程滑块接口（`api_captcha_remote.py`，Playwright + DrissionPage）与评价感谢跟进；但与 `Ydisks` 强重叠、AGPL-3.0 协议受限、Python 常驻偏重，且历史衍生分支曾曝出安全隐患（仅限 `127.0.0.1` 使用） | **吸收滑块与评价跟进思路；作 `Ydisks` 备选平替** |
| [shaxiu/XianyuAutoAgent](https://github.com/shaxiu/XianyuAutoAgent) | 10,097 | Python | GPL-3.0 | 2026-06-10 | 无 | AI 客服与阶梯议价机器人 | 意图分类 + 议价／技术／客服多专家路由思路清晰；但近半年未更新、无 Release、缺多账号后台与发货体系 | **不运行，仅借鉴多专家议价 Prompt** |
| [zhinianboke/xianyu-auto-reply](https://github.com/zhinianboke/xianyu-auto-reply) | 8,732 | Python + FastAPI + Vue | AGPL-3.0 | 2026-12-19 | 无 | `xianyu-auto-reply` 上游主线 | 拆分为 Web／WebSocket／Scheduler 多组件，生态庞大；AGPL-3.0 协议、部署体量偏重 | **观望（同赛道）** |
| [23Star/xianyu-super-butler](https://github.com/23Star/xianyu-super-butler) | 1,636 | Python | AGPL-3.0 | 2026-12-19 | 无 | 自动发货／滑块／擦亮／要花增强分支 | 迭代频率高，主打自动滑块与全功能托管；AGPL-3.0 且与 `Ydisks` 重叠 | **观望（滑块实现可参考）** |
| [chemmhi/FishAgent](https://github.com/chemmhi/FishAgent) | 739 | TypeScript | AGPL-3.0 | 2026-12-17 | 无 | TS 全栈 AI 卖家运营与一键优化发布 | 技术栈贴近现代前端，主打 AI 商品优化发布；AGPL-3.0、无正式 Release | **观望（商品优化交互可参考）** |
| [cv-cat/catbus](https://github.com/cv-cat/catbus) | 728 | TypeScript | MIT | 2026-12-16 | -- | 多平台统一 CLI（闲鱼／小红书／抖音／淘宝等） | 统一命令与 JSON 输出，MIT 协议；后续拓展跨平台引流或比价时可引入 | **远期备选** |
| [thefreelight/xian-guanjia](https://github.com/thefreelight/xian-guanjia) | 34 | Python | MIT | 2026-11-12 | -- | 第三方「闲管家」开放 API 客户端 | 走正规第三方开放接口，风控低于逆向方案；若未来走商业化合规运营可作 `SellerAdapter` 替换底座 | **合规平替备选** |
| [otiscuilei/xianyu-auto-reply-security-fix](https://github.com/otiscuilei/xianyu-auto-reply-security-fix) | 15 | Python | NONE | 2026-04-05 | -- | `xianyu-auto-reply-fix` 安全审计加固版 | 暴露并修复了 Cookie 泄露、SQL 注入、路径穿越、硬编码密钥等 12 项历史问题；提醒我们在评估非官方脚本时必须做安全基线排查 | **仅作安全审计参考** |

---

## 三、持续跟踪与升级维护协议

为应对闲鱼生态项目更新快、协议易变的特性，统一按以下低负担机制运作：

### 1. 日常零盯盘 + 被动订阅

- 仅对 3 个核心仓库（`ai-goofish-monitor`、`Ydisks-Xianyu-Helper`、`goofish-cli`）在 GitHub 开启 `Watch -> Custom -> Releases + Security alerts`。
- 平时项目稳定运行时不主动追新，避免被上游破坏性改动打断业务。

### 2. 版本锁定与升级触发条件

- **锁版本铁律**：Docker Compose 严禁使用 `latest`，全部锁定明确 Release Tag 或镜像 Digest；CLI 与依赖通过 `uv.lock` / `package-lock.json` 锁死。
- **仅在命中以下 3 种情况之一时执行升级**：
  1. 闲鱼平台接口／风控机制变动，导致当前锁定版本登录、消息、擦亮或发布失效。
  2. 上游发布明确的安全漏洞修复（Cookie、鉴权、RCE 等）。
  3. 上游新增本项目明确需要的能力，且已确认无破坏性变更。
- **升级动作**：拉取新版本前先备份本地数据库与配置 -> 在独立分支或测试配置跑通定向冒烟 -> 确认无回归再切主流程，并同步更新本台账与 `workstation` 巡检记录。

### 3. 对接 `workstation` 的 `ossReview` 登记模板

在 `workstation` 创建本项目卡片时，直接登记以下 `ossReview` 元数据，供工作台 `#tech` 技术档案页采集与按季批量巡检：

```json
{
  "ossReview": {
    "dependencies": [
      { "name": "Christ9038/Ydisks-Xianyu-Helper", "version": "v1.1.1" },
      { "name": "Usagi-org/ai-goofish-monitor", "version": "2.5" },
      { "name": "fancyboi999/goofish-cli", "version": "v0.10.0" }
    ],
    "lastReviewedAt": "2026-12-20",
    "note": "监控+卖家+CLI三底座组合；参考xianyu-auto-reply-fix远程滑块与XianyuAutoAgent议价路由；禁止同号双WebSocket。"
  }
}
```

---

## 四、季度巡检日志

- **2026-12-20（记录人：Antigravity）**：完成首次全量摸底（11 个仓库），核对 GitHub Stars、协议、最近推送时间、Release 与核心源码功能边界；确认 `Ydisks-Xianyu-Helper` 已原生覆盖擦亮／评价／求小红花，拍板「三底座 + 薄壳 + 独立滑块兜底」选型草案。下次建议巡检时间：**2027-03-20**（或首期部署上线前）。
