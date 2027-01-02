/**
 * extension-worker/sw.js
 * 主动采集专职 Chrome MV3 扩展 Service Worker（ES Module）
 * - 直接复用 ./batch-mapper.mjs（内含 counts.mjs 截断解析与 imgrules.mjs 主图聚类去噪）
 * - 分支 A 派活模式增加目标报文过滤（按 kind / action / ref 校验），防止闲鱼无关 MTOP 请求抢关标签页
 * - 命中 shade 轻滑块时同步延长本地 lease_until（默认 +300s）并通知服务端续租，防止人工拖滑块中途被杀页
 * - Fail-Closed 建档护栏：校验 /api/ingest/batch 返回结果，入库失败绝不回报 ok/sweep_complete=true；
 *   多页 seller_list 按外置 max_pages 上限顺序抓取并在全部页入库成功且无下一页或达上限页时才封板
 * - 同时监听 onInstalled 与 onStartup，确保浏览器重启后 30s 轮询闹钟持续有效
 */

import { buildWorkerBatchPayload } from './batch-mapper.mjs';
import { createCoverDhasher } from './dhash.mjs';

const POLL_ALARM = 'xy_worker_poll';
const SESSION_KEY = 'activeTaskByTab';
const VERIFY_GRACE_MS = 300_000; // 撞滑块人工处理宽限 5 分钟
const DEFAULT_HUB_BASE = 'http://127.0.0.1:18780';
const MAX_INGEST_CHUNK = 200;
export const DEFAULT_SELLER_LIST_MAX_PAGES = 3; // 初始经验值，待实测校准

export function normalizeHubBase(raw) {
  const candidate = String(raw || '').trim().replace(/\/+$/, '');
  if (!candidate) return DEFAULT_HUB_BASE;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return parsed.origin;
    }
  } catch {
    // fallback below
  }
  return DEFAULT_HUB_BASE;
}

/** 校验当前 MTOP 载荷是否为该派活任务期待的目标数据，避免无关接口抢关 tab */
export function isTargetPayloadForTask(taskMeta, payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const action = payload?.action || '';

  if (taskMeta.kind === 'item_detail') {
    if (action !== 'detail' || items.length === 0) return false;
    if (taskMeta.ref) {
      return items.some((it) => String(it?.item_id || '') === String(taskMeta.ref));
    }
    return true;
  }

  if (taskMeta.kind === 'seller_list') {
    if (action !== 'list' || items.length === 0) return false;
    const ref = taskMeta.ref;
    if (ref) {
      return items.some((it) => String(it?.seller_id || '') === String(ref));
    }
    return true;
  }

  if (taskMeta.kind === 'search_radar') {
    return action === 'search' && items.length > 0;
  }

  return items.length > 0;
}

const defaultFetch = (...args) => globalThis.fetch(...args);

export function createWorkerRuntime({
  chromeApi = globalThis.chrome,
  fetchImpl = defaultFetch,
  nowFn = () => Date.now(),
  createImageBitmapImpl,
  OffscreenCanvasImpl,
  coverDhasher,
} = {}) {
  let lockChain = Promise.resolve();
  const dhasher =
    coverDhasher ||
    createCoverDhasher({
      fetchImpl,
      createImageBitmapImpl,
      OffscreenCanvasImpl,
      nowFn,
    });

  function runLocked(fn) {
    lockChain = lockChain.then(fn, fn);
    return lockChain;
  }

  function ensurePollAlarm() {
    if (!chromeApi?.alarms?.get) return;
    chromeApi.alarms.get(POLL_ALARM, (existing) => {
      if (!existing && chromeApi?.alarms?.create) {
        chromeApi.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
      }
    });
  }

  async function getCfg() {
    return chromeApi.storage.local.get([
      'hubBase',
      'workerId',
      'egressId',
      'workerToken',
      'hubToken',
      'enableCoverDhash',
    ]);
  }

  async function getActiveMap() {
    const res = await chromeApi.storage.session.get([SESSION_KEY]);
    return res[SESSION_KEY] || {};
  }

  async function setActiveMap(map) {
    await chromeApi.storage.session.set({ [SESSION_KEY]: map });
  }

  function recordWorkerError(step, err, status = null) {
    try {
      const p = chromeApi.storage.local.set({
        lastWorkerError: {
          ts: new Date(nowFn()).toISOString(),
          step,
          status,
          message: String(err?.message || err || 'unknown').slice(0, 160),
        },
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // ignore storage failures
    }
  }

  async function postWorkerBatchIngest(cfg, taskMeta, items, { ogImage = '', page = 1 } = {}) {
    const nowMs = nowFn();
    const payload = buildWorkerBatchPayload({
      task: taskMeta,
      items,
      ogImage,
      batchId: `wk-${cfg.workerId}-${taskMeta.task_id}-p${page}-${nowMs}`,
      nowMs,
    });
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      return { ok: true, accepted: 0, deduped: 0 };
    }

    if (cfg?.enableCoverDhash !== false) {
      const rawItemsById = new Map();
      for (const raw of Array.isArray(items) ? items : []) {
        const rawId = typeof raw?.item_id === 'string' ? raw.item_id.trim() : '';
        if (!rawId || rawItemsById.has(rawId)) continue;
        rawItemsById.set(
          rawId,
          ogImage && !raw.ogImage ? { ...raw, ogImage } : raw,
        );
      }
      try {
        await dhasher.enrichItemsWithDhash(payload.items, rawItemsById);
      } catch {
        // 严格 Fail-Open：封面 dHash 计算异常绝不阻断正常批量入库
      }
    }

    const base = normalizeHubBase(cfg.hubBase);
    let totalAccepted = 0;
    let totalDeduped = 0;

    for (let offset = 0; offset < payload.items.length; offset += MAX_INGEST_CHUNK) {
      const chunk = payload.items.slice(offset, offset + MAX_INGEST_CHUNK);
      const chunkBatchId =
        offset === 0 ? payload.batch_id : `${payload.batch_id}-c${Math.floor(offset / MAX_INGEST_CHUNK)}`;
      try {
        const res = await fetchImpl(`${base}/api/ingest/batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Worker-Id': cfg.workerId,
            'X-Worker-Token': cfg.workerToken,
          },
          body: JSON.stringify({
            batch_id: chunkBatchId,
            source_origin: payload.source_origin,
            items: chunk,
          }),
        });
        if (!res || !res.ok) {
          const status = res?.status ?? 0;
          recordWorkerError('ingest_batch', `HTTP ${status}`, status);
          return { ok: false, status };
        }
        let chunkAccepted = chunk.length;
        let chunkDeduped = 0;
        if (typeof res.json === 'function') {
          try {
            const data = await res.json();
            if (data && (Number.isFinite(data.accepted) || Number.isFinite(data.deduped))) {
              chunkAccepted = Number.isFinite(data.accepted) ? data.accepted : 0;
              chunkDeduped = Number.isFinite(data.deduped) ? data.deduped : 0;
            }
          } catch {
            // 非 JSON 或空响应体时回退按本次发送的有效条数计数
          }
        }
        totalAccepted += chunkAccepted;
        totalDeduped += chunkDeduped;
      } catch (err) {
        recordWorkerError('ingest_batch', err);
        return { ok: false, status: 0, error: String(err?.message || err) };
      }
    }

    return { ok: true, accepted: totalAccepted, deduped: totalDeduped };
  }

  async function reportTaskResult(cfg, body) {
    const base = normalizeHubBase(cfg.hubBase);
    try {
      const res = await fetchImpl(`${base}/api/worker/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
        body: JSON.stringify({ worker_id: cfg.workerId, ...body }),
      });
      if (!res || !res.ok) {
        recordWorkerError('result', `HTTP ${res?.status ?? 0}`, res?.status ?? 0);
      }
    } catch (err) {
      recordWorkerError('result', err);
    }
  }

  async function pollHub() {
    const cfg = await getCfg();
    const base = normalizeHubBase(cfg.hubBase);
    if (!cfg.workerId || !cfg.workerToken) return;

    // 1. 心跳（只校验预置 Token）
    try {
      const version =
        chromeApi?.runtime && typeof chromeApi.runtime.getManifest === 'function'
          ? chromeApi.runtime.getManifest().version
          : '0.3.2';
      const helloRes = await fetchImpl(`${base}/api/worker/hello`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
        body: JSON.stringify({ worker_id: cfg.workerId, version }),
      });
      if (!helloRes || !helloRes.ok) {
        recordWorkerError('hello', `HTTP ${helloRes?.status ?? 0}`, helloRes?.status ?? 0);
      }
    } catch (err) {
      recordWorkerError('hello', err);
    }

    // 2. 检查在途任务是否真正超时（撞滑块态已自动延长 lease_until，不会 90s 误杀）
    const active = await getActiveMap();
    const now = nowFn();
    for (const [tabIdStr, meta] of Object.entries(active)) {
      if (meta.lease_until && now > meta.lease_until) {
        const tabId = Number(tabIdStr);
        delete active[tabIdStr];
        await setActiveMap(active);
        chromeApi.tabs.remove(tabId).catch(() => {});
        await reportTaskResult(cfg, {
          task_id: meta.task_id,
          lease_id: meta.lease_id,
          ok: false,
          error: meta.verifying ? 'shade' : 'timeout',
          sweep_complete: false,
          risk: meta.lastRiskSignal || null,
        });
      }
    }
    if (Object.keys(active).length > 0) return; // 单窗口串行执行，避免同窗口并发开多 tab

    // 3. 领任务（无 wait_ms，领到立刻后台开页）
    let res = null;
    try {
      res = await fetchImpl(`${base}/api/worker/task?worker_id=${encodeURIComponent(cfg.workerId)}`, {
        headers: { 'X-Worker-Token': cfg.workerToken },
      });
      if (!res || (res.status !== 200 && res.status !== 204)) {
        recordWorkerError('task', `HTTP ${res?.status ?? 0}`, res?.status ?? 0);
        return;
      }
    } catch (err) {
      recordWorkerError('task', err);
      return;
    }
    if (res.status !== 200) return;

    const task = await res.json();
    const tab = await chromeApi.tabs.create({ url: task.url, active: false });
    const latest = await getActiveMap();
    latest[String(tab.id)] = {
      task_id: task.task_id,
      lease_id: task.lease_id,
      kind: task.kind,
      ref: task.ref || null,
      seller_id: task.seller_id || null,
      keyword: task.keyword || null,
      category: task.category || null,
      max_pages:
        Number.isInteger(task.max_pages) && task.max_pages > 0
          ? task.max_pages
          : task.kind === 'seller_list'
            ? DEFAULT_SELLER_LIST_MAX_PAGES
            : null,
      pages_captured: 0,
      total_items: 0,
      all_ingests_ok: true,
      verifying: false,
      lease_until: nowFn() + (task.lease_sec || 90) * 1000,
    };
    await setActiveMap(latest);
  }

  function handleTabRemoved(tabId) {
    return runLocked(async () => {
      const active = await getActiveMap();
      const meta = active[String(tabId)];
      if (!meta) return;
      delete active[String(tabId)];
      await setActiveMap(active);
      const cfg = await getCfg();
      if (cfg.workerId && cfg.workerToken) {
        await reportTaskResult(cfg, {
          task_id: meta.task_id,
          lease_id: meta.lease_id,
          ok: false,
          error: meta.verifying ? 'shade' : 'tab_closed',
          sweep_complete: false,
          risk: meta.lastRiskSignal || null,
        });
      }
    });
  }

  function handleMessage(msg, sender) {
    if (msg?.type !== 'PASSIVE_INGEST' || !msg.payload) return;
    const tabId = sender?.tab?.id;

    return runLocked(async () => {
      const cfg = await getCfg();
      const active = await getActiveMap();
      const taskMeta = tabId != null ? active[String(tabId)] : null;

      // 分支 A：命中 Hub 派活任务
      if (taskMeta) {
        const { risk_signal, items, action, error } = msg.payload;

        // A1. 撞轻滑块：切前台并通知服务端续租；仅在服务端确认续租成功后才顺延本地 lease_until，避免双端脑裂
        if (risk_signal && /shade/i.test(risk_signal.code || '')) {
          taskMeta.verifying = true;
          taskMeta.lastRiskSignal = risk_signal;
          active[String(tabId)] = taskMeta;
          await setActiveMap(active);

          const tab = await chromeApi.tabs.update(tabId, { active: true }).catch(() => null);
          if (tab?.windowId != null && chromeApi.windows?.update) {
            chromeApi.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }

          const base = normalizeHubBase(cfg.hubBase);
          try {
            const verifyRes = await fetchImpl(`${base}/api/worker/verify`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
              body: JSON.stringify({ worker_id: cfg.workerId, task_id: taskMeta.task_id, state: 'waiting' }),
            });
            if (!verifyRes || !verifyRes.ok) {
              recordWorkerError('verify', `HTTP ${verifyRes?.status ?? 0}`, verifyRes?.status ?? 0);
            } else {
              taskMeta.lease_until = Math.max(taskMeta.lease_until || 0, nowFn() + VERIFY_GRACE_MS);
              active[String(tabId)] = taskMeta;
              await setActiveMap(active);
            }
          } catch (err) {
            recordWorkerError('verify', err);
          }
          return;
        }

        // A2. 硬风控或明确下架/登录失效：立刻关页并 Fail-Closed 回传（严禁封板）
        if (risk_signal || error === 'gone' || error === 'login_required') {
          delete active[String(tabId)];
          await setActiveMap(active);
          chromeApi.tabs.remove(tabId).catch(() => {});
          await reportTaskResult(cfg, {
            task_id: taskMeta.task_id,
            lease_id: taskMeta.lease_id,
            ok: false,
            error: error || 'forbidden',
            sweep_complete: false,
            risk: risk_signal || null,
          });
          return;
        }

        // A3. 目标报文过滤：非目标 MTOP 响应（如推荐流/用户信息/空包）直接忽略，继续等待目标接口
        if (!isTargetPayloadForTask(taskMeta, msg.payload)) {
          return;
        }

        // A4. 命中目标数据：先通过标准上游插槽 /api/ingest/batch 入库（配额解耦）并严格校验结果
        const capturedItems = Array.isArray(items) ? items : [];
        const pageNum =
          Number.isInteger(msg.payload?.meta?.page) && msg.payload.meta.page > 0
            ? msg.payload.meta.page
            : (taskMeta.pages_captured || 0) + 1;
        const hasNextPage = Boolean(msg.payload?.meta?.nextPage ?? msg.payload?.meta?.hasNextPage);
        const ogImage = typeof msg.payload?.meta?.ogImage === 'string' ? msg.payload.meta.ogImage : '';

        const ingestRes = await postWorkerBatchIngest(cfg, taskMeta, capturedItems, {
          ogImage,
          page: pageNum,
        });

        // Fail-Closed：任一页入库失败立即终止任务并回报 ok=false / sweep_complete=false，绝不假封板
        if (!ingestRes?.ok) {
          taskMeta.all_ingests_ok = false;
          delete active[String(tabId)];
          await setActiveMap(active);
          chromeApi.tabs.remove(tabId).catch(() => {});
          await reportTaskResult(cfg, {
            task_id: taskMeta.task_id,
            lease_id: taskMeta.lease_id,
            ok: false,
            error: 'ingest_batch_failed',
            action,
            sweep_complete: false,
            empty_page: capturedItems.length === 0,
            items: [],
          });
          return;
        }

        taskMeta.pages_captured = (taskMeta.pages_captured || 0) + 1;
        taskMeta.total_items =
          (taskMeta.total_items || 0) + (ingestRes.accepted || 0) + (ingestRes.deduped || 0);
        taskMeta.all_ingests_ok = taskMeta.all_ingests_ok !== false;

        const maxPages =
          Number.isInteger(taskMeta.max_pages) && taskMeta.max_pages > 0
            ? taskMeta.max_pages
            : DEFAULT_SELLER_LIST_MAX_PAGES;
        const reachedPageLimit = pageNum >= maxPages || taskMeta.pages_captured >= maxPages;
        const shouldContinuePaging =
          taskMeta.kind === 'seller_list' &&
          hasNextPage &&
          !reachedPageLimit &&
          capturedItems.length > 0;

        // 多页明星店：未达 max_pages 且仍有下一页时保留 tab 并触发受控翻页，等待下一页报文
        if (shouldContinuePaging) {
          active[String(tabId)] = taskMeta;
          await setActiveMap(active);
          if (chromeApi?.tabs && typeof chromeApi.tabs.sendMessage === 'function') {
            try {
              const p = chromeApi.tabs.sendMessage(tabId, {
                type: 'XY_NEXT_PAGE',
                kind: taskMeta.kind,
                page: pageNum,
                max_pages: maxPages,
              });
              if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
              // ignore content script messaging errors
            }
          }
          return;
        }

        // 收尾关页：若此前处于滑块态则顺手回报 done，再提交 /api/worker/result 结算配额与建档封板
        const wasVerifying = Boolean(taskMeta.verifying);
        delete active[String(tabId)];
        await setActiveMap(active);
        chromeApi.tabs.remove(tabId).catch(() => {});

        if (wasVerifying) {
          const base = normalizeHubBase(cfg.hubBase);
          try {
            const verifyRes = await fetchImpl(`${base}/api/worker/verify`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
              body: JSON.stringify({ worker_id: cfg.workerId, task_id: taskMeta.task_id, state: 'done' }),
            });
            if (!verifyRes || !verifyRes.ok) {
              recordWorkerError('verify', `HTTP ${verifyRes?.status ?? 0}`, verifyRes?.status ?? 0);
            }
          } catch (err) {
            recordWorkerError('verify', err);
          }
        }

        const sweepComplete =
          taskMeta.kind === 'seller_list'
            ? taskMeta.all_ingests_ok === true &&
              taskMeta.total_items > 0 &&
              (!hasNextPage || reachedPageLimit)
            : true;
        const emptyPage =
          taskMeta.kind === 'seller_list'
            ? taskMeta.total_items === 0
            : capturedItems.length === 0;

        await reportTaskResult(cfg, {
          task_id: taskMeta.task_id,
          lease_id: taskMeta.lease_id,
          ok: true,
          action,
          sweep_complete: sweepComplete,
          empty_page: emptyPage,
          items: [],
        });
        return;
      }

      // 物理隔离守卫：extension-worker 专职主动任务，不承担日常人工逛店被动采集（该职责由 extension-passive 独立承担）
    });
  }

  if (chromeApi?.runtime?.onInstalled?.addListener) {
    chromeApi.runtime.onInstalled.addListener(ensurePollAlarm);
  }
  if (chromeApi?.runtime?.onStartup?.addListener) {
    chromeApi.runtime.onStartup.addListener(ensurePollAlarm);
  }
  ensurePollAlarm();

  if (chromeApi?.alarms?.onAlarm?.addListener) {
    chromeApi.alarms.onAlarm.addListener((alarm) => {
      if (alarm?.name === POLL_ALARM) runLocked(pollHub);
    });
  }

  if (chromeApi?.tabs?.onRemoved?.addListener) {
    chromeApi.tabs.onRemoved.addListener(handleTabRemoved);
  }

  if (chromeApi?.runtime?.onMessage?.addListener) {
    chromeApi.runtime.onMessage.addListener(handleMessage);
  }

  return {
    pollHub: () => runLocked(pollHub),
    handleMessage,
    handleTabRemoved,
    postWorkerBatchIngest,
    isTargetPayloadForTask,
  };
}

if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.runtime?.onMessage) {
  createWorkerRuntime({ chromeApi: globalThis.chrome, fetchImpl: defaultFetch });
}
