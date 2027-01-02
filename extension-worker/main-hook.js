/**
 * extension-worker/main-hook.js
 * 运行在 MAIN 世界（document_start）：
 * 无侵入旁路拦截闲鱼 PC 端 3 个核心 MTOP 接口的真实响应，解析后通过 window.postMessage 交给 content-bridge.js。
 *
 * 已通过真实抓包验证的 3 个目标接口：
 *   1. mtop.taobao.idlemtopsearch.pc.search  -> action: "search"
 *   2. mtop.taobao.idle.pc.detail            -> action: "detail"
 *   3. mtop.idle.web.xyh.item.list           -> action: "list"
 */
(() => {
  'use strict';

  const BRIDGE_TAG = '__XY_MTOP_BRIDGE_V1__';
  const MTOP_URL_RE = /(?:h5api\.m\.goofish\.com|h5api\.m\.taobao\.com)\/h5\/mtop\./i;

  const SUPPORTED_APIS = {
    'mtop.taobao.idlemtopsearch.pc.search': 'search',
    'mtop.taobao.idle.pc.detail': 'detail',
    'mtop.idle.web.xyh.item.list': 'list',
  };

  // ------------------------- 基础解析工具 -------------------------

  function safeJsonParse(str) {
    if (typeof str !== 'string') return null;
    const trimmed = str.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      // 兼容偶发 JSONP 包裹：mtopjsonp1({...})
      const m = trimmed.match(/^[\w.$]+\s*\(([\s\S]*)\)\s*;?$/);
      if (!m) return null;
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    }
  }

  function toFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function toFiniteInt(val) {
    const n = toFiniteNumber(val);
    return n === null ? null : Math.trunc(n);
  }

  function toValidMs(val) {
    const n = toFiniteNumber(val);
    if (n === null || n <= 0) return null;
    // 兼容 10 位秒级时间戳与 13 位毫秒时间戳
    return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
  }

  function cleanTitle(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\s+/g, ' ').trim();
  }

  function parsePrice(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/[¥￥,\s]/g, '');
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    }
    // 兼容 pc.search 的 exContent.price 富文本数组: [{type:"sign",text:"¥"},{type:"integer",text:"1644"}]
    if (Array.isArray(raw)) {
      const joined = raw
        .filter((seg) => seg && seg.type !== 'sign' && typeof seg.text === 'string')
        .map((seg) => seg.text)
        .join('');
      return parsePrice(joined);
    }
    return null;
  }

  /**
   * 解析中文想要数文本：
   *   "3人想要" -> { wantCnt: 3, wantRaw: "3人想要", approx_capped: false }
   *   "1000+人想要" -> { wantCnt: 1000, wantRaw: "1000+人想要", approx_capped: true }
   *   "1.2万人想要" -> { wantCnt: 12000, wantRaw: "1.2万人想要", approx_capped: true }
   */
  function parseWantText(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { wantCnt: null, wantRaw: null, approx_capped: false };
    }
    const text = rawText.trim();
    const m = text.match(/(\d+(?:\.\d+)?)\s*(万)?(\+)?/);
    if (!m) {
      return { wantCnt: null, wantRaw: text, approx_capped: false };
    }
    let num = Number(m[1]);
    if (!Number.isFinite(num)) {
      return { wantCnt: null, wantRaw: text, approx_capped: false };
    }
    const hasWan = Boolean(m[2]);
    const hasPlus = Boolean(m[3]);
    if (hasWan) num = Math.round(num * 10000);
    else num = Math.trunc(num);

    return {
      wantCnt: num,
      wantRaw: text,
      approx_capped: hasWan || hasPlus,
    };
  }

  function extractWantTagFromR3(tagList) {
    if (!Array.isArray(tagList)) return null;
    for (const tag of tagList) {
      const d = tag && tag.data;
      if (!d) continue;
      if (String(d.labelId || '') === '9' || (typeof d.content === 'string' && /人想要/.test(d.content))) {
        return typeof d.content === 'string' ? d.content : null;
      }
    }
    return null;
  }

  function extractApiName(url, json) {
    if (json && typeof json.api === 'string' && json.api.trim()) {
      return json.api.trim();
    }
    if (typeof url === 'string') {
      const mPath = url.match(/\/h5\/(mtop\.[^/?#]+)/i);
      if (mPath) return mPath[1];
      const mQuery = url.match(/[?&]api=([^&#]+)/i);
      if (mQuery) {
        try {
          return decodeURIComponent(mQuery[1]);
        } catch {
          return mQuery[1];
        }
      }
    }
    return '';
  }

  function extractRequestData(body, url) {
    let dataStr = null;
    if (typeof body === 'string') {
      try {
        const params = new URLSearchParams(body);
        dataStr = params.get('data');
      } catch {
        dataStr = null;
      }
      if (!dataStr && body.trim().startsWith('{')) {
        dataStr = body.trim();
      }
    } else if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      dataStr = body.get('data');
    } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const v = body.get('data');
      if (typeof v === 'string') dataStr = v;
    }

    if (!dataStr && typeof url === 'string') {
      const m = url.match(/[?&]data=([^&#]+)/i);
      if (m) {
        try {
          dataStr = decodeURIComponent(m[1]);
        } catch {
          dataStr = null;
        }
      }
    }

    return safeJsonParse(dataStr) || {};
  }

  function extractUserIdFromPageUrl(pageUrl) {
    if (typeof pageUrl !== 'string' || !pageUrl) return null;
    const m = pageUrl.match(/[?&](?:userId|sellerId)=(\d+)/i);
    return m ? m[1] : null;
  }

  function extractSellerIdFromPicUrl(picUrl) {
    if (typeof picUrl !== 'string') return null;
    const m = picUrl.match(/\/uploaded\/i\d\/(\d{8,16})\//i);
    return m ? m[1] : null;
  }

  // ------------------------- 风控与异常信号检测 -------------------------

  function detectRiskOrError(json, apiName) {
    const retArr = Array.isArray(json?.ret) ? json.ret.map(String) : [];
    const retJoined = retArr.join(' | ');
    const dataUrl = typeof json?.data?.url === 'string' ? json.data.url : '';

    // 1. 硬风控（RGV587 / FAIL_SYS_USER_VALIDATE / x5sec / x5secdata）：旁路与派活统一立即冷却熔断
    const hasTopLevelX5sec = json?.x5sec != null && String(json.x5sec).trim() !== '';
    if (
      /RGV587|FAIL_SYS_USER_VALIDATE|x5sec/i.test(retJoined) ||
      /x5sec/i.test(dataUrl) ||
      hasTopLevelX5sec
    ) {
      return {
        risk_signal: {
          code: 'risk.rgv587',
          api: apiName,
          ret: retArr,
          punish_url: dataUrl || null,
        },
        error: null,
      };
    }

    // 1b. 轻滑块 / 验证码（触发 sw.js 切前台 + 5 分钟人工宽限）
    if (
      /PUNISH|SHADE|WAIT_VERIFY/i.test(retJoined) ||
      /punish|baxia|_____tmd_____|captcha|slider/i.test(dataUrl)
    ) {
      return {
        risk_signal: {
          code: 'search.shade',
          api: apiName,
          ret: retArr,
          punish_url: dataUrl || null,
        },
        error: null,
      };
    }

    // 2. 登录态失效
    if (/FAIL_SYS_SESSION_EXPIRED|FAIL_SYS_TOKEN_EXOIRED|FAIL_SYS_TOKEN_EMPTY|FAIL_SYS_ILEGAL_SESSION|NOT_LOGIN/i.test(retJoined)) {
      return { risk_signal: null, error: 'login_required' };
    }

    // 3. 硬风控 / 访问拒绝
    if (/FAIL_SYS_ILLEGAL_ACCESS|ANTI_SPIDER|TRAFFIC_LIMIT|FLOW_CONTROL|FORBIDDEN/i.test(retJoined)) {
      return {
        risk_signal: {
          code: retArr[0] || 'HARD_BLOCK',
          api: apiName,
          ret: retArr,
        },
        error: 'forbidden',
      };
    }

    // 4. 详情页明确已删除 / 不存在
    if (
      apiName === 'mtop.taobao.idle.pc.detail' &&
      (/ITEM_NOT_FOUND|ITEM_DELETED|NOT_EXIST|GONE/i.test(retJoined) ||
        (retArr.length > 0 && !/SUCCESS/i.test(retJoined) && !json?.data?.itemDO?.itemId))
    ) {
      return { risk_signal: null, error: 'gone' };
    }

    return { risk_signal: null, error: null };
  }

  // ------------------------- 3 个目标接口实测解析器 -------------------------

  /** 1. PC 搜索列表: mtop.taobao.idlemtopsearch.pc.search */
  function parsePcSearch(json, ctx) {
    const data = json?.data || {};
    const rows = Array.isArray(data.resultList) ? data.resultList : [];
    const ts = ctx.ts;
    const items = [];

    for (const row of rows) {
      const main = row?.data?.item?.main;
      if (!main) continue;
      const args = main.clickParam?.args || {};
      const ex = main.exContent || {};

      const itemId = String(ex.itemId || args.item_id || '').trim();
      if (!itemId) continue;

      // 实测坑点：args.wantNum 恒为 "0"，真实想要数在 fishTags.r3.tagList (labelId === "9")
      // 严格区分「明确显示 0 人想要 -> 0」与「页面未返回/未解析到想要标签 -> null」，严禁缺字段静默填 0
      const wantTagText = extractWantTagFromR3(ex.fishTags?.r3?.tagList);
      const wantParsed = wantTagText
        ? parseWantText(wantTagText)
        : { wantCnt: null, wantRaw: null, approx_capped: false };

      const picUrl = String(
        ex.picUrl || ex.picInfo?.picUrl || args.picUrl || ex.detailParams?.picUrl || ''
      ).trim();

      const item = {
        ts,
        action: 'search',
        item_id: itemId,
        title: cleanTitle(ex.title || ex.detailParams?.title || ''),
        price: parsePrice(args.price ?? ex.detailParams?.soldPrice ?? ex.price),
        wantCnt: wantParsed.wantCnt,
        wantRaw: wantParsed.wantRaw,
        approx_capped: wantParsed.approx_capped,
        browseCnt: null, // 搜索列表不含浏览数
        status: 'on_sale',
        publish_or_polish_ts: toValidMs(args.publishTime),
        seller_id: args.seller_id ? String(args.seller_id) : null,
        seller_nick: cleanTitle(ex.userNickName || ex.detailParams?.userNick || ''),
        area: cleanTitle(ex.area || ''),
      };
      if (picUrl) {
        item.images = [picUrl];
      }
      items.push(item);
    }

    const track = data.resultInfo?.trackParams || {};
    return {
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      action: 'search',
      ts,
      items,
      meta: {
        keyword: track.rewq || ctx.reqData?.keyword || null,
        page: toFiniteInt(track.page ?? ctx.reqData?.pageNumber) || 1,
        hasNextPage: Boolean(data.resultInfo?.hasNextPage),
        numFound: toFiniteInt(data.resultInfo?.searchResControlFields?.numFound),
      },
    };
  }

  /** 2. PC 商品详情: mtop.taobao.idle.pc.detail */
  function parsePcDetail(json, ctx) {
    const data = json?.data || {};
    const itemDO = data.itemDO || {};
    const b2cItemDO = data.b2cItemDO || {};
    const sellerDO = data.sellerDO || {};
    const track = data.trackParams || {};
    const ts = ctx.ts;

    const itemIdRaw = itemDO.itemId ?? track.itemId ?? ctx.reqData?.itemId;
    const itemId = itemIdRaw != null ? String(itemIdRaw).trim() : '';
    if (!itemId) {
      return {
        api: 'mtop.taobao.idle.pc.detail',
        action: 'detail',
        ts,
        items: [],
        error: 'gone',
      };
    }

    // 实测坑点：b2cItemDO 在普通 C2C 商品中为 0，必须优先读 itemDO
    const browseCnt =
      itemDO.browseCnt !== undefined && itemDO.browseCnt !== null
        ? toFiniteInt(itemDO.browseCnt)
        : toFiniteInt(b2cItemDO.browseCnt);

    const wantCnt =
      itemDO.wantCnt !== undefined && itemDO.wantCnt !== null
        ? toFiniteInt(itemDO.wantCnt)
        : toFiniteInt(b2cItemDO.wantBuyCount);

    const statusStr = String(itemDO.itemStatusStr || '');
    const statusCode = toFiniteInt(itemDO.itemStatus);
    let status = 'on_sale';
    if (statusCode === 0 || /在线|在售/.test(statusStr)) {
      status = 'on_sale';
    } else if (statusCode === 1 || /已售|卖出/.test(statusStr)) {
      status = 'sold';
    } else if (statusCode !== null || /下架|删除|失效/.test(statusStr)) {
      status = 'delisted';
    }

    const sellerIdRaw = sellerDO.sellerId ?? track.sellerId;
    const sellerId = sellerIdRaw != null ? String(sellerIdRaw).trim() : null;

    const item = {
      ts,
      action: 'detail',
      item_id: itemId,
      title: cleanTitle(itemDO.title || itemDO.desc || ''),
      desc: typeof itemDO.desc === 'string' ? itemDO.desc.trim() : '',
      price: parsePrice(itemDO.soldPrice ?? itemDO.price),
      wantCnt,
      wantRaw: wantCnt !== null ? `${wantCnt}${itemDO.wantCntUnit || '人想要'}` : null,
      approx_capped: false,
      browseCnt,
      collectCnt: toFiniteInt(itemDO.collectCnt),
      favorCnt: toFiniteInt(itemDO.favorCnt),
      soldCnt: toFiniteInt(itemDO.soldCnt),
      status,
      statusRaw: statusStr || null,
      publish_or_polish_ts: toValidMs(itemDO.gmtCreate),
      seller_id: sellerId,
      seller_nick: cleanTitle(sellerDO.nick || sellerDO.uniqueName || ''),
      area: cleanTitle(sellerDO.city || sellerDO.publishCity || ''),
      seller_profile: {
        seller_id: sellerId,
        nick: cleanTitle(sellerDO.nick || sellerDO.uniqueName || ''),
        city: cleanTitle(sellerDO.city || ''),
        itemCount: toFiniteInt(sellerDO.itemCount),
        soldNum: toFiniteInt(sellerDO.hasSoldNumInteger),
        regDays: toFiniteInt(sellerDO.userRegDay),
        goodRatio: sellerDO.newGoodRatioRate || null,
        replyRatio24h: sellerDO.replyRatio24h || null,
        replyInterval: sellerDO.replyInterval || null,
        zhimaAuth: Boolean(sellerDO.zhimaAuth),
        businessType: toFiniteInt(sellerDO.businessType),
      },
    };

    const detailImages = [];
    if (Array.isArray(itemDO.imageInfos)) {
      for (const info of itemDO.imageInfos) {
        const u = typeof info?.url === 'string' ? info.url.trim() : '';
        if (u && !detailImages.includes(u)) detailImages.push(u);
      }
    }
    if (typeof itemDO.picUrl === 'string' && itemDO.picUrl.trim() && !detailImages.includes(itemDO.picUrl.trim())) {
      detailImages.unshift(itemDO.picUrl.trim());
    }
    if (detailImages.length > 0) {
      item.images = detailImages;
    }

    return {
      api: 'mtop.taobao.idle.pc.detail',
      action: 'detail',
      ts,
      items: [item],
      meta: {
        serverTime: data.serverTime || null,
        sellerRelatedItemCount: Array.isArray(sellerDO.sellerItems) ? sellerDO.sellerItems.length : 0,
      },
    };
  }

  /** 3. 卖家主页商品列表: mtop.idle.web.xyh.item.list */
  function parseSellerItemList(json, ctx) {
    const data = json?.data || {};
    const cards = Array.isArray(data.cardList) ? data.cardList : [];
    const ts = ctx.ts;

    const reqSellerId =
      ctx.reqData?.userId != null
        ? String(ctx.reqData.userId).trim()
        : extractUserIdFromPageUrl(ctx.pageUrl);

    const items = [];
    for (const card of cards) {
      const c = card?.cardData;
      if (!c) continue;

      const itemId = String(c.id || c.detailParams?.itemId || '').trim();
      if (!itemId) continue;

      const statusCode = toFiniteInt(c.itemStatus);
      const status = statusCode === 0 ? 'on_sale' : statusCode === 1 ? 'sold' : 'delisted';

      const wantTagText = extractWantTagFromR3(c.itemLabelDataVO?.labelData?.r3?.tagList);
      // 明确区分「页面明确显示 0 人想要 -> 0」与「页面未返回/未解析到想要标签 -> null」，严禁缺字段静默填 0
      const wantParsed = wantTagText
        ? parseWantText(wantTagText)
        : { wantCnt: null, wantRaw: null, approx_capped: false };

      const picUrl = String(c.picInfo?.picUrl || c.detailParams?.picUrl || '').trim();
      const sellerId = reqSellerId || extractSellerIdFromPicUrl(picUrl);

      const listItem = {
        ts,
        action: 'list',
        item_id: itemId,
        title: cleanTitle(c.title || c.detailParams?.title || ''),
        price: parsePrice(c.priceInfo?.price ?? c.detailParams?.soldPrice),
        wantCnt: wantParsed.wantCnt,
        wantRaw: wantParsed.wantRaw,
        approx_capped: wantParsed.approx_capped,
        browseCnt: null,
        status,
        publish_or_polish_ts: null,
        seller_id: sellerId || null,
        category_id: toFiniteInt(c.categoryId),
      };
      if (picUrl) {
        listItem.images = [picUrl];
      }
      items.push(listItem);
    }

    return {
      api: 'mtop.idle.web.xyh.item.list',
      action: 'list',
      ts,
      items,
      meta: {
        seller_id: reqSellerId || null,
        page: toFiniteInt(ctx.reqData?.pageNumber) || 1,
        nextPage: Boolean(data.nextPage),
        // 实测坑点：data.totalCount 恒为 0，以 cardList.length 为准
        returnedCount: items.length,
        serverTime: data.serverTime || null,
      },
    };
  }

  /** 统一入口：解析单次 MTOP 响应，返回发往 sw.js 的标准载荷（非目标接口返回 null） */
  function parseMtopResponse({ url = '', body = null, responseText = '', pageUrl = '', nowMs = Date.now() }) {
    const json = safeJsonParse(responseText);
    if (!json || typeof json !== 'object') return null;

    const apiName = extractApiName(url, json);
    const action = SUPPORTED_APIS[apiName];
    const riskCheck = detectRiskOrError(json, apiName);

    // 即便是非目标 MTOP 接口，只要撞了滑块或登录失效也要上报，让 sw.js 及时介入
    if (riskCheck.risk_signal || riskCheck.error) {
      if (!action && !MTOP_URL_RE.test(url)) return null;
      return {
        api: apiName || 'unknown',
        action: action || 'unknown',
        ts: nowMs,
        items: [],
        risk_signal: riskCheck.risk_signal,
        error: riskCheck.error,
      };
    }

    if (!action) return null;

    const ctx = {
      ts: nowMs,
      url,
      pageUrl,
      reqData: extractRequestData(body, url),
    };

    if (action === 'search') return parsePcSearch(json, ctx);
    if (action === 'detail') return parsePcDetail(json, ctx);
    if (action === 'list') return parseSellerItemList(json, ctx);
    return null;
  }

  // ------------------------- 浏览器 MAIN 世界无侵入 Hook -------------------------

  function emitPayload(payload) {
    if (!payload) return;
    if (typeof window === 'undefined' || typeof window.postMessage !== 'function') return;
    try {
      window.postMessage(
        {
          __tag: BRIDGE_TAG,
          type: 'PASSIVE_INGEST',
          payload,
        },
        window.location.origin
      );
    } catch {
      // 静默忽略跨源或页面卸载异常
    }
  }

  function handleCaptured(url, body, responseText) {
    try {
      const payload = parseMtopResponse({
        url,
        body,
        responseText,
        pageUrl: typeof window !== 'undefined' && window.location ? window.location.href : '',
        nowMs: Date.now(),
      });
      if (payload) emitPayload(payload);
    } catch {
      // 旁路解析绝不影响原页面运行，仅自增解析错误计数
      if (typeof window !== 'undefined') {
        const current = Number.isInteger(window.__XY_MTOP_PARSE_ERRORS__)
          ? window.__XY_MTOP_PARSE_ERRORS__
          : 0;
        window.__XY_MTOP_PARSE_ERRORS__ = current + 1;
      }
    }
  }

  function installBrowserHooks() {
    if (typeof window === 'undefined') return;
    if (window.__XY_MTOP_HOOK_INSTALLED__) return;
    window.__XY_MTOP_HOOK_INSTALLED__ = true;

    // 1. Hook window.fetch
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch;
      window.fetch = function hookedFetch(input, init) {
        let url = '';
        let body = init && init.body !== undefined ? init.body : null;
        try {
          if (typeof input === 'string') {
            url = input;
          } else if (input && typeof input.url === 'string') {
            url = input.url;
          }
        } catch {
          url = '';
        }

        const promise = origFetch.apply(this, arguments);
        if (MTOP_URL_RE.test(url)) {
          promise
            .then((resp) => {
              if (!resp || typeof resp.clone !== 'function') return;
              resp
                .clone()
                .text()
                .then((text) => handleCaptured(url, body, text))
                .catch(() => {});
            })
            .catch(() => {});
        }
        return promise;
      };
    }

    // 2. Hook XMLHttpRequest (闲鱼 PC 端实际主要走 XHR + baxia)
    if (typeof window.XMLHttpRequest === 'function') {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;

      XMLHttpRequest.prototype.open = function hookedOpen(method, url) {
        this.__xy_url = typeof url === 'string' ? url : String(url || '');
        return origOpen.apply(this, arguments);
      };

      XMLHttpRequest.prototype.send = function hookedSend(body) {
        const url = this.__xy_url || '';
        if (MTOP_URL_RE.test(url)) {
          this.addEventListener('load', () => {
            try {
              if (this.responseType === '' || this.responseType === 'text') {
                handleCaptured(url, body, this.responseText || '');
              }
            } catch {
              // ignore
            }
          });
        }
        return origSend.apply(this, arguments);
      };
    }
  }

  // 仅在真实浏览器环境自动挂载 Hook；Node.js 单测环境通过 globalThis 导出纯解析函数
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installBrowserHooks();
  }

  if (typeof globalThis !== 'undefined' && globalThis.__XY_EXPOSE_PARSER__ === true) {
    globalThis.__XY_MTOP_PARSER__ = {
      parseMtopResponse,
      parseWantText,
      parsePrice,
      extractRequestData,
      detectRiskOrError,
    };
  }
})();