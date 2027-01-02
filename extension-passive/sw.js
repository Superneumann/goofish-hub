"use strict";

var DEFAULT_HUB_BASE = "http://127.0.0.1:18780";
var PASSIVE_INGEST_PATH = "/api/ingest/passive";
var BATCH_INGEST_PATH = "/api/ingest/batch";
var MAX_BATCH = 200;
var THROTTLE_MS = 500;
var PAUSE_AUTH_MS = 300000;
var PAUSE_RATE_MS = 60000;

function resolveHubBase(raw) {
  var candidate = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (candidate === "") {
    return DEFAULT_HUB_BASE;
  }
  try {
    var parsed = new URL(candidate);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return parsed.origin;
    }
  } catch (error) {
    // fallback to loopback default
  }
  return DEFAULT_HUB_BASE;
}

function normalizeContractStatus(raw) {
  if (typeof raw !== "string") return "unknown";
  var s = raw.trim().toLowerCase();
  if (s === "onsale" || s === "on_sale" || s === "在线" || s === "在售") return "onsale";
  if (s === "sold" || s === "已售" || s === "已卖出") return "sold";
  if (s === "off" || s === "delisted" || s === "offline" || s === "deleted" || s === "已下架") return "off";
  return "unknown";
}

function toBatchItem(raw, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  var itemId = typeof raw.item_id === "string" ? raw.item_id.trim() : "";
  var sellerId = typeof raw.seller_id === "string" ? raw.seller_id.trim() : "";
  if (itemId === "" || sellerId === "") return null;
  var want = typeof raw.want_cnt === "number" && isFinite(raw.want_cnt)
    ? Math.trunc(raw.want_cnt)
    : typeof raw.wantCnt === "number" && isFinite(raw.wantCnt)
      ? Math.trunc(raw.wantCnt)
      : null;
  var browse = typeof raw.browse_cnt === "number" && isFinite(raw.browse_cnt)
    ? Math.trunc(raw.browse_cnt)
    : typeof raw.browseCnt === "number" && isFinite(raw.browseCnt)
      ? Math.trunc(raw.browseCnt)
      : null;
  var price = typeof raw.price === "number" && isFinite(raw.price) && raw.price >= 0 ? raw.price : null;
  return {
    item_id: itemId,
    captured_at: Math.trunc(nowMs),
    price: price,
    want_cnt: want,
    browse_cnt: browse,
    approx_capped: Boolean(raw.approx_capped),
    source_kind: "passive_browse",
    seller_id: sellerId,
    title: typeof raw.title === "string" ? raw.title.slice(0, 200) : "",
    status: normalizeContractStatus(raw.status)
  };
}

var queueItems = [];
var queueRisk = null;
var flushTimer = null;
var pausedUntil = 0;
var flushing = false;

function storageGet(keys) {
  return new Promise(function (resolve) {
    try {
      chrome.storage.local.get(keys, function (result) {
        resolve(result || {});
      });
    } catch (error) {
      resolve({});
    }
  });
}

function storageSet(value) {
  return new Promise(function (resolve) {
    try {
      chrome.storage.local.set(value, function () {
        resolve();
      });
    } catch (error) {
      resolve();
    }
  });
}

function scheduleFlush(delay, options) {
  var replace = Boolean(options && options.replace);
  if (flushTimer !== null) {
    if (!replace) {
      return;
    }
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushTimer = setTimeout(function () {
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
    for (var i = 0; i < payload.items.length; i += 1) {
      if (queueItems.length >= MAX_BATCH) {
        break;
      }
      queueItems.push(payload.items[i]);
    }
  }
  if (queueItems.length === 0 && !queueRisk) {
    return;
  }
  var now = Date.now();
  if (now < pausedUntil) {
    return;
  }
  scheduleFlush(THROTTLE_MS);
}

async function flushOnce() {
  if (flushing) {
    return;
  }
  var now = Date.now();
  if (now < pausedUntil) {
    return;
  }
  if (queueItems.length === 0 && !queueRisk) {
    return;
  }
  flushing = true;
  try {
    var stored = await storageGet(["ingestToken", "clientId", "egressId", "hubBase", "ingestMode"]);
    var token = typeof stored.ingestToken === "string" ? stored.ingestToken.trim() : "";
    if (token === "") {
      return;
    }
    var hubBase = resolveHubBase(stored.hubBase);
    var items = queueItems.slice(0, MAX_BATCH);
    var riskSignal = queueRisk;
    var batchCandidates = [];
    for (var i = 0; i < items.length; i += 1) {
      var mapped = toBatchItem(items[i], now);
      if (mapped) {
        batchCandidates.push(mapped);
      }
    }
    var useBatchSlot =
      !riskSignal &&
      batchCandidates.length > 0 &&
      (stored.ingestMode === "batch" || batchCandidates.length === items.length);

    var targetUrl;
    var body;
    if (useBatchSlot) {
      targetUrl = hubBase + BATCH_INGEST_PATH;
      body = {
        source_origin: "self_passive",
        items: batchCandidates
      };
    } else {
      targetUrl = hubBase + PASSIVE_INGEST_PATH;
      body = {
        egress_id: typeof stored.egressId === "string" && stored.egressId !== "" ? stored.egressId : "egress-ext-passive",
        items: items
      };
      if (typeof stored.clientId === "string" && stored.clientId !== "") {
        body.client_id = stored.clientId;
      }
      if (riskSignal) {
        body.risk_signal = riskSignal;
      }
    }
    var response = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-ingest-token": token
      },
      body: JSON.stringify(body)
    });
    if (response.status === 400 || response.status === 413 || response.status === 415) {
      queueItems = queueItems.slice(items.length);
      if (riskSignal && queueRisk === riskSignal) {
        queueRisk = null;
      }
      await storageSet({
        lastSyncStatus: {
          status: response.status,
          ts: Date.now(),
          reason: "bad_payload_dropped"
        }
      });
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(THROTTLE_MS);
      }
      return;
    }
    if (response.status === 401 || response.status === 403 || response.status === 429 || response.status === 503) {
      var pauseMs = response.status === 429 || response.status === 503 ? PAUSE_RATE_MS : PAUSE_AUTH_MS;
      pausedUntil = Date.now() + pauseMs;
      await storageSet({
        lastSyncStatus: {
          status: response.status,
          ts: Date.now(),
          reason: "ingest_rejected",
          pausedUntil: pausedUntil
        }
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
          ts: Date.now(),
          reason: "ok"
        }
      });
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(THROTTLE_MS);
      }
      return;
    }
    await storageSet({
      lastSyncStatus: {
        status: response.status,
        ts: Date.now(),
        reason: "http_error"
      }
    });
    if (queueItems.length > 0 || queueRisk) {
      scheduleFlush(PAUSE_RATE_MS, { replace: true });
    }
  } catch (error) {
    await storageSet({
      lastSyncStatus: {
        status: 0,
        ts: Date.now(),
        reason: "network_error"
      }
    });
    if (queueItems.length > 0 || queueRisk) {
      scheduleFlush(PAUSE_RATE_MS, { replace: true });
    }
  } finally {
    flushing = false;
  }
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "passive_batch") {
    return;
  }
  enqueue(message);
  if (typeof sendResponse === "function") {
    sendResponse({ ok: true });
  }
});

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "local") {
      return;
    }
    if (changes && (changes.ingestToken || changes.clientId || changes.egressId || changes.hubBase || changes.ingestMode)) {
      pausedUntil = 0;
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(THROTTLE_MS, { replace: true });
      }
    }
  });
}
