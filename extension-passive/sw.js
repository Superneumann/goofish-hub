import { createCoverDhasher, normalizeDhash } from "./dhash.mjs";

const DEFAULT_HUB_BASE = "http://127.0.0.1:18780";
const PASSIVE_INGEST_PATH = "/api/ingest/passive";
const BATCH_INGEST_PATH = "/api/ingest/batch";
const MAX_BATCH = 200;
const THROTTLE_MS = 500;
const PAUSE_AUTH_MS = 300000;
const PAUSE_RATE_MS = 60000;

const defaultFetch = (...args) => globalThis.fetch(...args);

export function resolveHubBase(raw) {
  const candidate = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (candidate === "") {
    return DEFAULT_HUB_BASE;
  }
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return parsed.origin;
    }
  } catch {
    // fallback to loopback default
  }
  return DEFAULT_HUB_BASE;
}

function normalizeContractStatus(raw) {
  if (typeof raw !== "string") return "unknown";
  const s = raw.trim().toLowerCase();
  if (s === "onsale" || s === "on_sale" || s === "在线" || s === "在售") return "onsale";
  if (s === "sold" || s === "已售" || s === "已卖出") return "sold";
  if (s === "off" || s === "delisted" || s === "offline" || s === "deleted" || s === "已下架") return "off";
  return "unknown";
}

function toBatchItem(raw, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const itemId = typeof raw.item_id === "string" ? raw.item_id.trim() : "";
  const sellerId = typeof raw.seller_id === "string" ? raw.seller_id.trim() : "";
  if (itemId === "" || sellerId === "") return null;
  const want =
    typeof raw.want_cnt === "number" && Number.isFinite(raw.want_cnt)
      ? Math.trunc(raw.want_cnt)
      : typeof raw.wantCnt === "number" && Number.isFinite(raw.wantCnt)
        ? Math.trunc(raw.wantCnt)
        : null;
  const browse =
    typeof raw.browse_cnt === "number" && Number.isFinite(raw.browse_cnt)
      ? Math.trunc(raw.browse_cnt)
      : typeof raw.browseCnt === "number" && Number.isFinite(raw.browseCnt)
        ? Math.trunc(raw.browseCnt)
        : null;
  const price = typeof raw.price === "number" && Number.isFinite(raw.price) && raw.price >= 0 ? raw.price : null;
  const item = {
    item_id: itemId,
    captured_at: Math.trunc(nowMs),
    price,
    want_cnt: want,
    browse_cnt: browse,
    approx_capped: Boolean(raw.approx_capped),
    source_kind: "passive_browse",
    seller_id: sellerId,
    title: typeof raw.title === "string" ? raw.title.slice(0, 200) : "",
    status: normalizeContractStatus(raw.status),
  };
  const existingDhash = normalizeDhash(raw.cover_dhash);
  if (existingDhash !== null) {
    item.cover_dhash = existingDhash;
  }
  return item;
}

export function createPassiveRuntime({
  chromeApi = globalThis.chrome,
  fetchImpl = defaultFetch,
  setTimeoutImpl = (...args) => globalThis.setTimeout(...args),
  clearTimeoutImpl = (...args) => globalThis.clearTimeout(...args),
  nowFn = () => Date.now(),
  createImageBitmapImpl,
  OffscreenCanvasImpl,
  coverDhasher,
} = {}) {
  const safeFetch = typeof fetchImpl === "function" ? fetchImpl : defaultFetch;
  const dhasher =
    coverDhasher ||
    createCoverDhasher({
      fetchImpl: safeFetch,
      createImageBitmapImpl,
      OffscreenCanvasImpl,
      nowFn,
    });

  let queueItems = [];
  let queueRisk = null;
  let flushTimer = null;
  let pausedUntil = 0;
  let flushing = false;

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chromeApi.storage.local.get(keys, (result) => {
          resolve(result || {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function storageSet(value) {
    return new Promise((resolve) => {
      try {
        chromeApi.storage.local.set(value, () => {
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  function scheduleFlush(delay, options) {
    const replace = Boolean(options && options.replace);
    if (flushTimer !== null) {
      if (!replace) {
        return;
      }
      clearTimeoutImpl(flushTimer);
      flushTimer = null;
    }
    flushTimer = setTimeoutImpl(() => {
      flushTimer = null;
      void flushOnce();
    }, delay);
  }

  function enqueue(payload) {
    if (!payload || typeof payload !== "object") {
      return;
    }
    if (payload.risk_signal && typeof payload.risk_signal === "object") {
      queueRisk = payload.risk_signal;
    }
    if (Array.isArray(payload.items)) {
      for (let i = 0; i < payload.items.length; i += 1) {
        if (queueItems.length >= MAX_BATCH) {
          break;
        }
        queueItems.push(payload.items[i]);
      }
    }
    if (queueItems.length === 0 && !queueRisk) {
      return;
    }
    const now = nowFn();
    if (now < pausedUntil) {
      return;
    }
    scheduleFlush(THROTTLE_MS);
  }

  async function flushOnce() {
    if (flushing) {
      return;
    }
    const now = nowFn();
    if (now < pausedUntil) {
      return;
    }
    if (queueItems.length === 0 && !queueRisk) {
      return;
    }
    flushing = true;
    try {
      const stored = await storageGet([
        "ingestToken",
        "clientId",
        "egressId",
        "hubBase",
        "ingestMode",
        "enableCoverDhash",
      ]);
      const token = typeof stored.ingestToken === "string" ? stored.ingestToken.trim() : "";
      if (token === "") {
        return;
      }
      const hubBase = resolveHubBase(stored.hubBase);
      const items = queueItems.slice(0, MAX_BATCH);
      const riskSignal = queueRisk;
      const enableCoverDhash = stored.enableCoverDhash !== false;

      const rawItemsById = new Map();
      const batchCandidates = [];
      for (let i = 0; i < items.length; i += 1) {
        const rawItem = items[i];
        const rawId = typeof rawItem?.item_id === "string" ? rawItem.item_id.trim() : "";
        if (rawId && !rawItemsById.has(rawId)) {
          rawItemsById.set(rawId, rawItem);
        }
        const mapped = toBatchItem(rawItem, now);
        if (mapped) {
          batchCandidates.push(mapped);
        }
      }
      const useBatchSlot =
        !riskSignal &&
        batchCandidates.length > 0 &&
        (stored.ingestMode === "batch" || batchCandidates.length === items.length);

      let targetUrl;
      let body;
      if (useBatchSlot) {
        if (enableCoverDhash) {
          try {
            await dhasher.enrichItemsWithDhash(batchCandidates, rawItemsById);
          } catch {
            // 严格 Fail-Open：算图失败绝不阻断被动入库
          }
        }
        targetUrl = hubBase + BATCH_INGEST_PATH;
        body = {
          source_origin: "self_passive",
          items: batchCandidates,
        };
      } else {
        const passiveItems = items.map((it) => (it && typeof it === "object" ? { ...it } : it));
        if (enableCoverDhash && passiveItems.length > 0) {
          try {
            await dhasher.enrichItemsWithDhash(passiveItems, rawItemsById, { setNullOnMissing: false });
          } catch {
            // 严格 Fail-Open
          }
        }
        targetUrl = hubBase + PASSIVE_INGEST_PATH;
        body = {
          egress_id:
            typeof stored.egressId === "string" && stored.egressId !== ""
              ? stored.egressId
              : "egress-ext-passive",
          items: passiveItems,
        };
        if (typeof stored.clientId === "string" && stored.clientId !== "") {
          body.client_id = stored.clientId;
        }
        if (riskSignal) {
          body.risk_signal = riskSignal;
        }
      }

      const response = await safeFetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-ingest-token": token,
        },
        body: JSON.stringify(body),
      });
      if (response.status === 400 || response.status === 413 || response.status === 415) {
        queueItems = queueItems.slice(items.length);
        if (riskSignal && queueRisk === riskSignal) {
          queueRisk = null;
        }
        await storageSet({
          lastSyncStatus: {
            status: response.status,
            ts: nowFn(),
            reason: "bad_payload_dropped",
          },
        });
        if (queueItems.length > 0 || queueRisk) {
          scheduleFlush(THROTTLE_MS);
        }
        return;
      }
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 429 ||
        response.status === 503
      ) {
        const pauseMs = response.status === 429 || response.status === 503 ? PAUSE_RATE_MS : PAUSE_AUTH_MS;
        pausedUntil = nowFn() + pauseMs;
        await storageSet({
          lastSyncStatus: {
            status: response.status,
            ts: nowFn(),
            reason: "ingest_rejected",
            pausedUntil,
          },
        });
        scheduleFlush(pauseMs, { replace: true });
        return;
      }
      if (response.ok) {
        queueItems = queueItems.slice(items.length);
        if (riskSignal && queueRisk === riskSignal) {
          queueRisk = null;
        }
        await storageSet({
          lastSyncStatus: {
            status: response.status,
            ts: nowFn(),
            reason: "ok",
          },
        });
        if (queueItems.length > 0 || queueRisk) {
          scheduleFlush(THROTTLE_MS);
        }
        return;
      }
      await storageSet({
        lastSyncStatus: {
          status: response.status,
          ts: nowFn(),
          reason: "http_error",
        },
      });
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(PAUSE_RATE_MS, { replace: true });
      }
    } catch {
      await storageSet({
        lastSyncStatus: {
          status: 0,
          ts: nowFn(),
          reason: "network_error",
        },
      });
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(PAUSE_RATE_MS, { replace: true });
      }
    } finally {
      flushing = false;
    }
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || message.type !== "passive_batch") {
      return;
    }
    enqueue(message);
    if (typeof sendResponse === "function") {
      sendResponse({ ok: true });
    }
  }

  if (chromeApi?.runtime?.onMessage?.addListener) {
    chromeApi.runtime.onMessage.addListener(handleMessage);
  }

  if (chromeApi?.storage?.onChanged?.addListener) {
    chromeApi.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") {
        return;
      }
      if (
        changes &&
        (changes.ingestToken ||
          changes.clientId ||
          changes.egressId ||
          changes.hubBase ||
          changes.ingestMode ||
          changes.enableCoverDhash)
      ) {
        pausedUntil = 0;
        if (queueItems.length > 0 || queueRisk) {
          scheduleFlush(THROTTLE_MS, { replace: true });
        }
      }
    });
  }

  return {
    enqueue,
    flushOnce,
    handleMessage,
    dhasher,
  };
}

if (typeof globalThis.chrome !== "undefined" && globalThis.chrome?.runtime?.onMessage) {
  createPassiveRuntime({ chromeApi: globalThis.chrome, fetchImpl: defaultFetch });
}
