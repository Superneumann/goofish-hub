/**
 * extension-worker/content-bridge.js
 * 运行在 ISOLATED 世界（document_start）：
 * 仅接收同源页面 MAIN 世界 main-hook.js 发出的结构化 MTOP 载荷，并转发给 Service Worker (sw.js)。
 */
(() => {
  'use strict';

  const BRIDGE_TAG = '__XY_MTOP_BRIDGE_V1__';

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__tag !== BRIDGE_TAG) return;
    if (data.type !== 'PASSIVE_INGEST' || !data.payload) return;

    try {
      chrome.runtime.sendMessage(
        {
          type: 'PASSIVE_INGEST',
          payload: data.payload,
        },
        () => {
          // 读取 lastError 避免控制台产生未捕获的 runtime.lastError 噪音
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // 扩展重载导致 context invalidated 时静默忽略，不影响宿主页面
    }
  });

  // 受控翻页触发：仅响应 extension-worker/sw.js 在 max_pages 上限内发出的翻页指令
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'XY_NEXT_PAGE') return;
      const delayMs = 1800 + Math.floor(Math.random() * 1700);
      setTimeout(() => {
        try {
          const docEl = document.documentElement || document.body;
          const targetY = docEl ? docEl.scrollHeight : 2000;
          window.scrollTo({ top: targetY, behavior: 'smooth' });
        } catch {
          // ignore scroll failures
        }
      }, delayMs);
    });
  }
})();