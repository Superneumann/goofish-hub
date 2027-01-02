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
      action: raw.action === "detail" ? "detail" : "list",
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
    var clean = {
      item_id: itemId,
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      price: toOptionalNumber(raw.price),
      wantCnt: toOptionalNumber(raw.wantCnt !== undefined ? raw.wantCnt : raw.want_cnt),
      browseCnt: toOptionalNumber(raw.browseCnt !== undefined ? raw.browseCnt : raw.browse_cnt),
      status: typeof raw.status === "string" && raw.status.trim() !== "" ? raw.status.trim().slice(0, 32) : "unknown"
    };
    if (typeof raw.seller_id === "string") {
      var sid = raw.seller_id.trim();
      if (sid !== "" && sid.length <= 128) {
        clean.seller_id = sid;
      }
    }
    if (raw.approx_capped === true) {
      clean.approx_capped = true;
    }
    var rawPic = typeof raw.picUrl === "string" ? raw.picUrl : typeof raw.cover_url === "string" ? raw.cover_url : "";
    if (rawPic) {
      var trimmedPic = rawPic.trim();
      if (/^(?:https?:)?\/\//i.test(trimmedPic) && trimmedPic.length <= 512) {
        clean.picUrl = trimmedPic;
      }
    }
    return clean;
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
