/**
 * tests/seller-pool-baseline.test.mjs
 * 双层池管理、baseline_seeded_at 冷启动建档防炸榜与新星候选单聚合测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSellerPoolService } from "../hub/src/seller-pool.mjs";
import { createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import { createTrendsService } from "../hub/src/services/trends.mjs";
import { TaskQueue } from "../hub/src/services/task-queue.mjs";

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xy-seller-pool-"));
}

test("明星店新增默认 baseline_seeded_at=null，持久化重启后完整恢复", () => {
  const dir = mkTmpDir();
  try {
    const pool1 = createSellerPoolService({ dataDir: dir });
    const added = pool1.addStarSeller({
      seller_id: "star-1001",
      category: "home_decor",
      note: "头部复古家居店",
      nowMs: BASE_TS,
    });
    assert.equal(added.seller_id, "star-1001");
    assert.equal(added.category, "home_decor");
    assert.equal(added.enabled, true);
    assert.equal(added.baseline_seeded_at, null);
    assert.equal(added.last_swept_at, null);
    assert.equal(added.note, "头部复古家居店");

    pool1.upsertWatchKeyword({
      keyword: "复古地垫",
      category: "home_decor",
      max_pages: 3,
      nowMs: BASE_TS,
    });

    // 重建实例恢复持久化状态
    const pool2 = createSellerPoolService({ dataDir: dir });
    const restored = pool2.getStarSeller("star-1001");
    assert.deepEqual(restored, added);
    const keywords = pool2.listWatchKeywords();
    assert.equal(keywords.length, 1);
    assert.equal(keywords[0].keyword, "复古地垫");
    assert.equal(keywords[0].max_pages, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fail-Closed 建档护栏：首轮整店扫描失败、撞风控或异常空页时不封板，完整成功后才写入 baseline_seeded_at", async () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    pool.addStarSeller({ seller_id: "star-failclosed", category: "digital", nowMs: BASE_TS });

    const queue = new TaskQueue({
      dataDir: dir,
      snapshotStore: snapStore,
      sellerPool: pool,
      quietWindow: { enabled: false },
    });
    await queue.registerWorker({
      worker_id: "w-seed",
      egress_id: "eg-seed",
      token: "wk_seed_token_0123456789",
    });

    let seq = 0;
    const mockGuard = {
      checkPermit: async () => ({ allowed: true, lease_id: `lease_seed_${++seq}` }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
    };

    // 1. 首轮扫描撞硬风控 RGV587 -> baseline_seeded_at 必须保持 null
    await queue.enqueueTask({
      kind: "seller_list",
      ref: "star-failclosed",
      url: "https://www.goofish.com/personal?userId=star-failclosed",
      dueAtMs: BASE_TS,
      nowMs: BASE_TS,
    });
    const leased1 = await queue.leaseNextTask({ worker_id: "w-seed", guard: mockGuard, nowMs: BASE_TS });
    assert.ok(leased1);
    await queue.completeTask({
      worker_id: "w-seed",
      task_id: leased1.task_id,
      lease_id: leased1.lease_id,
      ok: false,
      error: "forbidden",
      risk: { code: "RGV587" },
      guard: mockGuard,
      nowMs: BASE_TS + 10_000,
    });
    assert.equal(pool.getStarSeller("star-failclosed").baseline_seeded_at, null);

    // 2. 再次扫描返回异常空页 -> 仍不得封板
    await queue.enqueueTask({
      kind: "seller_list",
      ref: "star-failclosed",
      url: "https://www.goofish.com/personal?userId=star-failclosed",
      dueAtMs: BASE_TS + 2 * HOUR_MS,
      nowMs: BASE_TS + 2 * HOUR_MS,
    });
    const leased2 = await queue.leaseNextTask({
      worker_id: "w-seed",
      guard: mockGuard,
      nowMs: BASE_TS + 2 * HOUR_MS,
    });
    assert.ok(leased2);
    await queue.completeTask({
      worker_id: "w-seed",
      task_id: leased2.task_id,
      lease_id: leased2.lease_id,
      ok: true,
      sweep_complete: true,
      empty_page: true,
      items: [],
      guard: mockGuard,
      nowMs: BASE_TS + 2 * HOUR_MS + 10_000,
    });
    assert.equal(pool.getStarSeller("star-failclosed").baseline_seeded_at, null);

    // 3. 中途翻页未完成（sweep_complete: false）-> 仍不得封板
    await queue.enqueueTask({
      kind: "seller_list",
      ref: "star-failclosed",
      url: "https://www.goofish.com/personal?userId=star-failclosed",
      dueAtMs: BASE_TS + 3 * HOUR_MS,
      nowMs: BASE_TS + 3 * HOUR_MS,
    });
    const leased3 = await queue.leaseNextTask({
      worker_id: "w-seed",
      guard: mockGuard,
      nowMs: BASE_TS + 3 * HOUR_MS,
    });
    await queue.completeTask({
      worker_id: "w-seed",
      task_id: leased3.task_id,
      lease_id: leased3.lease_id,
      ok: true,
      sweep_complete: false,
      empty_page: false,
      items: [{ item_id: "partial-1", seller_id: "star-failclosed", price: 50, want_cnt: 5 }],
      guard: mockGuard,
      nowMs: BASE_TS + 3 * HOUR_MS + 10_000,
    });
    assert.equal(pool.getStarSeller("star-failclosed").baseline_seeded_at, null);

    // 4. 完整成功回执 -> 封板 baseline_seeded_at = sweptAt
    const seededAt = BASE_TS + 4 * HOUR_MS;
    await queue.enqueueTask({
      kind: "seller_list",
      ref: "star-failclosed",
      url: "https://www.goofish.com/personal?userId=star-failclosed",
      dueAtMs: seededAt,
      nowMs: seededAt,
    });
    const leased4 = await queue.leaseNextTask({
      worker_id: "w-seed",
      guard: mockGuard,
      nowMs: seededAt,
    });
    await queue.completeTask({
      worker_id: "w-seed",
      task_id: leased4.task_id,
      lease_id: leased4.lease_id,
      ok: true,
      sweep_complete: true,
      empty_page: false,
      items: [{ item_id: "seed-1", seller_id: "star-failclosed", price: 50, want_cnt: 5 }],
      guard: mockGuard,
      nowMs: seededAt,
    });
    const seededSeller = pool.getStarSeller("star-failclosed");
    assert.equal(seededSeller.baseline_seeded_at, seededAt);
    assert.equal(seededSeller.last_swept_at, seededAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("存量防炸榜与历史被动浏览兼容：first_seen_at <= baseline_seeded_at 彻底排除，新上架正常进入新品计算", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tPassiveOld = BASE_TS - 48 * HOUR_MS;
    const tSeed = BASE_TS;
    const tNew1 = BASE_TS + 2 * HOUR_MS;
    const tNow = BASE_TS + 26 * HOUR_MS;

    // 1. 晋升前被 extension-passive 零星逛过的历史旧商品（高想要、高增量）
    snapStore.appendBatch([
      {
        item_id: "old-passive-item",
        captured_at: tPassiveOld,
        price: 89,
        want_cnt: 10,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
      {
        item_id: "old-passive-item",
        captured_at: tNow,
        price: 89,
        want_cnt: 200,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
    ]);

    // 2. 收录明星店并完成首轮建档（同时入库存量商品 old-seed-item）
    pool.addStarSeller({ seller_id: "star-A", category: "home_decor", nowMs: tSeed - 1000 });
    pool.addStarSeller({ seller_id: "star-B", category: "home_decor", nowMs: tSeed - 1000 });
    snapStore.appendBatch([
      {
        item_id: "old-seed-item",
        captured_at: tSeed,
        price: 89,
        want_cnt: 5,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
      {
        item_id: "old-seed-item",
        captured_at: tNow,
        price: 89,
        want_cnt: 150,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
    ]);
    pool.recordSellerSweepResult({ seller_id: "star-A", completed: true, sweptAt: tSeed });
    pool.recordSellerSweepResult({ seller_id: "star-B", completed: true, sweptAt: tSeed });

    // 3. 建档后的新上架商品（5 款基线新品 + 1 款超均线爆款，以及 B 店同款新品）
    const newRecords = [];
    for (let i = 1; i <= 5; i += 1) {
      newRecords.push(
        {
          item_id: `new-base-${i}`,
          captured_at: tNew1,
          price: 55,
          want_cnt: 2,
          browse_cnt: null,
          approx_capped: false,
          source_kind: "seller_list",
          source_origin: "self_worker",
          seller_id: "star-A",
          title: `极简棉麻抱枕靠垫编号${i}`,
          status: "onsale",
        },
        {
          item_id: `new-base-${i}`,
          captured_at: tNow,
          price: 55,
          want_cnt: 6, // delta_24h = 4
          browse_cnt: null,
          approx_capped: false,
          source_kind: "seller_list",
          source_origin: "self_worker",
          seller_id: "star-A",
          title: `极简棉麻抱枕靠垫编号${i}`,
          status: "onsale",
        },
      );
    }
    newRecords.push(
      {
        item_id: "new-breakout-A",
        captured_at: tNew1,
        price: 89,
        want_cnt: 2,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
      {
        item_id: "new-breakout-A",
        captured_at: tNow,
        price: 89,
        want_cnt: 32, // delta_24h = 30 > median(4)*2.0
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-A",
        title: "复古法式奶油风客厅地垫防滑",
        status: "onsale",
      },
      {
        item_id: "new-res-B",
        captured_at: tNew1 + HOUR_MS,
        price: 92,
        want_cnt: 12,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-B",
        title: "法式奶油风复古客厅防滑地垫",
        status: "onsale",
      },
    );
    snapStore.appendBatch(newRecords);

    // 核验：存量商品（被动旧品 & 建档点商品）均不视为新品
    assert.equal(pool.isNewListingForStarSeller("star-A", "old-passive-item", { snapshotStore: snapStore }), false);
    assert.equal(pool.isNewListingForStarSeller("star-A", "old-seed-item", { snapshotStore: snapStore }), false);
    assert.equal(pool.isNewListingForStarSeller("star-A", "new-breakout-A", { snapshotStore: snapStore }), true);

    // 超店均线：只命中 new-breakout-A，绝不包含 old-passive-item 与 old-seed-item
    const breakouts = trends.computeStoreMedianBreakouts({ nowMs: tNow });
    assert.deepEqual(
      breakouts.map((b) => b.item_id),
      ["new-breakout-A"],
    );
    assert.equal(breakouts[0].sample_count, 6); // 仅 6 款真新品进入基线样本，存量旧品完全排除

    // 48h 弱共振：仅包含 new-breakout-A 与 new-res-B，绝不混入旧商品
    const clusters = trends.computeResonanceClusters({ nowMs: tNow });
    assert.equal(clusters.length, 1);
    const memberIds = clusters[0].items.map((x) => x.item_id).sort();
    assert.deepEqual(memberIds, ["new-breakout-A", "new-res-B"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("新星候选单双轨聚合（self_passive + search_radar）、dismiss 过滤与一键 promote 移出候选单", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const tNow = BASE_TS;

    // 已入池明星店不应出现在候选单
    pool.addStarSeller({ seller_id: "already-star", category: "home_decor", nowMs: tNow - DAY_MS });

    const records = [
      // 候选卖家 1：双轨汇聚（1 款来自 self_passive + 2 款来自 search_radar，均 want_cnt >= 20）
      {
        item_id: "c1-i1",
        captured_at: tNow - 2 * HOUR_MS,
        price: 49,
        want_cnt: 35,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "rising-seller-1",
        title: "双轨热门款1",
        status: "onsale",
      },
      {
        item_id: "c1-i2",
        captured_at: tNow - 1 * HOUR_MS,
        price: 59,
        want_cnt: 45,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "search_radar",
        source_origin: "self_worker",
        seller_id: "rising-seller-1",
        keyword: "奶油风地垫",
        title: "双轨热门款2",
        status: "onsale",
      },
      {
        item_id: "c1-i3",
        captured_at: tNow - 1 * HOUR_MS,
        price: 69,
        want_cnt: 25,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "search_radar",
        source_origin: "self_worker",
        seller_id: "rising-seller-1",
        keyword: "奶油风地垫",
        title: "双轨热门款3",
        status: "onsale",
      },
      // 候选卖家 2：仅被动轨，2 款在售 >= 20 + 1 款已售（应忽略已售）
      {
        item_id: "c2-i1",
        captured_at: tNow - 3 * HOUR_MS,
        price: 39,
        want_cnt: 22,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "rising-seller-2",
        title: "被动热门1",
        status: "onsale",
      },
      {
        item_id: "c2-i2",
        captured_at: tNow - 3 * HOUR_MS,
        price: 42,
        want_cnt: 28,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "rising-seller-2",
        title: "被动热门2",
        status: "onsale",
      },
      {
        item_id: "c2-sold",
        captured_at: tNow - 2 * HOUR_MS,
        price: 42,
        want_cnt: 99,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "rising-seller-2",
        title: "已售不计入",
        status: "sold",
      },
      // 不达标卖家：只有 1 款高想要（< minHotItems=2）
      {
        item_id: "low-i1",
        captured_at: tNow - HOUR_MS,
        price: 20,
        want_cnt: 80,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "one-hit-seller",
        title: "一次性个人闲置",
        status: "onsale",
      },
      // 已入池明星店
      {
        item_id: "as-1",
        captured_at: tNow - HOUR_MS,
        price: 50,
        want_cnt: 60,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "already-star",
        title: "明星店商品1",
        status: "onsale",
      },
      {
        item_id: "as-2",
        captured_at: tNow - HOUR_MS,
        price: 50,
        want_cnt: 70,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "passive_browse",
        source_origin: "self_passive",
        seller_id: "already-star",
        title: "明星店商品2",
        status: "onsale",
      },
    ];

    snapStore.appendBatch(records);
    pool.observeSnapshots(records, { nowMs: tNow });

    const candidates1 = pool.getRisingCandidates({ snapshotStore: snapStore, nowMs: tNow });
    assert.deepEqual(
      candidates1.map((c) => c.seller_id),
      ["rising-seller-1", "rising-seller-2"],
    );
    assert.equal(candidates1[0].hot_item_count, 3);
    assert.equal(candidates1[0].total_want_cnt, 105);
    assert.deepEqual(candidates1[0].tracks.sort(), ["search_radar", "self_passive"]);
    assert.equal(candidates1[1].hot_item_count, 2);
    assert.equal(candidates1[1].total_want_cnt, 50);

    // 忽略 rising-seller-2 -> 不再出现在候选单
    pool.dismissCandidate({ seller_id: "rising-seller-2", reason: "一次性个人号", nowMs: tNow });
    const candidates2 = pool.getRisingCandidates({ snapshotStore: snapStore, nowMs: tNow });
    assert.deepEqual(
      candidates2.map((c) => c.seller_id),
      ["rising-seller-1"],
    );

    // 一键 promote rising-seller-1 -> 写入 star_sellers（baseline_seeded_at=null）并自动移出候选单
    const promoted = pool.promoteCandidate({
      seller_id: "rising-seller-1",
      category: "home_decor",
      nowMs: tNow,
    });
    assert.equal(promoted.seller_id, "rising-seller-1");
    assert.equal(promoted.baseline_seeded_at, null);
    assert.ok(pool.getStarSeller("rising-seller-1"));

    const candidates3 = pool.getRisingCandidates({ snapshotStore: snapStore, nowMs: tNow });
    assert.equal(candidates3.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2-2 回归：未封板明星店中途失败已写部分 seller_list 快照时，30m 内重试豁免派活去重不被 skipped", async () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    pool.addStarSeller({ seller_id: "star-retry", category: "home_decor", nowMs: BASE_TS });

    // 模拟首轮第 1 页已写入 seller_list 快照但中途失败（baseline_seeded_at 仍为 null）
    snapStore.appendBatch([
      {
        item_id: "retry-partial-1",
        captured_at: BASE_TS + 1000,
        price: 59,
        want_cnt: 8,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-retry",
        title: "首轮部分页商品",
        status: "onsale",
      },
    ]);

    const queue = new TaskQueue({
      dataDir: dir,
      snapshotStore: snapStore,
      sellerPool: pool,
      quietWindow: { enabled: false },
    });
    await queue.registerWorker({
      worker_id: "w-retry",
      egress_id: "eg-retry",
      token: "wk_retry_token_0123456789",
    });

    const mockGuard = {
      checkPermit: async () => ({ allowed: true, lease_id: "lease_retry_1" }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
    };

    const enq = await queue.enqueueTask({
      kind: "seller_list",
      ref: "star-retry",
      seller_id: "star-retry",
      url: "https://www.goofish.com/personal?userId=star-retry",
      dueAtMs: BASE_TS + 60_000,
      nowMs: BASE_TS + 60_000,
    });
    assert.equal(enq.skipped, false);

    // 5 分钟后（< 30m 去重窗）领活：因为尚未封板，不得被 dedupe_seller_list_30m 跳过
    const leased = await queue.leaseNextTask({
      worker_id: "w-retry",
      guard: mockGuard,
      nowMs: BASE_TS + 5 * 60_000,
    });
    assert.ok(leased, "未封板明星店重试任务必须成功派发");
    assert.equal(leased.kind, "seller_list");
    assert.equal(leased.ref, "star-retry");
    assert.equal(leased.max_pages, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
