/**
 * hub/integrations/follow-sell/upstream-puller.mjs
 * 上游数据插槽（node:sqlite 只读游标增量回流 -> Hub POST /api/ingest/batch）
 *
 * 安全与防锁硬约束：
 * - 零外部依赖：仅使用 Node.js 24+ 内置 node:sqlite / node:fs / node:path
 * - 每次轮询采用短连接只读查询（readOnly: true, timeout: 5000），读完立即 finally close()，绝不长持句柄锁阻塞 :8600
 * - 严禁动态拼接表名，严禁查询 accounts / workers / proxies / app_config
 * - 查询前强制校验 PRAGMA table_info 关键列，缺表/缺列立即 Fail-Closed 拦截（schema_mismatch）
 * - 仅当 Hub POST /api/ingest/batch 明确返回 HTTP 200 时原子推进 cursor.json（若整批记录均因非法时间戳被本地过滤导致 0 条可发，记录 skipped_invalid 并推进游标以防死循环）
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { readJsonStrictSync, writeJsonAtomicSync } from "./state-store.mjs";
import { isShellPageTitle, normalizeDhash } from "../../src/text-utils.mjs";

export const UPSTREAM_SNAPSHOT_API_AVAILABLE = true;
export const MAX_UPSTREAM_BATCH_LIMIT = 200;
export const MIN_UPSTREAM_POLL_INTERVAL_MS = 5000;
export const DEFAULT_UPSTREAM_POLL_INTERVAL_MS = 60000;

export const REQUIRED_HOT_SNAPSHOTS_COLUMNS = Object.freeze([
  "id",
  "item_id",
  "price",
  "browse_cnt",
  "want_cnt",
  "item_status",
  "captured_at",
]);

export const REQUIRED_HOT_ITEMS_COLUMNS = Object.freeze([
  "item_id",
  "seller_id",
  "title",
  "price",
  "alive",
]);

export const REQUIRED_NEW_ITEMS_COLUMNS = Object.freeze([
  "id",
  "item_id",
  "seller_id",
  "title",
  "price",
  "item_status",
  "want_cnt",
  "browse_cnt",
  "fingerprint",
  "created_at",
  "updated_at",
  "alive",
]);

const MIN_VALID_TS_MS = Date.UTC(2020, 0, 1);
const MAX_TITLE_LEN = 200;
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?$/i;

// 白名单固定只读 SQL（严禁动态表名，严禁触碰敏感表）
const SELECT_SNAPSHOTS_SQL = `
  SELECT
    s.id          AS snap_id,
    s.item_id     AS item_id,
    s.price       AS snap_price,
    s.browse_cnt  AS browse_cnt,
    s.want_cnt    AS want_cnt,
    s.item_status AS item_status,
    s.captured_at AS captured_at,
    h.seller_id   AS seller_id,
    h.title       AS title,
    h.price       AS fallback_price,
    h.alive       AS alive
  FROM hot_snapshots AS s
  LEFT JOIN hot_items AS h ON h.item_id = s.item_id
  WHERE s.id > ?
  ORDER BY s.id ASC
  LIMIT ?
`;

const SELECT_NEW_ITEMS_SQL = `
  SELECT
    id,
    item_id,
    seller_id,
    title,
    price,
    item_status,
    want_cnt,
    browse_cnt,
    fingerprint,
    created_at,
    updated_at,
    alive
  FROM new_items
  WHERE id > ?
  ORDER BY id ASC
  LIMIT ?
`;

function logEvent(logger, level, payload) {
  if (!logger) return;
  const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
  if (typeof fn === "function") {
    fn.call(logger, payload);
  }
}

/**
 * 解析上游 captured_at 字符串为毫秒时间戳：
 * - YYYY-MM-DD HH:MM:SS（无时区）显式按东八区 +08:00 解析
 * - 带显式时区的 ISO 字符串按原时区解析
 * - 非法格式、越界日期或早于 2020-01-01 返回 null
 */
export function parseChinaTimestampMs(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const m = DATETIME_RE.exec(trimmed);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const tz = m[8] || "";

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  // 校验真实日历日期，防止 2026-02-31 静默进位成 3 月
  const checkUtc = new Date(Date.UTC(year, month - 1, day));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    return null;
  }

  const iso = tz ? trimmed.replace(" ", "T") : `${trimmed.replace(" ", "T")}+08:00`;
  const parsed = Date.parse(iso);
  if (!Number.isInteger(parsed) || parsed < MIN_VALID_TS_MS) {
    return null;
  }
  return parsed;
}

function toPositiveFinitePrice(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  return null;
}

function toOptionalNonNegInt(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  if (typeof raw === "boolean") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 0) return n;
  return null;
}

function toPositiveIntOrNull(raw) {
  const n = toOptionalNonNegInt(raw);
  return n !== null && n > 0 ? n : null;
}

function normalizeUpstreamStatus(alive, itemStatus) {
  if (alive !== null && alive !== undefined && alive !== "" && Number(alive) === 0) {
    return "off";
  }
  if (
    itemStatus !== null &&
    itemStatus !== undefined &&
    itemStatus !== "" &&
    Number(itemStatus) === 0
  ) {
    return "onsale";
  }
  return "unknown";
}

/**
 * 将单行 SQLite 快照清洗映射为 Hub POST /api/ingest/batch 契约项
 */
export function mapUpstreamSnapshotRow(row) {
  if (!row || typeof row !== "object") {
    return { ok: false, reason: "invalid_row" };
  }

  const itemId =
    row.item_id !== null && row.item_id !== undefined ? String(row.item_id).trim() : "";
  if (!itemId) {
    return { ok: false, reason: "missing_item_id" };
  }

  const capturedAt = parseChinaTimestampMs(row.captured_at);
  if (capturedAt === null) {
    return { ok: false, reason: "invalid_captured_at", item_id: itemId };
  }

  const snapPrice = toPositiveFinitePrice(row.snap_price);
  const fallbackPrice = toPositiveFinitePrice(row.fallback_price);
  const price = snapPrice !== null ? snapPrice : fallbackPrice !== null ? fallbackPrice : null;

  const item = {
    item_id: itemId,
    captured_at: capturedAt,
    source_kind: "item_detail",
    price,
    want_cnt: toOptionalNonNegInt(row.want_cnt),
    browse_cnt: toOptionalNonNegInt(row.browse_cnt),
    status: normalizeUpstreamStatus(row.alive, row.item_status),
  };

  const sellerId =
    row.seller_id !== null && row.seller_id !== undefined ? String(row.seller_id).trim() : "";
  if (sellerId !== "") {
    item.seller_id = sellerId;
  }

  const rawTitle = typeof row.title === "string" ? row.title.trim().slice(0, MAX_TITLE_LEN) : "";
  if (rawTitle !== "" && !isShellPageTitle(rawTitle)) {
    item.title = rawTitle;
  }

  return { ok: true, item };
}

/**
 * 将单行 new_items 清洗映射为 Hub POST /api/ingest/batch 契约项
 */
export function mapUpstreamNewItemRow(row) {
  if (!row || typeof row !== "object") {
    return { ok: false, reason: "invalid_row" };
  }

  const itemId =
    row.item_id !== null && row.item_id !== undefined ? String(row.item_id).trim() : "";
  if (!itemId) {
    return { ok: false, reason: "missing_item_id" };
  }

  let capturedAt = parseChinaTimestampMs(row.updated_at);
  if (capturedAt === null) {
    capturedAt = parseChinaTimestampMs(row.created_at);
  }
  if (capturedAt === null) {
    return { ok: false, reason: "invalid_captured_at", item_id: itemId };
  }

  const sellerId =
    row.seller_id !== null && row.seller_id !== undefined ? String(row.seller_id).trim() : "";

  const item = {
    item_id: itemId,
    captured_at: capturedAt,
    source_kind: sellerId !== "" ? "seller_list" : "item_detail",
    price: toPositiveFinitePrice(row.price),
    want_cnt: toPositiveIntOrNull(row.want_cnt),
    browse_cnt: toPositiveIntOrNull(row.browse_cnt),
    status: normalizeUpstreamStatus(row.alive, row.item_status),
  };

  if (sellerId !== "") {
    item.seller_id = sellerId;
  }

  const rawTitle = typeof row.title === "string" ? row.title.trim().slice(0, MAX_TITLE_LEN) : "";
  if (rawTitle !== "" && !isShellPageTitle(rawTitle)) {
    item.title = rawTitle;
  }

  const coverDhash = normalizeDhash(row.fingerprint);
  if (coverDhash !== null) {
    item.cover_dhash = coverDhash;
  }

  return { ok: true, item };
}

function validateUpstreamSchema(db) {
  const snapCols = new Set(
    db.prepare('PRAGMA table_info("hot_snapshots")').all().map((r) => String(r.name)),
  );
  const itemCols = new Set(
    db.prepare('PRAGMA table_info("hot_items")').all().map((r) => String(r.name)),
  );

  const missingSnapshots = REQUIRED_HOT_SNAPSHOTS_COLUMNS.filter((c) => !snapCols.has(c));
  const missingItems = REQUIRED_HOT_ITEMS_COLUMNS.filter((c) => !itemCols.has(c));

  if (missingSnapshots.length > 0 || missingItems.length > 0) {
    return {
      ok: false,
      missing: {
        hot_snapshots: missingSnapshots,
        hot_items: missingItems,
      },
    };
  }
  return { ok: true, missing: null };
}

function validateNewItemsSchema(db) {
  const cols = new Set(
    db.prepare('PRAGMA table_info("new_items")').all().map((r) => String(r.name)),
  );
  if (cols.size === 0) {
    return { exists: false, ok: true, missing: [] };
  }
  const missing = REQUIRED_NEW_ITEMS_COLUMNS.filter((c) => !cols.has(c));
  if (missing.length > 0) {
    return { exists: true, ok: false, missing };
  }
  return { exists: true, ok: true, missing: [] };
}

function loadCursorState(filePath) {
  const res = readJsonStrictSync(filePath);
  if (!res.exists) {
    return {
      last_snap_id: 0,
      last_new_item_id: 0,
      last_synced_at: null,
    };
  }
  const raw = res.data;
  const idVal = raw?.last_snap_id;
  if (typeof idVal !== "number" || !Number.isInteger(idVal) || idVal < 0) {
    const err = new Error("INVALID_CURSOR_SNAP_ID");
    err.code = "INVALID_CURSOR_SNAP_ID";
    throw err;
  }
  let newItemIdVal = 0;
  if (raw?.last_new_item_id !== undefined) {
    const v = raw.last_new_item_id;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      const err = new Error("INVALID_CURSOR_NEW_ITEM_ID");
      err.code = "INVALID_CURSOR_NEW_ITEM_ID";
      throw err;
    }
    newItemIdVal = v;
  }
  return {
    last_snap_id: idVal,
    last_new_item_id: newItemIdVal,
    last_synced_at: typeof raw?.last_synced_at === "string" ? raw.last_synced_at : null,
  };
}

function resolveUpstreamSettings(config) {
  const fsCfg = config?.follow_sell && typeof config.follow_sell === "object" ? config.follow_sell : {};
  const upCfg = fsCfg?.upstream && typeof fsCfg.upstream === "object" ? fsCfg.upstream : {};

  const rawPath =
    typeof fsCfg.upstream_sqlite_path === "string" && fsCfg.upstream_sqlite_path.trim() !== ""
      ? fsCfg.upstream_sqlite_path.trim()
      : typeof upCfg.sqlite_path === "string"
        ? upCfg.sqlite_path.trim()
        : "";

  const rawInterval =
    fsCfg.upstream_poll_interval_ms ?? upCfg.poll_interval_ms ?? DEFAULT_UPSTREAM_POLL_INTERVAL_MS;
  const parsedInterval = typeof rawInterval === "boolean" ? NaN : Number(rawInterval);
  const pollIntervalMs =
    Number.isFinite(parsedInterval) && parsedInterval > 0
      ? Math.max(MIN_UPSTREAM_POLL_INTERVAL_MS, Math.trunc(parsedInterval))
      : DEFAULT_UPSTREAM_POLL_INTERVAL_MS;

  const rawLimit =
    fsCfg.upstream_batch_limit ?? upCfg.batch_limit ?? upCfg.batch_size ?? MAX_UPSTREAM_BATCH_LIMIT;
  const batchLimit =
    Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0
      ? Math.min(MAX_UPSTREAM_BATCH_LIMIT, Math.max(1, Math.trunc(Number(rawLimit))))
      : MAX_UPSTREAM_BATCH_LIMIT;

  return {
    sqlitePath: rawPath,
    pollIntervalMs,
    batchLimit,
  };
}

export function createUpstreamPuller(
  config = {},
  {
    guard,
    hubClient = null,
    cursorFilePath = null,
    logger = null,
    now = () => Date.now(),
  } = {},
) {
  if (!guard || typeof guard.isEnabled !== "function") {
    throw new Error("UPSTREAM_PULLER_REQUIRES_GUARD");
  }

  const { sqlitePath, pollIntervalMs, batchLimit } = resolveUpstreamSettings(config);
  const resolvedSqlitePath = sqlitePath ? path.resolve(sqlitePath) : "";
  const resolvedCursorPath =
    cursorFilePath || path.join(config?.stateDir || ".", "cursor.json");

  let cursor = { last_snap_id: 0, last_new_item_id: 0, last_synced_at: null };
  let timer = null;
  let inFlight = false;
  let lastError = null;

  try {
    cursor = loadCursorState(resolvedCursorPath);
  } catch (err) {
    lastError = "cursor_read_failed";
    logEvent(logger, "error", {
      event: "upstream_cursor_read_failed",
      phase: "init",
      error: String(err?.message || err),
    });
  }

  function persistCursor(patch = {}) {
    const nextCursor = {
      last_snap_id: cursor.last_snap_id,
      last_new_item_id: cursor.last_new_item_id,
      ...patch,
      last_synced_at: new Date(now()).toISOString(),
    };
    // 先原子落盘再更新内存游标，避免写盘失败导致内存与磁盘状态漂移
    writeJsonAtomicSync(resolvedCursorPath, nextCursor);
    cursor = nextCursor;
  }

  function isExistingFile(filePath) {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  function checkPreconditions() {
    if (!guard.isEnabled()) {
      return { ok: false, skipped: true, reason: "integration_disabled" };
    }
    if (typeof guard.isUpstreamPullEnabled === "function" && !guard.isUpstreamPullEnabled()) {
      return { ok: false, skipped: true, reason: "upstream_pull_disabled" };
    }
    if (!resolvedSqlitePath) {
      return { ok: false, skipped: true, reason: "upstream_sqlite_path_empty" };
    }
    if (!isExistingFile(resolvedSqlitePath)) {
      return { ok: false, skipped: true, reason: "upstream_sqlite_not_found" };
    }
    return { ok: true };
  }

  function probeSchemaShortConnection() {
    const db = new DatabaseSync(resolvedSqlitePath, { readOnly: true, timeout: 5000 });
    try {
      return validateUpstreamSchema(db);
    } finally {
      db.close();
    }
  }

  function start() {
    const pre = checkPreconditions();
    if (!pre.ok) {
      return {
        started: false,
        skipped: true,
        reason: pre.reason,
      };
    }

    try {
      const schemaCheck = probeSchemaShortConnection();
      if (!schemaCheck.ok) {
        lastError = "schema_mismatch";
        logEvent(logger, "error", {
          event: "upstream_schema_mismatch",
          phase: "start",
          missing: schemaCheck.missing,
        });
        return {
          started: false,
          skipped: true,
          reason: "schema_mismatch",
          missing: schemaCheck.missing,
        };
      }
    } catch (err) {
      lastError = "sqlite_open_error";
      logEvent(logger, "error", {
        event: "upstream_sqlite_open_error",
        phase: "start",
        error: String(err?.message || err),
      });
      return {
        started: false,
        skipped: true,
        reason: "sqlite_open_error",
      };
    }

    if (timer) {
      return {
        started: true,
        skipped: false,
        poll_interval_ms: pollIntervalMs,
        batch_limit: batchLimit,
      };
    }

    timer = setInterval(() => {
      pullOnce().catch((err) => {
        logEvent(logger, "error", {
          event: "upstream_pull_timer_error",
          error: String(err?.message || err),
        });
      });
    }, pollIntervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    return {
      started: true,
      skipped: false,
      poll_interval_ms: pollIntervalMs,
      batch_limit: batchLimit,
    };
  }

  async function pullOnce() {
    const pre = checkPreconditions();
    if (!pre.ok) {
      return {
        ok: true,
        skipped: true,
        reason: pre.reason,
        pulled: 0,
        forwarded: 0,
        skipped_invalid: 0,
        last_snap_id: cursor.last_snap_id,
        last_new_item_id: cursor.last_new_item_id,
        new_items: {
          ok: true,
          skipped: true,
          reason: pre.reason,
          pulled: 0,
          forwarded: 0,
          skipped_invalid: 0,
          last_new_item_id: cursor.last_new_item_id,
        },
      };
    }

    if (inFlight) {
      return {
        ok: true,
        skipped: true,
        reason: "pull_in_progress",
        pulled: 0,
        forwarded: 0,
        skipped_invalid: 0,
        last_snap_id: cursor.last_snap_id,
        last_new_item_id: cursor.last_new_item_id,
        new_items: {
          ok: true,
          skipped: true,
          reason: "pull_in_progress",
          pulled: 0,
          forwarded: 0,
          skipped_invalid: 0,
          last_new_item_id: cursor.last_new_item_id,
        },
      };
    }

    inFlight = true;
    try {
      // 每次轮询严格刷新磁盘游标：仅 ENOENT 初始化为 0，读盘/解析/字段损坏立即 Fail-Closed 中止，严禁归零覆写
      let loadedCursor;
      try {
        loadedCursor = loadCursorState(resolvedCursorPath);
      } catch (err) {
        lastError = "cursor_read_failed";
        logEvent(logger, "error", {
          event: "upstream_cursor_read_failed",
          phase: "pull_once",
          error: String(err?.message || err),
        });
        return {
          ok: false,
          skipped: false,
          error: "cursor_read_failed",
          detail: String(err?.message || err),
          pulled: 0,
          forwarded: 0,
          skipped_invalid: 0,
          last_snap_id: cursor.last_snap_id,
          last_new_item_id: cursor.last_new_item_id,
        };
      }
      cursor = loadedCursor;
      const currentSnapId = cursor.last_snap_id;
      const currentNewItemId = cursor.last_new_item_id;

      let rawRows = [];
      let rawNewItemRows = [];
      let schemaCheck;
      let newItemsSchema = { exists: false, ok: true, missing: [] };
      const db = new DatabaseSync(resolvedSqlitePath, { readOnly: true, timeout: 5000 });
      try {
        schemaCheck = validateUpstreamSchema(db);
        if (!schemaCheck.ok) {
          lastError = "schema_mismatch";
          logEvent(logger, "error", {
            event: "upstream_schema_mismatch",
            phase: "pull_once",
            missing: schemaCheck.missing,
          });
          return {
            ok: false,
            skipped: true,
            reason: "schema_mismatch",
            error: "schema_mismatch",
            missing: schemaCheck.missing,
            pulled: 0,
            forwarded: 0,
            skipped_invalid: 0,
            last_snap_id: currentSnapId,
            last_new_item_id: currentNewItemId,
          };
        }
        rawRows = db.prepare(SELECT_SNAPSHOTS_SQL).all(currentSnapId, batchLimit);
        newItemsSchema = validateNewItemsSchema(db);
        if (newItemsSchema.exists && newItemsSchema.ok) {
          rawNewItemRows = db.prepare(SELECT_NEW_ITEMS_SQL).all(currentNewItemId, batchLimit);
        }
      } finally {
        db.close();
      }

      async function processSnapshotChannel() {
        // 若 hot_items 存在重复 item_id，按 snap_id 去重防放大
        const dedupedRows = [];
        const seenSnapIds = new Set();
        for (const r of rawRows) {
          const sid = Number(r?.snap_id);
          if (!Number.isInteger(sid) || sid <= currentSnapId) continue;
          if (seenSnapIds.has(sid)) continue;
          seenSnapIds.add(sid);
          dedupedRows.push(r);
        }

        if (dedupedRows.length === 0) {
          lastError = null;
          return {
            ok: true,
            skipped: false,
            pulled: 0,
            forwarded: 0,
            skipped_invalid: 0,
            last_snap_id: currentSnapId,
          };
        }

        const minId = Number(dedupedRows[0].snap_id);
        const maxId = Number(dedupedRows[dedupedRows.length - 1].snap_id);

        const mappedItems = [];
        let skippedInvalid = 0;

        for (const row of dedupedRows) {
          const mapped = mapUpstreamSnapshotRow(row);
          if (!mapped.ok) {
            skippedInvalid += 1;
            logEvent(logger, "warn", {
              event: "upstream_row_skipped_invalid",
              snap_id: Number(row.snap_id),
              item_id: mapped.item_id || null,
              reason: mapped.reason,
            });
            continue;
          }
          mappedItems.push(mapped.item);
        }

        // 本批全部为脏行（0 条可发）：推进游标避免死循环卡死在同一批脏行
        if (mappedItems.length === 0) {
          persistCursor({ last_snap_id: maxId });
          lastError = null;
          logEvent(logger, "warn", {
            event: "upstream_batch_all_invalid",
            min_snap_id: minId,
            max_snap_id: maxId,
            skipped_invalid: skippedInvalid,
          });
          return {
            ok: true,
            skipped: false,
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_snap_id: maxId,
          };
        }

        if (!hubClient || typeof hubClient.postIngestBatch !== "function") {
          lastError = "hub_client_missing";
          return {
            ok: false,
            skipped: false,
            error: "hub_client_missing",
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_snap_id: currentSnapId,
          };
        }

        if (
          !guard.isEnabled() ||
          (typeof guard.isUpstreamPullEnabled === "function" && !guard.isUpstreamPullEnabled())
        ) {
          return {
            ok: true,
            skipped: true,
            reason: guard.isEnabled() ? "upstream_pull_disabled" : "integration_disabled",
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_snap_id: currentSnapId,
          };
        }

        const batchId = `follow-sell-sql-${minId}-${maxId}`;
        const payload = {
          source_origin: "follow_sell",
          batch_id: batchId,
          items: mappedItems,
        };

        const res = await hubClient.postIngestBatch(payload);
        if (res && res.status === 200) {
          persistCursor({ last_snap_id: maxId });
          lastError = null;
          return {
            ok: true,
            skipped: false,
            status: 200,
            batch_id: batchId,
            pulled: dedupedRows.length,
            forwarded: mappedItems.length,
            skipped_invalid: skippedInvalid,
            last_snap_id: maxId,
            hub_response: res.data,
          };
        }

        // Hub 返回非 200：严禁推进游标
        lastError = "hub_ingest_http_error";
        logEvent(logger, "error", {
          event: "upstream_hub_ingest_failed",
          batch_id: batchId,
          status: res?.status || 0,
        });
        return {
          ok: false,
          skipped: false,
          status: res?.status || 0,
          batch_id: batchId,
          error: "hub_ingest_http_error",
          pulled: dedupedRows.length,
          forwarded: 0,
          skipped_invalid: skippedInvalid,
          last_snap_id: currentSnapId,
        };
      }

      async function processNewItemsChannel() {
        if (!newItemsSchema.exists) {
          return {
            ok: true,
            skipped: true,
            reason: "table_missing",
            pulled: 0,
            forwarded: 0,
            skipped_invalid: 0,
            last_new_item_id: currentNewItemId,
          };
        }

        if (!newItemsSchema.ok) {
          logEvent(logger, "error", {
            event: "upstream_new_items_schema_mismatch",
            phase: "pull_once",
            missing: newItemsSchema.missing,
          });
          return {
            ok: false,
            skipped: true,
            reason: "schema_mismatch",
            error: "schema_mismatch",
            missing: { new_items: newItemsSchema.missing },
            pulled: 0,
            forwarded: 0,
            skipped_invalid: 0,
            last_new_item_id: currentNewItemId,
          };
        }

        const dedupedRows = [];
        const seenIds = new Set();
        for (const r of rawNewItemRows) {
          const nid = Number(r?.id);
          if (!Number.isInteger(nid) || nid <= currentNewItemId) continue;
          if (seenIds.has(nid)) continue;
          seenIds.add(nid);
          dedupedRows.push(r);
        }

        if (dedupedRows.length === 0) {
          return {
            ok: true,
            skipped: false,
            pulled: 0,
            forwarded: 0,
            skipped_invalid: 0,
            last_new_item_id: currentNewItemId,
          };
        }

        const minNewId = Number(dedupedRows[0].id);
        const maxNewId = Number(dedupedRows[dedupedRows.length - 1].id);

        const mappedItems = [];
        let skippedInvalid = 0;
        for (const row of dedupedRows) {
          const mapped = mapUpstreamNewItemRow(row);
          if (!mapped.ok) {
            skippedInvalid += 1;
            logEvent(logger, "warn", {
              event: "upstream_new_item_skipped_invalid",
              new_item_id: Number(row.id),
              item_id: mapped.item_id || null,
              reason: mapped.reason,
            });
            continue;
          }
          mappedItems.push(mapped.item);
        }

        if (mappedItems.length === 0) {
          persistCursor({ last_new_item_id: maxNewId });
          logEvent(logger, "warn", {
            event: "upstream_new_items_batch_all_invalid",
            min_new_item_id: minNewId,
            max_new_item_id: maxNewId,
            skipped_invalid: skippedInvalid,
          });
          return {
            ok: true,
            skipped: false,
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_new_item_id: maxNewId,
          };
        }

        if (!hubClient || typeof hubClient.postIngestBatch !== "function") {
          return {
            ok: false,
            skipped: false,
            error: "hub_client_missing",
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_new_item_id: currentNewItemId,
          };
        }

        if (
          !guard.isEnabled() ||
          (typeof guard.isUpstreamPullEnabled === "function" && !guard.isUpstreamPullEnabled())
        ) {
          return {
            ok: true,
            skipped: true,
            reason: guard.isEnabled() ? "upstream_pull_disabled" : "integration_disabled",
            pulled: dedupedRows.length,
            forwarded: 0,
            skipped_invalid: skippedInvalid,
            last_new_item_id: currentNewItemId,
          };
        }

        const batchId = `follow-sell-new-items-${minNewId}-${maxNewId}`;
        const payload = {
          source_origin: "follow_sell",
          batch_id: batchId,
          items: mappedItems,
        };

        const res = await hubClient.postIngestBatch(payload);
        if (res && res.status === 200) {
          persistCursor({ last_new_item_id: maxNewId });
          return {
            ok: true,
            skipped: false,
            status: 200,
            batch_id: batchId,
            pulled: dedupedRows.length,
            forwarded: mappedItems.length,
            skipped_invalid: skippedInvalid,
            last_new_item_id: maxNewId,
            hub_response: res.data,
          };
        }

        logEvent(logger, "error", {
          event: "upstream_new_items_hub_ingest_failed",
          batch_id: batchId,
          status: res?.status || 0,
        });
        return {
          ok: false,
          skipped: false,
          status: res?.status || 0,
          batch_id: batchId,
          error: "hub_ingest_http_error",
          pulled: dedupedRows.length,
          forwarded: 0,
          skipped_invalid: skippedInvalid,
          last_new_item_id: currentNewItemId,
        };
      }

      const snapResult = await processSnapshotChannel();
      const newItemsResult = await processNewItemsChannel();

      const combined = {
        ...snapResult,
        last_new_item_id: cursor.last_new_item_id,
        new_items: newItemsResult,
      };

      if (snapResult.ok && !newItemsResult.ok) {
        combined.ok = false;
        combined.error = newItemsResult.error;
        if (typeof newItemsResult.status === "number") {
          combined.status = newItemsResult.status;
        }
        lastError = newItemsResult.error;
      }

      return combined;
    } catch (err) {
      lastError = "upstream_pull_error";
      logEvent(logger, "error", {
        event: "upstream_pull_error",
        error: String(err?.message || err),
      });
      return {
        ok: false,
        skipped: false,
        error: "upstream_pull_error",
        detail: String(err?.message || err),
        pulled: 0,
        forwarded: 0,
        skipped_invalid: 0,
        last_snap_id: cursor.last_snap_id,
        last_new_item_id: cursor.last_new_item_id,
      };
    } finally {
      inFlight = false;
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    return { stopped: true };
  }

  function getStatus() {
    const pre = checkPreconditions();
    return {
      available: UPSTREAM_SNAPSHOT_API_AVAILABLE,
      running: Boolean(timer),
      skipped: !pre.ok,
      reason: pre.ok ? null : pre.reason,
      sqlite_configured: Boolean(resolvedSqlitePath),
      poll_interval_ms: pollIntervalMs,
      batch_limit: batchLimit,
      last_snap_id: cursor.last_snap_id,
      last_new_item_id: cursor.last_new_item_id,
      last_synced_at: cursor.last_synced_at,
      last_error: lastError,
    };
  }

  return {
    start,
    pullOnce,
    stop,
    getStatus,
  };
}
