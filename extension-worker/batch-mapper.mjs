/**
 * extension-worker/batch-mapper.mjs
 * 主动采集扩展数据清洗与 /api/ingest/batch 载荷构造器（零外部依赖 ESM）
 * - 显式复用第二步移植的 counts.mjs（计数与 approx_capped）与 imgrules.mjs（主图聚类去噪）
 * - 固定携带 source_origin: "self_worker"
 * - 严格遵守契约红线：缺失/解析失败的 price / want_cnt / browse_cnt 保持 null，绝不填 0
 */

import { parseBrowseCount, parseWantCount } from "./counts.mjs";
import { pickMainImages } from "./imgrules.mjs";

const VALID_WORKER_KINDS = new Set(["seller_list", "search_radar", "item_detail"]);

export const SHELL_PAGE_TITLE = "闲鱼 - 闲不住？上闲鱼！";
const CANONICAL_SHELL_PAGE_TITLE = "闲鱼-闲不住?上闲鱼!";

/** 识别闲鱼未加载/风控拦截壳页标题（支持空白与全半角标点归一） */
export function isShellPageTitle(rawTitle) {
  if (typeof rawTitle !== "string") return false;
  const trimmed = rawTitle.trim();
  if (!trimmed) return false;
  if (trimmed === SHELL_PAGE_TITLE) return true;
  return trimmed.normalize("NFKC").replace(/\s+/g, "") === CANONICAL_SHELL_PAGE_TITLE;
}

function normalizeStatus(raw) {
  if (typeof raw !== "string") return "unknown";
  const s = raw.trim().toLowerCase();
  if (s === "onsale" || s === "on_sale" || s === "在线" || s === "在售") return "onsale";
  if (s === "sold" || s === "已售" || s === "已卖出") return "sold";
  if (s === "off" || s === "delisted" || s === "offline" || s === "deleted" || s === "已下架") {
    return "off";
  }
  return "unknown";
}

function toOptionalFinitePrice(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[¥￥,\s]/g, "");
    if (cleaned !== "") {
      const n = Number(cleaned);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function toOptionalNonNegInt(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  return null;
}

/**
 * 将扩展抓取的原始商品条目清洗并映射为 POST /api/ingest/batch 标准请求体
 */
export function buildWorkerBatchPayload({
  task = {},
  items = [],
  ogImage = "",
  batchId = null,
  nowMs = Date.now(),
} = {}) {
  const sourceKind = VALID_WORKER_KINDS.has(task?.kind) ? task.kind : "seller_list";
  const fallbackSellerId =
    sourceKind === "seller_list" && typeof (task?.seller_id || task?.ref) === "string"
      ? String(task.seller_id || task.ref).trim()
      : null;
  const fallbackKeyword =
    sourceKind === "search_radar" && typeof (task?.keyword || task?.ref) === "string"
      ? String(task.keyword || task.ref).trim()
      : null;

  const normalizedItems = [];

  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const itemId = typeof raw.item_id === "string" ? raw.item_id.trim() : "";
    if (!itemId) continue;

    // 1. want_cnt：优先走 counts.mjs 纯 JS 解析 wantRaw，否则取明确数值；缺失一律 null
    let wantCnt = toOptionalNonNegInt(raw.want_cnt ?? raw.wantCnt);
    let approxCapped = Boolean(raw.approx_capped);
    if (typeof raw.wantRaw === "string" && raw.wantRaw.trim() !== "") {
      const parsedWant = parseWantCount(raw.wantRaw);
      if (parsedWant.value !== null) {
        wantCnt = parsedWant.value;
      }
      if (parsedWant.approx_capped) {
        approxCapped = true;
      }
    }

    // 2. browse_cnt：优先走 counts.mjs 纯 JS 解析 browseRaw，否则取明确数值；缺失一律 null
    let browseCnt = toOptionalNonNegInt(raw.browse_cnt ?? raw.browseCnt);
    if (typeof raw.browseRaw === "string" && raw.browseRaw.trim() !== "") {
      const parsedBrowse = parseBrowseCount(raw.browseRaw);
      if (parsedBrowse.value !== null) {
        browseCnt = parsedBrowse.value;
      }
      if (parsedBrowse.approx_capped) {
        approxCapped = true;
      }
    }

    const sellerId =
      typeof raw.seller_id === "string" && raw.seller_id.trim() !== ""
        ? raw.seller_id.trim()
        : fallbackSellerId;
    const keyword =
      typeof raw.keyword === "string" && raw.keyword.trim() !== ""
        ? raw.keyword.trim()
        : fallbackKeyword;

    // 条件必传守卫：seller_list 必传 seller_id，search_radar 必传 seller_id + keyword
    if (sourceKind === "seller_list" && !sellerId) continue;
    if (sourceKind === "search_radar" && (!sellerId || !keyword)) continue;

    const capturedAt =
      typeof raw.captured_at === "number" && Number.isInteger(raw.captured_at)
        ? raw.captured_at
        : typeof raw.ts === "number" && Number.isInteger(raw.ts)
          ? raw.ts
          : Math.trunc(nowMs);

    const rawTitle = typeof raw.title === "string" ? raw.title.trim().slice(0, 200) : "";
    const safeTitle = isShellPageTitle(rawTitle) ? "" : rawTitle;

    const mapped = {
      item_id: itemId,
      captured_at: capturedAt,
      price: toOptionalFinitePrice(raw.price),
      want_cnt: wantCnt,
      browse_cnt: browseCnt,
      approx_capped: approxCapped,
      source_kind: sourceKind,
      seller_id: sellerId,
      title: safeTitle,
      status: normalizeStatus(raw.status),
    };
    if (keyword) {
      mapped.keyword = keyword;
    }

    // 3. 主图清洗：复用 imgrules.mjs 过滤占位图/推荐图并还原原图
    if (Array.isArray(raw.images) && raw.images.length > 0) {
      const cleanedImages = pickMainImages(raw.images, raw.ogImage || ogImage || "");
      if (cleanedImages.length > 0) {
        mapped.images = cleanedImages;
      }
    }
    if (typeof raw.cover_dhash === "string" && raw.cover_dhash.trim() !== "") {
      mapped.cover_dhash = raw.cover_dhash.trim();
    }

    normalizedItems.push(mapped);
  }

  return {
    ...(typeof batchId === "string" && batchId.trim() !== "" ? { batch_id: batchId.trim() } : {}),
    source_origin: "self_worker",
    items: normalizedItems,
  };
}
