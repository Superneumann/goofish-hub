/**
 * tests/dual-track-isolation-dispatch.test.mjs
 * 双轨物理隔离护栏、80/20 主动调度配额、radar_enabled 热开关与下游闭环验收测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { buildHub } from "../hub/src/index.mjs";
import { buildWorkerBatchPayload } from "../extension-worker/batch-mapper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const HUB_TOKEN = "dual-track-hub-token-0123456789";
const INGEST_TOKEN = "dual-track-ingest-token-0123456789";
const WORKER_TOKEN = "dual-track-worker-token-0123456789";
const HOUR_MS = 3600 * 1000;

function rawHttp(port, { method = "GET", path: reqPath, headers = {}, body = null } = {}) {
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-dual-track-"));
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

test("物理隔离静态与逻辑护栏：extension-passive 零主动轮询、带 seller_id 走 /api/ingest/batch 且零消耗 risk-guard 配额", async (t) => {
  // 1. 静态护栏：extension-passive/ 内绝不含主动轮询、任务拉取或后台自动开页代码
  const passiveDir = path.join(ROOT, "extension-passive");
  const passiveFiles = fs.readdirSync(passiveDir).filter((f) => f.endsWith(".js") || f.endsWith(".json"));
  const forbiddenPatterns = [
    /\/api\/worker\/task/,
    /\/api\/worker\/hello/,
    /task-queue/,
    /chrome\.alarms/,
    /chrome\.tabs\.create/,
    /search_radar/,
  ];
  for (const file of passiveFiles) {
    const content = fs.readFileSync(path.join(passiveDir, file), "utf8");
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(content), false, `extension-passive/${file} 不得包含主动轮询/任务派发代码 (${pat})`);
    }
  }

  // 2. 逻辑验证：extension-passive/sw.js 收到带 seller_id 的旁路条目时，固定以 source_origin=self_passive 推送至 /api/ingest/batch
  const swCode = fs.readFileSync(path.join(passiveDir, "sw.js"), "utf8");
  const capturedReqs = [];
  const listeners = [];
  const timers = [];
  const sandbox = {
    chrome: {
      storage: {
        local: {
          get: (_keys, cb) => cb({ ingestToken: INGEST_TOKEN, hubBase: "http://127.0.0.1:18780" }),
          set: (_val, cb) => cb && cb(),
        },
        onChanged: { addListener: () => {} },
      },
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
    },
    fetch: (url, init) => {
      capturedReqs.push({ url, init });
      return Promise.resolve({ status: 200, ok: true });
    },
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
    URL,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    isFinite,
    console,
  };
  vm.runInNewContext(swCode, sandbox, { filename: "passive-sw.js" });
  listeners[0]({
    type: "passive_batch",
    items: [
      {
        item_id: "p-item-1",
        seller_id: "passive-rising-1",
        title: "复古奶油地垫",
        price: 59,
        wantCnt: 35,
        browseCnt: null,
        status: "on_sale",
      },
      {
        item_id: "p-item-2",
        seller_id: "passive-rising-1",
        title: "复古奶油地垫大号",
        price: 79,
        wantCnt: 42,
        browseCnt: null,
        approx_capped: false,
        status: "on_sale",
      },
    ],
  });
  for (const fn of timers) fn();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(capturedReqs.length, 1);
  assert.equal(capturedReqs[0].url, "http://127.0.0.1:18780/api/ingest/batch");
  const sentBody = JSON.parse(capturedReqs[0].init.body);
  assert.equal(sentBody.source_origin, "self_passive");
  assert.equal(sentBody.items.length, 2);
  assert.equal(sentBody.items[0].source_kind, "passive_browse");
  assert.equal(sentBody.items[0].seller_id, "passive-rising-1");

  // 3. 端到端验证：将该 batch 直接发往本地 Hub -> 驱动新星候选单，且 risk-guard 出口配额与 burst_count 零消耗
  const ctx = await startHub(t);
  await ctx.riskGuard.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  await ctx.riskGuard.updateEgressProbe({ egressId: "eg-worker-1", ok: true, publicIp: "198.51.100.20" });

  const ingestRes = await rawHttp(ctx.port, {
    method: "POST",
    path: "/api/ingest/batch",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": INGEST_TOKEN,
    },
    body: JSON.stringify(sentBody),
  });
  assert.equal(ingestRes.status, 200);
  assert.equal(ingestRes.json.accepted, 2);

  const candRes = await rawHttp(ctx.port, {
    method: "GET",
    path: "/api/v1/sellers/candidates",
    headers: { "x-hub-token": HUB_TOKEN },
  });
  assert.equal(candRes.status, 200);
  assert.equal(candRes.json.candidates.length, 1);
  assert.equal(candRes.json.candidates[0].seller_id, "passive-rising-1");
  assert.deepEqual(candRes.json.candidates[0].tracks, ["self_passive"]);

  const pacing = await ctx.riskGuard.getExitPacingState("eg-worker-1");
  assert.equal(pacing.burst_count, 0);
  const overview = await ctx.riskGuard.getOverview();
  assert.equal(overview.egress_ledger["eg-worker-1"].counters.window_24h.list_reads, 0);
  assert.equal(overview.egress_ledger["eg-worker-1"].counters.window_24h.detail_reads, 0);

  // 4. extension-worker/batch-mapper.mjs 复用 counts.mjs + imgrules.mjs 清洗验证
  const workerPayload = buildWorkerBatchPayload({
    task: { kind: "search_radar", keyword: "复古地垫", ref: "复古地垫" },
    items: [
      {
        item_id: "w-1",
        seller_id: "s-radar-1",
        title: "测试雷达商品",
        price: "¥68.5",
        wantRaw: "1.2万+人想要",
        browseRaw: "无效文本",
        status: "on_sale",
        images: [
          "https://img.alicdn.com/imgextra/i1/22001/O1CN01aaa_!!22001-0-fleamarket.jpg_300x300.jpg",
          "https://img.alicdn.com/tps/i4/TB1deco-tps-100-100.png",
        ],
      },
    ],
    nowMs: Date.now(),
  });
  assert.equal(workerPayload.source_origin, "self_worker");
  assert.equal(workerPayload.items.length, 1);
  assert.equal(workerPayload.items[0].source_kind, "search_radar");
  assert.equal(workerPayload.items[0].keyword, "复古地垫");
  assert.equal(workerPayload.items[0].want_cnt, 12000);
  assert.equal(workerPayload.items[0].approx_capped, true);
  assert.equal(workerPayload.items[0].browse_cnt, null); // 解析失败严格保持 null，严禁填 0
  assert.deepEqual(workerPayload.items[0].images, [
    "https://img.alicdn.com/imgextra/i1/22001/O1CN01aaa_!!22001-0-fleamarket.jpg",
  ]);

  // 5. batch-mapper 壳页标题「闲鱼 - 闲不住？上闲鱼！」与 -tps- 占位图拦截验证
  const shellPayload = buildWorkerBatchPayload({
    task: { kind: "item_detail" },
    items: [
      {
        item_id: "shell-1",
        seller_id: "s-shell-1",
        title: "闲鱼 - 闲不住？上闲鱼！",
        price: 0,
        want_cnt: null,
        browse_cnt: null,
        images: ["https://gw.alicdn.com/imgextra/i1/O1CN01xxxx-2-tps-200-200.png"],
      },
      {
        item_id: "shell-2",
        seller_id: "s-shell-2",
        title: "  闲鱼-闲不住?上闲鱼! ",
        price: 19.9,
        want_cnt: 3,
      },
    ],
    nowMs: Date.now(),
  });
  assert.equal(shellPayload.items.length, 2);
  assert.equal(shellPayload.items[0].title, "");
  assert.equal("images" in shellPayload.items[0], false);
  assert.equal(shellPayload.items[1].title, "");
});

test("调度配额 80/20、待建档明星店优先与 radar_enabled 热关闭零影响 star_sellers", async (t) => {
  const ctx = await startHub(t);
  await ctx.riskGuard.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  await ctx.riskGuard.updateEgressProbe({ egressId: "eg-quota", ok: true, publicIp: "198.51.100.40" });
  await ctx.taskQueue.registerWorker({
    worker_id: "w-quota",
    egress_id: "eg-quota",
    token: WORKER_TOKEN,
  });

  // 准备 10 家明星店：前 2 家待建档（baseline_seeded_at=null），后 8 家已封板
  const now = Date.now();
  for (let i = 1; i <= 10; i += 1) {
    const sid = `star-q-${i}`;
    ctx.sellerPool.addStarSeller({ seller_id: sid, category: "home_decor", nowMs: now - 10_000 + i });
    if (i > 2) {
      ctx.sellerPool.recordSellerSweepResult({ seller_id: sid, completed: true, sweptAt: now - 5_000 });
    }
  }
  // 准备 4 个扫词雷达关键词
  for (let k = 1; k <= 4; k += 1) {
    ctx.sellerPool.upsertWatchKeyword({
      keyword: `雷达词-${k}`,
      category: "home_decor",
      max_pages: 2,
      nowMs: now - 10_000 + k,
    });
  }

  // 入队 10 个 seller_list + 4 个 search_radar，验证前 10 次派活严格按待建档优先 + 80/20 配额
  for (let i = 1; i <= 10; i += 1) {
    await ctx.taskQueue.enqueueTask({
      kind: "seller_list",
      ref: `star-q-${i}`,
      seller_id: `star-q-${i}`,
      category: "home_decor",
      url: `https://www.goofish.com/personal?userId=star-q-${i}`,
      dueAtMs: now - 1000,
      nowMs: now,
    });
  }
  for (let k = 1; k <= 4; k += 1) {
    await ctx.taskQueue.enqueueTask({
      kind: "search_radar",
      ref: `雷达词-${k}`,
      keyword: `雷达词-${k}`,
      category: "home_decor",
      max_pages: 2,
      url: `https://www.goofish.com/search?q=k${k}`,
      dueAtMs: now - 1000,
      nowMs: now,
    });
  }

  let leaseSeq = 0;
  const mockGuard = {
    checkPermit: async () => ({ allowed: true, lease_id: `lease_q_${++leaseSeq}` }),
    reportOutcome: async () => {},
    getCooldownWindows: async () => [],
  };

  const dispatched = [];
  for (let step = 0; step < 10; step += 1) {
    const task = await ctx.taskQueue.leaseNextTask({
      worker_id: "w-quota",
      guard: mockGuard,
      nowMs: now + step * 1000,
    });
    assert.ok(task, `第 ${step + 1} 次应成功领活`);
    dispatched.push(task);
    await ctx.taskQueue.completeTask({
      worker_id: "w-quota",
      task_id: task.task_id,
      lease_id: task.lease_id,
      ok: true,
      sweep_complete: true,
      items: [],
      guard: mockGuard,
      nowMs: now + step * 1000 + 500,
    });
  }

  // 1. 最先派发的 2 个必须是待建档新店（star-q-1、star-q-2）
  assert.deepEqual(
    dispatched.slice(0, 2).map((d) => `${d.kind}:${d.ref}`),
    ["seller_list:star-q-1", "seller_list:star-q-2"],
  );

  // 2. 10 次派发中精确符合 80% / 20%（8 次 seller_list + 2 次 search_radar）
  const starCount = dispatched.filter((d) => d.kind === "seller_list").length;
  const radarCount = dispatched.filter((d) => d.kind === "search_radar").length;
  assert.equal(starCount, 8);
  assert.equal(radarCount, 2);

  // 3. search_radar 任务载荷必带 keyword 与 category
  const radarTasks = dispatched.filter((d) => d.kind === "search_radar");
  assert.ok(radarTasks.every((rt) => typeof rt.keyword === "string" && rt.category === "home_decor"));

  // 4. 通过 HTTP 接口热关闭 radar_enabled -> 立即停止派发剩余 search_radar，且 star_sellers 正常继续运行
  const toggleRes = await rawHttp(ctx.port, {
    method: "POST",
    path: "/api/v1/radar/config",
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ radar_enabled: false }),
  });
  assert.equal(toggleRes.status, 200);
  assert.equal(toggleRes.json.radar_enabled, false);

  const afterToggle = [];
  for (let i = 0; i < 4; i += 1) {
    const tNext = await ctx.taskQueue.leaseNextTask({
      worker_id: "w-quota",
      guard: mockGuard,
      nowMs: now + 20_000 + i * 1000,
    });
    if (!tNext) break;
    afterToggle.push(tNext);
    await ctx.taskQueue.completeTask({
      worker_id: "w-quota",
      task_id: tNext.task_id,
      lease_id: tNext.lease_id,
      ok: true,
      sweep_complete: true,
      items: [],
      guard: mockGuard,
      nowMs: now + 20_000 + i * 1000 + 500,
    });
  }
  assert.equal(afterToggle.length, 2); // 剩余的 2 个 star_sellers 全部正常派完
  assert.ok(afterToggle.every((x) => x.kind === "seller_list"));
});

test("下游闭环：GET /api/v1/trends/ranking 返回新品超店均线与共振置顶；POST /api/v1/trends/marks (adopt/ignore) 触发 Tier C 停采与 eval-events 落盘", async (t) => {
  const ctx = await startHub(t);
  const now = Date.now();
  const tSeed = now - 36 * HOUR_MS;
  const tStart = now - 25 * HOUR_MS;
  const tEnd = now - 1 * HOUR_MS;

  // 1. 通过管理 API 收录 2 家明星店并完成建档
  for (const sid of ["star-e2e-1", "star-e2e-2"]) {
    const addRes = await rawHttp(ctx.port, {
      method: "POST",
      path: "/api/v1/sellers/star",
      headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
      body: JSON.stringify({ seller_id: sid, category: "home_decor" }),
    });
    assert.equal(addRes.status, 200);
    assert.equal(addRes.json.seller.baseline_seeded_at, null);
    ctx.sellerPool.recordSellerSweepResult({ seller_id: sid, completed: true, sweptAt: tSeed });
  }

  // 2. 通过 /api/ingest/batch 灌入新品样本（5 款基线 + 1 款超店均线兼共振款 + 另一家明星店同款共振新品）
  const items = [];
  for (let i = 1; i <= 5; i += 1) {
    items.push(
      {
        item_id: `e2e-base-${i}`,
        captured_at: tStart,
        price: 45,
        want_cnt: 2,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        seller_id: "star-e2e-1",
        title: `纯色极简棉麻坐垫款${i}`,
        status: "onsale",
      },
      {
        item_id: `e2e-base-${i}`,
        captured_at: tEnd,
        price: 45,
        want_cnt: 5, // delta = 3
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        seller_id: "star-e2e-1",
        title: `纯色极简棉麻坐垫款${i}`,
        status: "onsale",
      },
    );
  }
  items.push(
    {
      item_id: "e2e-breakout-res-1",
      captured_at: tStart,
      price: 98,
      want_cnt: 3,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      seller_id: "star-e2e-1",
      title: "全新包邮 复古法式奶油风客厅地垫防滑",
      status: "onsale",
    },
    {
      item_id: "e2e-breakout-res-1",
      captured_at: tEnd,
      price: 98,
      want_cnt: 33, // delta = 30 > median(3)*2.0
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      seller_id: "star-e2e-1",
      title: "全新包邮 复古法式奶油风客厅地垫防滑",
      status: "onsale",
    },
    {
      item_id: "e2e-res-2",
      captured_at: tEnd - 2 * HOUR_MS,
      price: 92,
      want_cnt: 18,
      browse_cnt: null,
      approx_capped: false,
      source_kind: "seller_list",
      seller_id: "star-e2e-2",
      title: "现货实拍 复古法式奶油风客厅防滑地垫",
      status: "onsale",
    },
  );

  const batchRes = await rawHttp(ctx.port, {
    method: "POST",
    path: "/api/ingest/batch",
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ source_origin: "self_worker", items }),
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.json.rejected.length, 0);

  // 3. GET /api/v1/trends/ranking 暴露新品超店均线与共振置顶
  const rankRes = await rawHttp(ctx.port, {
    method: "GET",
    path: "/api/v1/trends/ranking",
    headers: { "x-hub-token": HUB_TOKEN },
  });
  assert.equal(rankRes.status, 200);
  assert.equal(rankRes.json.ok, true);
  assert.ok(Array.isArray(rankRes.json.items));
  assert.equal(rankRes.json.store_breakouts.length, 1);
  assert.equal(rankRes.json.store_breakouts[0].item_id, "e2e-breakout-res-1");
  assert.equal(rankRes.json.store_breakouts[0].breakout, true);
  assert.equal(rankRes.json.resonance_clusters.length, 1);
  assert.equal(rankRes.json.resonance_clusters[0].label, "疑似同款共振");

  // 支持 view=breakout 查询参数筛选
  const breakoutViewRes = await rawHttp(ctx.port, {
    method: "GET",
    path: "/api/v1/trends/ranking?view=breakout&category=home_decor",
    headers: { "x-hub-token": HUB_TOKEN },
  });
  assert.equal(breakoutViewRes.status, 200);
  assert.equal(breakoutViewRes.json.items.length, 1);
  assert.equal(breakoutViewRes.json.items[0].item_id, "e2e-breakout-res-1");

  // 4. POST /api/v1/trends/marks 标记 adopt 与 ignore -> 立即触发 Tier C 停采并写入 eval-events
  const adoptRes = await rawHttp(ctx.port, {
    method: "POST",
    path: "/api/v1/trends/marks",
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ item_id: "e2e-breakout-res-1", action: "adopt", reason: "已选入跟卖" }),
  });
  assert.equal(adoptRes.status, 200);
  assert.equal(adoptRes.json.tier, "C");
  assert.equal(ctx.trendsService.isItemStopped("e2e-breakout-res-1"), true);

  const ignoreRes = await rawHttp(ctx.port, {
    method: "POST",
    path: "/api/v1/trends/marks",
    headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
    body: JSON.stringify({ item_id: "e2e-res-2", action: "ignore", reason: "利润偏薄" }),
  });
  assert.equal(ignoreRes.status, 200);
  assert.equal(ignoreRes.json.tier, "C");
  assert.equal(ctx.trendsService.isItemStopped("e2e-res-2"), true);

  // 停采后再次尝试为已 adopt/ignore 商品入队 item_detail，必须被 Tier C 直接跳过
  const enqueueAdopt = await ctx.taskQueue.enqueueTask({
    kind: "item_detail",
    ref: "e2e-breakout-res-1",
    url: "https://www.goofish.com/item?id=e2e-breakout-res-1",
    isItemStopped: (id) => ctx.trendsService.isItemStopped(id),
    nowMs: now,
  });
  assert.equal(enqueueAdopt.skipped, true);
  assert.equal(enqueueAdopt.reason, "TIER_C_OR_INACTIVE");

  // 停采后榜单中不再出现已 adopt / ignore 的商品与共振簇
  const rankAfter = await rawHttp(ctx.port, {
    method: "GET",
    path: "/api/v1/trends/ranking",
    headers: { "x-hub-token": HUB_TOKEN },
  });
  assert.equal(rankAfter.json.store_breakouts.length, 0);
  assert.equal(rankAfter.json.resonance_clusters.length, 0);

  // 核验 eval-events-*.ndjson 无感埋点已写入 adopt 与 ignore 事件
  const trendsDir = path.join(ctx.dataDir, "trends");
  const evalFiles = fs.readdirSync(trendsDir).filter((f) => f.startsWith("eval-events-"));
  assert.ok(evalFiles.length >= 1);
  const events = evalFiles
    .flatMap((f) => fs.readFileSync(path.join(trendsDir, f), "utf8").trim().split(/\r?\n/))
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(events.some((e) => e.type === "user_action" && e.item_id === "e2e-breakout-res-1" && e.action === "adopt"));
  assert.ok(events.some((e) => e.type === "user_action" && e.item_id === "e2e-res-2" && e.action === "ignore"));

  // P2-1 回归：原型键 item_id 调用 /api/v1/trends/marks 必须返回 400 且不污染 marks
  for (const badId of ["__proto__", "constructor", "prototype"]) {
    const badMarkRes = await rawHttp(ctx.port, {
      method: "POST",
      path: "/api/v1/trends/marks",
      headers: { "content-type": "application/json", "x-hub-token": HUB_TOKEN },
      body: JSON.stringify({ item_id: badId, action: "ignore" }),
    });
    assert.equal(badMarkRes.status, 400);
    assert.equal(badMarkRes.json.error, "invalid_mark_action");
  }
});
