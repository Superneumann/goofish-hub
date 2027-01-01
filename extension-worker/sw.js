/**
 * extension-worker/sw.js
 * 双模 Chrome MV3 扩展 Service Worker（被动旁路 + Hub 派活）
 * - 修复：
 *   1) 分支 A 派活模式增加目标报文过滤（按 kind / action / ref 校验），防止闲鱼无关 MTOP 请求抢关标签页
 *   2) 命中 shade 轻滑块时同步延长本地 lease_until（默认 +300s）并通知服务端续租，防止人工拖滑块中途被杀页
 *   3) 同时监听 onInstalled 与 onStartup，确保浏览器重启后 30s 轮询闹钟持续有效
 */

const POLL_ALARM = 'xy_worker_poll';
const SESSION_KEY = 'activeTaskByTab';
const VERIFY_GRACE_MS = 300_000; // 撞滑块人工处理宽限 5 分钟
let lockChain = Promise.resolve();

function runLocked(fn) {
  lockChain = lockChain.then(fn, fn);
  return lockChain;
}

function ensurePollAlarm() {
  chrome.alarms.get(POLL_ALARM, (existing) => {
    if (!existing) {
      chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
    }
  });
}

async function getCfg() {
  return chrome.storage.local.get(['hubBase', 'workerId', 'egressId', 'workerToken', 'hubToken']);
}

async function getActiveMap() {
  const res = await chrome.storage.session.get([SESSION_KEY]);
  return res[SESSION_KEY] || {};
}

async function setActiveMap(map) {
  await chrome.storage.session.set({ [SESSION_KEY]: map });
}

/** 校验当前 MTOP 载荷是否为该派活任务期待的目标数据，避免无关接口抢关 tab */
function isTargetPayloadForTask(taskMeta, payload) {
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

  return items.length > 0;
}

const DEFAULT_HUB_BASE = 'http://127.0.0.1:18780';

function normalizeHubBase(raw) {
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

function recordWorkerError(step, err, status = null) {
  try {
    chrome.storage.local.set({
      lastWorkerError: {
        ts: new Date().toISOString(),
        step,
        status,
        message: String(err?.message || err || 'unknown').slice(0, 160),
      },
    }).catch(() => {});
  } catch {
    // ignore storage failures
  }
}

async function reportTaskResult(cfg, body) {
  const base = normalizeHubBase(cfg.hubBase);
  try {
    const res = await fetch(`${base}/api/worker/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
      body: JSON.stringify({ worker_id: cfg.workerId, ...body }),
    });
    if (!res.ok) recordWorkerError('result', `HTTP ${res.status}`, res.status);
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
    const helloRes = await fetch(`${base}/api/worker/hello`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
      body: JSON.stringify({ worker_id: cfg.workerId, version: (typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : '0.3.2') }),
    });
    if (!helloRes.ok) recordWorkerError('hello', `HTTP ${helloRes.status}`, helloRes.status);
  } catch (err) {
    recordWorkerError('hello', err);
  }

  // 2. 检查在途任务是否真正超时（撞滑块态已自动延长 lease_until，不会 90s 误杀）
  const active = await getActiveMap();
  const now = Date.now();
  for (const [tabIdStr, meta] of Object.entries(active)) {
    if (meta.lease_until && now > meta.lease_until) {
      const tabId = Number(tabIdStr);
      delete active[tabIdStr];
      await setActiveMap(active);
      chrome.tabs.remove(tabId).catch(() => {});
      await reportTaskResult(cfg, {
        task_id: meta.task_id,
        lease_id: meta.lease_id,
        ok: false,
        error: meta.verifying ? 'shade' : 'timeout',
        risk: meta.lastRiskSignal || null,
      });
    }
  }
  if (Object.keys(active).length > 0) return; // 单窗口串行执行，避免同窗口并发开多 tab

  // 3. 领任务（无 wait_ms，领到立刻后台开页）
  let res = null;
  try {
    res = await fetch(`${base}/api/worker/task?worker_id=${encodeURIComponent(cfg.workerId)}`, {
      headers: { 'X-Worker-Token': cfg.workerToken },
    });
    if (res.status !== 200 && res.status !== 204) {
      recordWorkerError('task', `HTTP ${res.status}`, res.status);
      return;
    }
  } catch (err) {
    recordWorkerError('task', err);
    return;
  }
  if (res.status !== 200) return;

  const task = await res.json();
  const tab = await chrome.tabs.create({ url: task.url, active: false });
  const latest = await getActiveMap();
  latest[String(tab.id)] = {
    task_id: task.task_id,
    lease_id: task.lease_id,
    kind: task.kind,
    ref: task.ref || null,
    verifying: false,
    lease_until: Date.now() + (task.lease_sec || 90) * 1000,
  };
  await setActiveMap(latest);
}

chrome.runtime.onInstalled.addListener(ensurePollAlarm);
chrome.runtime.onStartup.addListener(ensurePollAlarm);
ensurePollAlarm();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) runLocked(pollHub);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  runLocked(async () => {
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
        risk: meta.lastRiskSignal || null,
      });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'PASSIVE_INGEST' || !msg.payload) return;
  const tabId = sender?.tab?.id;

  runLocked(async () => {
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

        const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
        if (tab?.windowId != null) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});

        const base = normalizeHubBase(cfg.hubBase);
        try {
          const verifyRes = await fetch(`${base}/api/worker/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
            body: JSON.stringify({ worker_id: cfg.workerId, task_id: taskMeta.task_id, state: 'waiting' }),
          });
          if (!verifyRes.ok) {
            recordWorkerError('verify', `HTTP ${verifyRes.status}`, verifyRes.status);
          } else {
            taskMeta.lease_until = Math.max(taskMeta.lease_until || 0, Date.now() + VERIFY_GRACE_MS);
            active[String(tabId)] = taskMeta;
            await setActiveMap(active);
          }
        } catch (err) {
          recordWorkerError('verify', err);
        }
        return;
      }

      // A2. 硬风控或明确下架/登录失效：立刻关页并回传
      if (risk_signal || error === 'gone' || error === 'login_required') {
        delete active[String(tabId)];
        await setActiveMap(active);
        chrome.tabs.remove(tabId).catch(() => {});
        await reportTaskResult(cfg, {
          task_id: taskMeta.task_id,
          lease_id: taskMeta.lease_id,
          ok: false,
          error: error || 'forbidden',
          risk: risk_signal || null,
        });
        return;
      }

      // A3. 目标报文过滤：非目标 MTOP 响应（如推荐流/用户信息/空包）直接忽略，继续等待目标接口
      if (!isTargetPayloadForTask(taskMeta, msg.payload)) {
        return;
      }

      // A4. 命中目标数据：若此前处于滑块态则顺手回报 done，清理映射并关页回传
      const wasVerifying = Boolean(taskMeta.verifying);
      delete active[String(tabId)];
      await setActiveMap(active);
      chrome.tabs.remove(tabId).catch(() => {});

      if (wasVerifying) {
        const base = normalizeHubBase(cfg.hubBase);
        try {
          const verifyRes = await fetch(`${base}/api/worker/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Worker-Token': cfg.workerToken },
            body: JSON.stringify({ worker_id: cfg.workerId, task_id: taskMeta.task_id, state: 'done' }),
          });
          if (!verifyRes.ok) recordWorkerError('verify', `HTTP ${verifyRes.status}`, verifyRes.status);
        } catch (err) {
          recordWorkerError('verify', err);
        }
      }

      await reportTaskResult(cfg, {
        task_id: taskMeta.task_id,
        lease_id: taskMeta.lease_id,
        ok: true,
        action,
        items: items || [],
      });
      return;
    }

    // 分支 B：未命中派活任务 → 走原被动旁路入库 (/api/ingest/passive)
    const base = normalizeHubBase(cfg.hubBase);
    if (!cfg.hubToken) return;
    try {
      const passiveRes = await fetch(`${base}/api/ingest/passive`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Token': cfg.hubToken,
          'X-Egress-Id': cfg.egressId || 'egress-cellular-01',
        },
        body: JSON.stringify(msg.payload),
      });
      if (!passiveRes.ok) recordWorkerError('passive', `HTTP ${passiveRes.status}`, passiveRes.status);
    } catch (err) {
      recordWorkerError('passive', err);
    }
  });
});