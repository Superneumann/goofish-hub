/**
 * tests/trends-store-median.test.mjs
 * 新品超店均线（store_median_breakout）与去噪护栏（browse_cnt=null / approx_capped / sold/off）测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSellerPoolService } from "../hub/src/seller-pool.mjs";
import { createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import { createTrendsService, evaluateItemTrend } from "../hub/src/services/trends.mjs";

const HOUR_MS = 3600 * 1000;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xy-store-median-"));
}

function makeNewItemPair({ itemId, sellerId, title, tStart, tEnd, wantStart, wantEnd, status = "onsale", approxCapped = false }) {
  return [
    {
      item_id: itemId,
      captured_at: tStart,
      price: 49.9,
      want_cnt: wantStart,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      source_origin: "self_worker",
      seller_id: sellerId,
      title,
      status: "onsale",
    },
    {
      item_id: itemId,
      captured_at: tEnd,
      price: 49.9,
      want_cnt: wantEnd,
      browse_cnt: null,
      approx_capped: approxCapped,
      source_kind: "seller_list",
      source_origin: "self_worker",
      seller_id: sellerId,
      title,
      status,
    },
  ];
}

test("browse_cnt: null 场景下趋势斜率、加速度与 24h 增量计算无 NaN 且无假暴跌", () => {
  const res = evaluateItemTrend([
    { ts: BASE_TS, price: 59, wantCnt: 10, browseCnt: null, status: "onsale" },
    { ts: BASE_TS + 24 * HOUR_MS, price: 59, wantCnt: 16, browseCnt: null, status: "onsale" },
    { ts: BASE_TS + 48 * HOUR_MS, price: 59, wantCnt: 24, browseCnt: null, status: "onsale" },
    { ts: BASE_TS + 72 * HOUR_MS, price: 59, wantCnt: 48, browseCnt: null, status: "onsale" },
  ]);

  assert.equal(Number.isNaN(res.projDelta24), false);
  assert.equal(Number.isNaN(res.accel), false);
  assert.equal(Number.isNaN(res.trendScore), false);
  assert.equal(res.projDelta24, 24);
  assert.ok(res.accel > 1.5);
  assert.equal(res.wbr24, null);
  assert.equal(res.stage, "rising_hot");
  assert.ok(res.flags.includes("browse_missing"));
});

test("小样本防误报（sample_count=4 < 5 不触发）；样本达标（>=5）且超过 2 倍中位数准确触发并输出可解释字段", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS;
    const tStart = BASE_TS + 2 * HOUR_MS;
    const tEnd = BASE_TS + 26 * HOUR_MS;

    // 店铺 A：只有 4 款新品样本（< 5），即便第 4 款 delta_24h 极高也不触发
    pool.addStarSeller({ seller_id: "seller-small", category: "home", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "seller-small", completed: true, sweptAt: tSeed });

    // 店铺 B：有 5 款新品样本（delta_24h 分别为 2, 4, 6, 8, 25 -> 中位数 6，25 > 6 * 2.0）
    pool.addStarSeller({ seller_id: "seller-ready", category: "home", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "seller-ready", completed: true, sweptAt: tSeed });

    const batch = [
      ...makeNewItemPair({ itemId: "sm-1", sellerId: "seller-small", title: "小样本1", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "sm-2", sellerId: "seller-small", title: "小样本2", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "sm-3", sellerId: "seller-small", title: "小样本3", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "sm-hot", sellerId: "seller-small", title: "小样本暴涨", tStart, tEnd, wantStart: 1, wantEnd: 51 }),

      ...makeNewItemPair({ itemId: "rd-1", sellerId: "seller-ready", title: "达标1", tStart, tEnd, wantStart: 0, wantEnd: 2 }),
      ...makeNewItemPair({ itemId: "rd-2", sellerId: "seller-ready", title: "达标2", tStart, tEnd, wantStart: 0, wantEnd: 4 }),
      ...makeNewItemPair({ itemId: "rd-3", sellerId: "seller-ready", title: "达标3", tStart, tEnd, wantStart: 0, wantEnd: 6 }),
      ...makeNewItemPair({ itemId: "rd-4", sellerId: "seller-ready", title: "达标4", tStart, tEnd, wantStart: 0, wantEnd: 8 }),
      ...makeNewItemPair({ itemId: "rd-hot", sellerId: "seller-ready", title: "达标爆款", tStart, tEnd, wantStart: 5, wantEnd: 30 }),
    ];
    snapStore.appendBatch(batch);

    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tEnd });
    assert.equal(breakouts.length, 1);
    const hit = breakouts[0];
    assert.equal(hit.item_id, "rd-hot");
    assert.equal(hit.breakout, true);
    assert.equal(hit.delta_24h, 25);
    assert.equal(hit.store_median_14d, 6);
    assert.equal(hit.sample_count, 5);
    assert.equal(hit.breakout_ratio, 4.17);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("median_14d === 0 零中位数边界：delta_24h 低于 min_breakout_delta 不误报，达到下限时触发", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS;
    const tStart = BASE_TS + 2 * HOUR_MS;
    const tEnd = BASE_TS + 26 * HOUR_MS;

    pool.addStarSeller({ seller_id: "seller-zero-med", category: "crafts", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "seller-zero-med", completed: true, sweptAt: tSeed });

    // 6 款新品：delta_24h 分别为 [0, 0, 0, 0, 1, 6] -> median_14d === 0
    // 默认 minBreakoutDelta = 5：delta=1 不得误报，delta=6 必须触发
    const batch = [
      ...makeNewItemPair({ itemId: "z-1", sellerId: "seller-zero-med", title: "零增1", tStart, tEnd, wantStart: 2, wantEnd: 2 }),
      ...makeNewItemPair({ itemId: "z-2", sellerId: "seller-zero-med", title: "零增2", tStart, tEnd, wantStart: 2, wantEnd: 2 }),
      ...makeNewItemPair({ itemId: "z-3", sellerId: "seller-zero-med", title: "零增3", tStart, tEnd, wantStart: 2, wantEnd: 2 }),
      ...makeNewItemPair({ itemId: "z-4", sellerId: "seller-zero-med", title: "零增4", tStart, tEnd, wantStart: 2, wantEnd: 2 }),
      ...makeNewItemPair({ itemId: "z-small", sellerId: "seller-zero-med", title: "微增1", tStart, tEnd, wantStart: 2, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "z-hit", sellerId: "seller-zero-med", title: "达标6", tStart, tEnd, wantStart: 2, wantEnd: 8 }),
    ];
    snapStore.appendBatch(batch);

    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tEnd });
    assert.deepEqual(
      breakouts.map((b) => b.item_id),
      ["z-hit"],
    );
    assert.equal(breakouts[0].store_median_14d, 0);
    assert.equal(breakouts[0].delta_24h, 6);
    assert.equal(breakouts[0].breakout_ratio, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("approx_capped: true 截断态商品不因跨档跳变触发假 accel 冲榜；sold/off 商品自动过滤", () => {
  // 1. evaluateItemTrend：从 990 -> 1000 -> 12000 (1.2万+ 截断态) 不得触发 accel 极值与 rising_hot
  const cappedEval = evaluateItemTrend([
    { ts: BASE_TS, price: 89, wantCnt: 950, browseCnt: null, approx_capped: false, status: "onsale" },
    { ts: BASE_TS + 24 * HOUR_MS, price: 89, wantCnt: 980, browseCnt: null, approx_capped: false, status: "onsale" },
    { ts: BASE_TS + 48 * HOUR_MS, price: 89, wantCnt: 999, browseCnt: null, approx_capped: true, status: "onsale" },
    { ts: BASE_TS + 72 * HOUR_MS, price: 89, wantCnt: 12000, browseCnt: null, approx_capped: true, status: "onsale" },
  ]);
  assert.equal(cappedEval.accel, null);
  assert.notEqual(cappedEval.stage, "rising_hot");
  assert.ok(cappedEval.flags.includes("approx_capped_suppressed"));

  // 2. sold / off 商品在 evaluateItemTrend 与 computeStoreMedianBreakouts 均被过滤
  const soldEval = evaluateItemTrend([
    { ts: BASE_TS, price: 89, wantCnt: 10, browseCnt: null, status: "onsale" },
    { ts: BASE_TS + 24 * HOUR_MS, price: 89, wantCnt: 80, browseCnt: null, status: "sold" },
  ]);
  assert.equal(soldEval.stage, "stale_or_noise");
  assert.ok(soldEval.flags.includes("inactive_status"));

  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS;
    const tStart = BASE_TS + 2 * HOUR_MS;
    const tEnd = BASE_TS + 26 * HOUR_MS;

    pool.addStarSeller({ seller_id: "seller-filter", category: "home", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "seller-filter", completed: true, sweptAt: tSeed });

    const batch = [
      ...makeNewItemPair({ itemId: "f-1", sellerId: "seller-filter", title: "基线1", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "f-2", sellerId: "seller-filter", title: "基线2", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "f-3", sellerId: "seller-filter", title: "基线3", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "f-4", sellerId: "seller-filter", title: "基线4", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "f-5", sellerId: "seller-filter", title: "基线5", tStart, tEnd, wantStart: 1, wantEnd: 3 }),
      // 截断态商品：不得进超店均线榜
      ...makeNewItemPair({
        itemId: "f-capped",
        sellerId: "seller-filter",
        title: "截断大爆款",
        tStart,
        tEnd,
        wantStart: 950,
        wantEnd: 12000,
        approxCapped: true,
      }),
      // sold 商品：自动过滤
      ...makeNewItemPair({
        itemId: "f-sold",
        sellerId: "seller-filter",
        title: "已售高增",
        tStart,
        tEnd,
        wantStart: 1,
        wantEnd: 60,
        status: "sold",
      }),
      // off 商品：自动过滤
      ...makeNewItemPair({
        itemId: "f-off",
        sellerId: "seller-filter",
        title: "下架高增",
        tStart,
        tEnd,
        wantStart: 1,
        wantEnd: 60,
        status: "off",
      }),
    ];
    snapStore.appendBatch(batch);

    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tEnd });
    assert.equal(breakouts.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2-3 新鲜度过滤：超过 maxStaleHours（默认 96h）未更新的停更旧品不得命中超店均线", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS;
    const tFreshStart = BASE_TS + 8 * 24 * HOUR_MS;
    const tFreshEnd = tFreshStart + 24 * HOUR_MS;
    const tStaleStart = BASE_TS + 1 * 24 * HOUR_MS;
    const tStaleEnd = tStaleStart + 24 * HOUR_MS; // 距 tFreshEnd 间隔 7 天（168h > 96h）

    pool.addStarSeller({ seller_id: "seller-stale", category: "home", nowMs: tSeed - 1000 });
    pool.recordSellerSweepResult({ seller_id: "seller-stale", completed: true, sweptAt: tSeed });

    const batch = [
      ...makeNewItemPair({ itemId: "fr-1", sellerId: "seller-stale", title: "新鲜基线1", tStart: tFreshStart, tEnd: tFreshEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "fr-2", sellerId: "seller-stale", title: "新鲜基线2", tStart: tFreshStart, tEnd: tFreshEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "fr-3", sellerId: "seller-stale", title: "新鲜基线3", tStart: tFreshStart, tEnd: tFreshEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "fr-4", sellerId: "seller-stale", title: "新鲜基线4", tStart: tFreshStart, tEnd: tFreshEnd, wantStart: 1, wantEnd: 3 }),
      ...makeNewItemPair({ itemId: "fr-hot", sellerId: "seller-stale", title: "新鲜爆款", tStart: tFreshStart, tEnd: tFreshEnd, wantStart: 2, wantEnd: 26 }),
      ...makeNewItemPair({ itemId: "old-hot", sellerId: "seller-stale", title: "停更超96h旧爆款", tStart: tStaleStart, tEnd: tStaleEnd, wantStart: 2, wantEnd: 60 }),
    ];
    snapStore.appendBatch(batch);

    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tFreshEnd });
    assert.deepEqual(
      breakouts.map((b) => b.item_id),
      ["fr-hot"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
