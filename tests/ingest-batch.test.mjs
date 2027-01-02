/**
 * tests/ingest-batch.test.mjs
 * POST /api/ingest/batch HTTP 契约、鉴权、部分成功、幂等与配额解耦铁律测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { buildHub } from "../hub/src/index.mjs";
import { createBatchIdCache } from "../hub/src/ingest-contract.mjs";

const HUB_TOKEN = "batch-test-hub-token-0123456789";
const INGEST_TOKEN = "batch-test-ingest-token-0123456789";
const WORKER_TOKEN = "batch-test-worker-token-0123456789";

function rawHttp(port, { method = "POST", path: reqPath = "/api/ingest/batch", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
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
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startHub(t, envOverrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-ingest-batch-"));
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: HUB_TOKEN,
    XY_INGEST_TOKEN: INGEST_TOKEN,
    XY_GUARD_QUIET_MODE: "off",
    ...envOverrides,
  });
  const bound = await built.hub.start();
  t.after(async () => {
    try {
      await built.hub.stop();
    } finally {
      try {
        built.trendsService.flushIndexSync();
      } catch {}
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
  return { ...built, dataDir, port: bound.port };
}

function validItem(idx, nowMs, overrides = {}) {
  return {
    item_id: `item-batch-${idx}`,
    captured_at: nowMs,
    price: 49.9,
    want_cnt: 12,
    browse_cnt: null,
    approx_capped: false,
    source_kind: "seller_list",
    seller_id: "seller-batch-1",
    title: `批量商品-${idx}`,
    status: "onsale",
    ...overrides,
  };
}

test("鉴权失败 / 非法 Host / 缺 source_origin / 超 200 条 (HTTP 413) 整批拒绝，且不保留双前缀", async (t) => {
  const ctx = await startHub(t);
  const nowMs = Date.now();
  const sampleBody = JSON.stringify({
    source_origin: "self_worker",
    items: [validItem(1, nowMs)],
  });

  // 1. 缺 Token -> 401
  const noAuth = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json" },
    body: sampleBody,
  });
  assert.equal(noAuth.status, 401);

  // 2. 错 Token -> 401
  const badAuth = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": "wrong-token" },
    body: sampleBody,
  });
  assert.equal(badAuth.status, 401);

  // 3. 非法 Host -> 403
  const badHost = await rawHttp(ctx.port, {
    headers: {
      Host: `evil.example:${ctx.port}`,
      "content-type": "application/json",
      "x-hub-token": HUB_TOKEN,
    },
    body: sampleBody,
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error, "forbidden_host");

  // 4. 非法 Origin -> 403
  const badOrigin = await rawHttp(ctx.port, {
    headers: {
      origin: "https://evil.example",
      "content-type": "application/json",
      "x-hub-token": HUB_TOKEN,
    },
    body: sampleBody,
  });
  assert.equal(badOrigin.status, 403);

  // 5. 缺 source_origin -> 400
  const noOriginField = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ items: [validItem(1, nowMs)] }),
  });
  assert.equal(noOriginField.status, 400);
  assert.equal(noOriginField.json.error, "invalid_source_origin");

  // 6. 空 items -> 400
  const emptyItems = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ source_origin: "self_worker", items: [] }),
  });
  assert.equal(emptyItems.status, 400);

  // 7. 超过 200 条（201 条）-> HTTP 413 Payload Too Large
  const tooMany = Array.from({ length: 201 }, (_, i) => validItem(i, nowMs));
  const overLimit = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ source_origin: "self_worker", items: tooMany }),
  });
  assert.equal(overLimit.status, 413);

  // 8. 严禁两套并存前缀：/api/v1/ingest/batch 不存在（返回 404）
  const dualPrefix = await rawHttp(ctx.port, {
    path: "/api/v1/ingest/batch",
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: sampleBody,
  });
  assert.equal(dualPrefix.status, 404);

  // 9. X-Worker-Token + X-Worker-Id 与 X-Hub-Ingest-Token 均受支持
  await ctx.taskQueue.registerWorker({
    worker_id: "wk-batch-1",
    egress_id: "eg-batch-1",
    token: WORKER_TOKEN,
  });
  const workerAuthOk = await rawHttp(ctx.port, {
    headers: {
      "content-type": "application/json",
      "x-worker-id": "wk-batch-1",
      "x-worker-token": WORKER_TOKEN,
      origin: "chrome-extension://abcdefghijklmnop",
    },
    body: sampleBody,
  });
  assert.equal(workerAuthOk.status, 200);
  assert.equal(workerAuthOk.json.ok, true);
  assert.equal(workerAuthOk.json.accepted, 1);
});

test("混合批次部分成功返回 HTTP 200，精准区分 accepted / deduped / rejected 且禁止缺失值变 0", async (t) => {
  const ctx = await startHub(t);
  const nowMs = Date.now();

  const batchPayload = {
    batch_id: "batch-mixed-001",
    source_origin: "self_passive",
    items: [
      // 0: 合法 seller_list
      validItem("ok-1", nowMs - 20_000, { price: 39.9, want_cnt: 10 }),
      // 1: 同 item 10s 后同级重复 -> deduped
      validItem("ok-1", nowMs - 10_000, { price: 39.9, want_cnt: 10 }),
      // 2: 合法 item_detail 且 price/want_cnt/browse_cnt 显式为 null（保留 null 不变 0）
      {
        item_id: "ok-nulls",
        captured_at: nowMs,
        price: null,
        want_cnt: null,
        browse_cnt: null,
        source_kind: "item_detail",
        status: "onsale",
      },
      // 3: seller_list 缺 seller_id -> rejected (missing_seller_id)
      {
        item_id: "bad-seller",
        captured_at: nowMs,
        price: 19.9,
        want_cnt: 5,
        source_kind: "seller_list",
      },
      // 4: search_radar 缺 keyword -> rejected (missing_keyword)
      {
        item_id: "bad-keyword",
        captured_at: nowMs,
        price: 19.9,
        want_cnt: 5,
        source_kind: "search_radar",
        seller_id: "seller-x",
      },
      // 5: 缺失 want_cnt -> rejected (missing_want_cnt，严禁自动填 0)
      {
        item_id: "bad-want",
        captured_at: nowMs,
        price: 19.9,
        source_kind: "item_detail",
      },
      // 6: 缺失 price -> rejected (missing_price，严禁自动填 0)
      {
        item_id: "bad-price",
        captured_at: nowMs,
        want_cnt: 3,
        source_kind: "item_detail",
      },
      // 7: 未来时间漂移超 5 分钟 -> rejected (invalid_captured_at)
      validItem("bad-future", nowMs + 10 * 60 * 1000),
      // 8: 合法 search_radar
      validItem("ok-radar", nowMs, {
        source_kind: "search_radar",
        seller_id: "seller-r",
        keyword: "闲鱼测试词",
      }),
    ],
  };

  const res = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify(batchPayload),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.batch_id, "batch-mixed-001");
  assert.equal(res.json.accepted, 3);
  assert.equal(res.json.deduped, 1);
  assert.equal(res.json.rejected.length, 5);

  const reasonsByIndex = Object.fromEntries(res.json.rejected.map((r) => [r.index, r.reason]));
  assert.equal(reasonsByIndex[3], "missing_seller_id");
  assert.equal(reasonsByIndex[4], "missing_keyword");
  assert.equal(reasonsByIndex[5], "missing_want_cnt");
  assert.equal(reasonsByIndex[6], "missing_price");
  assert.equal(reasonsByIndex[7], "invalid_captured_at");

  // 核实 null 字段严格保留为 null，未变成 0
  const nullSeries = ctx.snapshotStore.getItemSeries("ok-nulls", 0);
  assert.equal(nullSeries.length, 1);
  assert.equal(nullSeries[0].price, null);
  assert.equal(nullSeries[0].want_cnt, null);
  assert.equal(nullSeries[0].browse_cnt, null);

  // 同 batch_id 重放直接命中内存幂等缓存，不重复写入
  const replay = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify(batchPayload),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json, res.json);
  assert.equal(ctx.snapshotStore.getItemSeries("item-batch-ok-1", 0).length, 1);
});

test("配额解耦铁律：/api/ingest/batch 推送 200 条 self_worker 后，risk-guard burst_count 与日配额零变化", async (t) => {
  const ctx = await startHub(t);
  await ctx.riskGuard.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  await ctx.riskGuard.updateEgressProbe({
    egressId: "egress-worker-main",
    ok: true,
    publicIp: "198.51.100.30",
  });

  const beforeOverview = await ctx.riskGuard.getOverview();
  const beforePacing = await ctx.riskGuard.getExitPacingState("egress-worker-main");
  const beforePermit = await ctx.riskGuard.checkPermit({
    egressId: "egress-worker-main",
    action: "detail",
  });

  const nowMs = Date.now();
  const items = Array.from({ length: 200 }, (_, i) =>
    validItem(`bulk-${i}`, nowMs, {
      source_kind: i % 2 === 0 ? "seller_list" : "item_detail",
      price: 20 + i,
      want_cnt: i,
    }),
  );

  const res = await rawHttp(ctx.port, {
    headers: {
      "content-type": "application/json",
      "x-hub-token": HUB_TOKEN,
      "x-egress-id": "egress-worker-main",
    },
    body: JSON.stringify({
      batch_id: "batch-200-decouple",
      source_origin: "self_worker",
      items,
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 200);
  assert.equal(res.json.deduped, 0);
  assert.equal(res.json.rejected.length, 0);

  const afterOverview = await ctx.riskGuard.getOverview();
  const afterPacing = await ctx.riskGuard.getExitPacingState("egress-worker-main");
  const afterPermit = await ctx.riskGuard.checkPermit({
    egressId: "egress-worker-main",
    action: "detail",
  });

  assert.equal(afterPacing.burst_count, beforePacing.burst_count);
  assert.equal(afterPacing.burst_count, 0);
  assert.equal(afterPacing.cooldown_until, null);
  assert.deepEqual(
    afterOverview.egress_ledger["egress-worker-main"].counters.window_24h,
    beforeOverview.egress_ledger["egress-worker-main"].counters.window_24h,
  );
  assert.equal(afterOverview.egress_ledger["egress-worker-main"].counters.window_24h.list_reads, 0);
  assert.equal(afterOverview.egress_ledger["egress-worker-main"].counters.window_24h.detail_reads, 0);
  assert.equal(afterPermit.remaining_detail_today, beforePermit.remaining_detail_today);
});

test("对抗回归：原型键 item_id/seller_id 被拒收不写盘，且 batch_id 缓存 LRU 刷新后仍清理过期项", async (t) => {
  const ctx = await startHub(t);
  const nowMs = Date.now();
  const res = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({
      source_origin: "self_worker",
      items: [
        validItem(1, nowMs, { item_id: "constructor" }),
        validItem(2, nowMs, { item_id: "prototype" }),
        validItem(3, nowMs, { item_id: "safe-item-1", seller_id: "constructor" }),
        validItem(4, nowMs, { item_id: "safe-item-2", seller_id: "seller-ok" }),
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 1);
  assert.equal(res.json.rejected.length, 3);
  assert.equal(res.json.rejected[0].reason, "invalid_item_id");
  assert.equal(res.json.rejected[1].reason, "invalid_item_id");
  assert.equal(res.json.rejected[2].reason, "invalid_seller_id");

  // 验证 LRU 刷新后仍能正确淘汰已过期条目
  const cache = createBatchIdCache({ maxEntries: 10, ttlMs: 10_000 });
  cache.set("k1", { n: 1 }, 1_000);
  cache.set("k2", { n: 2 }, 5_000);
  assert.deepEqual(cache.get("k1", 6_000), { n: 1 }); // k1 被移至 Map 尾部但 ts 仍为 1_000
  // t=12_000 时 k1 已过期（12000-1000>=10000），k2 未过期（12000-5000<10000）
  cache.set("k3", { n: 3 }, 12_000);
  assert.equal(cache.get("k1", 12_000), null);
  assert.deepEqual(cache.get("k2", 12_000), { n: 2 });
  assert.equal(cache.size(), 2);
});

test("cover_dhash 归一不拒收：合法大写空白归一为小写入库，非法/空/数字安全归一为 null 不拒收整条快照", async (t) => {
  const ctx = await startHub(t);
  const nowMs = Date.now();
  const res = await rawHttp(ctx.port, {
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({
      batch_id: "batch-dhash-normalize-1",
      source_origin: "self_worker",
      items: [
        validItem("dh-valid", nowMs - 5000, { cover_dhash: "  A1B2C3D4E5F60718  " }),
        validItem("dh-invalid", nowMs - 4000, { cover_dhash: "not-hex-dhash" }),
        validItem("dh-empty", nowMs - 3000, { cover_dhash: "" }),
        validItem("dh-num", nowMs - 2000, { cover_dhash: 123456789 }),
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.accepted, 4);
  assert.equal(res.json.rejected.length, 0);

  const validSeries = ctx.snapshotStore.getItemSeries("item-batch-dh-valid", 0);
  assert.equal(validSeries.length, 1);
  assert.equal(validSeries[0].cover_dhash, "a1b2c3d4e5f60718");

  for (const id of ["item-batch-dh-invalid", "item-batch-dh-empty", "item-batch-dh-num"]) {
    const series = ctx.snapshotStore.getItemSeries(id, 0);
    assert.equal(series.length, 1);
    assert.equal(series[0].cover_dhash ?? null, null);
  }
});
