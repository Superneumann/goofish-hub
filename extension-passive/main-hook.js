(function () {
  "use strict";

  if (window.__xyPassiveHookInstalled) {
    return;
  }
  window.__xyPassiveHookInstalled = true;

  var CHANNEL = "__XY_PASSIVE_INGEST_V1__";
  var MTOP_PATTERN = /h5api\.m\.goofish\.com\/h5\/mtop\./;
  var JSONP_PATTERN = /^mtopjsonp\d*\((.*)\);?$/s;
  var RISK_PATTERN = /(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i;
  var MAX_ITEMS = 200;

  function matchesTarget(url) {
    return typeof url === "string" && MTOP_PATTERN.test(url);
  }

  function unwrapJsonp(text) {
    if (typeof text !== "string") {
      return null;
    }
    var trimmed = text.trim();
    var match = JSONP_PATTERN.exec(trimmed);
    var payloadText = match ? match[1] : trimmed;
    try {
      return JSON.parse(payloadText);
    } catch (error) {
      return null;
    }
  }

  function toNumber(value) {
    if (typeof value === "number" && isFinite(value)) {
      return value;
    }
    if (typeof value === "string") {
      var cleaned = value.replace(/[^0-9.\-]/g, "");
      if (cleaned !== "") {
        var parsed = Number(cleaned);
        if (isFinite(parsed)) {
          return parsed;
        }
      }
    }
    return null;
  }

  // 纯 JS 计数解析（支持 999+人想要 / 1.2万人想要 / 纯数字；解析失败必须返回 null，严禁填 0）
  function parseCountValue(raw) {
    if (typeof raw === "number" && isFinite(raw) && raw >= 0) {
      return { value: Math.trunc(raw), approx_capped: false };
    }
    if (typeof raw === "string") {
      var trimmed = raw.trim();
      if (trimmed === "") {
        return { value: null, approx_capped: false };
      }
      var m = trimmed.match(/([\d,]+(?:\.\d+)?)\s*(万)?\s*([+＋])?/);
      if (!m) {
        return { value: null, approx_capped: false };
      }
      var num = Number(m[1].replace(/,/g, ""));
      if (!isFinite(num) || num < 0) {
        return { value: null, approx_capped: false };
      }
      var hasWan = Boolean(m[2]);
      var hasPlus = Boolean(m[3]);
      return {
        value: hasWan ? Math.round(num * 10000) : Math.round(num),
        approx_capped: hasWan || hasPlus
      };
    }
    return { value: null, approx_capped: false };
  }

  function extractSellerId(raw) {
    var cand =
      raw.seller_id !== undefined
        ? raw.seller_id
        : raw.sellerId !== undefined
          ? raw.sellerId
          : raw.userId !== undefined
            ? raw.userId
            : raw.clickParam && raw.clickParam.args && raw.clickParam.args.seller_id !== undefined
              ? raw.clickParam.args.seller_id
              : null;
    if (typeof cand === "number" && isFinite(cand)) {
      cand = String(Math.trunc(cand));
    }
    if (typeof cand === "string") {
      var trimmed = cand.trim();
      if (trimmed !== "" && trimmed.length <= 128) {
        return trimmed;
      }
    }
    var pic = raw.picUrl || (raw.picInfo && raw.picInfo.picUrl) || "";
    if (typeof pic === "string" && pic !== "") {
      var picMatch = pic.match(/\/uploaded\/i\d+\/(\d{8,16})\//i);
      if (picMatch) {
        return picMatch[1];
      }
    }
    try {
      var href = window && window.location && typeof window.location.href === "string" ? window.location.href : "";
      var urlMatch = href.match(/[?&](?:userId|sellerId)=(\d+)/i);
      if (urlMatch) {
        return urlMatch[1];
      }
    } catch (error) {
      // ignore
    }
    return null;
  }

  function toText(value) {
    if (typeof value === "string") {
      return value.length > 120 ? value.slice(0, 120) : value;
    }
    if (typeof value === "number" && isFinite(value)) {
      return String(value);
    }
    return "";
  }

  function isLikelyItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return false;
    }
    if (raw.itemId !== undefined || raw.item_id !== undefined) {
      return true;
    }
    if (raw.id !== undefined) {
      var hasTitle =
        raw.title !== undefined || raw.itemTitle !== undefined || raw.titleText !== undefined;
      var hasPrice =
        raw.price !== undefined || raw.priceText !== undefined || raw.soldPrice !== undefined;
      return hasTitle || hasPrice;
    }
    return false;
  }

  function extractStatus(raw) {
    var statusStr =
      typeof raw.status === "string"
        ? raw.status
        : typeof raw.itemStatusStr === "string"
          ? raw.itemStatusStr
          : "";
    if (statusStr !== "") {
      var s = statusStr.trim().toLowerCase();
      if (s === "onsale" || s === "on_sale" || s === "在线" || s === "在售") return "onsale";
      if (s === "sold" || s === "已售" || s === "已卖出") return "sold";
      if (s === "off" || s === "delisted" || s === "offline" || s === "deleted" || s === "已下架" || s === "失效") {
        return "off";
      }
    }
    if (typeof raw.itemStatus === "number" && isFinite(raw.itemStatus)) {
      if (raw.itemStatus === 0) return "onsale";
      if (raw.itemStatus === 1) return "sold";
      return "off";
    }
    return "unknown";
  }

  function normalizeItem(raw) {
    if (!isLikelyItem(raw)) {
      return null;
    }
    var rawId = raw.itemId !== undefined ? raw.itemId : raw.item_id !== undefined ? raw.item_id : raw.id;
    if (typeof rawId !== "string" && typeof rawId !== "number") {
      return null;
    }
    if (typeof rawId === "number" && !isFinite(rawId)) {
      return null;
    }
    var itemId = String(rawId).trim();
    if (itemId === "" || itemId.length > 64) {
      return null;
    }
    var rawTitle = raw.title !== undefined ? raw.title : raw.itemTitle !== undefined ? raw.itemTitle : raw.titleText;
    var rawPrice = raw.price !== undefined ? raw.price : raw.priceText !== undefined ? raw.priceText : raw.soldPrice;
    var rawWant = raw.wantCnt !== undefined ? raw.wantCnt : raw.want_count !== undefined ? raw.want_count : raw.wantNum;
    var rawBrowse =
      raw.browseCnt !== undefined ? raw.browseCnt : raw.browse_count !== undefined ? raw.browse_count : raw.browseNum;
    var wantParsed = parseCountValue(rawWant);
    var browseParsed = parseCountValue(rawBrowse);
    var sellerId = extractSellerId(raw);
    var normalized = {
      item_id: itemId,
      title: toText(rawTitle),
      price: toNumber(rawPrice),
      wantCnt: wantParsed.value,
      browseCnt: browseParsed.value,
      status: extractStatus(raw)
    };
    if (sellerId !== null) {
      normalized.seller_id = sellerId;
    }
    if (wantParsed.approx_capped || browseParsed.approx_capped || raw.approx_capped === true) {
      normalized.approx_capped = true;
    }
    var rawPic =
      typeof raw.picUrl === "string"
        ? raw.picUrl
        : raw.picInfo && typeof raw.picInfo.picUrl === "string"
          ? raw.picInfo.picUrl
          : typeof raw.cover_url === "string"
            ? raw.cover_url
            : Array.isArray(raw.images) && typeof raw.images[0] === "string"
              ? raw.images[0]
              : "";
    if (rawPic) {
      var trimmedPic = rawPic.trim();
      if (/^(?:https?:)?\/\//i.test(trimmedPic) && trimmedPic.length <= 512) {
        normalized.picUrl = trimmedPic;
      }
    }
    return normalized;
  }

  function collectItems(root) {
    var found = [];
    var seen = Object.create(null);
    var queue = [root];
    var visited = 0;
    while (queue.length > 0 && visited < 2000 && found.length < MAX_ITEMS) {
      var node = queue.shift();
      visited += 1;
      if (!node || typeof node !== "object") {
        continue;
      }
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) {
          var element = node[i];
          if (element && typeof element === "object") {
            queue.push(element);
          }
        }
        continue;
      }
      var normalized = normalizeItem(node);
      if (normalized && !seen[normalized.item_id]) {
        seen[normalized.item_id] = true;
        found.push(normalized);
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k += 1) {
        var child = node[keys[k]];
        if (child && typeof child === "object") {
          queue.push(child);
        }
      }
    }
    return found;
  }

  function inferAction(url) {
    return typeof url === "string" && /detail/i.test(url) ? "detail" : "list";
  }

  function detectRiskCode(data) {
    if (!data || typeof data !== "object") {
      return null;
    }
    var candidates = [data.ret, data.retCode, data.code, data.data && data.data.ret, data.data && data.data.retCode];
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      var text = null;
      if (typeof candidate === "string") {
        text = candidate;
      } else if (Array.isArray(candidate)) {
        text = candidate.filter(function (part) { return typeof part === "string"; }).join("|");
      }
      if (text) {
        var match = RISK_PATTERN.exec(text);
        if (match) {
          return match[1];
        }
      }
    }
    return null;
  }

  function emit(url, payload) {
    var items = [];
    var riskSignal = null;
    var data = unwrapJsonp(payload);
    if (data) {
      var code = detectRiskCode(data);
      if (code) {
        riskSignal = {
          code: code,
          action: inferAction(url),
          url: url.slice(0, 120)
        };
      } else {
        items = collectItems(data);
      }
    }
    if (!riskSignal && items.length === 0) {
      return;
    }
    var message = { channel: CHANNEL };
    if (riskSignal) {
      message.risk_signal = riskSignal;
    }
    message.items = items;
    try {
      window.postMessage(message, window.location.origin);
    } catch (error) {
      // ignore bridge failures
    }
  }

  function inspect(url, payload) {
    try {
      emit(url, payload);
    } catch (error) {
      // never break page behavior
    }
  }

  var originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function (input, init) {
      var url =
        typeof input === "string"
          ? input
          : input && typeof input.url === "string"
            ? input.url
            : input && typeof input.href === "string"
              ? input.href
              : "";
      var promise = originalFetch.apply(this, arguments);
      if (!matchesTarget(url)) {
        return promise;
      }
      try {
        promise
          .then(function (response) {
            try {
              if (!response || typeof response.clone !== "function") {
                return;
              }
              var cloned = response.clone();
              cloned
                .text()
                .then(function (text) {
                  inspect(url, text);
                })
                .catch(function () {});
            } catch (error) {
              // ignore clone failures
            }
          })
          .catch(function () {});
      } catch (error) {
        // ignore interception wrapper failures
      }
      return promise;
    };
  }

  var xhrProto = XMLHttpRequest.prototype;
  var originalOpen = xhrProto.open;
  var originalSend = xhrProto.send;

  xhrProto.open = function (method, url) {
    try {
      this.__xyPassiveUrl = typeof url === "string" ? url : String(url);
    } catch (error) {
      this.__xyPassiveUrl = "";
    }
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function () {
    var xhr = this;
    var url = xhr.__xyPassiveUrl || "";
    if (xhr.__xyPassiveLoadHandler) {
      try {
        xhr.removeEventListener("load", xhr.__xyPassiveLoadHandler);
      } catch (error) {
        // ignore listener cleanup failures
      }
      xhr.__xyPassiveLoadHandler = null;
    }
    if (matchesTarget(url)) {
      try {
        var handler = function () {
          try {
            var responseType = xhr.responseType;
            var text = null;
            if (responseType === "" || responseType === "text") {
              text = xhr.responseText;
            } else if (responseType === "json") {
              text = typeof xhr.response === "string" ? xhr.response : JSON.stringify(xhr.response);
            } else {
              return;
            }
            inspect(url, text);
          } catch (error) {
            // ignore load callback failures
          }
        };
        xhr.__xyPassiveLoadHandler = handler;
        xhr.addEventListener("load", handler);
      } catch (error) {
        // ignore listener failures
      }
    }
    return originalSend.apply(this, arguments);
  };
})();
