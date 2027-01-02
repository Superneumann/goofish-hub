/**
 * hub/src/snapshot-store-sqlite.mjs
 * 基于 Node 22+ 内置 node:sqlite（WAL 模式）的 SnapshotStore 实现（v1.5 第五步）
 *
 * 严格遵循冻结的 5 方法契约 + 幂等 close() 生命周期清理，绝不暴露 loadAll / saveAll 或底层 db：
 *   1. appendBatch(records, options)
 *   2. getDedupeState(itemId)
 *   3. getItemSeries(itemId, sinceMs)
 *   4. getSellerItems(sellerId, sinceMs)
 *   5. pruneBefore(cutoffMs)
 *   6. close()
 *
 * 注意：Node 22.x / 部分 Node 24.x 导入 node:sqlite 时默认向 stderr 输出 ExperimentalWarning，
 * 守护或巡检脚本切勿仅因该告警误判进程异常。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  DEFAULT_DEDUPE_WINDOW_MS,
  FORBIDDEN_KEYS,
  SNAPSHOT_BACKEND_SYMBOL,
  SNAPSHOT_WINDOW_ITEMS_SYMBOL,
  computeNextDedupeState,
  isFiniteNum,
  shouldDedupe,
  toCanonicalRecord,
  toPublicDedupeState,
  toPublicSeriesPoint,
} from "./snapshot-store-common.mjs";

const SCHEMA_VERSION = 2;
const PRUNE_BATCH_LIMIT = 10000;

let cachedDatabaseSync = null;

function loadDatabaseSync() {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite");
    if (!mod || typeof mod.DatabaseSync !== "function") {
      throw new Error("DatabaseSync not exported");
    }
    cachedDatabaseSync = mod.DatabaseSync;
    return cachedDatabaseSync;
  } catch (err) {
    throw new Error(
      `NODE_SQLITE_UNAVAILABLE: 当前 Node.js (${process.version}) 不支持内置 node:sqlite，请升级至 Node.js 22.5+ 或切回 storage.backend="file" (${err?.message || err})`,
    );
  }
}

function parseImagesJson(raw) {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((u) => typeof u === "string" && u.trim() !== "");
    }
  } catch {
    // 忽略损坏 JSON
  }
  return undefined;
}

function rowToState(row) {
  if (!row) return null;
  return {
    first_seen_at: row.first_seen_at,
    last_list_at: row.last_list_at ?? null,
    last_detail_at: row.last_detail_at ?? null,
    last_seller_list_at: row.last_seller_list_at ?? null,
    last_status: row.last_status ?? "unknown",
    last_price: row.last_price ?? null,
    approx_capped: Boolean(row.approx_capped),
    seller_id: row.seller_id ?? null,
    title: row.title ?? "",
    cover_dhash:
      typeof row.cover_dhash === "string" && row.cover_dhash !== "" ? row.cover_dhash : null,
    last_captured_at: row.last_captured_at,
  };
}

function rowToSeriesPoint(row) {
  const out = {
    item_id: row.item_id,
    captured_at: row.captured_at,
    price: row.price ?? null,
    want_cnt: row.want_cnt ?? null,
    browse_cnt: row.browse_cnt ?? null,
    approx_capped: Boolean(row.approx_capped),
    source_kind: row.source_kind,
    source_origin: row.source_origin,
    seller_id: row.seller_id ?? null,
    keyword: row.keyword ?? null,
    title: row.title ?? "",
    status: row.status ?? "unknown",
  };
  const images = parseImagesJson(row.images_json);
  if (images !== undefined) out.images = images;
  if (typeof row.cover_dhash === "string" && row.cover_dhash !== "") {
    out.cover_dhash = row.cover_dhash;
  }
  return out;
}

function ensureColumn(db, tableName, columnName, columnDef) {
  const columns = db.prepare(`PRAGMA table_info("${tableName}")`).all();
  const hasColumn = columns.some((col) => col?.name === columnName);
  if (!hasColumn) {
    db.exec(`ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${columnDef}`);
  }
}

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL,
      seller_id TEXT,
      source_origin TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      keyword TEXT,
      captured_at INTEGER NOT NULL,
      price REAL,
      want_cnt INTEGER,
      browse_cnt INTEGER,
      approx_capped INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      images_json TEXT,
      cover_dhash TEXT DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_item_time
      ON snapshots (item_id, captured_at);
    CREATE INDEX IF NOT EXISTS idx_snapshots_seller_time
      ON snapshots (seller_id, captured_at);
    CREATE INDEX IF NOT EXISTS idx_snapshots_captured_at
      ON snapshots (captured_at);

    CREATE TABLE IF NOT EXISTS item_states (
      item_id TEXT PRIMARY KEY,
      seller_id TEXT,
      first_seen_at INTEGER NOT NULL,
      last_list_at INTEGER,
      last_detail_at INTEGER,
      last_seller_list_at INTEGER,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_price REAL,
      approx_capped INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      cover_dhash TEXT DEFAULT NULL,
      last_captured_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_item_states_seller_seen
      ON item_states (seller_id, first_seen_at);
  `);

  ensureColumn(db, "snapshots", "cover_dhash", "TEXT DEFAULT NULL");
  ensureColumn(db, "item_states", "cover_dhash", "TEXT DEFAULT NULL");

  const verRow = db.prepare("PRAGMA user_version").get();
  const currentVersion = Number(verRow?.user_version ?? 0);
  if (currentVersion < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
}

export class SqliteSnapshotStore {
  #db;
  #closed = false;
  #defaultWindowMs;
  #stmtGetState;
  #stmtInsertSnapshot;
  #stmtUpsertState;
  #stmtGetItemSeries;
  #stmtGetSellerSnapshots;
  #stmtListWindowItemIds;
  #stmtPruneChunk;
  #stmtCountSnapshots;

  constructor({
    dataDir = path.resolve("data/hub"),
    dbPath = null,
    dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
  } = {}) {
    const DatabaseSync = loadDatabaseSync();
    const resolvedDbPath =
      typeof dbPath === "string" && dbPath.trim() !== ""
        ? path.resolve(dbPath)
        : path.join(path.resolve(dataDir), "snapshots.sqlite");

    fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });

    this.#defaultWindowMs =
      Number.isFinite(dedupeWindowMs) && dedupeWindowMs >= 0
        ? dedupeWindowMs
        : DEFAULT_DEDUPE_WINDOW_MS;

    const db = new DatabaseSync(resolvedDbPath);
    this.#db = db;

    try {
      initSchema(db);
      this.#stmtGetState = db.prepare(`
        SELECT
          item_id,
          seller_id,
          first_seen_at,
          last_list_at,
          last_detail_at,
          last_seller_list_at,
          last_status,
          last_price,
          approx_capped,
          title,
          cover_dhash,
          last_captured_at
        FROM item_states
        WHERE item_id = ?
      `);

      this.#stmtInsertSnapshot = db.prepare(`
        INSERT INTO snapshots (
          item_id,
          seller_id,
          source_origin,
          source_kind,
          keyword,
          captured_at,
          price,
          want_cnt,
          browse_cnt,
          approx_capped,
          title,
          status,
          images_json,
          cover_dhash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.#stmtUpsertState = db.prepare(`
        INSERT INTO item_states (
          item_id,
          seller_id,
          first_seen_at,
          last_list_at,
          last_detail_at,
          last_seller_list_at,
          last_status,
          last_price,
          approx_capped,
          title,
          cover_dhash,
          last_captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          seller_id = excluded.seller_id,
          first_seen_at = excluded.first_seen_at,
          last_list_at = excluded.last_list_at,
          last_detail_at = excluded.last_detail_at,
          last_seller_list_at = excluded.last_seller_list_at,
          last_status = excluded.last_status,
          last_price = excluded.last_price,
          approx_capped = excluded.approx_capped,
          title = excluded.title,
          cover_dhash = COALESCE(excluded.cover_dhash, item_states.cover_dhash),
          last_captured_at = excluded.last_captured_at
      `);

      this.#stmtGetItemSeries = db.prepare(`
        SELECT
          item_id,
          seller_id,
          source_origin,
          source_kind,
          keyword,
          captured_at,
          price,
          want_cnt,
          browse_cnt,
          approx_capped,
          title,
          status,
          images_json,
          cover_dhash
        FROM snapshots
        WHERE item_id = ? AND captured_at >= ?
        ORDER BY captured_at ASC, id ASC
      `);

      this.#stmtGetSellerSnapshots = db.prepare(`
        WITH seller_item_ids AS (
          SELECT DISTINCT item_id FROM snapshots WHERE seller_id = ? AND captured_at >= ?
          UNION
          SELECT item_id FROM item_states WHERE seller_id = ?
        )
        SELECT
          s.id,
          s.item_id,
          s.seller_id,
          s.source_origin,
          s.source_kind,
          s.keyword,
          s.captured_at,
          s.price,
          s.want_cnt,
          s.browse_cnt,
          s.approx_capped,
          s.title,
          s.status,
          s.cover_dhash,
          st.first_seen_at AS st_first_seen_at,
          st.last_list_at AS st_last_list_at,
          st.last_detail_at AS st_last_detail_at,
          st.last_seller_list_at AS st_last_seller_list_at,
          st.last_status AS st_last_status,
          st.last_price AS st_last_price,
          st.approx_capped AS st_approx_capped,
          st.title AS st_title,
          st.cover_dhash AS st_cover_dhash
        FROM seller_item_ids ids
        JOIN snapshots s ON s.item_id = ids.item_id AND s.captured_at >= ?
        LEFT JOIN item_states st ON st.item_id = s.item_id
        ORDER BY s.captured_at DESC, s.id DESC
      `);

      this.#stmtPruneChunk = db.prepare(`
        DELETE FROM snapshots
        WHERE id IN (
          SELECT id FROM snapshots WHERE captured_at < ? LIMIT ?
        )
      `);

      this.#stmtListWindowItemIds = db.prepare(`
        SELECT DISTINCT item_id
        FROM snapshots
        WHERE captured_at >= ? AND item_id > ?
        ORDER BY item_id ASC
        LIMIT ?
      `);

      this.#stmtCountSnapshots = db.prepare("SELECT COUNT(*) AS cnt FROM snapshots");
    } catch (err) {
      this.#closed = true;
      try {
        db.close();
      } catch {}
      throw err;
    }

    // 将冻结的 5 方法 + 幂等 close() 绑定为实例自有属性，与文件版契约面保持 100% 一致
    this.appendBatch = this.#appendBatch.bind(this);
    this.getDedupeState = this.#getDedupeState.bind(this);
    this.getItemSeries = this.#getItemSeries.bind(this);
    this.getSellerItems = this.#getSellerItems.bind(this);
    this.pruneBefore = this.#pruneBefore.bind(this);
    this.close = this.#close.bind(this);
    Object.defineProperty(this, SNAPSHOT_BACKEND_SYMBOL, {
      value: "sqlite",
      enumerable: false,
    });
    Object.defineProperty(this, SNAPSHOT_WINDOW_ITEMS_SYMBOL, {
      value: this.#listWindowItemIds.bind(this),
      enumerable: false,
    });
  }

  #listWindowItemIds(sinceMs = 0, { limit = 500, afterItemId = "" } = {}) {
    this.#assertOpen();
    const since = isFiniteNum(sinceMs) ? Math.trunc(sinceMs) : 0;
    const batchLimit = Math.min(2000, Math.max(1, Math.trunc(Number(limit) || 500)));
    const cursor = typeof afterItemId === "string" ? afterItemId : "";
    const rows = this.#stmtListWindowItemIds.all(since, cursor, batchLimit);
    return rows
      .map((r) => (typeof r?.item_id === "string" ? r.item_id : ""))
      .filter((id) => id !== "" && !FORBIDDEN_KEYS.has(id));
  }

  #assertOpen() {
    if (this.#closed) {
      throw new Error("SNAPSHOT_STORE_CLOSED: SqliteSnapshotStore 已经关闭");
    }
  }

  #appendBatch(records, options = {}) {
    this.#assertOpen();
    const windowMs =
      Number.isFinite(options?.dedupeWindowMs) && options.dedupeWindowMs >= 0
        ? options.dedupeWindowMs
        : this.#defaultWindowMs;

    const prepared = [];
    const input = Array.isArray(records) ? records : [];
    for (let i = 0; i < input.length; i += 1) {
      const rec = toCanonicalRecord(input[i]);
      if (rec) {
        prepared.push({ rec, seq: i });
      }
    }

    if (prepared.length === 0) {
      return { accepted: 0, deduped: 0, acceptedRecords: [] };
    }

    // 同批按 captured_at 升序稳定排序，防同批乱序绕过 30 分钟去重窗口
    prepared.sort((a, b) => a.rec.captured_at - b.rec.captured_at || a.seq - b.seq);

    let accepted = 0;
    let deduped = 0;
    const acceptedRecords = [];
    const batchStateCache = new Map();
    const dirtyStates = new Map();

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const { rec } of prepared) {
        let prev;
        if (batchStateCache.has(rec.item_id)) {
          prev = batchStateCache.get(rec.item_id);
        } else {
          prev = rowToState(this.#stmtGetState.get(rec.item_id));
          batchStateCache.set(rec.item_id, prev);
        }

        if (shouldDedupe(prev, rec, windowMs)) {
          deduped += 1;
          continue;
        }

        accepted += 1;
        const nextState = computeNextDedupeState(prev, rec);
        batchStateCache.set(rec.item_id, nextState);
        dirtyStates.set(rec.item_id, nextState);

        this.#stmtInsertSnapshot.run(
          rec.item_id,
          rec.seller_id,
          rec.source_origin,
          rec.source_kind,
          rec.keyword,
          rec.captured_at,
          rec.price,
          rec.want_cnt,
          rec.browse_cnt,
          rec.approx_capped ? 1 : 0,
          rec.title,
          rec.status,
          rec.images !== undefined ? JSON.stringify(rec.images) : null,
          rec.cover_dhash !== undefined ? rec.cover_dhash : null,
        );

        acceptedRecords.push(toPublicSeriesPoint(rec));
      }

      for (const [itemId, st] of dirtyStates.entries()) {
        this.#stmtUpsertState.run(
          itemId,
          st.seller_id,
          st.first_seen_at,
          st.last_list_at,
          st.last_detail_at,
          st.last_seller_list_at,
          st.last_status,
          st.last_price,
          st.approx_capped ? 1 : 0,
          st.title,
          st.cover_dhash ?? null,
          st.last_captured_at,
        );
      }

      this.#db.exec("COMMIT");
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    return { accepted, deduped, acceptedRecords };
  }

  #getDedupeState(itemId) {
    this.#assertOpen();
    if (typeof itemId !== "string" || itemId.trim() === "") return null;
    const key = itemId.trim();
    if (FORBIDDEN_KEYS.has(key)) return null;
    const row = this.#stmtGetState.get(key);
    return toPublicDedupeState(rowToState(row));
  }

  #getItemSeries(itemId, sinceMs = 0) {
    this.#assertOpen();
    if (typeof itemId !== "string" || itemId.trim() === "") return [];
    const key = itemId.trim();
    if (FORBIDDEN_KEYS.has(key)) return [];
    const since = isFiniteNum(sinceMs) ? sinceMs : 0;
    const rows = this.#stmtGetItemSeries.all(key, since);
    return rows.map(rowToSeriesPoint);
  }

  #getSellerItems(sellerId, sinceMs = 0) {
    this.#assertOpen();
    if (typeof sellerId !== "string" || sellerId.trim() === "") return [];
    const key = sellerId.trim();
    if (FORBIDDEN_KEYS.has(key)) return [];
    const since = isFiniteNum(sinceMs) ? sinceMs : 0;

    const rows = this.#stmtGetSellerSnapshots.all(key, since, key, since);
    if (rows.length === 0) return [];

    // rows 已按 captured_at DESC, id DESC 排序：每个 item_id 首条即最新快照
    const byItem = new Map();
    for (const row of rows) {
      let acc = byItem.get(row.item_id);
      if (!acc) {
        acc = {
          latest: row,
          lastSellerListAt: null,
          latestCoverDhash: null,
          latestKeyword: null,
          sourceOrigins: new Set(),
          sourceKinds: new Set(),
        };
        byItem.set(row.item_id, acc);
      }
      if (row.source_kind === "seller_list" && acc.lastSellerListAt === null) {
        acc.lastSellerListAt = row.captured_at;
      }
      if (
        acc.latestCoverDhash === null &&
        typeof row.cover_dhash === "string" &&
        row.cover_dhash !== ""
      ) {
        acc.latestCoverDhash = row.cover_dhash;
      }
      if (
        acc.latestKeyword === null &&
        typeof row.keyword === "string" &&
        row.keyword !== ""
      ) {
        acc.latestKeyword = row.keyword;
      }
      if (typeof row.source_origin === "string" && row.source_origin !== "") {
        acc.sourceOrigins.add(row.source_origin);
      }
      if (typeof row.source_kind === "string" && row.source_kind !== "") {
        acc.sourceKinds.add(row.source_kind);
      }
    }

    const out = [];
    for (const [itemId, acc] of byItem.entries()) {
      const latest = acc.latest;
      const hasState = latest.st_first_seen_at !== null && latest.st_first_seen_at !== undefined;
      const fallbackCoverDhash =
        acc.latestCoverDhash === null &&
        hasState &&
        typeof latest.st_cover_dhash === "string" &&
        latest.st_cover_dhash !== ""
          ? latest.st_cover_dhash
          : null;
      out.push({
        item_id: itemId,
        seller_id: key,
        first_seen_at: hasState ? latest.st_first_seen_at : latest.captured_at,
        last_captured_at: latest.captured_at,
        last_list_at: hasState ? (latest.st_last_list_at ?? null) : null,
        last_detail_at: hasState ? (latest.st_last_detail_at ?? null) : null,
        last_seller_list_at: hasState
          ? (latest.st_last_seller_list_at ?? acc.lastSellerListAt)
          : acc.lastSellerListAt,
        last_status: hasState ? (latest.st_last_status ?? "unknown") : (latest.status ?? "unknown"),
        last_price: hasState ? (latest.st_last_price ?? null) : (latest.price ?? null),
        want_cnt: latest.want_cnt ?? null,
        browse_cnt: latest.browse_cnt ?? null,
        approx_capped: hasState
          ? Boolean(latest.st_approx_capped)
          : Boolean(latest.approx_capped),
        title: (latest.title && latest.title !== "" ? latest.title : (hasState ? (latest.st_title ?? "") : "")),
        source_origin: latest.source_origin || null,
        source_kind: latest.source_kind || null,
        source_origins: Array.from(acc.sourceOrigins),
        source_kinds: Array.from(acc.sourceKinds),
        keyword: acc.latestKeyword,
        cover_dhash: acc.latestCoverDhash ?? fallbackCoverDhash,
      });
    }

    out.sort((a, b) => b.last_captured_at - a.last_captured_at);
    return out;
  }

  #pruneBefore(cutoffMs) {
    this.#assertOpen();
    if (!isFiniteNum(cutoffMs)) {
      throw new TypeError("pruneBefore requires a finite numeric cutoffMs");
    }

    let pruned = 0;
    while (true) {
      this.#db.exec("BEGIN IMMEDIATE");
      let changes = 0;
      try {
        const res = this.#stmtPruneChunk.run(cutoffMs, PRUNE_BATCH_LIMIT);
        changes = Number(res?.changes ?? 0);
        this.#db.exec("COMMIT");
      } catch (err) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {}
        throw err;
      }
      pruned += changes;
      if (changes < PRUNE_BATCH_LIMIT) {
        break;
      }
    }

    if (pruned > 0) {
      try {
        this.#db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // PASSIVE checkpoint 为尽力优化，不阻断清理返回
      }
    }

    const row = this.#stmtCountSnapshots.get();
    const remaining = Number(row?.cnt ?? 0);
    return { pruned, remaining };
  }

  #close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      this.#db.close();
    }
  }
}

export function createSqliteSnapshotStore(options = {}) {
  return new SqliteSnapshotStore(options);
}
