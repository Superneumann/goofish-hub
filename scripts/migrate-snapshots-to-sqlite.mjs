#!/usr/bin/env node
/**
 * scripts/migrate-snapshots-to-sqlite.mjs
 * 单向迁移工具：将现有文件版 SnapshotStore（NDJSON + snapshot-state.json）最近窗口平滑导入 node:sqlite。
 *
 * 特性：
 * - 只读读取源目录，绝不修改或删除任何原始文件（支持随时一键切回 file 后端回滚）
 * - 幂等可重跑：分批（每批 <= 500 条）走 SqliteSnapshotStore.appendBatch 去重写入，并补齐历史 item_states 摘要
 * - 结束时严格调用 close()（触发 WAL TRUNCATE + 句柄释放）并打印统计
 *
 * 用法示例：
 *   node scripts/migrate-snapshots-to-sqlite.mjs
 *   node scripts/migrate-snapshots-to-sqlite.mjs --source-dir data/hub/trends --target data/hub/snapshots.sqlite --window-hours 96 --batch-size 500
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { normalizeSnapshotStatus } from "../hub/src/ingest-contract.mjs";
import {
  DEFAULT_DEDUPE_WINDOW_MS,
  FORBIDDEN_KEYS,
  isFiniteNum,
  toCanonicalRecord,
} from "../hub/src/snapshot-store-common.mjs";
import { createSqliteSnapshotStore } from "../hub/src/snapshot-store-sqlite.mjs";

const SNAPSHOT_FILE_RE = /^snapshots-(\d{4}-\d{2})\.ndjson$/;
const DEFAULT_WINDOW_HOURS = 96;
const MAX_BATCH_SIZE = 500;

function parseArgs(argv) {
  const opts = {
    sourceDir: path.resolve("data/hub/trends"),
    target: path.resolve("data/hub/snapshots.sqlite"),
    windowHours: DEFAULT_WINDOW_HOURS,
    batchSize: MAX_BATCH_SIZE,
    dedupeWindowMin: 30,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--source-dir" && next) {
      opts.sourceDir = path.resolve(next);
      i += 1;
    } else if (arg === "--target" && next) {
      opts.target = path.resolve(next);
      i += 1;
    } else if (arg === "--window-hours" && next !== undefined) {
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`INVALID_ARG: --window-hours 必须为非负数（当前值: ${next}）`);
      }
      opts.windowHours = parsed;
      i += 1;
    } else if (arg === "--batch-size" && next !== undefined) {
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BATCH_SIZE) {
        throw new Error(`INVALID_ARG: --batch-size 必须为 1..${MAX_BATCH_SIZE} 的整数（当前值: ${next}）`);
      }
      opts.batchSize = parsed;
      i += 1;
    } else if (arg === "--dedupe-window-min" && next !== undefined) {
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`INVALID_ARG: --dedupe-window-min 必须为非负数（当前值: ${next}）`);
      }
      opts.dedupeWindowMin = parsed;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`INVALID_ARG: 未知参数 ${arg}`);
    }
  }
  return opts;
}

function readNdjsonRecords(sourceDir, cutoffMs) {
  if (!fs.existsSync(sourceDir)) {
    return { filesScanned: 0, recordsTotal: 0, recordsInWindow: [] };
  }
  const files = fs
    .readdirSync(sourceDir)
    .filter((name) => SNAPSHOT_FILE_RE.test(name))
    .sort();

  let recordsTotal = 0;
  const recordsInWindow = [];

  for (const filename of files) {
    const fullPath = path.join(sourceDir, filename);
    const raw = fs.readFileSync(fullPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const rec = toCanonicalRecord(obj);
        if (!rec) continue;
        recordsTotal += 1;
        if (cutoffMs === null || rec.captured_at >= cutoffMs) {
          recordsInWindow.push(rec);
        }
      } catch {
        // 跳过损坏行（只读不改源文件）
      }
    }
  }

  recordsInWindow.sort((a, b) => a.captured_at - b.captured_at);
  return { filesScanned: files.length, recordsTotal, recordsInWindow };
}

function mergeLegacyItemStates(sourceDir, targetDbPath) {
  const statePath = path.join(sourceDir, "snapshot-state.json");
  if (!fs.existsSync(statePath)) return 0;

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return 0;
  }
  const rawItems =
    parsed && typeof parsed === "object" && parsed.items && typeof parsed.items === "object"
      ? parsed.items
      : {};
  const entries = Object.entries(rawItems);
  if (entries.length === 0) return 0;

  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req("node:sqlite");
  const db = new DatabaseSync(targetDbPath);
  let mergedCount = 0;

  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
    `);
    const stmtMerge = db.prepare(`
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
        cover_dhash = COALESCE(item_states.cover_dhash, excluded.cover_dhash),
        first_seen_at = MIN(item_states.first_seen_at, excluded.first_seen_at),
        seller_id = COALESCE(item_states.seller_id, excluded.seller_id),
        last_list_at = CASE
          WHEN item_states.last_list_at IS NULL THEN excluded.last_list_at
          WHEN excluded.last_list_at IS NULL THEN item_states.last_list_at
          ELSE MAX(item_states.last_list_at, excluded.last_list_at)
        END,
        last_detail_at = CASE
          WHEN item_states.last_detail_at IS NULL THEN excluded.last_detail_at
          WHEN excluded.last_detail_at IS NULL THEN item_states.last_detail_at
          ELSE MAX(item_states.last_detail_at, excluded.last_detail_at)
        END,
        last_seller_list_at = CASE
          WHEN item_states.last_seller_list_at IS NULL THEN excluded.last_seller_list_at
          WHEN excluded.last_seller_list_at IS NULL THEN item_states.last_seller_list_at
          ELSE MAX(item_states.last_seller_list_at, excluded.last_seller_list_at)
        END
    `);

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const [itemId, st] of entries) {
        if (!itemId || FORBIDDEN_KEYS.has(itemId) || !st || typeof st !== "object") continue;
        const lastListAt = isFiniteNum(st.last_list_at) ? Math.trunc(st.last_list_at) : null;
        const lastDetailAt = isFiniteNum(st.last_detail_at) ? Math.trunc(st.last_detail_at) : null;
        const lastSellerListAt = isFiniteNum(st.last_seller_list_at)
          ? Math.trunc(st.last_seller_list_at)
          : null;
        const cands = [lastListAt, lastDetailAt].filter(isFiniteNum);
        const firstSeenAt = isFiniteNum(st.first_seen_at)
          ? Math.trunc(st.first_seen_at)
          : cands.length > 0
            ? Math.min(...cands)
            : 0;
        const lastCapturedAt = cands.length > 0 ? Math.max(...cands) : firstSeenAt;
        const sellerId =
          typeof st.seller_id === "string" &&
          st.seller_id.trim() !== "" &&
          !FORBIDDEN_KEYS.has(st.seller_id.trim())
            ? st.seller_id.trim()
            : null;
        const lastStatus = normalizeSnapshotStatus(st.last_status);
        const lastPrice = isFiniteNum(st.last_price) ? st.last_price : null;
        const approxCapped = st.approx_capped ? 1 : 0;
        const title = typeof st.title === "string" ? st.title.slice(0, 200) : "";
        const coverDhash =
          typeof st.cover_dhash === "string" && st.cover_dhash.trim() !== ""
            ? st.cover_dhash
            : null;

        stmtMerge.run(
          itemId,
          sellerId,
          firstSeenAt,
          lastListAt,
          lastDetailAt,
          lastSellerListAt,
          lastStatus,
          lastPrice,
          approxCapped,
          title,
          coverDhash,
          lastCapturedAt,
        );
        mergedCount += 1;
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }

  return mergedCount;
}

export function migrateSnapshotsToSqlite({
  sourceDir = path.resolve("data/hub/trends"),
  target = path.resolve("data/hub/snapshots.sqlite"),
  windowHours = DEFAULT_WINDOW_HOURS,
  batchSize = MAX_BATCH_SIZE,
  dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
  nowMs = Date.now(),
} = {}) {
  const startedAt = Date.now();
  const safeBatchSize = Math.min(MAX_BATCH_SIZE, Math.max(1, Math.trunc(Number(batchSize) || MAX_BATCH_SIZE)));
  const cutoffMs = windowHours > 0 ? nowMs - windowHours * 3600 * 1000 : null;
  const resolvedSource = path.resolve(sourceDir);
  const resolvedTarget = path.resolve(target);

  const { filesScanned, recordsTotal, recordsInWindow } = readNdjsonRecords(resolvedSource, cutoffMs);

  let accepted = 0;
  let deduped = 0;
  let batches = 0;

  const store = createSqliteSnapshotStore({
    dbPath: resolvedTarget,
    dedupeWindowMs,
  });
  try {
    for (let i = 0; i < recordsInWindow.length; i += safeBatchSize) {
      const chunk = recordsInWindow.slice(i, i + safeBatchSize);
      const res = store.appendBatch(chunk, { dedupeWindowMs });
      accepted += res.accepted;
      deduped += res.deduped;
      batches += 1;
    }
  } finally {
    store.close();
  }

  // 合并历史 snapshot-state.json（保留窗口外已 prune 的 first_seen_at 与摘要，不修改原文件）
  const statesMerged = mergeLegacyItemStates(resolvedSource, resolvedTarget);

  const elapsedMs = Date.now() - startedAt;
  const dbSizeBytes = fs.existsSync(resolvedTarget) ? fs.statSync(resolvedTarget).size : 0;

  return {
    sourceDir: resolvedSource,
    target: resolvedTarget,
    windowHours,
    filesScanned,
    recordsTotal,
    recordsInWindow: recordsInWindow.length,
    batches,
    accepted,
    deduped,
    statesMerged,
    elapsedMs,
    dbSizeBytes,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/migrate-snapshots-to-sqlite.mjs [--source-dir data/hub/trends] [--target data/hub/snapshots.sqlite] [--window-hours 96] [--batch-size 500] [--dedupe-window-min 30]",
    );
    return;
  }

  const stats = migrateSnapshotsToSqlite({
    sourceDir: opts.sourceDir,
    target: opts.target,
    windowHours: opts.windowHours,
    batchSize: opts.batchSize,
    dedupeWindowMs: opts.dedupeWindowMin * 60 * 1000,
  });

  console.log(JSON.stringify({ ok: true, ...stats }, null, 2));
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`[migrate-snapshots-to-sqlite] ${err?.message || err}`);
    process.exit(1);
  }
}
