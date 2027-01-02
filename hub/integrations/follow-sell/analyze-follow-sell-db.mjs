#!/usr/bin/env node
/**
 * hub/integrations/follow-sell/analyze-follow-sell-db.mjs
 *
 * 离线只读分析脚本：对 follow_sell.sqlite3 执行数据质量、图片规则、
 * 风控滑块安全上限、弱共振与停用词真实回测。
 *
 * 安全约束：
 * - 零外部依赖，仅使用 Node.js 24+ 内置模块
 * - 绝不直接写入或打开原库：先拷贝主库与 -wal/-shm 到系统临时目录，以 readOnly 打开，finally 清理
 * - 敏感表禁区：绝不查询 accounts / workers / proxies / app_config，绝不读取 risk_log.outlet
 * - 输出中绝不包含代理、IP、Token、Cookie、本地绝对路径
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { imgFull, cleanImageUrls } from "../../../extension-worker/imgrules.mjs";
import {
  DEFAULT_STOP_WORDS,
  SHELL_PAGE_TITLE,
  isShellPageTitle,
  cleanTitle,
  extractResonanceTokens,
  jaccardSimilarity,
} from "../../src/text-utils.mjs";
import { loadHubConfig } from "../../src/config.mjs";

export { SHELL_PAGE_TITLE };
export const ALLOWED_TABLES = Object.freeze([
  "hot_items",
  "hot_snapshots",
  "new_items",
  "shade_log",
  "worker_daily",
  "risk_log",
]);
export const FORBIDDEN_TABLES = Object.freeze([
  "accounts",
  "workers",
  "proxies",
  "app_config",
]);

const RESONANCE_JACCARD_MIN = 0.45;
const RESONANCE_PRICE_DIFF_MAX = 0.25;
const CJK_SEQ_RE = /[\u4e00-\u9fff]+/g;
const LEADING_BRACKET_BLOCK_RE =
  /^(?:\s*(?:【[^】]{1,30}】|\[[^\]]{1,30}\]|（[^）]{1,30}）|\([^)]{1,30}\)))+/;
const SINGLE_BRACKET_RE = /(?:【[^】]{1,30}】|\[[^\]]{1,30}\]|（[^）]{1,30}）|\([^)]{1,30}\))/g;
const Q90_RE = /_q\d+/i;
const HEIC_THUMB_RE = /\.heic_/i;
const PLACEHOLDER_RE = /-tps-|mtopupload/i;
const RGV587_RE = /RGV587/i;
const USER_VALIDATE_RE = /FAIL_SYS_USER_VALIDATE/i;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function safeRatio(part, total) {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0;
  return round4(part / total);
}

function pctText(ratio) {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "N/A";
  return `${(ratio * 100).toFixed(2)}%`;
}

function sanitizeUrl(raw) {
  const s = String(raw || "").trim().split(/[?#]/)[0];
  if (!s) return "";
  // 剥离 URL 中可能存在的基础鉴权 user:pass@
  return s.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, "$1");
}

function normalizeImageStem(url) {
  const s = sanitizeUrl(url).toLowerCase();
  if (!s) return "";
  const heic = s.match(/^(.*?\.heic)_.*$/i);
  if (heic) return heic[1];
  const sized = s.match(/^(.*?\.(?:jpg|jpeg|png|webp))_\d+x\d+.*$/i);
  if (sized) return sized[1];
  const qual = s.match(/^(.*?\.(?:jpg|jpeg|png|webp))_q\d+.*$/i);
  if (qual) return qual[1];
  const webp = s.match(/^(.*?\.(?:jpg|jpeg|png|webp))_\.webp$/i);
  if (webp) return webp[1];
  return s;
}

function extractHourBucket(ts) {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return String(d.getHours()).padStart(2, "0");
    }
    return null;
  }
  const str = String(ts).trim();
  if (!str) return null;

  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num)) {
      const ms = num > 1e12 ? num : num * 1000;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        return String(d.getHours()).padStart(2, "0");
      }
    }
  }

  // 若带显式时区（Z 或 +/-HH:MM），按本地时区解析小时
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      return String(d.getHours()).padStart(2, "0");
    }
  }

  // 本地时间格式 YYYY-MM-DD HH:MM:SS 或 YYYY-MM-DDTHH:MM:SS
  const m = str.match(/\b(\d{2}):\d{2}(?::\d{2})?/);
  if (m) {
    const h = Number(m[1]);
    if (Number.isInteger(h) && h >= 0 && h <= 23) {
      return String(h).padStart(2, "0");
    }
  }

  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    return String(d.getHours()).padStart(2, "0");
  }
  return null;
}

export function computeQuantiles(values) {
  const nums = [];
  for (const v of values || []) {
    if (v === null || v === undefined || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) nums.push(n);
  }
  if (nums.length === 0) {
    return {
      count: 0,
      min: null,
      p25: null,
      p50: null,
      p75: null,
      p90: null,
      max: null,
    };
  }

  nums.sort((a, b) => a - b);
  const pick = (p) => {
    const idx = (nums.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return round2(nums[lo]);
    const frac = idx - lo;
    return round2(nums[lo] + (nums[hi] - nums[lo]) * frac);
  };

  return {
    count: nums.length,
    min: round2(nums[0]),
    p25: pick(0.25),
    p50: pick(0.5),
    p75: pick(0.75),
    p90: pick(0.9),
    max: round2(nums[nums.length - 1]),
  };
}

function inspectAllowedTables(db) {
  const info = {};
  for (const table of ALLOWED_TABLES) {
    const rows = db.prepare(`PRAGMA table_info("${table}")`).all();
    const cols = new Set(rows.map((r) => String(r.name)));
    info[table] = {
      exists: rows.length > 0,
      columns: cols,
    };
  }
  return info;
}

function hasCol(schema, table, col) {
  return Boolean(schema[table]?.exists && schema[table].columns.has(col));
}

function analyzeTableOverview(db, schema, table, preferredTimeFields) {
  if (!schema[table]?.exists) {
    return {
      status: "table_missing",
      totalRows: 0,
      uniqueItemIds: 0,
      uniqueSellerIds: null,
      timeSpan: { field: preferredTimeFields[0] || null, min: null, max: null },
    };
  }

  const totalRows = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}"`).get()?.cnt || 0);
  const uniqueItemIds = hasCol(schema, table, "item_id")
    ? Number(
        db
          .prepare(
            `SELECT COUNT(DISTINCT item_id) AS cnt FROM "${table}" WHERE item_id IS NOT NULL AND TRIM(CAST(item_id AS TEXT)) != ''`,
          )
          .get()?.cnt || 0,
      )
    : 0;

  let uniqueSellerIds = null;
  if (hasCol(schema, table, "seller_id")) {
    uniqueSellerIds = Number(
      db
        .prepare(
          `SELECT COUNT(DISTINCT TRIM(CAST(seller_id AS TEXT))) AS cnt FROM "${table}" WHERE seller_id IS NOT NULL AND TRIM(CAST(seller_id AS TEXT)) != ''`,
        )
        .get()?.cnt || 0,
    );
  } else if (
    table === "hot_snapshots" &&
    hasCol(schema, "hot_snapshots", "item_id") &&
    hasCol(schema, "hot_items", "item_id") &&
    hasCol(schema, "hot_items", "seller_id")
  ) {
    uniqueSellerIds = Number(
      db
        .prepare(
          `SELECT COUNT(DISTINCT TRIM(CAST(h.seller_id AS TEXT))) AS cnt
           FROM hot_snapshots s
           LEFT JOIN (
             SELECT item_id, MAX(NULLIF(TRIM(CAST(seller_id AS TEXT)), '')) AS seller_id
             FROM hot_items
             GROUP BY item_id
           ) h ON s.item_id = h.item_id
           WHERE h.seller_id IS NOT NULL AND h.seller_id != ''`,
        )
        .get()?.cnt || 0,
    );
  }

  const timeField = preferredTimeFields.find((f) => hasCol(schema, table, f)) || null;
  let minTime = null;
  let maxTime = null;
  if (timeField) {
    const span = db
      .prepare(
        `SELECT MIN("${timeField}") AS min_t, MAX("${timeField}") AS max_t
         FROM "${table}"
         WHERE "${timeField}" IS NOT NULL AND TRIM(CAST("${timeField}" AS TEXT)) != ''`,
      )
      .get();
    minTime = span?.min_t ?? null;
    maxTime = span?.max_t ?? null;
  }

  return {
    status: "ok",
    totalRows,
    uniqueItemIds,
    uniqueSellerIds,
    timeSpan: { field: timeField, min: minTime, max: maxTime },
  };
}

function analyzeImageRules(db, schema) {
  const newItemsOk = schema.new_items?.exists && hasCol(schema, "new_items", "images_json");
  const hotItemsOk = schema.hot_items?.exists && hasCol(schema, "hot_items", "pic");

  if (!newItemsOk && !hotItemsOk) {
    return {
      status: "table_missing",
      totalRawUrls: 0,
      uniqueRawUrls: 0,
      cleanedUniqueUrls: 0,
      invalidImagesJsonCount: 0,
      variants: {
        q90Copy: { occurrences: 0, groupsWithOriginal: 0, dedupedCount: 0, notDedupedCount: 0 },
        heicThumb: { occurrences: 0, strippedCount: 0, notStrippedCount: 0, notDedupedGroups: 0 },
        placeholder: { occurrences: 0, filteredCount: 0, leakedCount: 0 },
      },
      suspiciousSamples: [],
    };
  }

  let totalRawUrls = 0;
  let invalidImagesJsonCount = 0;
  const uniqueRawSet = new Set();
  const cleanedUniqueSet = new Set();

  const q90Copy = { occurrences: 0, groupsWithOriginal: 0, dedupedCount: 0, notDedupedCount: 0 };
  const heicThumb = { occurrences: 0, strippedCount: 0, notStrippedCount: 0, notDedupedGroups: 0 };
  const placeholder = { occurrences: 0, filteredCount: 0, leakedCount: 0 };

  const suspiciousSamples = [];
  const suspiciousSeen = new Set();

  function addSuspicious(source, reason, rawUrl, fullUrl) {
    if (suspiciousSamples.length >= 10) return;
    const cleanRaw = sanitizeUrl(rawUrl);
    if (!cleanRaw) return;
    const key = `${reason}|${cleanRaw}`;
    if (suspiciousSeen.has(key)) return;
    suspiciousSeen.add(key);
    suspiciousSamples.push({
      source,
      reason,
      rawUrl: cleanRaw,
      imgFullResult: sanitizeUrl(fullUrl),
    });
  }

  function processGroup(source, rawUrls) {
    const validRaw = rawUrls
      .map((u) => String(u || "").trim())
      .filter((u) => u.length > 0);
    if (validRaw.length === 0) return;

    const cleaned = cleanImageUrls(validRaw);
    for (const c of cleaned) cleanedUniqueSet.add(sanitizeUrl(c));

    // 统计每条 URL 的变异类别
    const groupStemEntries = new Map();
    for (const raw of validRaw) {
      totalRawUrls += 1;
      const sanitized = sanitizeUrl(raw);
      uniqueRawSet.add(sanitized);

      const full = imgFull(raw);
      const stem = normalizeImageStem(raw);
      if (!groupStemEntries.has(stem)) groupStemEntries.set(stem, []);
      groupStemEntries.get(stem).push({ raw, sanitized, full });

      const isPlaceholder = PLACEHOLDER_RE.test(sanitized);
      if (isPlaceholder) {
        placeholder.occurrences += 1;
        const kept = cleanImageUrls([raw]).length > 0;
        if (kept) {
          placeholder.leakedCount += 1;
          addSuspicious(source, "placeholder_leaked", raw, full);
        } else {
          placeholder.filteredCount += 1;
        }
      }

      const isHeic = HEIC_THUMB_RE.test(sanitized);
      if (isHeic) {
        heicThumb.occurrences += 1;
        if (HEIC_THUMB_RE.test(full)) {
          heicThumb.notStrippedCount += 1;
          addSuspicious(source, "heic_thumb_not_stripped", raw, full);
        } else {
          heicThumb.strippedCount += 1;
        }
      }

      const isQ90 = Q90_RE.test(sanitized);
      if (isQ90) {
        q90Copy.occurrences += 1;
        if (Q90_RE.test(full)) {
          addSuspicious(source, "q90_not_stripped", raw, full);
        }
      }
    }

    // 组内去重回测：检查同一底图 stem 在 cleanImageUrls 后是否仍有残留重复
    const cleanedByStem = new Map();
    for (const c of cleaned) {
      const stem = normalizeImageStem(c);
      if (!cleanedByStem.has(stem)) cleanedByStem.set(stem, []);
      cleanedByStem.get(stem).push(c);
    }

    let groupHasHeicDup = false;
    for (const [stem, entries] of groupStemEntries.entries()) {
      const q90Entries = entries.filter((e) => Q90_RE.test(e.sanitized));
      const nonQ90Entries = entries.filter((e) => !Q90_RE.test(e.sanitized));
      const cleanedCountForStem = (cleanedByStem.get(stem) || []).length;

      if (q90Entries.length > 0 && nonQ90Entries.length > 0) {
        q90Copy.groupsWithOriginal += 1;
        for (const e of q90Entries) {
          if (!Q90_RE.test(e.full) && cleanedCountForStem <= 1) {
            q90Copy.dedupedCount += 1;
          } else {
            q90Copy.notDedupedCount += 1;
            if (!Q90_RE.test(e.full)) {
              addSuspicious(source, "q90_not_deduped_in_group", e.raw, e.full);
            }
          }
        }
      } else if (q90Entries.length > 0) {
        // 单独出现的 _Q90 副本，按 imgFull 是否成功剥离判定
        for (const e of q90Entries) {
          if (!Q90_RE.test(e.full)) {
            q90Copy.dedupedCount += 1;
          } else {
            q90Copy.notDedupedCount += 1;
          }
        }
      }

      const cleanedList = cleanedByStem.get(stem) || [];
      if (cleanedList.length > 1) {
        if (entries.some((e) => HEIC_THUMB_RE.test(e.sanitized))) {
          groupHasHeicDup = true;
        }
        addSuspicious(source, "group_duplicate_after_clean", cleanedList[0], imgFull(cleanedList[0]));
      }
    }
    if (groupHasHeicDup) {
      heicThumb.notDedupedGroups += 1;
    }
  }

  if (newItemsOk) {
    const rows = db.prepare("SELECT images_json FROM new_items WHERE images_json IS NOT NULL").all();
    for (const row of rows) {
      const rawJson = String(row.images_json || "").trim();
      if (!rawJson) continue;
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        invalidImagesJsonCount += 1;
        parsed = [];
      }
      if (Array.isArray(parsed)) {
        processGroup("new_items.images_json", parsed);
      } else if (typeof parsed === "string" && parsed.trim()) {
        processGroup("new_items.images_json", [parsed]);
      } else if (parsed !== null && parsed !== undefined) {
        invalidImagesJsonCount += 1;
      }
    }
  }

  if (hotItemsOk) {
    const rows = db
      .prepare("SELECT pic FROM hot_items WHERE pic IS NOT NULL AND TRIM(CAST(pic AS TEXT)) != ''")
      .all();
    for (const row of rows) {
      processGroup("hot_items.pic", [row.pic]);
    }
  }

  return {
    status: "ok",
    totalRawUrls,
    uniqueRawUrls: uniqueRawSet.size,
    cleanedUniqueUrls: cleanedUniqueSet.size,
    invalidImagesJsonCount,
    variants: {
      q90Copy,
      heicThumb,
      placeholder,
    },
    suspiciousSamples,
  };
}

function analyzeModuleA(db, schema) {
  const tables = {
    hot_items: analyzeTableOverview(db, schema, "hot_items", ["created_at", "updated_at"]),
    hot_snapshots: analyzeTableOverview(db, schema, "hot_snapshots", ["captured_at"]),
    new_items: analyzeTableOverview(db, schema, "new_items", ["created_at", "updated_at"]),
  };

  let hotItemsShellPage = { status: "table_missing", count: 0, total: 0, ratio: 0 };
  let hotItemsTpsPic = { status: "table_missing", count: 0, total: 0, ratio: 0 };

  if (schema.hot_items?.exists) {
    const total = tables.hot_items.totalRows;
    if (hasCol(schema, "hot_items", "title")) {
      const titleRows = db.prepare("SELECT title FROM hot_items WHERE title IS NOT NULL").all();
      let count = 0;
      for (const r of titleRows) {
        if (isShellPageTitle(r.title)) count += 1;
      }
      hotItemsShellPage = { status: "ok", count, total, ratio: safeRatio(count, total) };
    } else {
      hotItemsShellPage = { status: "column_missing", count: 0, total, ratio: 0 };
    }

    if (hasCol(schema, "hot_items", "pic")) {
      const count = Number(
        db
          .prepare("SELECT COUNT(*) AS cnt FROM hot_items WHERE LOWER(COALESCE(pic, '')) LIKE '%-tps-%'")
          .get()?.cnt || 0,
      );
      hotItemsTpsPic = { status: "ok", count, total, ratio: safeRatio(count, total) };
    } else {
      hotItemsTpsPic = { status: "column_missing", count: 0, total, ratio: 0 };
    }
  }

  let hotSnapshotsQuality = {
    status: "table_missing",
    total: 0,
    priceLeZero: { count: 0, ratio: 0 },
    wantZero: { count: 0, ratio: 0 },
    browseZero: { count: 0, ratio: 0 },
    missingSellerAfterJoin: { status: "table_missing", count: null, ratio: null },
  };

  if (schema.hot_snapshots?.exists) {
    const total = tables.hot_snapshots.totalRows;
    const priceCount = hasCol(schema, "hot_snapshots", "price")
      ? Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM hot_snapshots WHERE price IS NULL OR price <= 0").get()
            ?.cnt || 0,
        )
      : 0;
    const wantCount = hasCol(schema, "hot_snapshots", "want_cnt")
      ? Number(
          db.prepare("SELECT COUNT(*) AS cnt FROM hot_snapshots WHERE want_cnt IS NULL OR want_cnt = 0").get()
            ?.cnt || 0,
        )
      : 0;
    const browseCount = hasCol(schema, "hot_snapshots", "browse_cnt")
      ? Number(
          db
            .prepare("SELECT COUNT(*) AS cnt FROM hot_snapshots WHERE browse_cnt IS NULL OR browse_cnt = 0")
            .get()?.cnt || 0,
        )
      : 0;

    let missingSellerAfterJoin = { status: "table_missing", count: null, ratio: null };
    if (
      hasCol(schema, "hot_snapshots", "item_id") &&
      hasCol(schema, "hot_items", "item_id") &&
      hasCol(schema, "hot_items", "seller_id")
    ) {
      const missingCount = Number(
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM hot_snapshots s
             LEFT JOIN (
               SELECT item_id, MAX(NULLIF(TRIM(CAST(seller_id AS TEXT)), '')) AS seller_id
               FROM hot_items
               GROUP BY item_id
             ) h ON s.item_id = h.item_id
             WHERE h.seller_id IS NULL OR h.seller_id = ''`,
          )
          .get()?.cnt || 0,
      );
      missingSellerAfterJoin = {
        status: "ok",
        count: missingCount,
        ratio: safeRatio(missingCount, total),
      };
    }

    hotSnapshotsQuality = {
      status: "ok",
      total,
      priceLeZero: { count: priceCount, ratio: safeRatio(priceCount, total) },
      wantZero: { count: wantCount, ratio: safeRatio(wantCount, total) },
      browseZero: { count: browseCount, ratio: safeRatio(browseCount, total) },
      missingSellerAfterJoin,
    };
  }

  return {
    tables,
    dirtyAndMissing: {
      hotItemsShellPage,
      hotItemsTpsPic,
      hotSnapshotsQuality,
    },
    imageRulesBacktest: analyzeImageRules(db, schema),
  };
}

function zeroRiskBucket() {
  return { total: 0, rgv587: 0, userValidate: 0, either: 0 };
}

function buildConfigCalibration(shadeLog, workerDaily, riskLog) {
  const hubGuard = loadHubConfig({}).guard;
  const currentDefaults = {
    N_detail: { min: hubGuard.burst.detailMin, max: hubGuard.burst.detailMax },
    N_list: { min: hubGuard.burst.listMin, max: hubGuard.burst.listMax },
    detailPerHour: hubGuard.detailPerHour,
    detailPerDay: hubGuard.detailPerDay,
    listPerHour: hubGuard.listPerHour,
    listPerDay: hubGuard.listPerDay,
  };

  const notes = [];
  let confidence = "low_sample";
  if (shadeLog.status === "ok" && shadeLog.hitRows >= 10 && workerDaily.byDay.length >= 5) {
    confidence = "high";
  } else if (
    (shadeLog.status === "ok" && shadeLog.hitRows >= 3) ||
    (workerDaily.status === "ok" && workerDaily.byDay.length >= 3 && riskLog.eitherCount >= 5)
  ) {
    confidence = "medium";
  }

  // 计算高风控小时段（按去重后的任一命中 either 倒序，避免同条日志同时含 RGV587 与 UV 重复计数）
  const highRiskHours = Object.entries(riskLog.byHour || {})
    .map(([hour, b]) => ({ hour, hits: b.either, total: b.total }))
    .filter((x) => x.hits > 0 || x.total > 0)
    .sort((a, b) => b.hits - a.hits || b.total - a.total || a.hour.localeCompare(b.hour))
    .slice(0, 6);

  // 基础区间默认对齐当前 hub/src/config.mjs，再由真实统计校正
  let nDetail = { min: currentDefaults.N_detail.min, max: currentDefaults.N_detail.max };
  let nList = { min: currentDefaults.N_list.min, max: currentDefaults.N_list.max };
  let detailPerHour = {
    min: Math.max(4, Math.floor(currentDefaults.detailPerHour * 0.6)),
    max: currentDefaults.detailPerHour,
  };
  let detailPerDay = {
    min: Math.max(12, Math.floor(currentDefaults.detailPerDay * 0.65)),
    max: currentDefaults.detailPerDay,
  };
  let listPerHour = {
    min: Math.max(6, Math.floor(currentDefaults.listPerHour * 0.6)),
    max: currentDefaults.listPerHour,
  };
  let listPerDay = {
    min: Math.max(30, Math.floor(currentDefaults.listPerDay * 0.65)),
    max: currentDefaults.listPerDay,
  };

  if (shadeLog.status === "ok" && shadeLog.hitRows > 0) {
    const isl = shadeLog.metrics.items_since_last;
    const r60 = shadeLog.metrics.rate_60m;
    const today = shadeLog.metrics.items_today;

    if (isl.p25 !== null && isl.p50 !== null) {
      const dMin = Math.max(1, Math.min(20, Math.floor(isl.p25 * 0.35)));
      const dMax = Math.max(dMin + 1, Math.min(30, Math.floor(isl.p50 * 0.5)));
      nDetail = { min: dMin, max: dMax };

      const lMin = Math.max(3, Math.min(40, Math.floor(isl.p25 * 0.7)));
      const lMax = Math.max(lMin + 2, Math.min(60, Math.floor(isl.p50 * 0.9)));
      nList = { min: lMin, max: lMax };
      notes.push(
        `基于 shade_log(hit=${shadeLog.hitRows}) items_since_last P25=${isl.p25}/P50=${isl.p50} 反推单脉冲安全上限`,
      );
    }

    if (r60.p25 !== null && r60.p50 !== null && r60.p50 > 0) {
      const dhMin = Math.max(4, Math.floor(r60.p25 * 0.5));
      const dhMax = Math.max(dhMin + 2, Math.floor(r60.p50 * 0.7));
      detailPerHour = { min: dhMin, max: dhMax };

      const lhMin = Math.max(6, Math.floor(r60.p25 * 0.7));
      const lhMax = Math.max(lhMin + 3, Math.floor(r60.p50 * 0.9));
      listPerHour = { min: lhMin, max: lhMax };
      notes.push(`基于 shade_log rate_60m P25=${r60.p25}/P50=${r60.p50} 校准小时安全区间`);
    }

    if (today.p25 !== null && today.p50 !== null && today.p50 > 0) {
      const ddMin = Math.max(10, Math.floor(today.p25 * 0.5));
      const ddMax = Math.max(ddMin + 5, Math.floor(today.p50 * 0.75));
      detailPerDay = { min: ddMin, max: ddMax };
      listPerDay = {
        min: Math.max(ddMin * 2, Math.floor(today.p25 * 0.8)),
        max: Math.max(ddMax * 2, Math.floor(today.p50 * 1.1)),
      };
      notes.push(`基于 shade_log items_today P25=${today.p25}/P50=${today.p50} 校准日上限`);
    }
  } else {
    notes.push(
      shadeLog.status === "table_missing"
        ? "shade_log 缺失，暂以 hub/src/config.mjs 默认值为基线结合 worker_daily 与 risk_log 校准"
        : "shade_log 命中样本为 0，暂无法由滑块分位数反推上限，基于 worker_daily 与 risk_log 给出保守区间",
    );
  }

  // 结合 worker_daily 无滑块日产出上限微调日配额
  const zeroShadeCeiling = workerDaily.maxZeroShadeSingleWorkerDay;
  if (typeof zeroShadeCeiling === "number" && zeroShadeCeiling > 0) {
    notes.push(`worker_daily 单 worker 无滑块单日最高完成量=${zeroShadeCeiling}`);
    if (shadeLog.hitRows === 0) {
      const safeDayMin = Math.max(10, Math.min(currentDefaults.detailPerDay - 5, Math.floor(zeroShadeCeiling * 0.6)));
      const safeDayMax = Math.max(safeDayMin + 5, Math.min(currentDefaults.detailPerDay, Math.floor(zeroShadeCeiling * 0.85)));
      detailPerDay = { min: safeDayMin, max: safeDayMax };
    }
  }

  // 结合 risk_log 触发压力做保守收紧提示（按去重 either 计数）
  const detailRiskHits =
    (riskLog.byLane?.detail?.either || 0) + (riskLog.byLane?.hot?.either || 0);
  const listRiskHits =
    (riskLog.byLane?.main?.either || 0) + (riskLog.byLane?.probe?.either || 0);

  if (detailRiskHits >= 10 && shadeLog.hitRows === 0) {
    nDetail = {
      min: Math.max(1, currentDefaults.N_detail.min - 1),
      max: Math.max(2, currentDefaults.N_detail.max - 1),
    };
    detailPerHour = {
      min: Math.max(4, Math.floor(currentDefaults.detailPerHour * 0.5)),
      max: Math.max(8, Math.floor(currentDefaults.detailPerHour * 0.75)),
    };
    notes.push(`risk_log(detail+hot) 触发 ${detailRiskHits} 次验证码/RGV587，建议收紧 detail 脉冲与小时上限`);
  }
  if (listRiskHits >= 10 && shadeLog.hitRows === 0) {
    nList = {
      min: Math.max(4, Math.floor(currentDefaults.N_list.min * 0.75)),
      max: Math.max(8, Math.floor(currentDefaults.N_list.max * 0.8)),
    };
    listPerHour = {
      min: Math.max(6, Math.floor(currentDefaults.listPerHour * 0.55)),
      max: Math.max(12, Math.floor(currentDefaults.listPerHour * 0.8)),
    };
    notes.push(`risk_log(main+probe) 触发 ${listRiskHits} 次验证码/RGV587，建议适当压低 list 脉冲`);
  }

  return {
    confidence,
    notes,
    currentDefaults,
    recommended: {
      N_detail: nDetail,
      N_list: nList,
      detailPerHour,
      detailPerDay,
      listPerHour,
      listPerDay,
    },
    highRiskHours,
  };
}

function analyzeModuleB(db, schema) {
  // 1. shade_log
  let shadeLog = {
    status: "table_missing",
    totalRows: 0,
    hitRows: 0,
    metrics: {
      items_since_last: computeQuantiles([]),
      items_today: computeQuantiles([]),
      rate_10m: computeQuantiles([]),
      rate_60m: computeQuantiles([]),
      waited_sec: computeQuantiles([]),
    },
  };

  if (schema.shade_log?.exists) {
    const totalRows = Number(db.prepare("SELECT COUNT(*) AS cnt FROM shade_log").get()?.cnt || 0);
    const metricCols = ["items_since_last", "items_today", "rate_10m", "rate_60m", "waited_sec"];
    const selectable = metricCols.filter((c) => hasCol(schema, "shade_log", c));
    const hasKind = hasCol(schema, "shade_log", "kind");

    const rows =
      selectable.length > 0 && hasKind
        ? db
            .prepare(
              `SELECT ${selectable.map((c) => `"${c}"`).join(", ")}
               FROM shade_log
               WHERE LOWER(TRIM(COALESCE(kind, ''))) = 'hit'`,
            )
            .all()
        : [];

    const metrics = {};
    for (const col of metricCols) {
      metrics[col] = selectable.includes(col)
        ? computeQuantiles(rows.map((r) => r[col]))
        : computeQuantiles([]);
    }

    shadeLog = {
      status: "ok",
      totalRows,
      hitRows: rows.length,
      metrics,
    };
  }

  // 2. worker_daily
  let workerDaily = {
    status: "table_missing",
    totalRows: 0,
    byDay: [],
    maxZeroShadeDayTotal: null,
    maxZeroShadeSingleWorkerDay: null,
  };

  if (schema.worker_daily?.exists) {
    const totalRows = Number(db.prepare("SELECT COUNT(*) AS cnt FROM worker_daily").get()?.cnt || 0);
    const wantCols = ["worker_id", "day", "done", "failed", "shade_hit", "shade_passed"];
    const selectable = wantCols.filter((c) => hasCol(schema, "worker_daily", c));
    const rows =
      selectable.length > 0
        ? db.prepare(`SELECT ${selectable.map((c) => `"${c}"`).join(", ")} FROM worker_daily`).all()
        : [];

    const dayMap = new Map();
    let maxZeroShadeSingleWorkerDay = null;

    for (const r of rows) {
      const day = String(r.day || "unknown").trim() || "unknown";
      const done = Number(r.done || 0);
      const failed = Number(r.failed || 0);
      const shadeHit = Number(r.shade_hit || 0);
      const shadePassed = Number(r.shade_passed || 0);

      if (shadeHit === 0 && Number.isFinite(done)) {
        if (maxZeroShadeSingleWorkerDay === null || done > maxZeroShadeSingleWorkerDay) {
          maxZeroShadeSingleWorkerDay = done;
        }
      }

      if (!dayMap.has(day)) {
        dayMap.set(day, {
          day,
          done: 0,
          failed: 0,
          shade_hit: 0,
          shade_passed: 0,
          workers: new Set(),
        });
      }
      const entry = dayMap.get(day);
      entry.done += Number.isFinite(done) ? done : 0;
      entry.failed += Number.isFinite(failed) ? failed : 0;
      entry.shade_hit += Number.isFinite(shadeHit) ? shadeHit : 0;
      entry.shade_passed += Number.isFinite(shadePassed) ? shadePassed : 0;
      if (r.worker_id !== undefined && r.worker_id !== null && String(r.worker_id).trim() !== "") {
        entry.workers.add(String(r.worker_id).trim());
      }
    }

    const byDay = Array.from(dayMap.values())
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({
        day: d.day,
        done: d.done,
        failed: d.failed,
        shade_hit: d.shade_hit,
        shade_passed: d.shade_passed,
        workerCount: d.workers.size,
      }));

    let maxZeroShadeDayTotal = null;
    for (const d of byDay) {
      if (d.shade_hit === 0) {
        if (maxZeroShadeDayTotal === null || d.done > maxZeroShadeDayTotal) {
          maxZeroShadeDayTotal = d.done;
        }
      }
    }

    workerDaily = {
      status: "ok",
      totalRows,
      byDay,
      maxZeroShadeDayTotal,
      maxZeroShadeSingleWorkerDay,
    };
  }

  // 3. risk_log（严禁读取 outlet 列）
  const initByLane = () => ({
    main: zeroRiskBucket(),
    probe: zeroRiskBucket(),
    hot: zeroRiskBucket(),
    detail: zeroRiskBucket(),
    other: zeroRiskBucket(),
  });
  const initByHour = () => {
    const map = {};
    for (let h = 0; h < 24; h += 1) {
      map[String(h).padStart(2, "0")] = zeroRiskBucket();
    }
    return map;
  };

  let riskLog = {
    status: "table_missing",
    totalRows: 0,
    rgv587Count: 0,
    userValidateCount: 0,
    eitherCount: 0,
    byLane: initByLane(),
    byHour: initByHour(),
  };

  if (schema.risk_log?.exists) {
    const safeCols = ["ts", "lane", "item_id", "message", "hold_sec", "source"].filter((c) =>
      hasCol(schema, "risk_log", c),
    );
    const rows =
      safeCols.length > 0
        ? db.prepare(`SELECT ${safeCols.map((c) => `"${c}"`).join(", ")} FROM risk_log`).all()
        : [];

    const byLane = initByLane();
    const byHour = initByHour();
    let rgv587Count = 0;
    let userValidateCount = 0;
    let eitherCount = 0;

    for (const r of rows) {
      const msg = String(r.message || "");
      const isRgv = RGV587_RE.test(msg);
      const isUv = USER_VALIDATE_RE.test(msg);
      if (isRgv) rgv587Count += 1;
      if (isUv) userValidateCount += 1;
      if (isRgv || isUv) eitherCount += 1;

      const rawLane = String(r.lane || "").trim().toLowerCase();
      const laneKey = ["main", "probe", "hot", "detail"].includes(rawLane) ? rawLane : "other";
      byLane[laneKey].total += 1;
      if (isRgv) byLane[laneKey].rgv587 += 1;
      if (isUv) byLane[laneKey].userValidate += 1;
      if (isRgv || isUv) byLane[laneKey].either += 1;

      const hourKey = extractHourBucket(r.ts);
      if (hourKey && byHour[hourKey]) {
        byHour[hourKey].total += 1;
        if (isRgv) byHour[hourKey].rgv587 += 1;
        if (isUv) byHour[hourKey].userValidate += 1;
        if (isRgv || isUv) byHour[hourKey].either += 1;
      }
    }

    riskLog = {
      status: "ok",
      totalRows: rows.length,
      rgv587Count,
      userValidateCount,
      eitherCount,
      byLane,
      byHour,
    };
  }

  return {
    shadeLog,
    workerDaily,
    riskLog,
    configCalibration: buildConfigCalibration(shadeLog, workerDaily, riskLog),
  };
}

function isGoodTitle(title) {
  const t = String(title || "").trim();
  return t !== "" && !isShellPageTitle(t);
}

function analyzeModuleC(db, schema) {
  const hasHot = schema.hot_items?.exists;
  const hasNew = schema.new_items?.exists;

  if (!hasHot && !hasNew) {
    return {
      status: "table_missing",
      resonanceBacktest: {
        status: "table_missing",
        mergedUniqueItems: 0,
        validItemsAfterFilter: 0,
        excludedEmptyOrShell: 0,
        eligibleForPairwise: 0,
        hitPairCount: 0,
        clusterCount: 0,
        clusterSizes: [],
        topPairs: [],
      },
      noiseMining: {
        status: "table_missing",
        topBracketPrefixes: [],
        topCrossSellerBigrams: [],
      },
    };
  }

  // 合并 hot_items 与 new_items 并按 item_id 去重
  const itemMap = new Map();

  function loadTableRows(table) {
    if (!schema[table]?.exists) return;
    const cols = ["item_id", "seller_id", "title", "price"].filter((c) => hasCol(schema, table, c));
    if (!cols.includes("item_id")) return;
    const rows = db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM "${table}"`).all();

    for (const r of rows) {
      const itemId = String(r.item_id ?? "").trim();
      if (!itemId) continue;
      const sellerId = String(r.seller_id ?? "").trim();
      const title = String(r.title ?? "").trim();
      const priceNum = Number(r.price);
      const price = Number.isFinite(priceNum) ? priceNum : 0;

      const existing = itemMap.get(itemId);
      if (!existing) {
        itemMap.set(itemId, { itemId, sellerId, title, price });
        continue;
      }

      // 优先保留非空 seller_id、非空非壳页 title、有效 price > 0
      if (!existing.sellerId && sellerId) existing.sellerId = sellerId;
      if (!isGoodTitle(existing.title) && isGoodTitle(title)) {
        existing.title = title;
      } else if (!existing.title && title) {
        existing.title = title;
      }
      if (!(existing.price > 0) && price > 0) existing.price = price;
    }
  }

  loadTableRows("hot_items");
  loadTableRows("new_items");

  const merged = Array.from(itemMap.values());
  const validItems = [];
  let excludedEmptyOrShell = 0;

  for (const item of merged) {
    if (!isGoodTitle(item.title)) {
      excludedEmptyOrShell += 1;
      continue;
    }
    validItems.push(item);
  }

  // 弱共振两两比对：不同非空 seller_id、price > 0、对称价差 <= 0.25、Jaccard >= 0.45
  const eligible = [];
  for (const item of validItems) {
    if (!item.sellerId || !(item.price > 0)) continue;
    const tokens = extractResonanceTokens(item.title, DEFAULT_STOP_WORDS);
    if (tokens.size === 0) continue;
    eligible.push({ ...item, tokens });
  }

  // 用倒排索引剪枝（仅检查至少共享 1 个 token 的候选对，与全量 O(N^2) 结果完全等价）
  const tokenToIndices = new Map();
  for (let i = 0; i < eligible.length; i += 1) {
    for (const tok of eligible[i].tokens) {
      let arr = tokenToIndices.get(tok);
      if (!arr) {
        arr = [];
        tokenToIndices.set(tok, arr);
      }
      arr.push(i);
    }
  }

  const checkedPairs = new Set();
  const hitPairs = [];
  const adj = Array.from({ length: eligible.length }, () => []);

  for (const indices of tokenToIndices.values()) {
    if (indices.length < 2) continue;
    for (let p = 0; p < indices.length; p += 1) {
      const i = indices[p];
      for (let q = p + 1; q < indices.length; q += 1) {
        const j = indices[q];
        const aIdx = i < j ? i : j;
        const bIdx = i < j ? j : i;
        const pairKey = `${aIdx}:${bIdx}`;
        if (checkedPairs.has(pairKey)) continue;
        checkedPairs.add(pairKey);

        const a = eligible[aIdx];
        const b = eligible[bIdx];
        if (a.sellerId === b.sellerId) continue;

        const maxP = Math.max(a.price, b.price);
        if (maxP <= 0) continue;
        const priceDiffRatio = Math.abs(a.price - b.price) / maxP;
        if (priceDiffRatio > RESONANCE_PRICE_DIFF_MAX) continue;

        const jaccard = jaccardSimilarity(a.tokens, b.tokens);
        if (jaccard < RESONANCE_JACCARD_MIN) continue;

        const sharedTokens = [];
        for (const t of a.tokens) {
          if (b.tokens.has(t)) sharedTokens.push(t);
        }
        sharedTokens.sort();

        adj[aIdx].push(bIdx);
        adj[bIdx].push(aIdx);
        hitPairs.push({
          itemIdA: a.itemId,
          itemIdB: b.itemId,
          titleA: a.title,
          titleB: b.title,
          priceA: round2(a.price),
          priceB: round2(b.price),
          priceDiffRatio: round4(priceDiffRatio),
          jaccard: round4(jaccard),
          sharedTokens,
        });
      }
    }
  }

  // BFS 统计连通分量聚簇数
  const visited = new Uint8Array(eligible.length);
  const clusterSizes = [];
  for (let start = 0; start < eligible.length; start += 1) {
    if (visited[start] || adj[start].length === 0) continue;
    const queue = [start];
    visited[start] = 1;
    let size = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      size += 1;
      for (const nxt of adj[cur]) {
        if (!visited[nxt]) {
          visited[nxt] = 1;
          queue.push(nxt);
        }
      }
    }
    clusterSizes.push(size);
  }
  clusterSizes.sort((a, b) => b - a);

  hitPairs.sort(
    (a, b) =>
      b.jaccard - a.jaccard ||
      a.priceDiffRatio - b.priceDiffRatio ||
      a.itemIdA.localeCompare(b.itemIdA) ||
      a.itemIdB.localeCompare(b.itemIdB),
  );

  // 高频噪声词挖掘
  const bracketCounts = new Map();
  const bigramStats = new Map();

  for (const item of validItems) {
    // 1. 括号前缀（标题开头连续的括号组）
    const leadMatch = item.title.match(LEADING_BRACKET_BLOCK_RE);
    if (leadMatch) {
      const seenInItem = new Set();
      const blocks = leadMatch[0].match(SINGLE_BRACKET_RE) || [];
      for (const rawPrefix of blocks) {
        const prefix = rawPrefix.trim();
        if (!prefix || seenInItem.has(prefix)) continue;
        seenInItem.add(prefix);
        bracketCounts.set(prefix, (bracketCounts.get(prefix) || 0) + 1);
      }
    }

    // 2. 跨卖家中文 2-gram（基于 cleanTitle(title, []) 原始中文段提取，再核对是否被默认停用词消除）
    const rawCleaned = cleanTitle(item.title, []);
    const afterDefaultTokens = extractResonanceTokens(item.title, DEFAULT_STOP_WORDS);
    const cjkSegments = rawCleaned.match(CJK_SEQ_RE) || [];
    const itemBigrams = new Set();
    for (const seg of cjkSegments) {
      if (seg.length < 2) continue;
      for (let i = 0; i < seg.length - 1; i += 1) {
        itemBigrams.add(seg.slice(i, i + 2));
      }
    }

    for (const bg of itemBigrams) {
      let stat = bigramStats.get(bg);
      if (!stat) {
        stat = { bigram: bg, sellers: new Set(), itemCount: 0, survivingCount: 0 };
        bigramStats.set(bg, stat);
      }
      stat.itemCount += 1;
      if (item.sellerId) stat.sellers.add(item.sellerId);
      if (afterDefaultTokens.has(bg)) stat.survivingCount += 1;
    }
  }

  const topBracketPrefixes = Array.from(bracketCounts.entries())
    .map(([prefix, itemCount]) => {
      const innerText = prefix.slice(1, -1).trim();
      const coveredByDefaultStopWords =
        cleanTitle(innerText, []) === "" || cleanTitle(innerText, DEFAULT_STOP_WORDS) === "";
      return { prefix, innerText, itemCount, coveredByDefaultStopWords };
    })
    .sort((a, b) => b.itemCount - a.itemCount || a.prefix.localeCompare(b.prefix))
    .slice(0, 20);

  const defaultStopLower = DEFAULT_STOP_WORDS.map((w) => w.toLowerCase());
  const topCrossSellerBigrams = Array.from(bigramStats.values())
    .filter((s) => s.sellers.size >= 2)
    .map((s) => {
      const coveredByDefaultStopWords =
        cleanTitle(s.bigram, DEFAULT_STOP_WORDS) === "" ||
        s.survivingCount === 0 ||
        defaultStopLower.includes(s.bigram);
      return {
        bigram: s.bigram,
        sellerCount: s.sellers.size,
        itemCount: s.itemCount,
        coveredByDefaultStopWords,
      };
    })
    .sort(
      (a, b) =>
        b.sellerCount - a.sellerCount ||
        b.itemCount - a.itemCount ||
        a.bigram.localeCompare(b.bigram),
    )
    .slice(0, 30);

  return {
    status: "ok",
    resonanceBacktest: {
      status: "ok",
      mergedUniqueItems: merged.length,
      validItemsAfterFilter: validItems.length,
      excludedEmptyOrShell,
      eligibleForPairwise: eligible.length,
      hitPairCount: hitPairs.length,
      clusterCount: clusterSizes.length,
      clusterSizes,
      topPairs: hitPairs.slice(0, 20),
    },
    noiseMining: {
      status: "ok",
      topBracketPrefixes,
      topCrossSellerBigrams,
    },
  };
}

export function analyzeFollowSellDb(dbPath, options = {}) {
  if (!dbPath || typeof dbPath !== "string") {
    throw new Error("MISSING_DB_PATH: 请通过 --db 指定目标 follow_sell.sqlite3 路径");
  }
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`DB_NOT_FOUND: 目标数据库文件不存在 (${path.basename(resolved)})`);
  }

  const dbName = path.basename(resolved);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "follow-sell-audit-"));

  try {
    if (typeof options.onTempDirCreated === "function") {
      options.onTempDirCreated(tmpDir);
    }

    const tmpDbPath = path.join(tmpDir, dbName);
    fs.copyFileSync(resolved, tmpDbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${resolved}${suffix}`;
      if (fs.existsSync(sidecar) && fs.statSync(sidecar).isFile()) {
        fs.copyFileSync(sidecar, `${tmpDbPath}${suffix}`);
      }
    }

    const db = new DatabaseSync(tmpDbPath, { readOnly: true, timeout: 5000 });
    try {
      const schema = inspectAllowedTables(db);
      const tablesMeta = {};
      for (const t of ALLOWED_TABLES) {
        tablesMeta[t] = schema[t].exists ? "ok" : "table_missing";
      }

      return {
        meta: {
          dbName,
          analyzedAt: new Date().toISOString(),
          tables: tablesMeta,
        },
        moduleA: analyzeModuleA(db, schema),
        moduleB: analyzeModuleB(db, schema),
        moduleC: analyzeModuleC(db, schema),
      };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function fmtQuantileLine(label, q) {
  if (!q || q.count === 0) {
    return `  ${label}: count=0 (无样本)`;
  }
  return `  ${label}: count=${q.count} | min=${q.min} | P25=${q.p25} | P50=${q.p50} | P75=${q.p75} | P90=${q.p90} | max=${q.max}`;
}

export function formatReport(report) {
  const lines = [];
  const { meta, moduleA, moduleB, moduleC } = report;

  lines.push("==================================================================");
  lines.push(`follow_sell 离线只读分析报告 (${meta.dbName})`);
  lines.push(`分析时间: ${meta.analyzedAt}`);
  lines.push(
    `白名单表状态: ${Object.entries(meta.tables)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`,
  );
  lines.push("==================================================================");

  // Module A
  lines.push("");
  lines.push("【模块 A】数据质量与真实脏页体检");
  for (const t of ["hot_items", "hot_snapshots", "new_items"]) {
    const info = moduleA.tables[t];
    if (info.status !== "ok") {
      lines.push(`- ${t}: ${info.status}`);
    } else {
      const sellerStr = info.uniqueSellerIds === null ? "N/A" : String(info.uniqueSellerIds);
      const spanStr = info.timeSpan.min
        ? `${info.timeSpan.field}: ${info.timeSpan.min} ~ ${info.timeSpan.max}`
        : `${info.timeSpan.field || "time"}: 无`;
      lines.push(
        `- ${t}: 总行数=${info.totalRows} | 唯一 item=${info.uniqueItemIds} | 唯一 seller=${sellerStr} | ${spanStr}`,
      );
    }
  }

  const dm = moduleA.dirtyAndMissing;
  lines.push("");
  lines.push("脏页与缺失率:");
  lines.push(
    dm.hotItemsShellPage.status === "ok"
      ? `- hot_items 壳页标题「${SHELL_PAGE_TITLE}」: ${dm.hotItemsShellPage.count}/${dm.hotItemsShellPage.total} (${pctText(dm.hotItemsShellPage.ratio)})`
      : `- hot_items 壳页标题: ${dm.hotItemsShellPage.status}`,
  );
  lines.push(
    dm.hotItemsTpsPic.status === "ok"
      ? `- hot_items pic 含 -tps- 占位图: ${dm.hotItemsTpsPic.count}/${dm.hotItemsTpsPic.total} (${pctText(dm.hotItemsTpsPic.ratio)})`
      : `- hot_items pic -tps-: ${dm.hotItemsTpsPic.status}`,
  );
  if (dm.hotSnapshotsQuality.status === "ok") {
    const q = dm.hotSnapshotsQuality;
    const ms =
      q.missingSellerAfterJoin.status === "ok"
        ? `${q.missingSellerAfterJoin.count}/${q.total} (${pctText(q.missingSellerAfterJoin.ratio)})`
        : q.missingSellerAfterJoin.status;
    lines.push(
      `- hot_snapshots(total=${q.total}): price<=0 占 ${q.priceLeZero.count} (${pctText(q.priceLeZero.ratio)}) | want_cnt=0 占 ${q.wantZero.count} (${pctText(q.wantZero.ratio)}) | browse_cnt=0 占 ${q.browseZero.count} (${pctText(q.browseZero.ratio)}) | JOIN 后缺 seller_id 占 ${ms}`,
    );
  } else {
    lines.push(`- hot_snapshots 质量: ${dm.hotSnapshotsQuality.status}`);
  }

  const img = moduleA.imageRulesBacktest;
  lines.push("");
  lines.push("真实图片 URL 规则回测 (extension-worker/imgrules.mjs):");
  if (img.status !== "ok") {
    lines.push(`- 状态: ${img.status}`);
  } else {
    lines.push(
      `- 原始 URL 总数=${img.totalRawUrls} | 原始去重=${img.uniqueRawUrls} | 清洗后去重=${img.cleanedUniqueUrls} | 非法 images_json=${img.invalidImagesJsonCount}`,
    );
    const v = img.variants;
    lines.push(
      `- _Q90 副本: 出现 ${v.q90Copy.occurrences} 次 | 与原图同组 ${v.q90Copy.groupsWithOriginal} 组 | 归一去重 ${v.q90Copy.dedupedCount} | 未去重/未剥离 ${v.q90Copy.notDedupedCount}`,
    );
    lines.push(
      `- .heic_ 缩略图: 出现 ${v.heicThumb.occurrences} 次 | 已剥离 ${v.heicThumb.strippedCount} | 未剥离 ${v.heicThumb.notStrippedCount} | 组内重复组数 ${v.heicThumb.notDedupedGroups}`,
    );
    lines.push(
      `- -tps-/mtopupload 占位图: 出现 ${v.placeholder.occurrences} 次 | 已过滤 ${v.placeholder.filteredCount} | 疑似漏滤 ${v.placeholder.leakedCount}`,
    );
    if (img.suspiciousSamples.length > 0) {
      lines.push(`- 未去重/疑似漏滤样本 (共 ${img.suspiciousSamples.length} 条, 最多 10 条):`);
      img.suspiciousSamples.forEach((s, idx) => {
        lines.push(`  ${idx + 1}. [${s.source}][${s.reason}] ${s.rawUrl} -> ${s.imgFullResult}`);
      });
    } else {
      lines.push("- 未发现未去重或疑似漏滤样本");
    }
  }

  // Module B
  lines.push("");
  lines.push("【模块 B】真机风控与滑块安全上限校准");
  if (moduleB.shadeLog.status !== "ok") {
    lines.push(`- shade_log: ${moduleB.shadeLog.status}`);
  } else {
    lines.push(`- shade_log: 总记录=${moduleB.shadeLog.totalRows} | kind='hit' 样本=${moduleB.shadeLog.hitRows}`);
    lines.push(fmtQuantileLine("items_since_last", moduleB.shadeLog.metrics.items_since_last));
    lines.push(fmtQuantileLine("items_today", moduleB.shadeLog.metrics.items_today));
    lines.push(fmtQuantileLine("rate_10m", moduleB.shadeLog.metrics.rate_10m));
    lines.push(fmtQuantileLine("rate_60m", moduleB.shadeLog.metrics.rate_60m));
    lines.push(fmtQuantileLine("waited_sec", moduleB.shadeLog.metrics.waited_sec));
  }

  lines.push("");
  if (moduleB.workerDaily.status !== "ok") {
    lines.push(`- worker_daily: ${moduleB.workerDaily.status}`);
  } else {
    const wd = moduleB.workerDaily;
    lines.push(
      `- worker_daily: 总行=${wd.totalRows} | 天数=${wd.byDay.length} | 单日无滑块最高总完成量=${wd.maxZeroShadeDayTotal ?? "N/A"} | 单 worker 无滑块最高=${wd.maxZeroShadeSingleWorkerDay ?? "N/A"}`,
    );
    for (const d of wd.byDay) {
      lines.push(
        `  ${d.day}: done=${d.done}, failed=${d.failed}, shade_hit=${d.shade_hit}, shade_passed=${d.shade_passed} (workers=${d.workerCount})`,
      );
    }
  }

  lines.push("");
  if (moduleB.riskLog.status !== "ok") {
    lines.push(`- risk_log: ${moduleB.riskLog.status}`);
  } else {
    const rl = moduleB.riskLog;
    lines.push(
      `- risk_log: 总记录=${rl.totalRows} | RGV587=${rl.rgv587Count} | FAIL_SYS_USER_VALIDATE=${rl.userValidateCount} | 任一命中=${rl.eitherCount}`,
    );
    const laneParts = Object.entries(rl.byLane).map(
      ([lane, b]) => `${lane}(total=${b.total}, RGV587=${b.rgv587}, UV=${b.userValidate})`,
    );
    lines.push(`  按 lane: ${laneParts.join(" | ")}`);
    const activeHours = Object.entries(rl.byHour)
      .filter(([, b]) => b.total > 0)
      .map(([h, b]) => `${h}时(total=${b.total}, RGV=${b.rgv587}, UV=${b.userValidate})`);
    lines.push(`  按小时(非零): ${activeHours.length > 0 ? activeHours.join(" | ") : "无"}`);
  }

  lines.push("");
  const cal = moduleB.configCalibration;
  lines.push(`面向 hub/src/config.mjs 的参考校准建议 (置信度: ${cal.confidence}):`);
  lines.push(
    `- N_detail (burst.detailMin~Max): 当前 ${cal.currentDefaults.N_detail.min}~${cal.currentDefaults.N_detail.max} -> 建议 ${cal.recommended.N_detail.min}~${cal.recommended.N_detail.max}`,
  );
  lines.push(
    `- N_list (burst.listMin~Max): 当前 ${cal.currentDefaults.N_list.min}~${cal.currentDefaults.N_list.max} -> 建议 ${cal.recommended.N_list.min}~${cal.recommended.N_list.max}`,
  );
  lines.push(
    `- detailPerHour / detailPerDay: 当前 ${cal.currentDefaults.detailPerHour} / ${cal.currentDefaults.detailPerDay} -> 建议 ${cal.recommended.detailPerHour.min}~${cal.recommended.detailPerHour.max} / ${cal.recommended.detailPerDay.min}~${cal.recommended.detailPerDay.max}`,
  );
  lines.push(
    `- listPerHour / listPerDay: 当前 ${cal.currentDefaults.listPerHour} / ${cal.currentDefaults.listPerDay} -> 建议 ${cal.recommended.listPerHour.min}~${cal.recommended.listPerHour.max} / ${cal.recommended.listPerDay.min}~${cal.recommended.listPerDay.max}`,
  );
  if (cal.highRiskHours.length > 0) {
    lines.push(
      `- 高风控小时段: ${cal.highRiskHours.map((x) => `${x.hour}时(命中=${x.hits}, 总=${x.total})`).join(", ")}`,
    );
  }
  for (const note of cal.notes) {
    lines.push(`- 说明: ${note}`);
  }

  // Module C
  lines.push("");
  lines.push("【模块 C】v1 弱共振与停用词真实回测 (hub/src/text-utils.mjs)");
  const rb = moduleC.resonanceBacktest;
  if (rb.status !== "ok") {
    lines.push(`- 弱共振回测: ${rb.status}`);
  } else {
    lines.push(
      `- 合并去重商品=${rb.mergedUniqueItems} | 剔除空/壳页=${rb.excludedEmptyOrShell} | 有效商品=${rb.validItemsAfterFilter} | 参与两两比对=${rb.eligibleForPairwise}`,
    );
    lines.push(
      `- 弱共振命中对=${rb.hitPairCount} | 聚簇数=${rb.clusterCount}${rb.clusterSizes.length > 0 ? ` (规模: ${rb.clusterSizes.join(", ")})` : ""}`,
    );
    if (rb.topPairs.length > 0) {
      lines.push(`- Top ${rb.topPairs.length} 命中商品对 (Jaccard >= ${RESONANCE_JACCARD_MIN}, 价差 <= ${RESONANCE_PRICE_DIFF_MAX * 100}%):`);
      rb.topPairs.forEach((p, idx) => {
        lines.push(
          `  ${idx + 1}. jaccard=${p.jaccard.toFixed(4)} | price=${p.priceA} vs ${p.priceB} (差${(p.priceDiffRatio * 100).toFixed(1)}%) | shared=[${p.sharedTokens.join(", ")}]`,
        );
        lines.push(`     A: ${p.titleA}`);
        lines.push(`     B: ${p.titleB}`);
      });
    } else {
      lines.push("- 无跨卖家弱共振命中对");
    }
  }

  const nm = moduleC.noiseMining;
  lines.push("");
  lines.push("高频噪声词挖掘:");
  if (nm.status !== "ok") {
    lines.push(`- 状态: ${nm.status}`);
  } else {
    lines.push(`- Top 20 括号前缀 (共 ${nm.topBracketPrefixes.length} 项):`);
    if (nm.topBracketPrefixes.length === 0) {
      lines.push("  无");
    } else {
      nm.topBracketPrefixes.forEach((item, idx) => {
        const tag = item.coveredByDefaultStopWords ? "已覆盖" : "未覆盖";
        lines.push(`  ${idx + 1}. ${item.prefix} (${item.itemCount} 条) [${tag}]`);
      });
    }

    lines.push(`- Top 30 跨卖家高频中文 2-gram (共 ${nm.topCrossSellerBigrams.length} 项):`);
    if (nm.topCrossSellerBigrams.length === 0) {
      lines.push("  无");
    } else {
      nm.topCrossSellerBigrams.forEach((item, idx) => {
        const tag = item.coveredByDefaultStopWords ? "已覆盖" : "未覆盖";
        lines.push(
          `  ${idx + 1}. 「${item.bigram}」 卖家=${item.sellerCount} 商品=${item.itemCount} [${tag}]`,
        );
      });
    }
  }

  return lines.join("\n");
}

function parseCliArgs(argv) {
  const args = { db: "", out: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--db" && i + 1 < argv.length) {
      args.db = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--db=")) {
      args.db = token.slice("--db=".length);
    } else if (token === "--out" && i + 1 < argv.length) {
      args.out = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--out=")) {
      args.out = token.slice("--out=".length);
    }
  }
  return args;
}

function runCli() {
  const { db, out } = parseCliArgs(process.argv.slice(2));
  if (!db) {
    console.error(
      "用法: node hub/integrations/follow-sell/analyze-follow-sell-db.mjs --db <path-to-follow_sell.sqlite3> [--out <json-path>]",
    );
    process.exit(1);
  }

  try {
    const report = analyzeFollowSellDb(db);
    if (out) {
      const outPath = path.resolve(out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    console.log(formatReport(report));
  } catch (err) {
    console.error(`分析失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
