/**
 * hub/src/snapshot-store-common.mjs
 * SnapshotStore 文件版与 SQLite 版共享的纯规范化与去重规则（单一真源）
 */

import {
  DETAIL_SOURCE_KIND,
  VALID_SOURCE_KINDS,
  VALID_SOURCE_ORIGINS,
  normalizeSnapshotStatus,
} from "./ingest-contract.mjs";
import { normalizeDhash } from "./text-utils.mjs";

export const DEFAULT_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const SNAPSHOT_BACKEND_SYMBOL = Symbol.for("xianyu.snapshotStore.backend");
export const SNAPSHOT_WINDOW_ITEMS_SYMBOL = Symbol.for("xianyu.snapshotStore.listWindowItemIds");

export function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function inferSourceKind(raw) {
  if (typeof raw.source_kind === "string" && VALID_SOURCE_KINDS.has(raw.source_kind)) {
    return raw.source_kind;
  }
  const action = String(raw.action || "").toLowerCase();
  if (action === "detail") return "item_detail";
  if (action === "search") return "search_radar";
  const src = String(raw.source || "").toLowerCase();
  if (src === "ext_passive") return "passive_browse";
  return "seller_list";
}

export function inferSourceOrigin(raw) {
  if (typeof raw.source_origin === "string" && VALID_SOURCE_ORIGINS.has(raw.source_origin)) {
    return raw.source_origin;
  }
  const src = String(raw.source || "").toLowerCase();
  if (src === "ext_passive") return "self_passive";
  if (src === "ext_worker") return "self_worker";
  return "external_other";
}

export function toCanonicalRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const itemId = typeof raw.item_id === "string" ? raw.item_id.trim() : "";
  if (!itemId || FORBIDDEN_KEYS.has(itemId)) return null;

  const capturedAt = isFiniteNum(raw.captured_at)
    ? Math.trunc(raw.captured_at)
    : isFiniteNum(raw.ts)
      ? Math.trunc(raw.ts)
      : null;
  if (capturedAt === null) return null;

  const price = isFiniteNum(raw.price) ? raw.price : null;
  const wantCnt = isFiniteNum(raw.want_cnt)
    ? Math.trunc(raw.want_cnt)
    : isFiniteNum(raw.wantCnt)
      ? Math.trunc(raw.wantCnt)
      : null;
  const browseCnt = isFiniteNum(raw.browse_cnt)
    ? Math.trunc(raw.browse_cnt)
    : isFiniteNum(raw.browseCnt)
      ? Math.trunc(raw.browseCnt)
      : null;

  const sourceKind = inferSourceKind(raw);
  const sourceOrigin = inferSourceOrigin(raw);
  const rawSellerId =
    typeof raw.seller_id === "string" && raw.seller_id.trim() !== ""
      ? raw.seller_id.trim()
      : null;
  const sellerId = rawSellerId && !FORBIDDEN_KEYS.has(rawSellerId) ? rawSellerId : null;
  const keyword =
    typeof raw.keyword === "string" && raw.keyword.trim() !== "" ? raw.keyword.trim() : null;
  const title = typeof raw.title === "string" ? raw.title.slice(0, 200) : "";
  const status = normalizeSnapshotStatus(raw.status);
  const approxCapped = Boolean(raw.approx_capped);

  const record = {
    item_id: itemId,
    captured_at: capturedAt,
    ts: capturedAt,
    price,
    want_cnt: wantCnt,
    wantCnt,
    browse_cnt: browseCnt,
    browseCnt,
    approx_capped: approxCapped,
    source_kind: sourceKind,
    source_origin: sourceOrigin,
    seller_id: sellerId,
    keyword,
    title,
    status,
  };

  if (Array.isArray(raw.images)) {
    record.images = raw.images.filter((u) => typeof u === "string" && u.trim() !== "");
  }
  const normalizedDhash = normalizeDhash(raw.cover_dhash);
  if (normalizedDhash !== null) {
    record.cover_dhash = normalizedDhash;
  } else if (typeof raw.cover_dhash === "string" && raw.cover_dhash.trim() !== "") {
    record.cover_dhash = raw.cover_dhash.trim();
  }
  if (typeof raw.wantRaw === "string") {
    record.wantRaw = raw.wantRaw.slice(0, 64);
  }
  if (typeof raw.source === "string" && raw.source.trim() !== "") {
    record.source = raw.source.slice(0, 64);
  }
  if (typeof raw.egress_id === "string" && raw.egress_id.trim() !== "") {
    record.egress_id = raw.egress_id.slice(0, 64);
  }
  if (typeof raw.action === "string" && raw.action.trim() !== "") {
    record.action = raw.action.slice(0, 32);
  }
  if (isFiniteNum(raw.publish_or_polish_ts)) {
    record.publish_or_polish_ts = raw.publish_or_polish_ts;
  }
  if (typeof raw.rawStatus === "string" && raw.rawStatus.trim() !== "") {
    record.rawStatus = raw.rawStatus.slice(0, 32);
  }

  return record;
}

export function toPublicDedupeState(state) {
  if (!state) return null;
  return {
    first_seen_at: state.first_seen_at,
    last_list_at: state.last_list_at,
    last_detail_at: state.last_detail_at,
    last_status: state.last_status,
    last_price: state.last_price,
    approx_capped: Boolean(state.approx_capped),
  };
}

export function toPublicSeriesPoint(rec) {
  const out = {
    item_id: rec.item_id,
    captured_at: rec.captured_at,
    price: rec.price,
    want_cnt: rec.want_cnt,
    browse_cnt: rec.browse_cnt,
    approx_capped: Boolean(rec.approx_capped),
    source_kind: rec.source_kind,
    source_origin: rec.source_origin,
    seller_id: rec.seller_id,
    keyword: rec.keyword,
    title: rec.title,
    status: rec.status,
  };
  if (rec.images !== undefined) out.images = [...rec.images];
  if (rec.cover_dhash !== undefined) out.cover_dhash = rec.cover_dhash;
  return out;
}

/**
 * 判断单条记录在 30 分钟分层去重规则下是否应跳过
 */
export function shouldDedupe(prev, rec, windowMs) {
  if (!prev) return false;

  // 1. 有效状态变动穿透：仅当 record.status !== "unknown" 且 prev.last_status 非空非 "unknown" 且二者不同
  const hasKnownPrevStatus =
    prev.last_status != null && prev.last_status !== "unknown";
  const hasStatusChange =
    rec.status !== "unknown" &&
    hasKnownPrevStatus &&
    rec.status !== prev.last_status;

  // 2. 有效价格变动穿透：仅当 record.price !== null 且 prev.last_price !== null 且二者不同
  const hasPriceChange =
    rec.price !== null &&
    prev.last_price !== null &&
    rec.price !== prev.last_price;

  if (hasStatusChange || hasPriceChange) {
    return false;
  }

  const isDetail = rec.source_kind === DETAIL_SOURCE_KIND;
  if (isDetail) {
    // 列表快照（last_list_at）绝不阻断 item_detail 写入
    if (
      prev.last_detail_at !== null &&
      rec.captured_at >= prev.last_detail_at &&
      rec.captured_at - prev.last_detail_at < windowMs
    ) {
      return true;
    }
    return false;
  }

  // 列表类（passive_browse | seller_list | search_radar）：
  // 30 分钟内已有同级列表或更新鲜的 item_detail 且无有效状态/价格变动则跳过
  const withinDetail =
    prev.last_detail_at !== null &&
    rec.captured_at >= prev.last_detail_at &&
    rec.captured_at - prev.last_detail_at < windowMs;
  const withinList =
    prev.last_list_at !== null &&
    rec.captured_at >= prev.last_list_at &&
    rec.captured_at - prev.last_list_at < windowMs;

  return withinDetail || withinList;
}

/**
 * 纯函数计算写入 rec 后的下一个单品去重摘要态（文件版与 SQLite 版共用）
 */
export function computeNextDedupeState(prev, rec) {
  const isDetail = rec.source_kind === DETAIL_SOURCE_KIND;
  const recDhash =
    typeof rec.cover_dhash === "string" && rec.cover_dhash.trim() !== ""
      ? normalizeDhash(rec.cover_dhash) ?? rec.cover_dhash.trim()
      : null;

  if (!prev) {
    return {
      first_seen_at: rec.captured_at,
      last_list_at: isDetail ? null : rec.captured_at,
      last_detail_at: isDetail ? rec.captured_at : null,
      last_seller_list_at: rec.source_kind === "seller_list" ? rec.captured_at : null,
      last_status: rec.status,
      last_price: rec.price,
      approx_capped: Boolean(rec.approx_capped),
      seller_id: rec.seller_id,
      title: rec.title,
      last_captured_at: rec.captured_at,
      cover_dhash: recDhash,
    };
  }

  const prevLatestTs = Math.max(
    prev.last_list_at ?? -Infinity,
    prev.last_detail_at ?? -Infinity,
  );
  const isForwardOrSame = rec.captured_at >= prevLatestTs;

  const next = {
    first_seen_at: Math.min(prev.first_seen_at, rec.captured_at),
    last_list_at: prev.last_list_at,
    last_detail_at: prev.last_detail_at,
    last_seller_list_at: prev.last_seller_list_at ?? null,
    last_status: prev.last_status,
    last_price: prev.last_price,
    approx_capped: Boolean(prev.approx_capped),
    seller_id: prev.seller_id ?? null,
    title: prev.title ?? "",
    last_captured_at: Math.max(
      isFiniteNum(prev.last_captured_at) ? prev.last_captured_at : prevLatestTs,
      rec.captured_at,
    ),
    cover_dhash:
      typeof prev.cover_dhash === "string" && prev.cover_dhash.trim() !== ""
        ? normalizeDhash(prev.cover_dhash) ?? prev.cover_dhash.trim()
        : null,
  };

  if (recDhash !== null) {
    const recIsValid64 = normalizeDhash(recDhash) !== null;
    const prevIsValid64 = normalizeDhash(next.cover_dhash) !== null;
    if (recIsValid64) {
      if (isForwardOrSame || !prevIsValid64) {
        next.cover_dhash = recDhash;
      }
    } else if (!next.cover_dhash) {
      next.cover_dhash = recDhash;
    }
  }

  if (isDetail) {
    if (next.last_detail_at === null || rec.captured_at > next.last_detail_at) {
      next.last_detail_at = rec.captured_at;
    }
  } else {
    if (next.last_list_at === null || rec.captured_at > next.last_list_at) {
      next.last_list_at = rec.captured_at;
    }
    if (
      rec.source_kind === "seller_list" &&
      (next.last_seller_list_at === null || rec.captured_at > next.last_seller_list_at)
    ) {
      next.last_seller_list_at = rec.captured_at;
    }
  }

  // 防 unknown 降级覆盖：仅非 unknown 可更新/补全 last_status
  if (rec.status !== "unknown") {
    if (isForwardOrSame || next.last_status == null || next.last_status === "unknown") {
      next.last_status = rec.status;
    }
  } else if (next.last_status == null) {
    next.last_status = "unknown";
  }

  // 防 null 降级覆盖：仅非 null price 可更新/补全 last_price
  if (rec.price !== null) {
    if (isForwardOrSame || next.last_price === null) {
      next.last_price = rec.price;
    }
  }

  // approx_capped 状态更新（避免纯状态空计数字段误清封顶标记）
  if (isForwardOrSame) {
    if (rec.approx_capped) {
      next.approx_capped = true;
    } else if (rec.want_cnt !== null || rec.browse_cnt !== null) {
      next.approx_capped = false;
    }
  } else if (rec.approx_capped && !next.approx_capped && prevLatestTs === -Infinity) {
    next.approx_capped = true;
  }

  if (rec.seller_id) {
    next.seller_id = rec.seller_id;
  }
  if (rec.title && (isForwardOrSame || !next.title)) {
    next.title = rec.title;
  }

  return next;
}
