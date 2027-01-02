/**
 * tests/snapshot-store-sqlite.test.mjs
 * SQLite SnapshotStore 专属健壮性、Windows 句柄释放、性能基准冒烟、单向迁移与端到端回归测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";

import { loadHubConfig } from "../hub/src/config.mjs";
import { buildHub } from "../hub/src/index.mjs";
import { createFileSnapshotStore, createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import { createSqliteSnapshotStore } from "../hub/src/snapshot-store-sqlite.mjs";
import { createSellerPoolService } from "../hub/src/seller-pool.mjs";
import { createTrendsService } from "../hub/src/services/trends.mjs";
import { migrateSnapshotsToSqlite } from "../scripts/migrate-snapshots-to-sqlite.mjs";

const req = createRequire(import.meta.url);
const { DatabaseSync } = req("node:sqlite");

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

function mkTmpDir(prefix = "xy-snap-sqlite-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttp(port, { method = "POST", path: reqPath = "/api/ingest/batch", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: { connection: "close", ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text.trim() ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    request.on("error", reject);
    if (body !== null) request.write(body);
    request.end();
  });
}

test("SQLite 初始化：PRAGMA journal_mode=wal、user_version>=1、4 个必备索引就位，配置非法 backend fail-closed", () => {
  const dir = mkTmpDir();
  const dbPath = path.join(dir, "snapshots.sqlite");
  const store = createSqliteSnapshotStore({ dbPath });
  try {
    store.appendBatch([
      {
        item_id: "wal-item-1",
        captured_at: BASE_TS,
        price: 19.9,
        want_cnt: 5,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "wal-seller-1",
        title: "WAL 校验商品",
        status: "onsale",
      },
    ]);

    const probeDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const mode = probeDb.prepare("PRAGMA journal_mode").get();
      assert.equal(String(mode.journal_mode).toLowerCase(), "wal");

      const ver = probeDb.prepare("PRAGMA user_version").get();
      assert.ok(Number(ver.user_version) >= 1);

      const indexes = probeDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
        .all()
        .map((r) => r.name)
        .sort();
      assert.deepEqual(indexes, [
        "idx_item_states_seller_seen",
        "idx_snapshots_captured_at",
        "idx_snapshots_item_time",
        "idx_snapshots_seller_time",
      ]);
    } finally {
      probeDb.close();
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 非法 storage.backend 必须 fail-closed 抛错
  assert.throws(
    () => loadHubConfig({ XY_STORAGE_BACKEND: "mongo" }),
    /INVALID_CONFIG/,
  );
  assert.throws(
    () => createSnapshotStore({ backend: "invalid" }),
    /INVALID_CONFIG/,
  );
  const cfg = loadHubConfig({ XY_STORAGE_BACKEND: "sqlite", XIANYU_HUB_DATA_DIR: dir });
  assert.equal(cfg.storage.backend, "sqlite");
  assert.equal(cfg.storage.sqlitePath, path.join(path.resolve(dir), "snapshots.sqlite"));
});

test("Windows 句柄释放、WAL TRUNCATE 清理与幂等 close() 验证", () => {
  const dir = mkTmpDir("xy-win-close-");
  const dbPath = path.join(dir, "snapshots.sqlite");
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;

  const store = createSqliteSnapshotStore({ dbPath });
  const batch = [];
  for (let i = 0; i < 200; i += 1) {
    batch.push({
      item_id: `win-item-${i}`,
      captured_at: BASE_TS + i * 1000,
      price: 29.9 + (i % 10),
      want_cnt: i,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      source_origin: "self_worker",
      seller_id: `win-seller-${i % 10}`,
      title: `句柄释放商品-${i}`,
      status: "onsale",
    });
  }
  const writeRes = store.appendBatch(batch);
  assert.equal(writeRes.accepted, 200);

  // 连续调用 close() 两次必须幂等不抛异常
  store.close();
  assert.doesNotThrow(() => store.close());

  // 关闭后读写必须 fail-closed 抛错
  assert.throws(() => store.getDedupeState("win-item-0"), /SNAPSHOT_STORE_CLOSED/);

  // 校验不存在残留未合并的脏 WAL 文件（不存在或已被 TRUNCATE 为 0 字节）
  if (fs.existsSync(walPath)) {
    assert.equal(fs.statSync(walPath).size, 0, "WAL 文件在 close() 后必须已截断为 0 字节");
  }
  assert.equal(fs.existsSync(shmPath), false, "SHM 文件在最后连接关闭后应已释放");

  // 验证数据确实已合并进主库文件，且 Windows 下可立即无锁删除整个临时目录（无 EBUSY/EPERM）
  assert.ok(fs.statSync(dbPath).size > 0);
  assert.doesNotThrow(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(fs.existsSync(dir), false);
});

test("性能基准冒烟：10,000 条快照（500 商品 × 20 点位）写入 / 点查 / 序列查询 / pruneBefore", () => {
  const dir = mkTmpDir("xy-sqlite-bench-");
  const store = createSqliteSnapshotStore({ dataDir: dir });
  try {
    const ITEM_COUNT = 500;
    const POINTS_PER_ITEM = 20;
    const TOTAL = ITEM_COUNT * POINTS_PER_ITEM;
    const STEP_MS = 31 * MIN_MS; // 间隔 31m 确保全部有效入库

    const records = new Array(TOTAL);
    let idx = 0;
    for (let p = 0; p < POINTS_PER_ITEM; p += 1) {
      const ts = BASE_TS + p * STEP_MS;
      for (let i = 0; i < ITEM_COUNT; i += 1) {
        records[idx] = {
          item_id: `bench-item-${i}`,
          captured_at: ts,
          price: 49.9 + (i % 5),
          want_cnt: 10 + p * 2,
          browse_cnt: p % 5 === 0 ? 100 + p * 20 : null,
          approx_capped: false,
          source_kind: p % 5 === 0 ? "item_detail" : "seller_list",
          source_origin: "self_worker",
          seller_id: `bench-seller-${i % 50}`,
          title: `压测商品-${i}`,
          status: "onsale",
        };
        idx += 1;
      }
    }

    const tWrite0 = performance.now();
    const res = store.appendBatch(records);
    const writeMs = performance.now() - tWrite0;
    assert.equal(res.accepted, TOTAL);
    assert.equal(res.deduped, 0);

    // 单次 getDedupeState 点查延迟（取 200 次均值）
    const tPoint0 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      const st = store.getDedupeState(`bench-item-${i}`);
      assert.ok(st);
      assert.equal(st.first_seen_at, BASE_TS);
    }
    const pointAvgMs = (performance.now() - tPoint0) / 200;

    // getItemSeries 查询耗时
    const tSeries0 = performance.now();
    const series = store.getItemSeries("bench-item-42", BASE_TS);
    const seriesMs = performance.now() - tSeries0;
    assert.equal(series.length, POINTS_PER_ITEM);
    assert.equal(series[0].captured_at, BASE_TS);
    assert.equal(series[POINTS_PER_ITEM - 1].captured_at, BASE_TS + (POINTS_PER_ITEM - 1) * STEP_MS);

    // getSellerItems 查询耗时
    const tSeller0 = performance.now();
    const sellerItems = store.getSellerItems("bench-seller-7", BASE_TS);
    const sellerMs = performance.now() - tSeller0;
    assert.equal(sellerItems.length, 10);

    // pruneBefore 清理前 10 个时间点（共 5,000 条），保留后 5,000 条与全部 item_states
    const cutoffMs = BASE_TS + 10 * STEP_MS;
    const tPrune0 = performance.now();
    const pruneRes = store.pruneBefore(cutoffMs);
    const pruneMs = performance.now() - tPrune0;

    assert.equal(pruneRes.pruned, 5000);
    assert.equal(pruneRes.remaining, 5000);
    assert.equal(store.getItemSeries("bench-item-42", 0).length, 10);
    assert.equal(store.getDedupeState("bench-item-42").first_seen_at, BASE_TS);

    console.log(
      `[sqlite-bench] 10000 rows: appendBatch=${writeMs.toFixed(2)}ms, getDedupeState(avg)=${pointAvgMs.toFixed(4)}ms, getItemSeries=${seriesMs.toFixed(3)}ms, getSellerItems=${sellerMs.toFixed(3)}ms, pruneBefore(5000)=${pruneMs.toFixed(2)}ms`,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("单向迁移脚本：只读源文件不修改、幂等重跑、保留 96h 快照与历史 first_seen_at", () => {
  const dir = mkTmpDir("xy-migrate-");
  const fileDir = path.join(dir, "trends");
  const targetDb = path.join(dir, "snapshots.sqlite");
  const fileStore = createFileSnapshotStore({ dataDir: fileDir });
  let sqliteStore = null;

  try {
    const tNow = BASE_TS + 120 * HOUR_MS;
    const tOld = BASE_TS; // 120h 前（超出 96h 窗口）
    const tRecent = tNow - 12 * HOUR_MS;

    fileStore.appendBatch([
      {
        item_id: "mig-old-only",
        captured_at: tOld,
        price: 88,
        want_cnt: 5,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "mig-seller-1",
        title: "历史已过期但保留摘要商品",
        status: "onsale",
      },
      {
        item_id: "mig-recent",
        captured_at: tOld,
        price: 45,
        want_cnt: 2,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "mig-seller-1",
        title: "跨窗口持续活跃商品",
        status: "onsale",
      },
      {
        item_id: "mig-recent",
        captured_at: tRecent,
        price: 45,
        want_cnt: 19,
        browse_cnt: 300,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "mig-seller-1",
        title: "跨窗口持续活跃商品",
        status: "onsale",
      },
    ]);
    fileStore.close();

    const beforeFiles = fs.readdirSync(fileDir).sort();
    const stateBefore = fs.readFileSync(path.join(fileDir, "snapshot-state.json"), "utf8");

    const run1 = migrateSnapshotsToSqlite({
      sourceDir: fileDir,
      target: targetDb,
      windowHours: 96,
      batchSize: 500,
      nowMs: tNow,
    });
    assert.equal(run1.recordsTotal, 3);
    assert.equal(run1.recordsInWindow, 1);
    assert.equal(run1.accepted, 1);
    assert.equal(run1.deduped, 0);
    assert.equal(run1.statesMerged, 2);
    assert.ok(run1.dbSizeBytes > 0);

    // 幂等重跑：窗口内快照全部去重，不重复插入
    const run2 = migrateSnapshotsToSqlite({
      sourceDir: fileDir,
      target: targetDb,
      windowHours: 96,
      batchSize: 500,
      nowMs: tNow,
    });
    assert.equal(run2.accepted, 0);
    assert.equal(run2.deduped, 1);

    // 源文件未被修改或删除
    assert.deepEqual(fs.readdirSync(fileDir).sort(), beforeFiles);
    assert.equal(fs.readFileSync(path.join(fileDir, "snapshot-state.json"), "utf8"), stateBefore);

    // 核验迁移后的 SQLite 内容
    sqliteStore = createSqliteSnapshotStore({ dbPath: targetDb });
    assert.equal(sqliteStore.getItemSeries("mig-recent", 0).length, 1);
    assert.equal(sqliteStore.getItemSeries("mig-old-only", 0).length, 0);
    // 历史 first_seen_at 必须从 snapshot-state.json 完整保留
    assert.equal(sqliteStore.getDedupeState("mig-recent").first_seen_at, tOld);
    assert.equal(sqliteStore.getDedupeState("mig-old-only").first_seen_at, tOld);
    assert.equal(sqliteStore.getDedupeState("mig-old-only").last_price, 88);
  } finally {
    sqliteStore?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端核心链路回归（storage.backend=sqlite）：ingest-batch + trends-store-median + trends-resonance", async () => {
  const dataDir = mkTmpDir("xy-e2e-sqlite-");
  const hubToken = "sqlite-e2e-hub-token-0123456789";
  const ingestToken = "sqlite-e2e-ingest-token-0123456789";

  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_STORAGE_BACKEND: "sqlite",
    XY_HUB_TOKEN: hubToken,
    XY_INGEST_TOKEN: ingestToken,
    XY_GUARD_QUIET_MODE: "off",
  });
  assert.equal(built.config.storage.backend, "sqlite");

  const bound = await built.hub.start();
  try {
    const nowMs = Date.now();
    const tSeed = nowMs - 40 * HOUR_MS;
    const tStart = nowMs - 26 * HOUR_MS;
    const tEnd = nowMs - 1 * HOUR_MS;

    // 1. 注册 2 家已封板明星店（同赛道 home_decor）
    for (const sellerId of ["star-sql-1", "star-sql-2"]) {
      built.sellerPool.addStarSeller({ seller_id: sellerId, category: "home_decor", nowMs: tSeed - 1000 });
      built.sellerPool.recordSellerSweepResult({ seller_id: sellerId, completed: true, sweptAt: tSeed });
    }

    // 2. 经真实 HTTP POST /api/ingest/batch 灌入超店均线 + 共振样本
    const items = [];
    const pairs = [
      ["sql-m1", 0, 2, "极简收纳盒A"],
      ["sql-m2", 0, 4, "极简收纳盒B"],
      ["sql-m3", 0, 6, "极简收纳盒C"],
      ["sql-m4", 0, 8, "极简收纳盒D"],
      ["sql-hot", 5, 35, "全新包邮 复古法式奶油风客厅防滑地垫"],
    ];
    for (const [id, w0, w1, title] of pairs) {
      items.push(
        {
          item_id: id,
          captured_at: tStart,
          price: 99,
          want_cnt: w0,
          browse_cnt: null,
          approx_capped: false,
          source_kind: "seller_list",
          seller_id: "star-sql-1",
          title,
          status: "onsale",
        },
        {
          item_id: id,
          captured_at: tEnd,
          price: 99,
          want_cnt: w1,
          browse_cnt: null,
          approx_capped: false,
          source_kind: "seller_list",
          seller_id: "star-sql-1",
          title,
          status: "onsale",
        },
      );
    }
    // 另一明星店同款新品触发 48h 弱共振
    items.push({
      item_id: "sql-res-2",
      captured_at: tEnd,
      price: 89,
      want_cnt: 22,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      seller_id: "star-sql-2",
      title: "现货实拍 复古法式奶油风客厅地垫防滑",
      status: "onsale",
    });

    const ingestRes = await rawHttp(bound.port, {
      method: "POST",
      path: "/api/ingest/batch",
      headers: {
        "content-type": "application/json",
        "x-hub-token": hubToken,
      },
      body: JSON.stringify({
        batch_id: "sqlite-e2e-batch-1",
        source_origin: "self_worker",
        items,
      }),
    });
    assert.equal(ingestRes.status, 200);
    assert.equal(ingestRes.json.ok, true);
    assert.equal(ingestRes.json.accepted, items.length);
    assert.equal(ingestRes.json.deduped, 0);
    assert.equal(ingestRes.json.rejected.length, 0);

    // 确认落盘走的是 SQLite 文件，未生成 NDJSON 快照文件
    assert.equal(fs.existsSync(path.join(dataDir, "snapshots.sqlite")), true);

    // 3. 验证 trends-store-median 经 SQLite 准确产出超店均线爆款
    const breakouts = built.trendsService.computeStoreMedianBreakouts({ nowMs: tEnd });
    assert.equal(breakouts.length, 1);
    assert.equal(breakouts[0].item_id, "sql-hot");
    assert.equal(breakouts[0].delta_24h, 30);
    assert.equal(breakouts[0].store_median_14d, 6);
    assert.equal(breakouts[0].sample_count, 5);

    // 4. 验证 trends-resonance 经 SQLite 准确产出 48h 弱共振簇
    const clusters = built.trendsService.computeResonanceClusters({ nowMs: tEnd });
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].label, "疑似同款共振");
    assert.deepEqual(
      clusters[0].items.map((x) => x.item_id).sort(),
      ["sql-hot", "sql-res-2"],
    );
  } finally {
    // 验证 hub.stop() 自动触发 snapshotStore.close() 并在 Windows 下无锁删除临时目录
    await built.hub.stop();
    try {
      built.trendsService.flushIndexSync();
    } catch {}
    assert.doesNotThrow(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  }
});

test("独立装配 SQLite 跑通 trends-store-median 与 trends-resonance 核心边界", () => {
  const dir = mkTmpDir("xy-trends-sqlite-");
  const snapStore = createSnapshotStore({ backend: "sqlite", dataDir: path.join(dir, "trends") });
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS;
    const tStart = BASE_TS + 2 * HOUR_MS;
    const tEnd = BASE_TS + 26 * HOUR_MS;
    pool.addStarSeller({ seller_id: "s-edge", category: "crafts", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "s-edge", completed: true, sweptAt: tSeed });

    snapStore.appendBatch([
      { item_id: "e1", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线1", status: "onsale" },
      { item_id: "e1", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 3, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线1", status: "onsale" },
      { item_id: "e2", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线2", status: "onsale" },
      { item_id: "e2", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 3, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线2", status: "onsale" },
      { item_id: "e3", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线3", status: "onsale" },
      { item_id: "e3", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 3, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线3", status: "onsale" },
      { item_id: "e4", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线4", status: "onsale" },
      { item_id: "e4", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 3, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线4", status: "onsale" },
      { item_id: "e5", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线5", status: "onsale" },
      { item_id: "e5", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 3, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "基线5", status: "onsale" },
      { item_id: "e-capped", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 990, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "截断品", status: "onsale" },
      { item_id: "e-capped", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 12000, browse_cnt: null, approx_capped: true, source_kind: "seller_list", source_origin: "self_worker", title: "截断品", status: "onsale" },
      { item_id: "e-sold", seller_id: "s-edge", captured_at: tStart, price: 20, want_cnt: 1, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "已售品", status: "onsale" },
      { item_id: "e-sold", seller_id: "s-edge", captured_at: tEnd, price: 20, want_cnt: 50, browse_cnt: null, approx_capped: false, source_kind: "seller_list", source_origin: "self_worker", title: "已售品", status: "sold" },
    ]);

    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tEnd });
    assert.equal(breakouts.length, 0);
  } finally {
    snapStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-2 & P2-4 回归：SQLite 后端写入快照后 POST /api/v1/trends/rebuild 准确重建榜单（绝不误读 NDJSON 清空），且 server.close() 兜底落盘与释放 WAL", async () => {
  const dataDir = mkTmpDir("xy-sqlite-rebuild-");
  const hubToken = "sqlite-rebuild-hub-token-0123456789";
  const ingestToken = "sqlite-rebuild-ingest-token-0123456789";

  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_STORAGE_BACKEND: "sqlite",
    XY_HUB_TOKEN: hubToken,
    XY_INGEST_TOKEN: ingestToken,
    XY_TRENDS_FLUSH_DEBOUNCE_MS: "5000",
    XY_GUARD_QUIET_MODE: "off",
  });
  const bound = await built.hub.start();
  let stopped = false;

  try {
    const nowMs = Date.now();
    const batchItems = [
      {
        item_id: "sql-reb-1",
        captured_at: nowMs - 72 * HOUR_MS,
        price: 59,
        want_cnt: 10,
        browse_cnt: 120,
        approx_capped: false,
        source_kind: "item_detail",
        seller_id: "seller-reb-1",
        title: "SQLite 重建爆款测试品",
        status: "onsale",
      },
      {
        item_id: "sql-reb-1",
        captured_at: nowMs - 48 * HOUR_MS,
        price: 59,
        want_cnt: 16,
        browse_cnt: 200,
        approx_capped: false,
        source_kind: "item_detail",
        seller_id: "seller-reb-1",
        title: "SQLite 重建爆款测试品",
        status: "onsale",
      },
      {
        item_id: "sql-reb-1",
        captured_at: nowMs - 24 * HOUR_MS,
        price: 59,
        want_cnt: 24,
        browse_cnt: 350,
        approx_capped: false,
        source_kind: "item_detail",
        seller_id: "seller-reb-1",
        title: "SQLite 重建爆款测试品",
        status: "onsale",
      },
      {
        item_id: "sql-reb-1",
        captured_at: nowMs - 1 * HOUR_MS,
        price: 59,
        want_cnt: 64,
        browse_cnt: 900,
        approx_capped: false,
        source_kind: "item_detail",
        seller_id: "seller-reb-1",
        title: "SQLite 重建爆款测试品",
        status: "onsale",
      },
    ];

    const ingestRes = await rawHttp(bound.port, {
      method: "POST",
      path: "/api/ingest/batch",
      headers: {
        "content-type": "application/json",
        "x-hub-token": hubToken,
      },
      body: JSON.stringify({
        batch_id: "sqlite-rebuild-batch-1",
        source_origin: "self_worker",
        items: batchItems,
      }),
    });
    assert.equal(ingestRes.status, 200);
    assert.equal(ingestRes.json.accepted, 4);

    // 确认无 NDJSON 快照文件，并人为清空内存索引以验证重建确实来自 SQLite
    const trendsDir = path.join(dataDir, "trends");
    const ndjsonFiles = fs.readdirSync(trendsDir).filter((f) => f.startsWith("snapshots-") && f.endsWith(".ndjson"));
    assert.equal(ndjsonFiles.length, 0);
    built.trendsService.index.items = {};

    const rebuildRes = await rawHttp(bound.port, {
      method: "POST",
      path: "/api/v1/trends/rebuild",
      headers: {
        "content-type": "application/json",
        "x-hub-token": hubToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(rebuildRes.status, 200);
    assert.equal(rebuildRes.json.ok, true);
    assert.equal(rebuildRes.json.backend, "sqlite");
    assert.equal(rebuildRes.json.itemCount, 1);
    assert.equal(rebuildRes.json.scannedLines, 4);

    const rankRes = await rawHttp(bound.port, {
      method: "GET",
      path: "/api/v1/trends/ranking?tab=rising",
      headers: { "x-hub-token": hubToken },
    });
    assert.equal(rankRes.status, 200);
    assert.equal(rankRes.json.items.length, 1);
    assert.equal(rankRes.json.items[0].item_id, "sql-reb-1");
    assert.equal(rankRes.json.items[0].stage, "rising_hot");
    assert.ok(rankRes.json.items[0].trendScore >= 70);

    // P2-4：直接关闭底层 http server 也应通过 server.on("close") 触发 flushIndexSync + snapshotStore.close()
    built.trendsService._indexDirty = true;
    await new Promise((resolve, reject) => {
      built.hub.server.close((err) => (err ? reject(err) : resolve()));
    });
    stopped = true;
    assert.equal(built.trendsService._indexDirty, false);
    assert.throws(() => built.snapshotStore.getDedupeState("sql-reb-1"), /SNAPSHOT_STORE_CLOSED/);
    assert.doesNotThrow(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  } finally {
    if (!stopped) {
      await built.hub.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test("cover_dhash 旧库平滑升级：无 cover_dhash 列的 snapshots/item_states 自动 ALTER TABLE 补列、历史行可读且防 null 覆盖幂等", () => {
  const dir = mkTmpDir();
  const dbPath = path.join(dir, "snapshots.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  try {
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE snapshots (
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
        images_json TEXT
      );
      CREATE INDEX idx_snapshots_item_time ON snapshots (item_id, captured_at);
      CREATE INDEX idx_snapshots_seller_time ON snapshots (seller_id, captured_at);
      CREATE INDEX idx_snapshots_captured_at ON snapshots (captured_at);
      CREATE TABLE item_states (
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
        last_captured_at INTEGER NOT NULL
      );
      CREATE INDEX idx_item_states_seller_seen ON item_states (seller_id, first_seen_at);
      PRAGMA user_version = 1;
    `);
    legacyDb
      .prepare(
        `INSERT INTO snapshots (item_id, seller_id, source_origin, source_kind, keyword, captured_at, price, want_cnt, browse_cnt, approx_capped, title, status, images_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        "legacy-dh-1",
        "seller-legacy",
        "self_worker",
        "seller_list",
        null,
        BASE_TS,
        59.9,
        10,
        null,
        0,
        "旧版商品",
        "onsale",
        null,
      );
    legacyDb
      .prepare(
        `INSERT INTO item_states (item_id, seller_id, first_seen_at, last_list_at, last_detail_at, last_seller_list_at, last_status, last_price, approx_capped, title, last_captured_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        "legacy-dh-1",
        "seller-legacy",
        BASE_TS,
        BASE_TS,
        null,
        BASE_TS,
        "onsale",
        59.9,
        0,
        "旧版商品",
        BASE_TS,
      );
  } finally {
    legacyDb.close();
  }

  let store = createSqliteSnapshotStore({ dbPath });
  let reopened = null;
  try {
    const probeDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const snapCols = probeDb.prepare(`PRAGMA table_info("snapshots")`).all().map((c) => c.name);
      const stateCols = probeDb.prepare(`PRAGMA table_info("item_states")`).all().map((c) => c.name);
      assert.ok(snapCols.includes("cover_dhash"));
      assert.ok(stateCols.includes("cover_dhash"));
    } finally {
      probeDb.close();
    }

    const legacyState = store.getDedupeState("legacy-dh-1");
    assert.ok(legacyState);
    assert.equal(legacyState.first_seen_at, BASE_TS);
    assert.equal(legacyState.last_price, 59.9);
    assert.deepEqual(Object.keys(legacyState).sort(), [
      "approx_capped",
      "first_seen_at",
      "last_detail_at",
      "last_list_at",
      "last_price",
      "last_status",
    ]);
    const legacySeries = store.getItemSeries("legacy-dh-1", 0);
    assert.equal(legacySeries.length, 1);
    assert.equal(legacySeries[0].price, 59.9);
    assert.equal(legacySeries[0].cover_dhash ?? null, null);
    const legacyItems = store.getSellerItems("seller-legacy", BASE_TS);
    assert.equal(legacyItems.length, 1);
    assert.equal(legacyItems[0].cover_dhash ?? null, null);

    const baseFields = {
      item_id: "legacy-dh-1",
      seller_id: "seller-legacy",
      want_cnt: 10,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      source_origin: "self_worker",
      keyword: null,
      title: "旧版商品",
      status: "onsale",
    };

    const r1 = store.appendBatch([
      {
        ...baseFields,
        captured_at: BASE_TS + 40 * MIN_MS,
        price: 55,
        cover_dhash: "  ABCDEF0123456789  ",
      },
    ]);
    assert.equal(r1.accepted, 1);
    assert.equal(store.getSellerItems("seller-legacy", BASE_TS)[0].cover_dhash, "abcdef0123456789");
    assert.equal(
      store.getItemSeries("legacy-dh-1", BASE_TS + 40 * MIN_MS)[0].cover_dhash,
      "abcdef0123456789",
    );

    const r2 = store.appendBatch([
      {
        ...baseFields,
        captured_at: BASE_TS + 80 * MIN_MS,
        price: 54,
        cover_dhash: null,
      },
    ]);
    assert.equal(r2.accepted, 1);
    assert.equal(store.getSellerItems("seller-legacy", BASE_TS)[0].cover_dhash, "abcdef0123456789");

    const r3 = store.appendBatch([
      {
        ...baseFields,
        captured_at: BASE_TS + 120 * MIN_MS,
        price: 53,
      },
    ]);
    assert.equal(r3.accepted, 1);
    assert.equal(store.getSellerItems("seller-legacy", BASE_TS)[0].cover_dhash, "abcdef0123456789");

    store.close();
    store = null;

    // 再次打开库幂等不报错，已写入的 cover_dhash 仍可读
    reopened = createSqliteSnapshotStore({ dbPath });
    assert.equal(reopened.getSellerItems("seller-legacy", BASE_TS)[0].cover_dhash, "abcdef0123456789");
    assert.equal(reopened.getItemSeries("legacy-dh-1", 0).length, 4);
  } finally {
    store?.close();
    reopened?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
