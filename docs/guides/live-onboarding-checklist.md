# 实机上线 5 分钟核对清单

本清单用于离线开发完成后、有空接入真实闲鱼账号时的灰度上线；严格遵守项目风控隔离红线。

## 1. 准备本机 `.env`（严禁入 Git）

1. 复制 `.env.example` 为项目根目录 `.env`（已由 `.gitignore` 忽略）。
2. 填入本机锁定路径与密钥：
   - `XY_GOOFISH_BIN=./runtime/native/goofish-cli/.venv/Scripts/goofish.exe`（注意不是 `goofish-cli.exe`）
   - `XIANYU_HUB_AGENT_TOKEN` 与 `XIANYU_HUB_WEBHOOK_SECRET`（建议各生成 32 位随机串）
   - `XY_SLIDER_REMOTE_SECRET`（Hub 与 `solver/` 共用，仅走 `127.0.0.1`）
   - 如需开启 LLM 议价润色，再填 `XY_LLM_BASE_URL`、`XY_LLM_API_KEY`、`XY_LLM_MODEL`
3. 确认生产写入开关初始保持安全默认：
   - `XY_PRICING_ENABLED=false`
   - `XY_RATE_FOLLOWUP_ENABLED=false`
   - `XY_RATE_FOLLOWUP_DRY_RUN=true`
   - `XY_LISTING_LIVE_PUBLISH_ENABLED=false`
4. 运行离线体检核对：

```powershell
powershell -ExecutionPolicy Bypass -File runtime/native/doctor.ps1
```

## 2. 账号与进程隔离（红线核对）

- **主卖号**：安装并登录 `runtime/native/ydisks-xianyu-helper/Ydisks-Xianyu-Helper-Setup.exe`，开启原生「每日擦亮」「自动发货」「自动评价」「求小红花」。登录后避免频繁重启卖家进程。
- **监控独立小号**：在 `runtime/native/ai-goofish-monitor/` 填入**独立小号 Cookie**（严禁与主卖号共用同一账号），将 Webhook 指向 `http://127.0.0.1:18780/api/v1/webhooks/monitor`。
- **滑块服务**：按需运行 `runtime/native/start-solver.ps1`（仅绑定 `127.0.0.1:18781`，自动滑块失败时弹出本机浏览器人工接管）。

## 3. 先干跑校准，再灰度放量

1. 启动 Hub（`runtime/native/start-hub.ps1`），打开控制台 `http://127.0.0.1:18780/`。
2. 在 `Ydisks` 配置外部 HTTP Agent 回调为 `http://127.0.0.1:18780/api/v1/agent/ydisks`（Bearer Token 对应 `XIANYU_HUB_AGENT_TOKEN`），事件 Webhook 指向 `http://127.0.0.1:18780/api/v1/webhooks/seller`。
3. 保持 `XY_RATE_FOLLOWUP_DRY_RUN=true` 观察 1--2 条真实事件，在控制台核对「卖家事件」和「评价跟进台账」字段完全匹配。
4. 导入或调整商品阶梯议价规则（参考 `docs/templates/pricing-rules.example.json`），先在单商品验证议价轮次与底价护栏，再按需放开 `XY_PRICING_ENABLED=true`。
5. 程序化上架先走草稿 -> `prepare`（`goofish.exe item publish --dry-run`），确认参数无误后再按需放开 `XY_LISTING_LIVE_PUBLISH_ENABLED=true`。
