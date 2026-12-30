"use strict";

var ENDPOINT = "http://127.0.0.1:18780/api/v1/ingest/passive";
var MAX_BATCH = 200;
var THROTTLE_MS = 500;
var PAUSE_AUTH_MS = 300000;
var PAUSE_RATE_MS = 60000;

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
    var stored = await storageGet(["ingestToken", "clientId", "egressId"]);
    var token = typeof stored.ingestToken === "string" ? stored.ingestToken.trim() : "";
    if (token === "") {
      return;
    }
    var items = queueItems.slice(0, MAX_BATCH);
    var riskSignal = queueRisk;
    var body = {
      egress_id: typeof stored.egressId === "string" && stored.egressId !== "" ? stored.egressId : "egress-ext-passive",
      items: items
    };
    if (typeof stored.clientId === "string" && stored.clientId !== "") {
      body.client_id = stored.clientId;
    }
    if (riskSignal) {
      body.risk_signal = riskSignal;
    }
    var response = await fetch(ENDPOINT, {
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
    if (changes && (changes.ingestToken || changes.clientId || changes.egressId)) {
      pausedUntil = 0;
      if (queueItems.length > 0 || queueRisk) {
        scheduleFlush(THROTTLE_MS, { replace: true });
      }
    }
  });
}
