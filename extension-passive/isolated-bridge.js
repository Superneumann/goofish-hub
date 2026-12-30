(function () {
  "use strict";

  var CHANNEL = "__XY_PASSIVE_INGEST_V1__";
  var MAX_ITEMS = 200;

  function toText(value) {
    return typeof value === "string" ? (value.length > 120 ? value.slice(0, 120) : value) : "";
  }

  function toOptionalNumber(value) {
    return typeof value === "number" && isFinite(value) ? value : null;
  }

  function sanitizeRiskSignal(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    if (typeof raw.code !== "string" || raw.code.trim() === "") {
      return null;
    }
    return {
      code: raw.code.trim().slice(0, 64),
      action: typeof raw.action === "string" && raw.action !== "" ? raw.action : "list",
      url: toText(raw.url)
    };
  }

  function sanitizeItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    if (typeof raw.item_id !== "string") {
      return null;
    }
    var itemId = raw.item_id.trim();
    if (itemId === "" || itemId.length > 64) {
      return null;
    }
    return {
      item_id: itemId,
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      price: toOptionalNumber(raw.price),
      wantCnt: toOptionalNumber(raw.wantCnt),
      browseCnt: toOptionalNumber(raw.browseCnt),
      status: typeof raw.status === "string" && raw.status !== "" ? raw.status.slice(0, 32) : "on_sale"
    };
  }

  function handleMessage(event) {
    try {
      if (!event || event.source !== window) {
        return;
      }
      if (!event.origin || event.origin !== window.location.origin) {
        return;
      }
      var data = event.data;
      if (!data || typeof data !== "object" || data.channel !== CHANNEL) {
        return;
      }
      var riskSignal = sanitizeRiskSignal(data.risk_signal);
      var items = [];
      if (Array.isArray(data.items)) {
        for (var i = 0; i < data.items.length && items.length < MAX_ITEMS; i += 1) {
          var clean = sanitizeItem(data.items[i]);
          if (clean) {
            items.push(clean);
          }
        }
      }
      if (!riskSignal && items.length === 0) {
        return;
      }
      var payload = { type: "passive_batch", items: items };
      if (riskSignal) {
        payload.risk_signal = riskSignal;
      }
      if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
        try {
          chrome.runtime.sendMessage(payload, function () {
            void chrome.runtime.lastError;
          });
        } catch (error) {
          // ignore extension messaging failures
        }
      }
    } catch (error) {
      // ignore malformed events
    }
  }

  window.addEventListener("message", handleMessage);
})();
