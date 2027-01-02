import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFollowSellBridge } from "./index.mjs";
import { UPSTREAM_DEGRADE_REASON, UPSTREAM_SNAPSHOT_API_AVAILABLE } from "./upstream-puller.mjs";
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

test("上游 Pull-to-Push 降级桩：核实无只读快照接口时安全记录降级并零发包，不影响下游与明星店同步", async () => {
  assert.equal(UPSTREAM_SNAPSHOT_API_AVAILABLE, false);
  assert.equal(UPSTREAM_DEGRADE_REASON, "upstream_pull_disabled_no_readonly_api");

  let hubCalls = 0;
  let fsCalls = 0;
  const mockHub = await startMockServer((req, res) => {
    hubCalls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.startsWith("/api/v1/trends/ranking")) {
      res.end(JSON.stringify({ ok: true, items: [], store_breakouts: [], resonance_clusters: [] }));
      return;
    }
    if (req.url.startsWith("/api/v1/sellers/star")) {
      res.end(JSON.stringify({ ok: true, sellers: [] }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  const mockFs = await startMockServer((req, res) => {
    fsCalls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-upstream-stub-"));
  const warnEvents = [];
  const logger = {
    info: () => {},
    warn: (p) => warnEvents.push(p),
    error: () => {},
    debug: () => {},
  };

  try {
    const bridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "local-test-token" },
        follow_sell: {
          enabled: true,
          upstream_pull_enabled: true,
          base_url: mockFs.baseUrl,
        },
      },
      { stateDir: tmpDir, env: {}, logger },
    );

    const startRes = bridge.upstream.start();
    assert.equal(startRes.started, false);
    assert.equal(startRes.degraded, true);
    assert.equal(startRes.reason, "upstream_pull_disabled_no_readonly_api");

    const pullRes = await bridge.upstream.pullOnce();
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.skipped, true);
    assert.equal(pullRes.degraded, true);
    assert.equal(pullRes.reason, "upstream_pull_disabled_no_readonly_api");
    assert.equal(pullRes.pulled, 0);
    assert.equal(pullRes.forwarded, 0);
    assert.equal(hubCalls, 0);
    assert.equal(fsCalls, 0);
    assert.ok(warnEvents.some((e) => e.event === "upstream_pull_disabled_no_readonly_api"));

    // 整套 runOnce：下游与明星店正常执行，上游安全降级跳过
    const runRes = await bridge.runOnce();
    assert.equal(runRes.ok, true, JSON.stringify(runRes));
    assert.equal(runRes.downstream.ok, true);
    assert.equal(runRes.seller_sync.ok, true);
    assert.equal(runRes.upstream.degraded, true);
    assert.equal(runRes.upstream.reason, "upstream_pull_disabled_no_readonly_api");
    assert.equal(hubCalls, 2);
    assert.equal(fsCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mockHub.close();
    await mockFs.close();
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
    assert.equal(res.upstream.reason, "upstream_pull_disabled_no_readonly_api");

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
