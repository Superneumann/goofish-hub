# extension-passive

极薄、零构建的 Chrome MV3 被动采集扩展，只读旁路观察监控小号页面里的 MTOP 响应，将脱敏商品快照与风控信号转发给本地 Hub（`http://127.0.0.1:18780/api/ingest/batch` 与 `http://127.0.0.1:18780/api/ingest/passive`）。不读取 `document.cookie` / `localStorage` / 请求头，不申请 `cookies`、`webRequest` 或 `<all_urls>`。

## 加载方法

1. 使用**监控小号独立 Chrome Profile**（切勿与卖家主号共用 Profile，避免同一账号多套会话同时在线触发风控）。
2. 打开 `chrome://extensions`，开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本目录 `extension-passive/`。

## 初始化配置

在扩展的 Service Worker 控制台（或对应页面的 DevTools）执行一次：

```js
chrome.storage.local.set({
  ingestToken: "<与 Hub 配置的 XY_INGEST_TOKEN 一致>",
  clientId: "<监控小号标识，可选>",
  egressId: "egress-ext-passive"
});
```

仅当 `ingestToken` 非空时 `sw.js` 才会发送上报；收到 `401` / `403` / `429` / `503` 会把 `lastSyncStatus` 写入 `chrome.storage.local` 并进入暂停窗口，不会死循环重试。更新上述配置项会解除暂停。

## 实抓对齐提醒

上线前请在监控小号页面实际触发一次真实 MTOP 响应，对照 `main-hook.js` 中的字段映射（`itemId`/`item_id`/`id`、`title`/`itemTitle`/`titleText`、`price`/`priceText`、`wantCnt`、`browseCnt`）核对实际字段路径与层级，如有差异再调整白名单抽取逻辑。

## 已知边界

- `main-hook.js` 运行在 `MAIN` world，通过 monkey-patch `window.fetch` 与 `XMLHttpRequest.prototype` 被动旁路，不改写请求、不阻塞页面逻辑；部分强反检测页面可能识别 monkey-patch，属于被动采集可接受代价。
- 纯 JSONP `<script>` 加载路径不经 `fetch` / `XHR`，属于拦截盲区，需由 Hub 侧其他信号兜底。
- 消息通过 `window.postMessage` 在 `window.location.origin` 内传递（严禁 `"*"`），`isolated-bridge.js` 严格校验 `event.source`、`event.origin` 与通道名后才转发。
- `sw.js` 使用轻量内存队列与 `500ms` 节流合并发送，单批最多 200 条。
