/**
 * hub/src/ingest-contract.mjs
 * v1.5 冻结入库数据契约与纯校验模块（零外部依赖 ESM）
 * - 顶层校验：source_origin（必传枚举）、batch_id（选传）、items（1..200，超 200 返回 413）
 * - 单条校验：部分成功不回滚，产出 { validItems, rejected }
 * - 红线：严禁将缺失的 price / want_cnt / browse_cnt 静默填 0
 */

export const VALID_SOURCE_ORIGINS = new Set([
  "self_passive",
  "self_worker",
  "follow_sell",
  "external_other",
]);

export const VALID_SOURCE_KINDS = new Set([
  "passive_browse",
  "seller_list",
  "search_radar",
  "item_detail",
]);

export const LIST_SOURCE_KINDS = new Set([
  "passive_browse",
  "seller_list",
  "search_radar",
]);

export const DETAIL_SOURCE_KIND = "item_detail";

export const VALID_STATUSES = new Set(["onsale", "sold", "off", "unknown"]);

export const DEFAULT_MAX_BATCH_SIZE = 200;
export const DEFAULT_MAX_FUTURE_DRIFT_MS = 5 * 60 * 1000;
export const MIN_VALID_TS_MS = Date.UTC(2020, 0, 1);

const MAX_ITEM_ID_LEN = 64;
const MAX_SELLER_ID_LEN = 128;
const MAX_KEYWORD_LEN = 128;
const MAX_TITLE_LEN = 200;
const MAX_BATCH_ID_LEN = 128;
const MAX_IMAGES_LEN = 30;
const MAX_IMAGE_URL_LEN = 1024;
const MAX_DHASH_LEN = 128;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 将历史或外部状态值归一化为契约标准枚举（onsale | sold | off | unknown）
 * 仅用于兼容旧接口 / 快照落盘适配；/api/ingest/batch 仍严格校验原始枚举。
 */
export function normalizeSnapshotStatus(raw) {
  if (typeof raw !== "string") return "unknown";
  const s = raw.trim().toLowerCase();
  if (s === "" || s === "unknown") return "unknown";
  if (s === "onsale" || s === "on_sale" || s === "在线" || s === "在售") return "onsale";
  if (s === "sold" || s === "已售" || s === "已卖出") return "sold";
  if (s === "off" || s === "delisted" || s === "offline" || s === "deleted" || s === "已下架") {
    return "off";
  }
  return "unknown";
}

/**
 * 校验单条 batch item；返回 { ok: true, item } 或 { ok: false, item_id, reason }
 */
export function validateIngestItem(
  raw,
  {
    sourceOrigin,
    nowMs = Date.now(),
    maxFutureDriftMs = DEFAULT_MAX_FUTURE_DRIFT_MS,
    minTsMs = MIN_VALID_TS_MS,
  } = {},
) {
  if (!isPlainObject(raw)) {
    return { ok: false, item_id: null, reason: "invalid_item_object" };
  }

  if (typeof raw.item_id !== "string") {
    return { ok: false, item_id: null, reason: "invalid_item_id" };
  }
  const itemId = raw.item_id.trim();
  if (itemId === "" || itemId.length > MAX_ITEM_ID_LEN || FORBIDDEN_KEYS.has(itemId)) {
    return { ok: false, item_id: null, reason: "invalid_item_id" };
  }

  if (
    typeof raw.captured_at !== "number" ||
    !Number.isInteger(raw.captured_at) ||
    raw.captured_at < minTsMs ||
    raw.captured_at > nowMs + maxFutureDriftMs
  ) {
    return { ok: false, item_id: itemId, reason: "invalid_captured_at" };
  }

  if (typeof raw.source_kind !== "string" || !VALID_SOURCE_KINDS.has(raw.source_kind)) {
    return { ok: false, item_id: itemId, reason: "invalid_source_kind" };
  }
  const sourceKind = raw.source_kind;

  // price 必传：非负有限数值或 null，严禁缺失自动填 0
  if (!hasOwn(raw, "price") || raw.price === undefined) {
    return { ok: false, item_id: itemId, reason: "missing_price" };
  }
  if (raw.price !== null) {
    if (typeof raw.price !== "number" || !Number.isFinite(raw.price) || raw.price < 0) {
      return { ok: false, item_id: itemId, reason: "invalid_price" };
    }
  }

  // want_cnt 必传：非负整数或 null，严禁缺失自动填 0
  if (!hasOwn(raw, "want_cnt") || raw.want_cnt === undefined) {
    return { ok: false, item_id: itemId, reason: "missing_want_cnt" };
  }
  if (raw.want_cnt !== null) {
    if (typeof raw.want_cnt !== "number" || !Number.isInteger(raw.want_cnt) || raw.want_cnt < 0) {
      return { ok: false, item_id: itemId, reason: "invalid_want_cnt" };
    }
  }

  // 条件必传：seller_id（passive_browse / seller_list / search_radar 必传）
  let sellerId = null;
  if (LIST_SOURCE_KINDS.has(sourceKind)) {
    if (typeof raw.seller_id !== "string" || raw.seller_id.trim() === "") {
      return { ok: false, item_id: itemId, reason: "missing_seller_id" };
    }
    const trimmedSeller = raw.seller_id.trim();
    if (FORBIDDEN_KEYS.has(trimmedSeller)) {
      return { ok: false, item_id: itemId, reason: "invalid_seller_id" };
    }
    sellerId = trimmedSeller.slice(0, MAX_SELLER_ID_LEN);
  } else if (raw.seller_id !== undefined && raw.seller_id !== null) {
    if (typeof raw.seller_id !== "string") {
      return { ok: false, item_id: itemId, reason: "invalid_seller_id" };
    }
    const trimmedSeller = raw.seller_id.trim();
    if (FORBIDDEN_KEYS.has(trimmedSeller)) {
      return { ok: false, item_id: itemId, reason: "invalid_seller_id" };
    }
    sellerId = trimmedSeller !== "" ? trimmedSeller.slice(0, MAX_SELLER_ID_LEN) : null;
  }

  // 条件必传：keyword（search_radar 必传）
  let keyword = null;
  if (sourceKind === "search_radar") {
    if (typeof raw.keyword !== "string" || raw.keyword.trim() === "") {
      return { ok: false, item_id: itemId, reason: "missing_keyword" };
    }
    keyword = raw.keyword.trim().slice(0, MAX_KEYWORD_LEN);
  } else if (raw.keyword !== undefined && raw.keyword !== null) {
    if (typeof raw.keyword !== "string") {
      return { ok: false, item_id: itemId, reason: "invalid_keyword" };
    }
    const trimmedKw = raw.keyword.trim();
    keyword = trimmedKw !== "" ? trimmedKw.slice(0, MAX_KEYWORD_LEN) : null;
  }

  // 选传：browse_cnt（非负整数或 null，缺失保持 null，严禁填 0）
  let browseCnt = null;
  if (raw.browse_cnt !== undefined && raw.browse_cnt !== null) {
    if (
      typeof raw.browse_cnt !== "number" ||
      !Number.isInteger(raw.browse_cnt) ||
      raw.browse_cnt < 0
    ) {
      return { ok: false, item_id: itemId, reason: "invalid_browse_cnt" };
    }
    browseCnt = raw.browse_cnt;
  }

  // 选传：approx_capped（布尔，默认 false）
  let approxCapped = false;
  if (raw.approx_capped !== undefined) {
    if (typeof raw.approx_capped !== "boolean") {
      return { ok: false, item_id: itemId, reason: "invalid_approx_capped" };
    }
    approxCapped = raw.approx_capped;
  }

  // 选传：title
  let title = "";
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== "string") {
      return { ok: false, item_id: itemId, reason: "invalid_title" };
    }
    title = raw.title.trim().slice(0, MAX_TITLE_LEN);
  }

  // 选传：status（枚举，默认 unknown）
  let status = "unknown";
  if (raw.status !== undefined && raw.status !== null) {
    if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status)) {
      return { ok: false, item_id: itemId, reason: "invalid_status" };
    }
    status = raw.status;
  }

  // 选传：images（字符串数组）
  let images;
  if (raw.images !== undefined && raw.images !== null) {
    if (!Array.isArray(raw.images) || raw.images.length > MAX_IMAGES_LEN) {
      return { ok: false, item_id: itemId, reason: "invalid_images" };
    }
    const cleaned = [];
    for (const u of raw.images) {
      if (typeof u !== "string" || u.trim() === "" || u.length > MAX_IMAGE_URL_LEN) {
        return { ok: false, item_id: itemId, reason: "invalid_images" };
      }
      cleaned.push(u.trim());
    }
    images = cleaned;
  }

  // 选传：cover_dhash（字符串）
  let coverDhash = null;
  if (raw.cover_dhash !== undefined && raw.cover_dhash !== null) {
    if (typeof raw.cover_dhash !== "string" || raw.cover_dhash.trim() === "") {
      return { ok: false, item_id: itemId, reason: "invalid_cover_dhash" };
    }
    coverDhash = raw.cover_dhash.trim().slice(0, MAX_DHASH_LEN);
  }

  const normalized = {
    item_id: itemId,
    captured_at: raw.captured_at,
    price: raw.price,
    want_cnt: raw.want_cnt,
    browse_cnt: browseCnt,
    approx_capped: approxCapped,
    source_kind: sourceKind,
    source_origin: sourceOrigin,
    seller_id: sellerId,
    keyword,
    title,
    status,
  };
  if (images !== undefined) normalized.images = images;
  if (coverDhash !== null) normalized.cover_dhash = coverDhash;

  return { ok: true, item: normalized };
}

/**
 * 校验 POST /api/ingest/batch 顶层与逐条载荷
 * - 顶层失败：{ ok: false, statusCode: 400 | 413, error }
 * - 顶层通过：{ ok: true, batch_id, source_origin, validItems, rejected }
 */
export function validateIngestBatch(
  payload,
  {
    nowMs = Date.now(),
    maxBatchSize = DEFAULT_MAX_BATCH_SIZE,
    maxFutureDriftMs = DEFAULT_MAX_FUTURE_DRIFT_MS,
    minTsMs = MIN_VALID_TS_MS,
  } = {},
) {
  if (!isPlainObject(payload)) {
    return { ok: false, statusCode: 400, error: "invalid_payload" };
  }

  if (typeof payload.source_origin !== "string" || !VALID_SOURCE_ORIGINS.has(payload.source_origin)) {
    return { ok: false, statusCode: 400, error: "invalid_source_origin" };
  }
  const sourceOrigin = payload.source_origin;

  let batchId = null;
  if (payload.batch_id !== undefined && payload.batch_id !== null) {
    if (typeof payload.batch_id !== "string" || payload.batch_id.trim() === "") {
      return { ok: false, statusCode: 400, error: "invalid_batch_id" };
    }
    const trimmed = payload.batch_id.trim();
    if (trimmed.length > MAX_BATCH_ID_LEN) {
      return { ok: false, statusCode: 400, error: "invalid_batch_id" };
    }
    batchId = trimmed;
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return { ok: false, statusCode: 400, error: "invalid_items" };
  }

  const limit = Number.isInteger(maxBatchSize) && maxBatchSize > 0 ? maxBatchSize : DEFAULT_MAX_BATCH_SIZE;
  if (payload.items.length > limit) {
    return { ok: false, statusCode: 413, error: `batch_exceeds_max_size_${limit}` };
  }

  const validItems = [];
  const rejected = [];

  for (let index = 0; index < payload.items.length; index += 1) {
    const res = validateIngestItem(payload.items[index], {
      sourceOrigin,
      nowMs,
      maxFutureDriftMs,
      minTsMs,
    });
    if (res.ok) {
      validItems.push(res.item);
    } else {
      rejected.push({
        index,
        item_id: res.item_id,
        reason: res.reason,
      });
    }
  }

  return {
    ok: true,
    batch_id: batchId,
    source_origin: sourceOrigin,
    validItems,
    rejected,
  };
}

/**
 * 有界 TTL + LRU 内存幂等缓存（用于 batch_id 去重，防止无界内存泄漏）
 */
export function createBatchIdCache({ maxEntries = 2000, ttlMs = 10 * 60 * 1000 } = {}) {
  const map = new Map();
  const cap = Math.max(1, Number(maxEntries) || 2000);
  const ttl = Math.max(1000, Number(ttlMs) || 600_000);

  function purgeExpired(nowMs) {
    for (const [key, entry] of map.entries()) {
      if (nowMs - entry.ts >= ttl) {
        map.delete(key);
      }
    }
  }

  function get(batchId, nowMs = Date.now()) {
    if (!batchId || !map.has(batchId)) return null;
    const entry = map.get(batchId);
    if (nowMs - entry.ts >= ttl) {
      map.delete(batchId);
      return null;
    }
    // 刷新 LRU 顺序
    map.delete(batchId);
    map.set(batchId, entry);
    return entry.value;
  }

  function set(batchId, value, nowMs = Date.now()) {
    if (!batchId) return;
    purgeExpired(nowMs);
    if (map.has(batchId)) {
      map.delete(batchId);
    } else if (map.size >= cap) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(batchId, { ts: nowMs, value });
  }

  function size() {
    return map.size;
  }

  return { get, set, size };
}
