/**
 * hub/src/snapshot-store.mjs
 * 面向查询的 SnapshotStore 冻结契约实现（v1.5 第一步 / 第二步）
 *
 * 严格冻结 5 个查询与写入方法（绝不暴露 loadAll() / saveAll()）：
 *   1. appendBatch(records, options)
 *   2. getDedupeState(itemId)
 *   3. getItemSeries(itemId, sinceMs)
 *   4. getSellerItems(sellerId, sinceMs)
 *   5. pruneBefore(cutoffMs)
 *
 * 底层实现：轻量月度 NDJSON + 原子落盘状态索引（snapshot-state.json），
 * 第五步可零上层改动替换为 Node 22+ 内置 node:sqlite。
 */

import fs from "node:fs";
import path from "node:path";
import {
  DETAIL_SOURCE_KIND,
  normalizeSnapshotStatus,
} from "./ingest-contract.mjs";
import {
  DEFAULT_DEDUPE_WINDOW_MS,
  FORBIDDEN_KEYS,
  SNAPSHOT_BACKEND_SYMBOL,
  computeNextDedupeState,
  isFiniteNum,
  shouldDedupe,
  toCanonicalRecord,
  toPublicDedupeState,
  toPublicSeriesPoint,
} from "./snapshot-store-common.mjs";
import { createSqliteSnapshotStore } from "./snapshot-store-sqlite.mjs";
import { normalizeDhash } from "./text-utils.mjs";

const SNAPSHOT_FILE_RE = /^snapshots-(\d{4}-\d{2})\.ndjson$/;

function utcMonthStr(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 7);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeFileAtomicSync(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const delays = [50, 150, 400];
  for (let i = 0; i <= delays.length; i += 1) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      if ((err?.code === "EPERM" || err?.code === "EBUSY") && i < delays.length) {
        sleepSync(delays[i]);
        continue;
      }
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
  }
}

export function createFileSnapshotStore({
  dataDir = path.resolve("data/hub/trends"),
  dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
} = {}) {
  const resolvedDir = path.resolve(dataDir);
  const defaultWindowMs =
    Number.isFinite(dedupeWindowMs) && dedupeWindowMs >= 0
      ? dedupeWindowMs
      : DEFAULT_DEDUPE_WINDOW_MS;
  const statePath = path.join(resolvedDir, "snapshot-state.json");

  fs.mkdirSync(resolvedDir, { recursive: true });

  // 内部内存索引（使用 Map 天然隔离 __proto__ / constructor 等原型键）
  const dedupeStates = new Map();
  const seriesByItem = new Map();
  const itemsBySeller = new Map();

  function linkSellerItem(sellerId, itemId) {
    if (!sellerId) return;
    let set = itemsBySeller.get(sellerId);
    if (!set) {
      set = new Set();
      itemsBySeller.set(sellerId, set);
    }
    set.add(itemId);
  }

  function updateDedupeStateInMemory(rec) {
    const itemId = rec.item_id;
    const prev = dedupeStates.get(itemId) || null;
    const next = computeNextDedupeState(prev, rec);
    dedupeStates.set(itemId, next);
    if (rec.seller_id) linkSellerItem(rec.seller_id, itemId);
    return next;
  }

  function insertSeriesRecord(rec) {
    let arr = seriesByItem.get(rec.item_id);
    if (!arr) {
      arr = [];
      seriesByItem.set(rec.item_id, arr);
    }
    if (arr.length === 0 || arr[arr.length - 1].captured_at <= rec.captured_at) {
      arr.push(rec);
    } else {
      let lo = 0;
      let hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid].captured_at <= rec.captured_at) lo = mid + 1;
        else hi = mid;
      }
      arr.splice(lo, 0, rec);
    }
    if (rec.seller_id) linkSellerItem(rec.seller_id, rec.item_id);
  }

  function persistStateSync() {
    const itemsObj = Object.create(null);
    for (const [itemId, st] of dedupeStates.entries()) {
      if (FORBIDDEN_KEYS.has(itemId)) continue;
      itemsObj[itemId] = {
        first_seen_at: st.first_seen_at,
        last_list_at: st.last_list_at,
        last_detail_at: st.last_detail_at,
        last_seller_list_at: st.last_seller_list_at ?? null,
        last_status: st.last_status,
        last_price: st.last_price,
        approx_capped: Boolean(st.approx_capped),
        seller_id: st.seller_id ?? null,
        title: st.title ?? "",
        cover_dhash: st.cover_dhash ?? null,
      };
    }
    const payload = {
      schema_version: 1,
      updated_at: new Date().toISOString(),
      items: itemsObj,
    };
    writeFileAtomicSync(statePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  function hydrateFromDisk() {
    // 1. 先加载持久化的 snapshot-state.json（即使原始点已 pruneBefore 仍保留去重摘要）
    if (fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
        const rawItems =
          parsed && typeof parsed === "object" && parsed.items && typeof parsed.items === "object"
            ? parsed.items
            : {};
        for (const [itemId, st] of Object.entries(rawItems)) {
          if (!itemId || FORBIDDEN_KEYS.has(itemId) || !st || typeof st !== "object") continue;
          const normalized = {
            first_seen_at: isFiniteNum(st.first_seen_at) ? st.first_seen_at : null,
            last_list_at: isFiniteNum(st.last_list_at) ? st.last_list_at : null,
            last_detail_at: isFiniteNum(st.last_detail_at) ? st.last_detail_at : null,
            last_seller_list_at: isFiniteNum(st.last_seller_list_at)
              ? st.last_seller_list_at
              : null,
            last_status: normalizeSnapshotStatus(st.last_status),
            last_price: isFiniteNum(st.last_price) ? st.last_price : null,
            approx_capped: Boolean(st.approx_capped),
            seller_id:
              typeof st.seller_id === "string" && st.seller_id.trim() !== ""
                ? st.seller_id.trim()
                : null,
            title: typeof st.title === "string" ? st.title : "",
            cover_dhash:
              typeof st.cover_dhash === "string" && st.cover_dhash.trim() !== ""
                ? normalizeDhash(st.cover_dhash) ?? st.cover_dhash.trim()
                : null,
          };
          if (normalized.first_seen_at === null) {
            const cands = [normalized.last_list_at, normalized.last_detail_at].filter(isFiniteNum);
            normalized.first_seen_at = cands.length > 0 ? Math.min(...cands) : 0;
          }
          dedupeStates.set(itemId, normalized);
          if (normalized.seller_id) linkSellerItem(normalized.seller_id, itemId);
        }
      } catch {
        // 状态文件损坏时降级从 NDJSON 重建
      }
    }

    // 2. 扫描月度 snapshots-*.ndjson 恢复序列索引并补全缺失的去重态
    let entries = [];
    try {
      entries = fs.readdirSync(resolvedDir).filter((name) => SNAPSHOT_FILE_RE.test(name)).sort();
    } catch {
      entries = [];
    }

    const loadedRecords = [];
    for (const filename of entries) {
      const fullPath = path.join(resolvedDir, filename);
      let rawText;
      try {
        rawText = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      const lines = rawText.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          const rec = toCanonicalRecord(obj);
          if (rec) loadedRecords.push(rec);
        } catch {
          // 跳过半行损坏 JSON
        }
      }
    }

    loadedRecords.sort((a, b) => a.captured_at - b.captured_at);
    for (const rec of loadedRecords) {
      insertSeriesRecord(rec);
      const existing = dedupeStates.get(rec.item_id);
      if (!existing) {
        updateDedupeStateInMemory(rec);
        continue;
      }
      // 崩溃恢复：若 NDJSON 中存在晚于持久化 snapshot-state.json 的新点或更早首见点，继续合并回放
      const isDetail = rec.source_kind === DETAIL_SOURCE_KIND;
      const newerThanState = isDetail
        ? existing.last_detail_at === null || rec.captured_at > existing.last_detail_at
        : existing.last_list_at === null || rec.captured_at > existing.last_list_at;
      const earlierFirstSeen = existing.first_seen_at === null || rec.captured_at < existing.first_seen_at;
      const missingDhash = !existing.cover_dhash && Boolean(rec.cover_dhash);
      if (newerThanState || earlierFirstSeen || missingDhash) {
        updateDedupeStateInMemory(rec);
      }
    }
  }

  hydrateFromDisk();

  /**
   * 1. appendBatch(records, options)
   * - 内部按 captured_at 升序稳定排序，逐条校验并实时更新内存去重态（防同批绕过 30 分钟去重）
   * - 仅将通过去重或穿透的记录写入月度 NDJSON 并原子持久化状态索引
   */
  function appendBatch(records, options = {}) {
    const windowMs =
      Number.isFinite(options?.dedupeWindowMs) && options.dedupeWindowMs >= 0
        ? options.dedupeWindowMs
        : defaultWindowMs;

    const prepared = [];
    const input = Array.isArray(records) ? records : [];
    for (let i = 0; i < input.length; i += 1) {
      const rec = toCanonicalRecord(input[i]);
      if (rec) {
        prepared.push({ rec, seq: i });
      }
    }

    // 关键：同批按 captured_at 升序稳定排序，防同批乱序绕过去重窗口
    prepared.sort((a, b) => a.rec.captured_at - b.rec.captured_at || a.seq - b.seq);

    let accepted = 0;
    let deduped = 0;
    const acceptedRecords = [];
    const toAppendByMonth = new Map();

    for (const { rec } of prepared) {
      const prev = dedupeStates.get(rec.item_id) || null;
      if (shouldDedupe(prev, rec, windowMs)) {
        deduped += 1;
        continue;
      }

      accepted += 1;
      updateDedupeStateInMemory(rec);
      insertSeriesRecord(rec);
      acceptedRecords.push(toPublicSeriesPoint(rec));

      const month = utcMonthStr(rec.captured_at);
      let lines = toAppendByMonth.get(month);
      if (!lines) {
        lines = [];
        toAppendByMonth.set(month, lines);
      }
      lines.push(JSON.stringify(rec));
    }

    if (accepted > 0) {
      fs.mkdirSync(resolvedDir, { recursive: true });
      for (const [month, lines] of toAppendByMonth.entries()) {
        const filePath = path.join(resolvedDir, `snapshots-${month}.ndjson`);
        fs.appendFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
      }
      persistStateSync();
    }

    return { accepted, deduped, acceptedRecords };
  }

  /**
   * 2. getDedupeState(itemId)
   * 返回 { first_seen_at, last_list_at, last_detail_at, last_status, last_price, approx_capped } 或 null
   */
  function getDedupeState(itemId) {
    if (typeof itemId !== "string" || itemId.trim() === "") return null;
    const key = itemId.trim();
    if (FORBIDDEN_KEYS.has(key)) return null;
    const state = dedupeStates.get(key);
    return toPublicDedupeState(state);
  }

  /**
   * 3. getItemSeries(itemId, sinceMs)
   * 按 captured_at 升序返回单品在 sinceMs 及之后的快照序列
   */
  function getItemSeries(itemId, sinceMs = 0) {
    if (typeof itemId !== "string" || itemId.trim() === "") return [];
    const key = itemId.trim();
    if (FORBIDDEN_KEYS.has(key)) return [];
    const arr = seriesByItem.get(key);
    if (!arr || arr.length === 0) return [];
    const since = isFiniteNum(sinceMs) ? sinceMs : 0;
    const result = [];
    for (const rec of arr) {
      if (rec.captured_at >= since) {
        result.push(toPublicSeriesPoint(rec));
      }
    }
    return result;
  }

  /**
   * 4. getSellerItems(sellerId, sinceMs)
   * 返回指定卖家在窗口内活跃商品摘要及各自 first_seen_at
   */
  function getSellerItems(sellerId, sinceMs = 0) {
    if (typeof sellerId !== "string" || sellerId.trim() === "") return [];
    const key = sellerId.trim();
    if (FORBIDDEN_KEYS.has(key)) return [];
    const itemSet = itemsBySeller.get(key);
    if (!itemSet || itemSet.size === 0) return [];

    const since = isFiniteNum(sinceMs) ? sinceMs : 0;
    const out = [];

    for (const itemId of itemSet.values()) {
      const series = seriesByItem.get(itemId) || [];
      let latest = null;
      let lastSellerListAt = null;
      let latestCoverDhash = null;
      let latestKeyword = null;
      const sourceOrigins = new Set();
      const sourceKinds = new Set();
      for (let i = series.length - 1; i >= 0; i -= 1) {
        const rec = series[i];
        if (rec.captured_at < since) break;
        if (!latest) latest = rec;
        if (rec.source_kind === "seller_list" && lastSellerListAt === null) {
          lastSellerListAt = rec.captured_at;
        }
        if (latestCoverDhash === null && typeof rec.cover_dhash === "string" && rec.cover_dhash !== "") {
          latestCoverDhash = rec.cover_dhash;
        }
        if (latestKeyword === null && typeof rec.keyword === "string" && rec.keyword !== "") {
          latestKeyword = rec.keyword;
        }
        if (typeof rec.source_origin === "string" && rec.source_origin !== "") {
          sourceOrigins.add(rec.source_origin);
        }
        if (typeof rec.source_kind === "string" && rec.source_kind !== "") {
          sourceKinds.add(rec.source_kind);
        }
      }
      if (!latest) continue;
      const state = dedupeStates.get(itemId);
      if (latestCoverDhash === null) {
        latestCoverDhash =
          state && typeof state.cover_dhash === "string" && state.cover_dhash !== ""
            ? state.cover_dhash
            : null;
      }
      out.push({
        item_id: itemId,
        seller_id: key,
        first_seen_at: state ? state.first_seen_at : latest.captured_at,
        last_captured_at: latest.captured_at,
        last_list_at: state ? state.last_list_at : null,
        last_detail_at: state ? state.last_detail_at : null,
        last_seller_list_at: state ? (state.last_seller_list_at ?? lastSellerListAt) : lastSellerListAt,
        last_status: state ? state.last_status : latest.status,
        last_price: state ? state.last_price : latest.price,
        want_cnt: latest.want_cnt,
        browse_cnt: latest.browse_cnt,
        approx_capped: state ? Boolean(state.approx_capped) : Boolean(latest.approx_capped),
        title: latest.title || (state ? state.title : ""),
        source_origin: latest.source_origin || null,
        source_kind: latest.source_kind || null,
        source_origins: Array.from(sourceOrigins),
        source_kinds: Array.from(sourceKinds),
        keyword: latestKeyword,
        cover_dhash: latestCoverDhash,
      });
    }

    out.sort((a, b) => b.last_captured_at - a.last_captured_at);
    return out;
  }

  /**
   * 5. pruneBefore(cutoffMs)
   * 清理 captured_at < cutoffMs 的过期原始快照点位，保留单品最新去重状态摘要
   */
  function pruneBefore(cutoffMs) {
    if (!isFiniteNum(cutoffMs)) {
      throw new TypeError("pruneBefore requires a finite numeric cutoffMs");
    }

    let pruned = 0;
    let remaining = 0;
    const keptByMonth = new Map();

    for (const [itemId, arr] of seriesByItem.entries()) {
      const kept = [];
      for (const rec of arr) {
        if (rec.captured_at < cutoffMs) {
          pruned += 1;
        } else {
          kept.push(rec);
          remaining += 1;
          const m = utcMonthStr(rec.captured_at);
          let lines = keptByMonth.get(m);
          if (!lines) {
            lines = [];
            keptByMonth.set(m, lines);
          }
          lines.push(rec);
        }
      }
      if (kept.length > 0) {
        seriesByItem.set(itemId, kept);
      } else {
        seriesByItem.delete(itemId);
      }
    }

    // 重写受影响的月度 NDJSON 文件（保留未受影响的新点，删除清空的旧月文件）
    let existingFiles = [];
    try {
      existingFiles = fs.readdirSync(resolvedDir).filter((name) => SNAPSHOT_FILE_RE.test(name));
    } catch {
      existingFiles = [];
    }

    for (const filename of existingFiles) {
      const m = SNAPSHOT_FILE_RE.exec(filename)?.[1];
      if (!m) continue;
      const fullPath = path.join(resolvedDir, filename);
      const recs = keptByMonth.get(m);
      if (!recs || recs.length === 0) {
        try {
          fs.unlinkSync(fullPath);
        } catch {}
      } else {
        recs.sort((a, b) => a.captured_at - b.captured_at);
        const content = `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`;
        writeFileAtomicSync(fullPath, content);
      }
    }

    // 确保去重状态摘要已落盘（即使原始点被清空，重启后仍能保留最新摘要）
    if (dedupeStates.size > 0) {
      persistStateSync();
    }

    return { pruned, remaining };
  }

  function close() {
    // 文件版每次写入已原子同步落盘，close() 保持幂等无操作以对齐生命周期契约
  }

  // 严格仅暴露冻结的 5 个查询与写入方法 + 幂等 close()（绝不暴露 loadAll / saveAll）
  const api = {
    appendBatch,
    getDedupeState,
    getItemSeries,
    getSellerItems,
    pruneBefore,
    close,
  };
  Object.defineProperty(api, SNAPSHOT_BACKEND_SYMBOL, {
    value: "file",
    enumerable: false,
  });
  return api;
}

/**
 * SnapshotStore 统一装配工厂：支持 backend="file" | "sqlite" 无缝切换
 */
export function createSnapshotStore(options = {}) {
  const rawBackend = options?.backend ?? "file";
  const backend = typeof rawBackend === "string" ? rawBackend.trim().toLowerCase() : "";
  if (backend === "file") {
    return createFileSnapshotStore(options);
  }
  if (backend === "sqlite") {
    return createSqliteSnapshotStore(options);
  }
  throw new Error(`INVALID_CONFIG: 不支持的 SnapshotStore backend "${rawBackend}"（仅允许 file 或 sqlite）`);
}
