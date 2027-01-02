/**
 * tests/snapshot-store.contract.test.mjs
 * SnapshotStore 双实现共用契约测试套件（FileSnapshotStore & SqliteSnapshotStore）
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFileSnapshotStore, createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import { createSqliteSnapshotStore } from "../hub/src/snapshot-store-sqlite.mjs";

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

function mkTmpDir(prefix = "xy-snap-contract-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRec(overrides = {}) {
  return {
    item_id: "item-1001",
    captured_at: BASE_TS,
    price: 39.9,
    want_cnt: 20,
    browse_cnt: null,
    approx_capped: false,
    source_kind: "seller_list",
    source_origin: "self_worker",
    seller_id: "seller-01",
    keyword: null,
    title: "测试商品",
    status: "onsale",
    ...overrides,
  };
}

const BACKENDS = [
  {
    name: "FileSnapshotStore",
    create: (dir, opts = {}) => createFileSnapshotStore({ dataDir: dir, ...opts }),
  },
  {
    name: "SqliteSnapshotStore",
    create: (dir, opts = {}) => createSqliteSnapshotStore({ dataDir: dir, ...opts }),
  },
];

for (const backend of BACKENDS) {
  test(`[${backend.name}] 契约面冻结：仅暴露冻结 5 方法 + 幂等 close()，绝不暴露 loadAll / saveAll`, () => {
    const dir = mkTmpDir();
    const store = backend.create(dir);
    try {
      const keys = Object.keys(store).sort();
      assert.deepEqual(keys, [
        "appendBatch",
        "close",
        "getDedupeState",
        "getItemSeries",
        "getSellerItems",
        "pruneBefore",
      ]);
      assert.equal("loadAll" in store, false);
      assert.equal("saveAll" in store, false);
      assert.equal("db" in store, false);
    } finally {
      store.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${backend.name}] appendBatch 同批次乱序传入同 item_id 按 captured_at 升序逐条执行 30 分钟去重`, () => {
    const dir = mkTmpDir();
    const store = backend.create(dir);
    try {
      const input = [
        makeRec({ captured_at: BASE_TS + 20 * MIN_MS }),
        makeRec({ captured_at: BASE_TS }),
        makeRec({ captured_at: BASE_TS + 10 * MIN_MS }),
        makeRec({ captured_at: BASE_TS + 31 * MIN_MS }),
        makeRec({ captured_at: BASE_TS + 45 * MIN_MS }),
      ];
      const originalOrder = input.map((r) => r.captured_at);
      const res = store.appendBatch(input);

      // 不原地修改调用方入参数组顺序
      assert.deepEqual(
        input.map((r) => r.captured_at),
        originalOrder,
      );

      // t=0 入库；t+10m、t+20m 被 30m 窗去重；t+31m 入库；t+45m 相对 t+31m 仅 14m 被去重
      assert.equal(res.accepted, 2);
      assert.equal(res.deduped, 3);

      const series = store.getItemSeries("item-1001", 0);
      assert.equal(series.length, 2);
      assert.equal(series[0].captured_at, BASE_TS);
      assert.equal(series[1].captured_at, BASE_TS + 31 * MIN_MS);
      assert.strictEqual(series[0].browse_cnt, null);
      assert.strictEqual(series[0].approx_capped, false);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${backend.name}] getDedupeState 精确返回 6 字段摘要（严格布尔与 null 保留），且重启重新实例化后完整恢复`, () => {
    const dir = mkTmpDir();
    let store1 = backend.create(dir);
    let store2 = null;
    try {
      store1.appendBatch([
        makeRec({
          item_id: "item-restart",
          captured_at: BASE_TS,
          source_kind: "seller_list",
          price: 59.9,
          want_cnt: 999,
          browse_cnt: null,
          approx_capped: true,
          status: "onsale",
          images: ["https://img.example.com/1.jpg", "https://img.example.com/2.jpg"],
          cover_dhash: "ff00aa11",
        }),
        makeRec({
          item_id: "item-restart",
          captured_at: BASE_TS + 5 * MIN_MS,
          source_kind: "item_detail",
          price: 59.9,
          want_cnt: 999,
          browse_cnt: 12000,
          approx_capped: true,
          status: "onsale",
        }),
        makeRec({
          item_id: "item-nulls",
          captured_at: BASE_TS,
          source_kind: "seller_list",
          price: null,
          want_cnt: null,
          browse_cnt: null,
          approx_capped: false,
          status: "unknown",
        }),
      ]);

      const expected = {
        first_seen_at: BASE_TS,
        last_list_at: BASE_TS,
        last_detail_at: BASE_TS + 5 * MIN_MS,
        last_status: "onsale",
        last_price: 59.9,
        approx_capped: true,
      };
      const st1 = store1.getDedupeState("item-restart");
      assert.deepEqual(st1, expected);
      assert.strictEqual(st1.approx_capped, true);

      const nullSt = store1.getDedupeState("item-nulls");
      assert.strictEqual(nullSt.last_price, null);
      assert.strictEqual(nullSt.approx_capped, false);
      const nullSeries = store1.getItemSeries("item-nulls", 0);
      assert.strictEqual(nullSeries[0].price, null);
      assert.strictEqual(nullSeries[0].want_cnt, null);
      assert.strictEqual(nullSeries[0].browse_cnt, null);
      assert.strictEqual(nullSeries[0].approx_capped, false);

      const restartSeries = store1.getItemSeries("item-restart", 0);
      assert.deepEqual(restartSeries[0].images, [
        "https://img.example.com/1.jpg",
        "https://img.example.com/2.jpg",
      ]);
      assert.equal(restartSeries[0].cover_dhash, "ff00aa11");
      assert.strictEqual(restartSeries[0].browse_cnt, null);
      assert.strictEqual(restartSeries[1].browse_cnt, 12000);
      assert.strictEqual(restartSeries[1].approx_capped, true);

      assert.equal(store1.getDedupeState("not-exist"), null);
      assert.equal(store1.getDedupeState("constructor"), null);
      assert.equal(store1.getDedupeState("__proto__"), null);

      store1.close();
      store1 = null;

      // 模拟进程重启重新实例化
      store2 = backend.create(dir);
      const st2 = store2.getDedupeState("item-restart");
      assert.deepEqual(st2, expected);
      assert.strictEqual(st2.approx_capped, true);

      // 重启后 30 分钟窗口仍然生效，不重复写入
      const dupAfterRestart = store2.appendBatch([
        makeRec({
          item_id: "item-restart",
          captured_at: BASE_TS + 15 * MIN_MS,
          source_kind: "item_detail",
          price: 59.9,
          want_cnt: 999,
          browse_cnt: 12000,
          approx_capped: true,
          status: "onsale",
        }),
      ]);
      assert.equal(dupAfterRestart.accepted, 0);
      assert.equal(dupAfterRestart.deduped, 1);
    } finally {
      store1?.close();
      store2?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${backend.name}] 分层去重：30m 内列表不阻断 item_detail；30m 内 item_detail 覆盖无变化列表计入 deduped`, () => {
    const dir = mkTmpDir();
    const store = backend.create(dir);
    try {
      // 1. 列表入库
      const r1 = store.appendBatch([
        makeRec({ captured_at: BASE_TS, source_kind: "seller_list", price: 39.9 }),
      ]);
      assert.equal(r1.accepted, 1);
      assert.equal(r1.deduped, 0);

      // 2. 5 分钟后 item_detail 必须放行（last_list_at 绝不阻断 item_detail）
      const r2 = store.appendBatch([
        makeRec({
          captured_at: BASE_TS + 5 * MIN_MS,
          source_kind: "item_detail",
          price: 39.9,
          browse_cnt: 320,
        }),
      ]);
      assert.equal(r2.accepted, 1);
      assert.equal(r2.deduped, 0);

      // 3. 再过 5 分钟无变化的同级 item_detail 被去重
      const r3 = store.appendBatch([
        makeRec({
          captured_at: BASE_TS + 10 * MIN_MS,
          source_kind: "item_detail",
          price: 39.9,
          browse_cnt: 320,
        }),
      ]);
      assert.equal(r3.accepted, 0);
      assert.equal(r3.deduped, 1);

      // 4. 在 detail 后 10 分钟（距 list 15 分钟）新来无变化列表快照被去重
      const r4 = store.appendBatch([
        makeRec({
          captured_at: BASE_TS + 15 * MIN_MS,
          source_kind: "passive_browse",
          price: 39.9,
        }),
      ]);
      assert.equal(r4.accepted, 0);
      assert.equal(r4.deduped, 1);

      // 5. 距 list 32 分钟，但距 item_detail 仅 27 分钟（< 30m）的无变化列表快照，仍被更新鲜的 item_detail 覆盖计入 deduped
      const r5 = store.appendBatch([
        makeRec({
          captured_at: BASE_TS + 32 * MIN_MS,
          source_kind: "seller_list",
          price: 39.9,
        }),
      ]);
      assert.equal(r5.accepted, 0);
      assert.equal(r5.deduped, 1);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${backend.name}] 状态/价格穿透与 unknown/null 防降级覆盖红线`, () => {
    const dir = mkTmpDir();
    const store = backend.create(dir);
    try {
      // A. onsale -> unknown 不穿透且不覆盖 last_status（窗内去重，窗外入库后也不降级覆盖）
      store.appendBatch([
        makeRec({ item_id: "st-1", captured_at: BASE_TS, price: 39.9, status: "onsale" }),
      ]);
      const inWinUnknown = store.appendBatch([
        makeRec({ item_id: "st-1", captured_at: BASE_TS + 5 * MIN_MS, price: 39.9, status: "unknown" }),
      ]);
      assert.equal(inWinUnknown.accepted, 0);
      assert.equal(inWinUnknown.deduped, 1);
      assert.equal(store.getDedupeState("st-1").last_status, "onsale");

      const outWinUnknown = store.appendBatch([
        makeRec({ item_id: "st-1", captured_at: BASE_TS + 40 * MIN_MS, price: 39.9, status: "unknown" }),
      ]);
      assert.equal(outWinUnknown.accepted, 1);
      assert.equal(store.getDedupeState("st-1").last_status, "onsale");

      // B. onsale -> sold 穿透 30m 写入并更新 last_status
      const soldPenetrate = store.appendBatch([
        makeRec({ item_id: "st-1", captured_at: BASE_TS + 45 * MIN_MS, price: 39.9, status: "sold" }),
      ]);
      assert.equal(soldPenetrate.accepted, 1);
      assert.equal(soldPenetrate.deduped, 0);
      assert.equal(store.getDedupeState("st-1").last_status, "sold");

      // C. unknown -> onsale 正常补全 last_status
      store.appendBatch([
        makeRec({ item_id: "st-2", captured_at: BASE_TS, price: 29.9, status: "unknown" }),
      ]);
      assert.equal(store.getDedupeState("st-2").last_status, "unknown");
      const filledStatus = store.appendBatch([
        makeRec({
          item_id: "st-2",
          captured_at: BASE_TS + 5 * MIN_MS,
          source_kind: "item_detail",
          price: 29.9,
          status: "onsale",
        }),
      ]);
      assert.equal(filledStatus.accepted, 1);
      assert.equal(store.getDedupeState("st-2").last_status, "onsale");

      // D. price: 39.9 -> null 不穿透且不覆盖 last_price
      store.appendBatch([
        makeRec({ item_id: "pr-1", captured_at: BASE_TS, price: 39.9, status: "onsale" }),
      ]);
      const inWinNullPrice = store.appendBatch([
        makeRec({ item_id: "pr-1", captured_at: BASE_TS + 5 * MIN_MS, price: null, status: "onsale" }),
      ]);
      assert.equal(inWinNullPrice.accepted, 0);
      assert.equal(inWinNullPrice.deduped, 1);
      assert.equal(store.getDedupeState("pr-1").last_price, 39.9);

      const outWinNullPrice = store.appendBatch([
        makeRec({ item_id: "pr-1", captured_at: BASE_TS + 40 * MIN_MS, price: null, status: "onsale" }),
      ]);
      assert.equal(outWinNullPrice.accepted, 1);
      assert.equal(store.getDedupeState("pr-1").last_price, 39.9);

      // E. price: 39.9 -> 35.0 穿透 30m 写入并更新 last_price
      const priceChange = store.appendBatch([
        makeRec({ item_id: "pr-1", captured_at: BASE_TS + 45 * MIN_MS, price: 35.0, status: "onsale" }),
      ]);
      assert.equal(priceChange.accepted, 1);
      assert.equal(priceChange.deduped, 0);
      assert.equal(store.getDedupeState("pr-1").last_price, 35.0);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${backend.name}] getItemSeries / getSellerItems / pruneBefore 边界行为与去重态保留`, () => {
    const dir = mkTmpDir();
    let store = backend.create(dir);
    let reopened = null;
    try {
      const t0 = BASE_TS;
      const t1 = BASE_TS + 24 * HOUR_MS;
      const t2 = BASE_TS + 96 * HOUR_MS;

      store.appendBatch([
        makeRec({
          item_id: "a1",
          seller_id: "s-1",
          captured_at: t0,
          price: 50,
          want_cnt: 5,
          cover_dhash: "deadbeef",
        }),
        makeRec({
          item_id: "a1",
          seller_id: "s-1",
          captured_at: t1,
          price: 50,
          want_cnt: 12,
          source_kind: "search_radar",
          keyword: "地垫",
        }),
        makeRec({
          item_id: "a1",
          seller_id: null,
          captured_at: t2,
          price: 50,
          want_cnt: 25,
          browse_cnt: 500,
          source_kind: "item_detail",
        }),
        makeRec({ item_id: "a2", seller_id: "s-1", captured_at: t0, price: 88, want_cnt: 3 }),
        makeRec({ item_id: "b1", seller_id: "s-2", captured_at: t2, price: 19, want_cnt: 9 }),
      ]);

      // getItemSeries 按时间升序过滤 sinceMs
      const sAll = store.getItemSeries("a1", t0);
      assert.equal(sAll.length, 3);
      assert.deepEqual(
        sAll.map((x) => x.captured_at),
        [t0, t1, t2],
      );
      const sRecent = store.getItemSeries("a1", t1);
      assert.equal(sRecent.length, 2);
      assert.equal(sRecent[0].captured_at, t1);

      // getSellerItems 仅返回窗口内活跃商品并附带原始 first_seen_at（包含后续无 seller_id 的 detail 更新）
      const sellerRecent = store.getSellerItems("s-1", t1);
      assert.equal(sellerRecent.length, 1);
      assert.equal(sellerRecent[0].item_id, "a1");
      assert.equal(sellerRecent[0].first_seen_at, t0);
      assert.equal(sellerRecent[0].last_captured_at, t2);
      assert.equal(sellerRecent[0].want_cnt, 25);
      assert.equal(sellerRecent[0].browse_cnt, 500);
      assert.equal(sellerRecent[0].keyword, "地垫");
      assert.ok(sellerRecent[0].source_kinds.includes("search_radar"));
      assert.ok(sellerRecent[0].source_kinds.includes("item_detail"));
      assert.equal(store.getSellerItems("constructor", 0).length, 0);

      // pruneBefore 清理 t1 之前原始点，保留最新点与 a2 的去重摘要
      const pruneRes = store.pruneBefore(t1);
      assert.equal(pruneRes.pruned, 2);
      assert.equal(pruneRes.remaining, 3);

      assert.equal(store.getItemSeries("a1", 0).length, 2);
      assert.equal(store.getItemSeries("a2", 0).length, 0);
      // a2 虽无原始点，但去重状态摘要保留
      const a2State = store.getDedupeState("a2");
      assert.ok(a2State);
      assert.equal(a2State.first_seen_at, t0);
      assert.equal(a2State.last_price, 88);

      // 非法 cutoffMs 必须抛 TypeError
      assert.throws(() => store.pruneBefore(Number.NaN), TypeError);

      store.close();
      store = null;

      // 重启后 prune 结果与状态摘要保持一致
      reopened = backend.create(dir);
      assert.equal(reopened.getItemSeries("a1", 0).length, 2);
      assert.equal(reopened.getItemSeries("a2", 0).length, 0);
      assert.equal(reopened.getDedupeState("a2").first_seen_at, t0);
      assert.equal(reopened.getDedupeState("a2").last_price, 88);
    } finally {
      store?.close();
      reopened?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("[FileSnapshotStore] 对抗回归：NDJSON 与 snapshot-state.json 间崩溃重启可回放补齐最新状态，且原型键不落盘", () => {
  const dir = mkTmpDir();
  let store1 = createSnapshotStore({ backend: "file", dataDir: dir });
  let store2 = null;
  try {
    const protoRes = store1.appendBatch([
      makeRec({ item_id: "__proto__", captured_at: BASE_TS }),
      makeRec({ item_id: "constructor", captured_at: BASE_TS }),
      makeRec({ item_id: "crash-1", captured_at: BASE_TS, price: 39.9, status: "onsale" }),
    ]);
    assert.equal(protoRes.accepted, 1);
    assert.equal(store1.getDedupeState("crash-1").last_price, 39.9);
    store1.close();
    store1 = null;

    // 模拟已追加 NDJSON 但在写入 snapshot-state.json 前进程崩溃
    const monthFile = path.join(dir, "snapshots-2027-01.ndjson");
    const newerRecord = makeRec({
      item_id: "crash-1",
      captured_at: BASE_TS + 10 * MIN_MS,
      price: 35.0,
      status: "sold",
    });
    fs.appendFileSync(monthFile, `${JSON.stringify(newerRecord)}\n`, "utf8");

    store2 = createSnapshotStore({ backend: "file", dataDir: dir });
    const recovered = store2.getDedupeState("crash-1");
    assert.equal(recovered.last_list_at, BASE_TS + 10 * MIN_MS);
    assert.equal(recovered.last_price, 35.0);
    assert.equal(recovered.last_status, "sold");
  } finally {
    store1?.close();
    store2?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const backend of BACKENDS) {
  test(`[${backend.name}] cover_dhash 归一写入与防 null/缺失覆盖：跨窗、重启、pruneBefore 后仍保留原 64 位 dHash`, () => {
    const dir = mkTmpDir();
    let store = backend.create(dir);
    let reopened = null;
    const t0 = BASE_TS;
    try {
      const firstWrite = store.appendBatch([
        makeRec({
          item_id: "dh-1",
          seller_id: "s-dh",
          captured_at: t0,
          price: 50,
          cover_dhash: "  A1B2C3D4E5F60718  ",
        }),
      ]);
      assert.equal(firstWrite.accepted, 1);

      const items1 = store.getSellerItems("s-dh", t0);
      assert.equal(items1.length, 1);
      assert.equal(items1[0].cover_dhash, "a1b2c3d4e5f60718");

      // getDedupeState 严格保持既有 6 字段摘要，不新增 cover_dhash
      assert.deepEqual(Object.keys(store.getDedupeState("dh-1")).sort(), [
        "approx_capped",
        "first_seen_at",
        "last_detail_at",
        "last_list_at",
        "last_price",
        "last_status",
      ]);

      // 窗外 price 变化 + cover_dhash: null 入库，不得以 null 覆盖
      const nullWrite = store.appendBatch([
        makeRec({
          item_id: "dh-1",
          seller_id: "s-dh",
          captured_at: t0 + 40 * MIN_MS,
          price: 45,
          cover_dhash: null,
        }),
      ]);
      assert.equal(nullWrite.accepted, 1);
      assert.equal(store.getSellerItems("s-dh", t0)[0].cover_dhash, "a1b2c3d4e5f60718");

      // 缺失 cover_dhash 再次写入，仍保留原值
      const missingWrite = store.appendBatch([
        makeRec({
          item_id: "dh-1",
          seller_id: "s-dh",
          captured_at: t0 + 80 * MIN_MS,
          price: 44,
        }),
      ]);
      assert.equal(missingWrite.accepted, 1);
      assert.equal(store.getSellerItems("s-dh", t0)[0].cover_dhash, "a1b2c3d4e5f60718");

      store.close();
      store = null;

      // 重启后仍保留
      reopened = backend.create(dir);
      assert.equal(reopened.getSellerItems("s-dh", t0)[0].cover_dhash, "a1b2c3d4e5f60718");

      // pruneBefore 清理早期带 dhash 原始点，最新点无 dhash 时回退去重态摘要
      const pruneRes = reopened.pruneBefore(t0 + 80 * MIN_MS);
      assert.ok(pruneRes.pruned >= 2);
      assert.equal(reopened.getSellerItems("s-dh", t0)[0].cover_dhash, "a1b2c3d4e5f60718");

      // 后续传入新的合法 64 位 dHash 可正常覆盖更新
      const newDhashWrite = reopened.appendBatch([
        makeRec({
          item_id: "dh-1",
          seller_id: "s-dh",
          captured_at: t0 + 120 * MIN_MS,
          price: 44,
          cover_dhash: "0011223344556677",
        }),
      ]);
      assert.equal(newDhashWrite.accepted, 1);
      assert.equal(reopened.getSellerItems("s-dh", t0)[0].cover_dhash, "0011223344556677");
    } finally {
      store?.close();
      reopened?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
