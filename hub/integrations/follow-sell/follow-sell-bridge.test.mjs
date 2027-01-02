import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createFollowSellBridge } from "./index.mjs";
import {
  MIN_UPSTREAM_POLL_INTERVAL_MS,
  loadFollowSellConfig,
} from "./config.mjs";
import {
  UPSTREAM_SNAPSHOT_API_AVAILABLE,
  createUpstreamPuller,
  mapUpstreamSnapshotRow,
  parseChinaTimestampMs,
} from "./upstream-puller.mjs";
import { createFollowSellGuard } from "./guard.mjs";
import { buildHub } from "../../src/index.mjs";

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw ? JSON.parse(raw) : null);
    });
    req.on("error", reject);
  });
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

test("下游链路：拉取爆款 -> 推送 /api/hot/batch -> 回写 /api/v1/trends/marks；二次执行幂等不重复；:8600 失败绝不回写 marks", async () => {
  const hubMarksReceived = [];
  const fsHotBatches = [];
  let fsFailNext = true;
  let marksFailOnce = false;

  const rankingItems = [
    { item_id: "810000000001", title: "爆款A", price: 39.9, trendScore: 88, stage: "rising_hot", pinned: true, dismissed: false, tier: "A" },
    { item_id: "810000000002", title: "爆款B", price: 49.9, trendScore: 72, stage: "rising_hot", pinned: false, dismissed: false, tier: "B" },
    { item_id: "810000000003", title: "低分过滤", price: 19.9, trendScore: 30, stage: "early_signal", pinned: false, dismissed: false, tier: "B" },
    { item_id: "810000000004", title: "已停采忽略", price: 29.9, trendScore: 95, stage: "rising_hot", pinned: false, dismissed: true, tier: "C" },
  ];

  const mockHub = await startMockServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(req.headers["x-hub-token"], "local-test-token");
    if (req.method === "GET" && url.pathname === "/api/v1/trends/ranking") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: rankingItems, store_breakouts: [], resonance_clusters: [] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/trends/marks") {
      const body = await readJsonBody(req);
      if (marksFailOnce) {
        marksFailOnce = false;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "transient_mark_error" }));
        return;
      }
      hubMarksReceived.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, item_id: body.item_id, action: body.action }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockFs = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/hot/batch") {
      const body = await readJsonBody(req);
      fsHotBatches.push(body);
      if (fsFailNext) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "upstream_500" }));
        return;
      }
      const ids = String(body.text || "")
        .split("\n")
        .map((line) => {
          const m = /id=(\d+)/.exec(line);
          return m ? m[1] : "";
        })
        .filter(Boolean);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: ids.length, added: ids, existing: [], failed: [], refresh_started: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-downstream-"));
  const logs = [];
  const logger = {
    info: (p) => logs.push({ level: "info", ...p }),
    warn: (p) => logs.push({ level: "warn", ...p }),
    error: (p) => logs.push({ level: "error", ...p }),
    debug: () => {},
  };

  try {
    const createBridge = () =>
      createFollowSellBridge(
        {
          hub: { base_url: mockHub.baseUrl, token: "local-test-token" },
          follow_sell: {
            enabled: true,
            base_url: mockFs.baseUrl,
            downstream: { min_score: 60, tag: "v15-test" },
          },
        },
        { stateDir: tmpDir, env: {}, logger },
      );

    const bridge = createBridge();

    // 1) :8600 返回 500：绝不提前回写 marks，也不写入 pushed-items.json
    const failRun = await bridge.downstream.syncOnce();
    assert.equal(failRun.ok, false);
    assert.equal(failRun.error, "follow_sell_http_error");
    assert.equal(failRun.status, 500);
    assert.equal(hubMarksReceived.length, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, "pushed-items.json")), false);

    // 2) :8600 恢复 200，但第 1 条 marks 写回短暂失败：验证推送成功且已落盘防重，第 2 次仅补写 marks 不重推 :8600
    fsFailNext = false;
    marksFailOnce = true;
    const partialRun = await bridge.downstream.syncOnce();
    assert.equal(partialRun.ok, false);
    assert.deepEqual(partialRun.pushed, ["810000000001", "810000000002"]);
    assert.deepEqual(partialRun.marks_written, ["810000000002"]);
    assert.equal(partialRun.mark_failed.length, 1);
    assert.equal(fsHotBatches.length, 2);
    assert.equal(fsHotBatches[1].tag, "v15-test");
    assert.match(fsHotBatches[1].text, /id=810000000001/);
    assert.match(fsHotBatches[1].text, /id=810000000002/);
    assert.doesNotMatch(fsHotBatches[1].text, /810000000003/);
    assert.doesNotMatch(fsHotBatches[1].text, /810000000004/);

    // 3) 再次运行（模拟重启新实例）：仅补写 810000000001 的 marks，绝不重复向 :8600 发包
    const bridgeReloaded = createBridge();
    const retryMarksRun = await bridgeReloaded.downstream.syncOnce();
    assert.equal(retryMarksRun.ok, true);
    assert.deepEqual(retryMarksRun.pushed, []);
    assert.deepEqual(retryMarksRun.marks_written, ["810000000001"]);
    assert.equal(fsHotBatches.length, 2);
    assert.equal(hubMarksReceived.length, 2);
    assert.deepEqual(
      hubMarksReceived.map((m) => [m.item_id, m.action]).sort(),
      [
        ["810000000001", "adopt"],
        ["810000000002", "adopt"],
      ],
    );

    // 4) 第三次运行：全部幂等跳过，零新增 :8600 推送、零新增 marks
    const noopRun = await bridgeReloaded.downstream.syncOnce();
    assert.equal(noopRun.ok, true);
    assert.deepEqual(noopRun.pushed, []);
    assert.deepEqual(noopRun.marks_written, []);
    assert.equal(noopRun.already_pushed, 2);
    assert.equal(fsHotBatches.length, 2);
    assert.equal(hubMarksReceived.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mockHub.close();
    await mockFs.close();
  }
});

test("明星店同步：差量同步新收录 seller_id 至 /api/sellers，重复无冗余请求，失败自动退避", async () => {
  const hubSellers = [
    { seller_id: "2200111111", category: "virtual_docs", enabled: true, note: "头部资料店" },
    { seller_id: "2200222222", category: "virtual_docs", enabled: true, note: "" },
    { seller_id: "2200333333", category: "virtual_docs", enabled: false, note: "已停用应跳过" },
  ];
  const receivedSellers = [];
  let failSellersEndpoint = false;

  const mockHub = await startMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/sellers/star") {
      const enabledOnly = url.searchParams.get("enabled") === "true";
      const list = enabledOnly ? hubSellers.filter((s) => s.enabled) : hubSellers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sellers: list }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockFs = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/sellers") {
      const body = await readJsonBody(req);
      if (failSellersEndpoint) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "busy" }));
        return;
      }
      receivedSellers.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: receivedSellers.length, ...body }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-sellers-"));
  let fakeNow = 1_800_000_000_000;

  try {
    const bridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "local-test-token" },
        follow_sell: {
          enabled: true,
          base_url: mockFs.baseUrl,
          seller_sync: { interval_sec: 180, max_scroll: 4, backoff_base_ms: 10000 },
        },
      },
      { stateDir: tmpDir, env: {}, now: () => fakeNow },
    );

    // 首次差量同步 2 家启用明星店
    const first = await bridge.sellerSync.syncOnce();
    assert.equal(first.ok, true);
    assert.deepEqual(first.synced, ["2200111111", "2200222222"]);
    assert.equal(receivedSellers.length, 2);
    assert.equal(receivedSellers[0].seller_url, "https://www.goofish.com/personal?userId=2200111111");
    assert.equal(receivedSellers[0].nick, "头部资料店");
    assert.equal(receivedSellers[0].interval_sec, 180);
    assert.equal(receivedSellers[0].max_scroll, 4);
    // 确认仅含非凭据字段
    assert.deepEqual(Object.keys(receivedSellers[0]).sort(), [
      "interval_sec",
      "max_scroll",
      "nick",
      "seller_url",
    ]);

    // 重复执行：零冗余请求
    const second = await bridge.sellerSync.syncOnce();
    assert.equal(second.ok, true);
    assert.deepEqual(second.synced, []);
    assert.equal(second.already_synced, 2);
    assert.equal(receivedSellers.length, 2);

    // 新增第 3 家明星店，模拟 :8600 故障触发 Fail-Closed 退避
    hubSellers.push({ seller_id: "2200444444", category: "virtual_docs", enabled: true, note: "新星店" });
    failSellersEndpoint = true;
    const failedRun = await bridge.sellerSync.syncOnce();
    assert.equal(failedRun.ok, false);
    assert.equal(failedRun.failed.length, 1);
    assert.equal(failedRun.failed[0].seller_id, "2200444444");
    assert.ok(failedRun.next_retry_at > fakeNow);

    // 退避窗口内自动跳过，零请求打向 :8600
    const backoffSkipped = await bridge.sellerSync.syncOnce();
    assert.equal(backoffSkipped.skipped, true);
    assert.equal(backoffSkipped.reason, "backoff_active");

    // 退避窗口过期且 :8600 恢复后，仅增量同步 2200444444
    fakeNow += 20000;
    failSellersEndpoint = false;
    const recovered = await bridge.sellerSync.syncOnce();
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.synced, ["2200444444"]);
    assert.equal(receivedSellers.length, 3);
    assert.equal(receivedSellers[2].seller_url, "https://www.goofish.com/personal?userId=2200444444");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mockHub.close();
    await mockFs.close();
  }
});

function createUpstreamMockSqlite(dbPath, { missingColumn = false } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE hot_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT UNIQUE,
      seller_id TEXT,
      title TEXT,
      price REAL,
      alive INTEGER
    );
    CREATE TABLE hot_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT,
      price REAL,
      browse_cnt INTEGER,
      want_cnt INTEGER,
      item_status INTEGER,
      ${missingColumn ? "legacy_ts TEXT" : "captured_at TEXT"}
    );
    -- 敏感诱饵表（严禁被读取）
    CREATE TABLE accounts (id INTEGER, cookie TEXT);
    CREATE TABLE workers (id INTEGER, token TEXT);
    CREATE TABLE proxies (id INTEGER, proxy_url TEXT);
    CREATE TABLE app_config (k TEXT, v TEXT);
  `);
  db.prepare("INSERT INTO accounts VALUES (1, 'DO_NOT_READ_COOKIE')").run();
  db.prepare("INSERT INTO proxies VALUES (1, 'http://secret:pass@198.51.100.1:8080')").run();
  return db;
}

test("上游 SQLite 只读游标回流：分页、+08:00 解析、price<=0/壳页/缺seller_id 清洗、500 不推进游标、200 落盘续跑与 Fail-Closed", async () => {
  assert.equal(UPSTREAM_SNAPSHOT_API_AVAILABLE, true);
  assert.equal(parseChinaTimestampMs("2026-12-30 10:15:30"), Date.parse("2026-12-30T10:15:30+08:00"));
  assert.equal(parseChinaTimestampMs("not-a-timestamp"), null);
  assert.equal(parseChinaTimestampMs("2026-02-31 10:00:00"), null);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-upstream-sqlite-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const badSchemaDbPath = path.join(tmpRoot, "bad_schema.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqlite(dbPath);
  const insItem = db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  );
  // 1) 正常商品，snap_price=0 将回退到 fallback_price=29.9
  insItem.run("item-101", "seller-101", "网易云音乐黑胶会员月卡", 29.9, 1);
  // 2) 壳页标题 + alive=0 下架 + snap_price/fallback_price 均 <= 0 -> price=null, status="off", 省略 title
  insItem.run("item-102", "seller-102", "闲鱼 - 闲不住？上闲鱼！", 0, 0);
  // 3) 正常商品但 item_status=1 -> status="unknown"
  insItem.run("item-103", "", "网盘SVIP年卡直充", 88.0, 1);
  // item-104 不在 hot_items 中（模拟 LEFT JOIN 缺失 6.61% seller_id）

  const insSnap = db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insSnap.run(1, "item-101", 0, 320, 18, 0, "2026-12-30 10:00:00");
  insSnap.run(2, "item-102", -5, null, null, 0, "2026-12-30 10:05:00");
  insSnap.run(3, "item-103", 88.0, 100, 0, 1, "2026-12-30 10:10:00");
  insSnap.run(4, "item-104", 19.9, 50, 4, 0, "2026-12-30 10:15:00");
  // 第 5、6 行：全损坏时间戳批次（用于验证全脏批推进游标不死循环）
  insSnap.run(5, "item-bad-ts", 9.9, 10, 1, 0, "BAD_TIMESTAMP");
  insSnap.run(6, "item-bad-ts-2", 9.9, 10, 1, 0, "2026-02-31 12:00:00");
  db.close();

  const badDb = createUpstreamMockSqlite(badSchemaDbPath, { missingColumn: true });
  badDb.close();

  const receivedBatches = [];
  let failNextWith500 = false;

  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      if (failNextWith500) {
        failNextWith500 = false;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "hub_internal_error" }));
        return;
      }
      receivedBatches.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const logs = [];
  const logger = {
    info: (p) => logs.push({ level: "info", ...p }),
    warn: (p) => logs.push({ level: "warn", ...p }),
    error: (p) => logs.push({ level: "error", ...p }),
    debug: () => {},
  };

  try {
    // 1. enabled=false / upstream_pull_enabled=false / 路径为空或不存在 -> 零发包安全跳过
    const disabledBridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "t1" },
        follow_sell: {
          enabled: false,
          upstream_pull_enabled: true,
          upstream_sqlite_path: dbPath,
        },
      },
      { stateDir, env: {}, logger },
    );
    const disabledRes = await disabledBridge.upstream.pullOnce();
    assert.equal(disabledRes.skipped, true);
    assert.equal(disabledRes.reason, "integration_disabled");
    assert.equal(receivedBatches.length, 0);

    const missingFileBridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "t1" },
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          upstream_sqlite_path: path.join(tmpRoot, "does-not-exist.sqlite3"),
        },
      },
      { stateDir, env: {}, logger },
    );
    const missingFileRes = await missingFileBridge.upstream.pullOnce();
    assert.equal(missingFileRes.skipped, true);
    assert.equal(missingFileRes.reason, "upstream_sqlite_not_found");
    assert.equal(receivedBatches.length, 0);

    // 2. 缺列 PRAGMA table_info Fail-Closed 拦截（start 与 pullOnce 均拒绝且零发包）
    const badSchemaBridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "t1" },
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          upstream_sqlite_path: badSchemaDbPath,
        },
      },
      { stateDir, env: {}, logger },
    );
    const badStart = badSchemaBridge.upstream.start();
    assert.equal(badStart.started, false);
    assert.equal(badStart.reason, "schema_mismatch");
    const badPull = await badSchemaBridge.upstream.pullOnce();
    assert.equal(badPull.ok, false);
    assert.equal(badPull.reason, "schema_mismatch");
    assert.deepEqual(badPull.missing.hot_snapshots, ["captured_at"]);
    assert.equal(receivedBatches.length, 0);

    // 3. 正常桥接（每批 limit=2）：先模拟 Hub 返回 500 -> 游标绝不推进
    const createActiveBridge = () =>
      createFollowSellBridge(
        {
          hub: { base_url: mockHub.baseUrl, token: "t1", ingest_token: "ing-t1" },
          follow_sell: {
            enabled: true,
            upstream_pull_enabled: true,
            upstream_sqlite_path: dbPath,
            upstream_batch_limit: 2,
          },
        },
        { stateDir, env: {}, logger },
      );

    const bridge = createActiveBridge();
    failNextWith500 = true;
    const failBatch = await bridge.upstream.pullOnce();
    assert.equal(failBatch.ok, false);
    assert.equal(failBatch.status, 500);
    assert.equal(failBatch.last_snap_id, 0);
    assert.equal(fs.existsSync(path.join(stateDir, "cursor.json")), false);

    // 4. Hub 恢复 200：第 1 批（snap_id 1..2）成功推送并落盘游标
    const page1 = await bridge.upstream.pullOnce();
    assert.equal(page1.ok, true);
    assert.equal(page1.status, 200);
    assert.equal(page1.batch_id, "follow-sell-sql-1-2");
    assert.equal(page1.forwarded, 2);
    assert.equal(page1.last_snap_id, 2);
    assert.equal(receivedBatches.length, 1);

    const b1 = receivedBatches[0];
    assert.equal(b1.source_origin, "follow_sell");
    assert.equal(b1.batch_id, "follow-sell-sql-1-2");
    assert.equal(b1.items[0].item_id, "item-101");
    assert.equal(b1.items[0].source_kind, "item_detail");
    assert.equal(b1.items[0].seller_id, "seller-101");
    assert.equal(b1.items[0].price, 29.9); // snap_price=0 回退 fallback_price
    assert.equal(b1.items[0].captured_at, Date.parse("2026-12-30T10:00:00+08:00"));
    assert.equal(b1.items[0].want_cnt, 18);
    assert.equal(b1.items[0].browse_cnt, 320);
    assert.equal(b1.items[0].title, "网易云音乐黑胶会员月卡");
    assert.equal(b1.items[0].status, "onsale");

    // 第 2 条：壳页标题被省略、price<=0 -> null、缺失 want/browse -> null、alive=0 -> off
    assert.equal(b1.items[1].item_id, "item-102");
    assert.equal(b1.items[1].price, null);
    assert.equal(b1.items[1].want_cnt, null);
    assert.equal(b1.items[1].browse_cnt, null);
    assert.equal("title" in b1.items[1], false);
    assert.equal(b1.items[1].status, "off");

    // 5. 模拟进程重启新建实例：从 cursor.json 续跑第 2 批（snap_id 3..4）
    const reloadedBridge = createActiveBridge();
    assert.equal(reloadedBridge.upstream.getStatus().last_snap_id, 2);
    const page2 = await reloadedBridge.upstream.pullOnce();
    assert.equal(page2.ok, true);
    assert.equal(page2.batch_id, "follow-sell-sql-3-4");
    assert.equal(page2.last_snap_id, 4);
    assert.equal(receivedBatches.length, 2);

    const b2 = receivedBatches[1];
    assert.equal(b2.items[0].item_id, "item-103");
    assert.equal("seller_id" in b2.items[0], false); // 空 seller_id 不传
    assert.equal(b2.items[0].want_cnt, 0); // 有效 0 整数保留
    assert.equal(b2.items[0].status, "unknown");
    assert.equal(b2.items[1].item_id, "item-104");
    assert.equal("seller_id" in b2.items[1], false); // LEFT JOIN 缺失 seller_id 正常走 item_detail
    assert.equal(b2.items[1].source_kind, "item_detail");
    assert.equal(b2.items[1].status, "onsale");

    // 6. 第 3 批（snap_id 5..6）全部时间戳损坏：零发包但推进游标防死循环
    const page3 = await reloadedBridge.upstream.pullOnce();
    assert.equal(page3.ok, true);
    assert.equal(page3.pulled, 2);
    assert.equal(page3.forwarded, 0);
    assert.equal(page3.skipped_invalid, 2);
    assert.equal(page3.last_snap_id, 6);
    assert.equal(receivedBatches.length, 2);

    // 7. 第 4 批：已追平最新游标，零发包；同时验证并发重入保护（pull_in_progress）
    const [concurrentA, concurrentB] = await Promise.all([
      reloadedBridge.upstream.pullOnce(),
      reloadedBridge.upstream.pullOnce(),
    ]);
    assert.equal(concurrentA.ok, true);
    assert.equal(concurrentB.ok, true);
    assert.equal(concurrentA.last_snap_id, 6);
    assert.equal(receivedBatches.length, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});

test("端到端契约对齐：桥接层直连真实 Hub server 跑通下游推送、Tier C 停采、eval-events 与明星店同步且零触碰 risk-guard", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-e2e-"));
  const dataDir = path.join(tmpRoot, "hub-data");
  const bridgeStateDir = path.join(tmpRoot, "bridge-state");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(bridgeStateDir, { recursive: true });

  const hubToken = "ephemeral-e2e-hub-token";
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: hubToken,
    XY_INGEST_TOKEN: "ephemeral-e2e-ingest-token",
    XY_GUARD_QUIET_MODE: "off",
  });
  const { hub: hubServer, sellerPool, trendsService, riskGuard } = built;

  // 造 1 家已收录明星店 + 1 条高分置顶爆款
  sellerPool.addStarSeller({
    seller_id: "2200999888",
    category: "virtual_docs",
    enabled: true,
    note: "实测明星店",
  });

  const nowMs = Date.now();
  await trendsService.ingestSnapshots({
    egressId: "egress-test",
    source: "ext_passive",
    action: "list",
    items: [
      {
        item_id: "990011223344",
        seller_id: "2200999888",
        title: "实测爆款虚拟资料合集",
        price: 29.9,
        want_cnt: 30,
        browse_cnt: 300,
        ts: nowMs - 2 * 3600 * 1000,
      },
      {
        item_id: "990011223344",
        seller_id: "2200999888",
        title: "实测爆款虚拟资料合集",
        price: 29.9,
        want_cnt: 95,
        browse_cnt: 1200,
        ts: nowMs - 5 * 60 * 1000,
      },
    ],
    nowMs,
  });
  trendsService.recordMarkAction({ item_id: "990011223344", action: "pin", nowMs });

  const fsHotPayloads = [];
  const fsSellerPayloads = [];
  const mockFs = await startMockServer(async (req, res) => {
    const body = await readJsonBody(req);
    if (req.method === "POST" && req.url === "/api/hot/batch") {
      fsHotPayloads.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: 1, added: ["990011223344"], existing: [], failed: [], refresh_started: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/sellers") {
      fsSellerPayloads.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 1, seller_id: "2200999888", ...body }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const { port } = await hubServer.start();
    const guardBefore = await riskGuard.getOverview();

    const bridge = createFollowSellBridge(
      {
        hub: { base_url: `http://127.0.0.1:${port}`, token: hubToken },
        follow_sell: {
          enabled: true,
          base_url: mockFs.baseUrl,
          downstream: { min_score: 0, tag: "e2e-hub" },
        },
      },
      { stateDir: bridgeStateDir, env: {} },
    );

    const res = await bridge.runOnce();
    assert.equal(res.ok, true);
    assert.deepEqual(res.downstream.pushed, ["990011223344"]);
    assert.deepEqual(res.downstream.marks_written, ["990011223344"]);
    assert.deepEqual(res.seller_sync.synced, ["2200999888"]);
    assert.equal(res.upstream.skipped, true);
    assert.equal(res.upstream.reason, "upstream_pull_disabled");

    // 真实 Hub 侧校验：已触发 Tier C 停采 + eval-events 落盘 + risk-guard 零额度消耗
    assert.equal(trendsService.isItemStopped("990011223344"), true);
    const trendsDir = path.join(dataDir, "trends");
    const evalFiles = fs.readdirSync(trendsDir).filter((f) => f.startsWith("eval-events-") && f.endsWith(".ndjson"));
    assert.ok(evalFiles.length >= 1, `expected eval-events-*.ndjson in ${trendsDir}`);
    const evalText = fs.readFileSync(path.join(trendsDir, evalFiles[0]), "utf8");
    assert.match(evalText, /"item_id":"990011223344"/);
    assert.match(evalText, /"action":"adopt"/);

    const guardAfter = await riskGuard.getOverview();
    assert.deepEqual(guardAfter.egress_ledger, guardBefore.egress_ledger);
    assert.equal(fsHotPayloads.length, 1);
    assert.equal(fsSellerPayloads.length, 1);
  } finally {
    await hubServer.stop();
    await mockFs.close();
    try {
      trendsService.flushIndexSync();
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("上游 SQLite 回流直连真实 Hub /api/ingest/batch：严格通过真实契约校验且零消耗 risk-guard 配额", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-upstream-realhub-"));
  const dataDir = path.join(tmpRoot, "hub-data");
  const bridgeStateDir = path.join(tmpRoot, "bridge-state");
  const sqlitePath = path.join(tmpRoot, "follow_sell.sqlite3");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(bridgeStateDir, { recursive: true });

  const db = createUpstreamMockSqlite(sqlitePath);
  db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  ).run("991122334455", "2200777666", "音乐会员月卡直充", 18.8, 1);
  db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  ).run("991122334456", "", "闲鱼 - 闲不住？上闲鱼！", 0, 1);
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(10, "991122334455", 18.8, 210, 12, 0, "2026-12-30 14:30:00");
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(11, "991122334456", 0, 88, 3, 0, "2026-12-30 14:35:00");
  db.close();

  const ingestToken = "ephemeral-upstream-ingest-token";
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: "ephemeral-upstream-hub-token",
    XY_INGEST_TOKEN: ingestToken,
    XY_GUARD_QUIET_MODE: "off",
  });
  const { hub: hubServer, trendsService, riskGuard } = built;

  try {
    const { port } = await hubServer.start();
    const guardBefore = await riskGuard.getOverview();

    const bridge = createFollowSellBridge(
      {
        hub: { base_url: `http://127.0.0.1:${port}`, token: "ephemeral-upstream-hub-token", ingest_token: ingestToken },
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          downstream_push_enabled: false,
          seller_sync_enabled: false,
          upstream_sqlite_path: sqlitePath,
          upstream_batch_limit: 50,
        },
      },
      { stateDir: bridgeStateDir, env: {} },
    );

    const res = await bridge.upstream.pullOnce();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 200);
    assert.equal(res.batch_id, "follow-sell-sql-10-11");
    assert.equal(res.forwarded, 2);
    assert.equal(res.last_snap_id, 11);
    assert.equal(res.hub_response.ok, true);
    assert.equal(res.hub_response.accepted, 2);
    assert.deepEqual(res.hub_response.rejected, []);

    const guardAfter = await riskGuard.getOverview();
    assert.deepEqual(guardAfter.egress_ledger, guardBefore.egress_ledger);
  } finally {
    await hubServer.stop();
    try {
      trendsService.flushIndexSync();
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("P1-1 回归：upstream_poll_interval_ms 极小值/小数钳制至 >=5000ms，0/负数/非法串回退 60000ms", () => {
  assert.equal(MIN_UPSTREAM_POLL_INTERVAL_MS, 5000);

  for (const tiny of [0.5, 1, 10, 100, 4999, "0.5", "1", "100"]) {
    const cfgFromOv = loadFollowSellConfig({
      overrides: { follow_sell: { upstream_poll_interval_ms: tiny } },
      env: {},
    });
    assert.equal(cfgFromOv.follow_sell.upstream_poll_interval_ms, 5000);
    assert.equal(cfgFromOv.follow_sell.upstream.poll_interval_ms, 5000);

    const cfgFromEnv = loadFollowSellConfig({
      env: { XY_FOLLOW_SELL_UPSTREAM_POLL_INTERVAL_MS: String(tiny) },
    });
    assert.equal(cfgFromEnv.follow_sell.upstream_poll_interval_ms, 5000);

    const guard = createFollowSellGuard({ follow_sell: { enabled: false } });
    const puller = createUpstreamPuller(
      { follow_sell: { upstream_poll_interval_ms: tiny } },
      { guard },
    );
    assert.equal(puller.getStatus().poll_interval_ms, 5000);
  }

  for (const invalid of [0, -10, "0", "-10", "abc", NaN, Infinity, true]) {
    const cfgFromOv = loadFollowSellConfig({
      overrides: { follow_sell: { upstream_poll_interval_ms: invalid } },
      env: {},
    });
    assert.equal(cfgFromOv.follow_sell.upstream_poll_interval_ms, 60000);

    const cfgFromEnv = loadFollowSellConfig({
      env: { XY_FOLLOW_SELL_UPSTREAM_POLL_INTERVAL_MS: String(invalid) },
    });
    assert.equal(cfgFromEnv.follow_sell.upstream_poll_interval_ms, 60000);

    const guard = createFollowSellGuard({ follow_sell: { enabled: false } });
    const puller = createUpstreamPuller(
      { follow_sell: { upstream_poll_interval_ms: invalid } },
      { guard },
    );
    assert.equal(puller.getStatus().poll_interval_ms, 60000);
  }
});

test("P1-2 回归：cursor.json 损坏、目录路径或 EBUSY 读取失败均 Fail-Closed 中止，绝不归零游标、不发包、不覆写磁盘", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-cursor-failclosed-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqlite(dbPath);
  db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  ).run("item-201", "seller-201", "回归测试商品A", 19.9, 1);
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(100, "item-201", 19.9, 50, 5, 0, "2026-12-30 12:00:00");
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(101, "item-201", 19.9, 60, 6, 0, "2026-12-30 12:05:00");
  db.close();

  const receivedBatches = [];
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      receivedBatches.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const bridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "t1", ingest_token: "ing-t1" },
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          downstream_push_enabled: false,
          seller_sync_enabled: false,
          upstream_sqlite_path: dbPath,
          upstream_batch_limit: 1,
        },
      },
      { stateDir, env: {} },
    );

    // 先正常推进游标至高位 100
    const first = await bridge.upstream.pullOnce();
    assert.equal(first.ok, true);
    assert.equal(first.last_snap_id, 100);
    assert.equal(receivedBatches.length, 1);

    const cursorPath = path.join(stateDir, "cursor.json");

    // 场景 1：cursor.json 内容损坏（非法 JSON）
    const brokenContent = "{broken json";
    fs.writeFileSync(cursorPath, brokenContent, "utf8");
    const brokenRes = await bridge.upstream.pullOnce();
    assert.equal(brokenRes.ok, false);
    assert.equal(brokenRes.skipped, false);
    assert.equal(brokenRes.error, "cursor_read_failed");
    assert.equal(brokenRes.last_snap_id, 100);
    assert.equal(bridge.upstream.getStatus().last_snap_id, 100);
    assert.equal(receivedBatches.length, 1);
    assert.equal(fs.readFileSync(cursorPath, "utf8"), brokenContent);

    // 场景 2：cursor.json 关键字段 last_snap_id 损坏（负数）
    const badFieldContent = JSON.stringify({ last_snap_id: -5, last_synced_at: null });
    fs.writeFileSync(cursorPath, badFieldContent, "utf8");
    const badFieldRes = await bridge.upstream.pullOnce();
    assert.equal(badFieldRes.ok, false);
    assert.equal(badFieldRes.error, "cursor_read_failed");
    assert.equal(badFieldRes.last_snap_id, 100);
    assert.equal(receivedBatches.length, 1);
    assert.equal(fs.readFileSync(cursorPath, "utf8"), badFieldContent);

    // 场景 3：模拟 Windows 暂态锁 EBUSY 持续失败（重试 3 次后仍 Fail-Closed，不归零、不发包）
    const validCursorContent = JSON.stringify({ last_snap_id: 100, last_synced_at: "2026-12-30T04:00:00.000Z" });
    fs.writeFileSync(cursorPath, validCursorContent, "utf8");
    const origReadFileSync = fs.readFileSync;
    let ebusyCalls = 0;
    const readMock = t.mock.method(fs, "readFileSync", function mockedRead(targetPath, ...rest) {
      if (path.resolve(String(targetPath)) === path.resolve(cursorPath)) {
        ebusyCalls += 1;
        const err = new Error("EBUSY: resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      return origReadFileSync.call(fs, targetPath, ...rest);
    });
    try {
      const ebusyRes = await bridge.upstream.pullOnce();
      assert.equal(ebusyRes.ok, false);
      assert.equal(ebusyRes.skipped, false);
      assert.equal(ebusyRes.error, "cursor_read_failed");
      assert.equal(ebusyRes.last_snap_id, 100);
      assert.equal(ebusyCalls, 4); // 首次 + 最多 3 次退避重试
      assert.equal(bridge.upstream.getStatus().last_snap_id, 100);
      assert.equal(receivedBatches.length, 1);
    } finally {
      readMock.mock.restore();
    }
    assert.equal(fs.readFileSync(cursorPath, "utf8"), validCursorContent);

    // 场景 4：cursor.json 路径为目录（无法读取）
    const dirCursorPath = path.join(tmpRoot, "cursor-is-dir");
    fs.mkdirSync(dirCursorPath, { recursive: true });
    const guard = createFollowSellGuard({
      follow_sell: { enabled: true, upstream_pull_enabled: true },
    });
    let dirHubCalls = 0;
    const dirPuller = createUpstreamPuller(
      {
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          upstream_sqlite_path: dbPath,
        },
      },
      {
        guard,
        cursorFilePath: dirCursorPath,
        hubClient: {
          postIngestBatch: async () => {
            dirHubCalls += 1;
            return { status: 200, data: { ok: true } };
          },
        },
      },
    );
    const dirRes = await dirPuller.pullOnce();
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.skipped, false);
    assert.equal(dirRes.error, "cursor_read_failed");
    assert.equal(dirHubCalls, 0);
    assert.equal(fs.statSync(dirCursorPath).isDirectory(), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});

test("空白串回归：want_cnt 与 browse_cnt 为纯空白串时映射为 null 而非 0，有效 0 保留", () => {
  const mappedBlank = mapUpstreamSnapshotRow({
    snap_id: 1,
    item_id: "item-blank-cnt",
    snap_price: 25,
    fallback_price: 25,
    want_cnt: "   ",
    browse_cnt: " ",
    item_status: 0,
    alive: 1,
    captured_at: "2026-12-30 10:00:00",
    seller_id: "seller-1",
    title: "正常测试商品标题",
  });
  assert.equal(mappedBlank.ok, true);
  assert.equal(mappedBlank.item.want_cnt, null);
  assert.equal(mappedBlank.item.browse_cnt, null);

  const mappedZero = mapUpstreamSnapshotRow({
    snap_id: 2,
    item_id: "item-zero-cnt",
    snap_price: 25,
    fallback_price: 25,
    want_cnt: 0,
    browse_cnt: "0",
    item_status: 0,
    alive: 1,
    captured_at: "2026-12-30 10:00:00",
    seller_id: "seller-1",
    title: "正常测试商品标题",
  });
  assert.equal(mappedZero.ok, true);
  assert.equal(mappedZero.item.want_cnt, 0);
  assert.equal(mappedZero.item.browse_cnt, 0);
});

const NEW_ITEMS_ALL_COLUMNS = [
  ["id", "INTEGER PRIMARY KEY AUTOINCREMENT"],
  ["item_id", "TEXT"],
  ["seller_id", "TEXT"],
  ["title", "TEXT"],
  ["price", "REAL"],
  ["item_status", "INTEGER"],
  ["want_cnt", "INTEGER"],
  ["browse_cnt", "INTEGER"],
  ["fingerprint", "TEXT"],
  ["created_at", "TEXT"],
  ["updated_at", "TEXT"],
  ["alive", "INTEGER"],
];

function createUpstreamMockSqliteWithNewItems(dbPath, { missingColumns = [] } = {}) {
  const db = createUpstreamMockSqlite(dbPath);
  const missing = new Set(missingColumns);
  const cols = NEW_ITEMS_ALL_COLUMNS.filter(([name]) => !missing.has(name))
    .map(([name, def]) => `${name} ${def}`)
    .join(",\n      ");
  db.exec(`CREATE TABLE new_items (\n      ${cols}\n    );`);
  return db;
}

function insertNewItemRow(db, row) {
  const entries = Object.entries(row);
  const cols = entries.map(([k]) => k).join(", ");
  const placeholders = entries.map(() => "?").join(", ");
  db.prepare(`INSERT INTO new_items (${cols}) VALUES (${placeholders})`).run(
    ...entries.map(([, v]) => v),
  );
}

function buildNewItemRow(overrides = {}) {
  return {
    item_id: "new-item",
    seller_id: "seller-a",
    title: "正常新商品标题",
    price: 19.9,
    item_status: 0,
    want_cnt: 5,
    browse_cnt: 100,
    fingerprint: "0123456789abcdef",
    created_at: "2026-12-30 09:00:00",
    updated_at: "2026-12-30 10:00:00",
    alive: 1,
    ...overrides,
  };
}

function createBridgeLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };
}

function makeUpstreamBridge({ stateDir, hubBaseUrl, sqlitePath, batchLimit = 2, token = "t1", ingestToken = "ing-t1" }) {
  return createFollowSellBridge(
    {
      hub: { base_url: hubBaseUrl, token, ingest_token: ingestToken },
      follow_sell: {
        enabled: true,
        upstream_pull_enabled: true,
        downstream_push_enabled: false,
        seller_sync_enabled: false,
        upstream_sqlite_path: sqlitePath,
        upstream_batch_limit: batchLimit,
      },
    },
    { stateDir, env: {}, logger: createBridgeLogger() },
  );
}

test("new_items 回归：源库无 new_items 表优雅跳过且不影响 hot_snapshots 回流", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-missing-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqlite(dbPath);
  db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  ).run("item-301", "seller-301", "老表正常商品", 29.9, 1);
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(1, "item-301", 29.9, 50, 5, 0, "2026-12-30 10:00:00");
  db.close();

  const batches = [];
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      batches.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const bridge = makeUpstreamBridge({ stateDir, hubBaseUrl: mockHub.baseUrl, sqlitePath: dbPath });
    const res = await bridge.upstream.pullOnce();
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.batch_id, "follow-sell-sql-1-1");
    assert.equal(res.forwarded, 1);
    assert.equal(res.last_snap_id, 1);
    assert.equal(res.new_items.ok, true);
    assert.equal(res.new_items.skipped, true);
    assert.equal(res.new_items.reason, "table_missing");
    assert.equal(res.new_items.last_new_item_id, 0);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].batch_id, "follow-sell-sql-1-1");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});

test("new_items 回归：表存在但缺 fingerprint 等关键列时 Fail-Closed 且不推进 last_new_item_id、不破坏 hot_snapshots", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-schema-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqliteWithNewItems(dbPath, { missingColumns: ["fingerprint"] });
  db.prepare(
    "INSERT INTO hot_items (item_id, seller_id, title, price, alive) VALUES (?, ?, ?, ?, ?)",
  ).run("item-401", "seller-401", "爆款快照商品", 39.9, 1);
  db.prepare(
    "INSERT INTO hot_snapshots (id, item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(1, "item-401", 39.9, 60, 6, 0, "2026-12-30 10:00:00");
  db.close();

  const batches = [];
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      batches.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const bridge = makeUpstreamBridge({ stateDir, hubBaseUrl: mockHub.baseUrl, sqlitePath: dbPath });
    const res = await bridge.upstream.pullOnce();
    assert.equal(res.ok, false);
    assert.equal(res.error, "schema_mismatch");
    assert.equal(res.forwarded, 1);
    assert.equal(res.last_snap_id, 1);
    assert.equal(res.last_new_item_id, 0);
    assert.equal(res.new_items.ok, false);
    assert.equal(res.new_items.reason, "schema_mismatch");
    assert.equal(res.new_items.error, "schema_mismatch");
    assert.deepEqual(res.new_items.missing.new_items, ["fingerprint"]);
    assert.equal(res.new_items.last_new_item_id, 0);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].batch_id, "follow-sell-sql-1-1");
    assert.equal(bridge.upstream.getStatus().last_snap_id, 1);
    assert.equal(bridge.upstream.getStatus().last_new_item_id, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});

test("new_items 回归：独立游标分页、重启续跑、旧 cursor 默认 0、fingerprint 透传与字段清洗", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-paging-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqliteWithNewItems(dbPath);
  // id=1 正常：fingerprint 大写转小写，updated_at 优先
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-1",
      seller_id: "seller-a",
      title: "正常新商品一",
      price: 19.9,
      item_status: 0,
      want_cnt: 5,
      browse_cnt: 100,
      fingerprint: "0123456789ABCDEF",
      created_at: "2026-12-30 09:00:00",
      updated_at: "2026-12-30 10:00:00",
      alive: 1,
    }),
  );
  // id=2 清洗：默认 0 计数 -> null、price=0 -> null、非法 fingerprint 不传、壳页标题省略、缺 seller_id 回退 item_detail、updated_at 非法回退 created_at
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-2",
      seller_id: "",
      title: "闲鱼 - 闲不住？上闲鱼！",
      price: 0,
      item_status: 0,
      want_cnt: 0,
      browse_cnt: 0,
      fingerprint: "not-a-valid-dhash",
      created_at: "2026-12-30 09:05:00",
      updated_at: "BAD_TIMESTAMP",
      alive: 1,
    }),
  );
  // id=3 alive=0 -> off，want_cnt 正整数保留、browse_cnt=0 -> null
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-3",
      seller_id: "seller-b",
      title: "下架商品三",
      price: 25.5,
      item_status: 1,
      want_cnt: 7,
      browse_cnt: 0,
      fingerprint: "ffffffffffffffff",
      created_at: "2026-12-30 09:10:00",
      updated_at: "2026-12-30 11:00:00",
      alive: 0,
    }),
  );
  // id=4 缺 item_id -> 无效行跳过
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "",
      seller_id: "seller-c",
      title: "缺 item id",
      updated_at: "2026-12-30 11:30:00",
    }),
  );
  // id=5 正常：item_status=1 -> unknown
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-5",
      seller_id: "seller-d",
      title: "状态未知商品五",
      price: 9.9,
      item_status: 1,
      want_cnt: 3,
      browse_cnt: 30,
      fingerprint: "AAAAAAAAAAAAAAAA",
      created_at: "2026-12-30 09:20:00",
      updated_at: "2026-12-30 12:00:00",
      alive: 1,
    }),
  );
  db.close();

  const batches = [];
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      batches.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const findNewItemsBatch = (batchId) => batches.find((b) => b.batch_id === batchId);

  try {
    const bridge = makeUpstreamBridge({ stateDir, hubBaseUrl: mockHub.baseUrl, sqlitePath: dbPath, batchLimit: 2 });

    // 第 1 页：id 1..2（snapshots 为空，仅 new_items 发包）
    const page1 = await bridge.upstream.pullOnce();
    assert.equal(page1.ok, true);
    assert.equal(page1.new_items.ok, true);
    assert.equal(page1.new_items.batch_id, "follow-sell-new-items-1-2");
    assert.equal(page1.new_items.pulled, 2);
    assert.equal(page1.new_items.forwarded, 2);
    assert.equal(page1.new_items.skipped_invalid, 0);
    assert.equal(page1.new_items.last_new_item_id, 2);
    assert.equal(page1.last_new_item_id, 2);

    const b1 = findNewItemsBatch("follow-sell-new-items-1-2");
    assert.ok(b1);
    assert.equal(b1.source_origin, "follow_sell");
    assert.equal(b1.items.length, 2);
    const i1 = b1.items[0];
    assert.equal(i1.item_id, "ni-1");
    assert.equal(i1.source_kind, "seller_list");
    assert.equal(i1.seller_id, "seller-a");
    assert.equal(i1.cover_dhash, "0123456789abcdef");
    assert.equal(i1.captured_at, Date.parse("2026-12-30T10:00:00+08:00"));
    assert.equal(i1.price, 19.9);
    assert.equal(i1.want_cnt, 5);
    assert.equal(i1.browse_cnt, 100);
    assert.equal(i1.title, "正常新商品一");
    assert.equal(i1.status, "onsale");

    // id=2 全字段清洗断言
    const i2 = b1.items[1];
    assert.equal(i2.item_id, "ni-2");
    assert.equal(i2.source_kind, "item_detail");
    assert.equal("seller_id" in i2, false);
    assert.equal("title" in i2, false);
    assert.equal("cover_dhash" in i2, false);
    assert.equal(i2.price, null);
    assert.equal(i2.want_cnt, null);
    assert.equal(i2.browse_cnt, null);
    assert.equal(i2.captured_at, Date.parse("2026-12-30T09:05:00+08:00"));
    assert.equal(i2.status, "onsale");

    // 模拟重启新实例：从 cursor.json 续跑第 2 页 id 3..4
    const reloaded = makeUpstreamBridge({ stateDir, hubBaseUrl: mockHub.baseUrl, sqlitePath: dbPath, batchLimit: 2 });
    assert.equal(reloaded.upstream.getStatus().last_new_item_id, 2);
    const page2 = await reloaded.upstream.pullOnce();
    assert.equal(page2.ok, true);
    assert.equal(page2.new_items.batch_id, "follow-sell-new-items-3-4");
    assert.equal(page2.new_items.pulled, 2);
    assert.equal(page2.new_items.forwarded, 1);
    assert.equal(page2.new_items.skipped_invalid, 1);
    assert.equal(page2.new_items.last_new_item_id, 4);

    const b2 = findNewItemsBatch("follow-sell-new-items-3-4");
    assert.ok(b2);
    const i3 = b2.items[0];
    assert.equal(i3.item_id, "ni-3");
    assert.equal(i3.status, "off");
    assert.equal(i3.want_cnt, 7);
    assert.equal(i3.browse_cnt, null);
    assert.equal(i3.cover_dhash, "ffffffffffffffff");
    assert.equal(i3.captured_at, Date.parse("2026-12-30T11:00:00+08:00"));

    // 第 3 页：id 5
    const page3 = await reloaded.upstream.pullOnce();
    assert.equal(page3.ok, true);
    assert.equal(page3.new_items.batch_id, "follow-sell-new-items-5-5");
    assert.equal(page3.new_items.forwarded, 1);
    assert.equal(page3.new_items.last_new_item_id, 5);
    const b3 = findNewItemsBatch("follow-sell-new-items-5-5");
    assert.ok(b3);
    assert.equal(b3.items[0].item_id, "ni-5");
    assert.equal(b3.items[0].status, "unknown");
    assert.equal(b3.items[0].cover_dhash, "aaaaaaaaaaaaaaaa");

    // 第 4 页：已追平，零发包
    const beforeCount = batches.length;
    const page4 = await reloaded.upstream.pullOnce();
    assert.equal(page4.ok, true);
    assert.equal(page4.new_items.pulled, 0);
    assert.equal(page4.new_items.forwarded, 0);
    assert.equal(page4.new_items.last_new_item_id, 5);
    assert.equal(batches.length, beforeCount);
    assert.equal(reloaded.upstream.getStatus().last_new_item_id, 5);

    // 旧 cursor.json（缺少 last_new_item_id）向下兼容默认 0，能重新读到 id=1
    const legacyStateDir = path.join(tmpRoot, "legacy-state");
    fs.mkdirSync(legacyStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyStateDir, "cursor.json"),
      JSON.stringify({ last_snap_id: 0, last_synced_at: null }),
      "utf8",
    );
    const legacyBridge = makeUpstreamBridge({
      stateDir: legacyStateDir,
      hubBaseUrl: mockHub.baseUrl,
      sqlitePath: dbPath,
      batchLimit: 2,
    });
    assert.equal(legacyBridge.upstream.getStatus().last_new_item_id, 0);
    const legacyRun = await legacyBridge.upstream.pullOnce();
    assert.equal(legacyRun.ok, true);
    assert.equal(legacyRun.new_items.batch_id, "follow-sell-new-items-1-2");
    assert.equal(legacyRun.new_items.last_new_item_id, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});

test("new_items 回归：Hub 500 不推进 last_new_item_id，恢复 200 后原子落盘并由真实 Hub 接收", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-500-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqliteWithNewItems(dbPath);
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-500-a",
      seller_id: "seller-500",
      title: "500 测试商品 A",
      price: 12.5,
      fingerprint: "0011223344556677",
      created_at: "2026-12-30 09:00:00",
      updated_at: "2026-12-30 10:00:00",
      alive: 1,
    }),
  );
  db.close();

  const batches = [];
  let failNextWith500 = false;
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      const body = await readJsonBody(req);
      batches.push(body);
      if (failNextWith500) {
        failNextWith500 = false;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "hub_internal_error" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const bridge = makeUpstreamBridge({ stateDir, hubBaseUrl: mockHub.baseUrl, sqlitePath: dbPath, batchLimit: 10 });
    failNextWith500 = true;
    const failed = await bridge.upstream.pullOnce();
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "hub_ingest_http_error");
    assert.equal(failed.status, 500);
    assert.equal(failed.last_new_item_id, 0);
    assert.equal(failed.new_items.ok, false);
    assert.equal(failed.new_items.status, 500);
    assert.equal(failed.new_items.last_new_item_id, 0);
    assert.equal(fs.existsSync(path.join(stateDir, "cursor.json")), false);

    const recovered = await bridge.upstream.pullOnce();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.new_items.ok, true);
    assert.equal(recovered.new_items.status, 200);
    assert.equal(recovered.new_items.batch_id, "follow-sell-new-items-1-1");
    assert.equal(recovered.new_items.forwarded, 1);
    assert.equal(recovered.last_new_item_id, 1);
    assert.equal(bridge.upstream.getStatus().last_new_item_id, 1);
    const cursorDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "cursor.json"), "utf8"));
    assert.equal(cursorDisk.last_new_item_id, 1);
    assert.ok(batches.length >= 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }

  // 真实 Hub /api/ingest/batch 接收 new_items（含 cover_dhash）
  const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-realhub-"));
  const realDataDir = path.join(realRoot, "hub-data");
  const realStateDir = path.join(realRoot, "bridge-state");
  const realSqlitePath = path.join(realRoot, "follow_sell.sqlite3");
  fs.mkdirSync(realDataDir, { recursive: true });
  fs.mkdirSync(realStateDir, { recursive: true });

  const realDb = createUpstreamMockSqliteWithNewItems(realSqlitePath);
  insertNewItemRow(
    realDb,
    buildNewItemRow({
      item_id: "ni-real-1",
      seller_id: "2200888777",
      title: "真实契约新商品一",
      price: 15.8,
      item_status: 0,
      want_cnt: 4,
      browse_cnt: 40,
      fingerprint: "AABBCCDDEEFF0011",
      created_at: "2026-12-30 09:00:00",
      updated_at: "2026-12-30 10:00:00",
      alive: 1,
    }),
  );
  insertNewItemRow(
    realDb,
    buildNewItemRow({
      item_id: "ni-real-2",
      seller_id: "",
      title: "真实契约新商品二",
      price: 0,
      item_status: 1,
      want_cnt: 0,
      browse_cnt: 0,
      fingerprint: "invalid",
      created_at: "2026-12-30 09:00:00",
      updated_at: "2026-12-30 10:05:00",
      alive: 1,
    }),
  );
  realDb.close();

  const ingestToken = "ephemeral-newitems-ingest-token";
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: realDataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: "ephemeral-newitems-hub-token",
    XY_INGEST_TOKEN: ingestToken,
    XY_GUARD_QUIET_MODE: "off",
  });
  const { hub: hubServer, trendsService } = built;
  try {
    const { port } = await hubServer.start();
    const bridge = makeUpstreamBridge({
      stateDir: realStateDir,
      hubBaseUrl: `http://127.0.0.1:${port}`,
      sqlitePath: realSqlitePath,
      batchLimit: 10,
      token: "ephemeral-newitems-hub-token",
      ingestToken,
    });
    const res = await bridge.upstream.pullOnce();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.new_items.ok, true);
    assert.equal(res.new_items.status, 200);
    assert.equal(res.new_items.batch_id, "follow-sell-new-items-1-2");
    assert.equal(res.new_items.forwarded, 2);
    assert.equal(res.new_items.hub_response.ok, true);
    assert.equal(res.new_items.hub_response.accepted, 2);
    assert.deepEqual(res.new_items.hub_response.rejected, []);
    assert.equal(res.last_new_item_id, 2);
  } finally {
    await hubServer.stop();
    try {
      trendsService.flushIndexSync();
    } catch {}
    fs.rmSync(realRoot, { recursive: true, force: true });
  }
});

test("new_items 回归：cursor.json 中 last_new_item_id 负数或非整数时 Fail-Closed，不发包且不覆写磁盘", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-newitems-badcursor-"));
  const dbPath = path.join(tmpRoot, "follow_sell.sqlite3");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const db = createUpstreamMockSqliteWithNewItems(dbPath);
  insertNewItemRow(
    db,
    buildNewItemRow({
      item_id: "ni-cursor-1",
      seller_id: "seller-cursor",
      title: "坏游标测试商品",
      updated_at: "2026-12-30 10:00:00",
    }),
  );
  db.close();

  let hubCalls = 0;
  const mockHub = await startMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/ingest/batch") {
      hubCalls += 1;
      const body = await readJsonBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.items.length, deduped: 0, rejected: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cursorPath = path.join(stateDir, "cursor.json");
  try {
    for (const badValue of [-1, 1.5, "3", null]) {
      const content = JSON.stringify({ last_snap_id: 0, last_new_item_id: badValue, last_synced_at: null });
      fs.writeFileSync(cursorPath, content, "utf8");
      const bridge = makeUpstreamBridge({
        stateDir,
        hubBaseUrl: mockHub.baseUrl,
        sqlitePath: dbPath,
      });
      const res = await bridge.upstream.pullOnce();
      assert.equal(res.ok, false);
      assert.equal(res.skipped, false);
      assert.equal(res.error, "cursor_read_failed");
      assert.equal(res.last_snap_id, 0);
      assert.equal(res.last_new_item_id, 0);
      assert.equal(hubCalls, 0);
      assert.equal(fs.readFileSync(cursorPath, "utf8"), content);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await mockHub.close();
  }
});
