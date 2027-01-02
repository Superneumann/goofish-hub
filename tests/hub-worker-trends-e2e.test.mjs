import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { buildHub } from "../hub/src/index.mjs";
import { createHubServer } from "../hub/src/server.mjs";

const HUB_TOKEN = "e2e-hub-token-0123456789abcdef";
const INGEST_TOKEN = "e2e-ingest-token-0123456789abcdef";
const WORKER_TOKEN = "e2e-worker-token-0123456789abcdef";

function readJsonBody(response) {
  const text = response.bodyText.trim();
  return text === "" ? null : JSON.parse(text);
}

function rawHttp(port, { method = "GET", path: requestPath = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: { connection: "close", ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function startHub(t, envOverrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-worker-trends-e2e-"));
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: HUB_TOKEN,
    XY_INGEST_TOKEN: INGEST_TOKEN,
    XY_GUARD_DETAIL_PER_HOUR: "100",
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
      } catch {
        // ignore flush errors during cleanup
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  return {
    ...built,
    dataDir,
    port: bound.port,
    baseUrl: `http://127.0.0.1:${bound.port}`,
  };
}

async function api(
  ctx,
  requestPath,
  { method = "GET", token = null, ingestToken = null, headers = {}, body = null } = {}
) {
  const mergedHeaders = { ...headers };
  if (token !== null) {
    mergedHeaders["x-hub-token"] = token;
  }
  if (ingestToken !== null) {
    mergedHeaders["x-hub-ingest-token"] = ingestToken;
  }
  let payload;
  if (body !== null) {
    mergedHeaders["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await rawHttp(ctx.port, {
    method,
    path: requestPath,
    headers: mergedHeaders,
    body: payload ?? null,
  });
  return {
    status: response.status,
    text: response.bodyText,
    json: readJsonBody(response),
  };
}

async function setupWorker(ctx, { workerId = "worker-1", egressId = "egress-worker-1" } = {}) {
  await ctx.taskQueue.registerWorker({
    worker_id: workerId,
    egress_id: egressId,
    token: WORKER_TOKEN,
  });
  const hello = await api(ctx, "/api/worker/hello", {
    method: "POST",
    headers: { "x-worker-token": WORKER_TOKEN },
    body: { worker_id: workerId, version: "0.3.2" },
  });
  assert.equal(hello.status, 200);
  return { workerId, egressId, hello: hello.json };
}

async function setupProbes(ctx, { egressId, hostIp = "203.0.113.10", egressIp = "198.51.100.20" } = {}) {
  const host = await api(ctx, "/api/guard/probe/host", {
    method: "POST",
    token: HUB_TOKEN,
    body: { public_ip: hostIp, ok: true },
  });
  assert.equal(host.status, 200);
  const egress = await api(ctx, "/api/guard/probe/egress", {
    method: "POST",
    token: HUB_TOKEN,
    body: { egress_id: egressId, ok: true, public_ip: egressIp, meta: {} },
  });
  assert.equal(egress.status, 200);
}

async function enqueue(ctx, { kind, ref, dueAtMs = 0 }) {
  const result = await ctx.taskQueue.enqueueTask({
    kind,
    ref,
    url: `https://example.invalid/item/${ref}`,
    dueAtMs,
  });
  assert.equal(result.skipped, false);
  return result.task;
}

async function lease(ctx, workerId = "worker-1") {
  return api(ctx, `/api/worker/task?worker_id=${encodeURIComponent(workerId)}`, {
    headers: { "x-worker-token": WORKER_TOKEN },
  });
}

async function complete(ctx, body) {
  return api(ctx, "/api/worker/result", {
    method: "POST",
    headers: { "x-worker-token": WORKER_TOKEN },
    body: { worker_id: "worker-1", ...body },
  });
}

async function guardOverview(ctx) {
  const res = await api(ctx, "/api/guard/overview", { token: HUB_TOKEN });
  assert.equal(res.status, 200);
  return res.json.guard;
}

test("Host 白名单拒绝非法 Host 返回 403 forbidden_host", async (t) => {
  const ctx = await startHub(t);

  const health = await rawHttp(ctx.port, {
    path: "/api/v1/health",
    headers: { Host: `evil.example:${ctx.port}` },
  });
  assert.equal(health.status, 403);
  assert.equal(readJsonBody(health).error, "forbidden_host");

  const wrongPort = await rawHttp(ctx.port, {
    path: "/api/v1/trends/ranking",
    headers: { Host: `127.0.0.1:${ctx.port + 1}` },
  });
  assert.equal(wrongPort.status, 403);
  assert.equal(readJsonBody(wrongPort).error, "forbidden_host");

  const ok = await rawHttp(ctx.port, {
    path: "/api/v1/health",
    headers: { Host: `localhost:${ctx.port}` },
  });
  assert.equal(ok.status, 200);
});

test("缺少 Token 时新路由返回 401，且 /api/worker/hello 不反向签发 Token", async (t) => {
  const ctx = await startHub(t);
  const setup = await setupWorker(ctx);
  assert.equal(setup.hello.ok, true);
  assert.equal("token" in setup.hello, false);
  assert.equal("worker_token" in setup.hello, false);
  assert.equal(JSON.stringify(setup.hello).includes(WORKER_TOKEN), false);

  const overview = await api(ctx, "/api/guard/overview");
  assert.equal(overview.status, 401);
  assert.equal(overview.json.error, "unauthorized");

  const ranking = await api(ctx, "/api/v1/trends/ranking");
  assert.equal(ranking.status, 401);
  assert.equal(ranking.json.error, "unauthorized");

  const passive = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    body: { items: [] },
  });
  assert.equal(passive.status, 401);
  assert.equal(passive.json.error, "invalid_ingest_token");

  const helloNoToken = await api(ctx, "/api/worker/hello", {
    method: "POST",
    body: { worker_id: "worker-1", version: "0.3.2" },
  });
  assert.equal(helloNoToken.status, 401);
  assert.equal(helloNoToken.json.error, "invalid_worker_token");
});

test("未探活时派活返回 204 且任务保持 pending", async (t) => {
  const ctx = await startHub(t);
  await setupWorker(ctx);
  const task = await enqueue(ctx, { kind: "seller_list", ref: "list-unprobed" });

  const leased = await lease(ctx);
  assert.equal(leased.status, 204);
  assert.equal(leased.text, "");

  const stored = ctx.taskQueue.taskStore.tasks.find((x) => x.id === task.id);
  assert.equal(stored.state, "pending");
});

test("探活 TTL 过期后派活返回 204", async (t) => {
  const ctx = await startHub(t, { XY_GUARD_PROBE_TTL_SEC: "10" });
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const stateFile = path.join(ctx.dataDir, "state", "risk_guard.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  state.host_network.last_probed_at = staleAt;
  state.egress_ledger[egressId].last_probed_at = staleAt;
  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");

  await enqueue(ctx, { kind: "seller_list", ref: "list-stale-probe" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 204);
  assert.equal(leased.text, "");
});

test("IP 重合时隔离失败派活返回 204", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId, hostIp: "203.0.113.10", egressIp: "203.0.113.10" });

  const overview = await guardOverview(ctx);
  assert.equal(overview.egress_ledger[egressId].isolation_ok, false);
  assert.equal(overview.egress_ledger[egressId].health_status, "FAIL_CLOSED");

  await enqueue(ctx, { kind: "seller_list", ref: "list-ip-overlap" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 204);
  assert.equal(leased.text, "");
});

test("cancel 释放预占且不扣详情日配额", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });
  await enqueue(ctx, { kind: "item_detail", ref: "detail-cancel-1" });

  const leased = await lease(ctx);
  assert.equal(leased.status, 200);
  assert.equal(leased.json.kind, "item_detail");

  const before = await guardOverview(ctx);
  assert.equal(before.egress_ledger[egressId].pending_leases_count, 1);

  const cancelled = await complete(ctx, {
    task_id: leased.json.task_id,
    lease_id: leased.json.lease_id,
    ok: false,
    error: "timeout",
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.ok, true);

  const after = await guardOverview(ctx);
  assert.equal(after.egress_ledger[egressId].pending_leases_count, 0);
  assert.equal(after.egress_ledger[egressId].counters.window_24h.detail_reads, 0);

  const permit = await api(
    ctx,
    `/api/v1/guard/permit?egress_id=${encodeURIComponent(egressId)}&action=detail`
  );
  assert.equal(permit.status, 200);
  assert.equal(permit.json.allowed, true);
  assert.equal(permit.json.remaining_detail_today, 45);
});

test("被动旁路入库空包与非空包均不消耗主动 list 配额，非空包正常写入趋势", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const empty = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    ingestToken: INGEST_TOKEN,
    headers: { "x-egress-id": egressId },
    body: { egress_id: egressId, items: [] },
  });
  assert.equal(empty.status, 200);
  assert.equal(empty.json.ingested, 0);

  const afterEmpty = await guardOverview(ctx);
  assert.equal(afterEmpty.egress_ledger[egressId].counters.window_24h.list_reads, 0);

  const nowMs = Date.now();
  const nonEmpty = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: egressId,
      action: "list",
      items: [
        {
          item_id: "item-passive-1",
          title: "被动旁路商品",
          price: 49,
          wantCnt: 18,
          ts: nowMs,
        },
      ],
    },
  });
  assert.equal(nonEmpty.status, 200);
  assert.equal(nonEmpty.json.ingested, 1);

  const afterNonEmpty = await guardOverview(ctx);
  assert.equal(afterNonEmpty.egress_ledger[egressId].counters.window_24h.list_reads, 0);
  assert.equal(afterNonEmpty.egress_ledger[egressId].counters.window_24h.success, 0);

  const detail = await api(ctx, "/api/v1/trends/items/item-passive-1", { token: HUB_TOKEN });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.item.item_id, "item-passive-1");
});

test("被动旁路入库后派活 detail 并补全 browseCnt", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });
  const nowMs = Date.now();

  const passive = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: egressId,
      action: "list",
      items: [
        {
          item_id: "item-browse-1",
          title: "待补浏览趋势品",
          price: 59,
          wantCnt: 20,
          ts: nowMs,
        },
      ],
    },
  });
  assert.equal(passive.status, 200);
  assert.equal(passive.json.ingested, 1);

  await enqueue(ctx, { kind: "item_detail", ref: "item-browse-1" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 200);
  assert.equal(leased.json.kind, "item_detail");
  assert.equal(leased.json.ref, "item-browse-1");

  const completed = await complete(ctx, {
    task_id: leased.json.task_id,
    lease_id: leased.json.lease_id,
    ok: true,
    items: [
      {
        item_id: "item-browse-1",
        title: "待补浏览趋势品",
        price: 59,
        wantCnt: 20,
        browseCnt: 4321,
        ts: nowMs + 1000,
      },
    ],
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.json.ok, true);
  assert.equal(completed.json.state, "done");

  const detail = await api(ctx, "/api/v1/trends/items/item-browse-1", { token: HUB_TOKEN });
  assert.equal(detail.status, 200);
  const points = detail.json.item.points;
  assert.equal(points[points.length - 1].browseCnt, 4321);
  assert.equal(detail.json.item.eval.browseNow, 4321);
});

test("dismiss 触发 Tier C 停采并跳过 item_detail 派发", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });
  const nowMs = Date.now();

  const passive = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: egressId,
      action: "list",
      items: [
        {
          item_id: "item-dismiss-1",
          title: "待忽略趋势品",
          price: 39,
          wantCnt: 15,
          ts: nowMs,
        },
      ],
    },
  });
  assert.equal(passive.status, 200);

  const mark = await api(ctx, "/api/v1/trends/marks", {
    method: "POST",
    token: HUB_TOKEN,
    body: { item_id: "item-dismiss-1", action: "dismiss", reason: "trash", rank: 1 },
  });
  assert.equal(mark.status, 200);
  assert.equal(mark.json.dismissed, true);
  assert.equal(mark.json.tier, "C");
  assert.equal(ctx.trendsService.isItemStopped("item-dismiss-1"), true);

  const task = await enqueue(ctx, { kind: "item_detail", ref: "item-dismiss-1" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 204);
  assert.equal(leased.text, "");

  const stored = ctx.taskQueue.taskStore.tasks.find((x) => x.id === task.id);
  assert.equal(stored.state, "skipped");
  assert.equal(stored.err, "tier_c_stopped");
});

test("急停阻断采集派发且保护卖家主号", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const kill = await api(ctx, "/api/guard/kill-switch", {
    method: "POST",
    token: HUB_TOKEN,
    body: { enabled: true, reason: "e2e-kill" },
  });
  assert.equal(kill.status, 200);
  assert.equal(kill.json.global_guard.kill_switch, true);
  assert.equal(kill.json.global_guard.circuit_state, "KILL_SWITCH");
  assert.ok(kill.json.global_guard.protected_never_restart.includes("ydisks_seller_engine"));

  await enqueue(ctx, { kind: "seller_list", ref: "list-kill" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 204);
  assert.equal(leased.text, "");

  const overview = await guardOverview(ctx);
  assert.equal(overview.global_guard.kill_switch, true);
  assert.ok(overview.global_guard.protected_never_restart.includes("ydisks_seller_engine"));
});

test("详情日配额 45 停派不影响 list 任务，迟到旧 lease_id 返回 409", async (t) => {
  const ctx = await startHub(t, {
    XY_GUARD_DETAIL_PER_HOUR: "100",
    XY_GUARD_DETAIL_PER_DAY: "45",
    XY_GUARD_BURST_ENABLED: "false",
  });
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  for (let i = 0; i < 45; i += 1) {
    await enqueue(ctx, { kind: "item_detail", ref: `detail-quota-${i}` });
    const leased = await lease(ctx);
    assert.equal(leased.status, 200, `detail #${i} should be leased`);
    assert.equal(leased.json.kind, "item_detail");
    const done = await complete(ctx, {
      task_id: leased.json.task_id,
      lease_id: leased.json.lease_id,
      ok: true,
      items: [],
    });
    assert.equal(done.status, 200);
    assert.equal(done.json.state, "done");
  }

  const overview = await guardOverview(ctx);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.detail_reads, 45);

  const detailTask = await enqueue(ctx, { kind: "item_detail", ref: "detail-over-quota" });
  const listTask = await enqueue(ctx, { kind: "seller_list", ref: "list-still-ok" });

  const leased = await lease(ctx);
  assert.equal(leased.status, 200);
  assert.equal(leased.json.kind, "seller_list");
  assert.equal(leased.json.ref, "list-still-ok");

  const stale = await complete(ctx, {
    task_id: detailTask.id,
    lease_id: "lease-stale-old-worker",
    ok: true,
    items: [],
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, "LEASE_MISMATCH_OR_EXPIRED");

  const listDone = await complete(ctx, {
    task_id: leased.json.task_id,
    lease_id: leased.json.lease_id,
    ok: true,
    items: [],
  });
  assert.equal(listDone.status, 200);
  assert.equal(listDone.json.state, "done");

  const blocked = await lease(ctx);
  assert.equal(blocked.status, 204);
  assert.equal(blocked.text, "");

  const pendingDetail = ctx.taskQueue.taskStore.tasks.find((x) => x.id === detailTask.id);
  assert.equal(pendingDetail.state, "pending");
  const doneList = ctx.taskQueue.taskStore.tasks.find((x) => x.id === listTask.id);
  assert.equal(doneList.state, "done");
});

test("对抗回归：Worker 伪造 action/nowMs 无法绕过 detail 配额", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });
  await enqueue(ctx, { kind: "item_detail", ref: "item-forge-1" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 200);

  const forged = await complete(ctx, {
    task_id: leased.json.task_id,
    lease_id: leased.json.lease_id,
    ok: true,
    action: "list",
    nowMs: Date.UTC(2020, 0, 1),
    items: [{ item_id: "item-forge-1", title: "测试伪造", price: 19, wantCnt: 3, browseCnt: 20 }],
  });
  assert.equal(forged.status, 200);

  const overview = await guardOverview(ctx);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.detail_reads, 1);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.list_reads, 0);
  const detail = await api(ctx, "/api/v1/trends/items/item-forge-1", { token: HUB_TOKEN });
  assert.equal(detail.status, 200);
  assert.ok(detail.json.item.eval.lastTs > Date.UTC(2025, 0, 1));
});

test("对抗回归：被动入库风控包不追加虚假 success，超批返回 400", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const tooMany = Array.from({ length: 201 }, (_, i) => ({ item_id: `over-${i}` }));
  const badBatch = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    body: { egress_id: egressId, items: tooMany },
  });
  assert.equal(badBatch.status, 400);

  const mixed = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: egressId,
      action: "list",
      risk_signal: { code: "RGV587", action: "list" },
      items: [{ item_id: "item-mixed-1", title: "混风控", price: 29, wantCnt: 5 }],
    },
  });
  assert.equal(mixed.status, 200);

  const overview = await guardOverview(ctx);
  const stats = overview.egress_ledger[egressId].counters.window_24h;
  assert.equal(stats.risk_hit, 1);
  assert.equal(stats.success, 0);
  assert.equal(overview.egress_ledger[egressId].health_status, "COOLDOWN");
});

test("对抗回归：仅配 XY_HUB_TOKEN 时旧 /api/v1/guard 写接口拒绝无鉴权请求", async (t) => {
  const ctx = await startHub(t, { XIANYU_HUB_AGENT_TOKEN: "", XY_HUB_TOKEN: HUB_TOKEN });
  const unauth = await api(ctx, "/api/v1/guard/kill-switch", {
    method: "POST",
    body: { enabled: true, reason: "should-block" },
  });
  assert.equal(unauth.status, 401);

  const authed = await api(ctx, "/api/v1/guard/kill-switch", {
    method: "POST",
    token: HUB_TOKEN,
    body: { enabled: true, reason: "allowed-with-hub-token" },
  });
  assert.equal(authed.status, 200);
  assert.equal(authed.json.global_guard.kill_switch, true);
});

test("对抗回归：原型键返回 404、dismiss 进 stopped 可恢复、已完成任务缺 lease_id 返回 409", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const protoRes = await api(ctx, "/api/v1/trends/items/constructor", { token: HUB_TOKEN });
  assert.equal(protoRes.status, 404);

  const nowMs = Date.now();
  await api(ctx, "/api/ingest/passive", {
    method: "POST",
    token: HUB_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: egressId,
      items: [{ item_id: "item-stop-tab", title: "可恢复停采品", price: 39, wantCnt: 12, ts: nowMs }],
    },
  });
  const dis = await api(ctx, "/api/v1/trends/marks", {
    method: "POST",
    token: HUB_TOKEN,
    body: { item_id: "item-stop-tab", action: "dismiss", rank: 1 },
  });
  assert.equal(dis.status, 200);

  const stopped = await api(ctx, "/api/v1/trends/ranking?tab=stopped", { token: HUB_TOKEN });
  assert.equal(stopped.status, 200);
  assert.ok(stopped.json.items.some((x) => x.item_id === "item-stop-tab"));

  const restore = await api(ctx, "/api/v1/trends/marks", {
    method: "POST",
    token: HUB_TOKEN,
    body: { item_id: "item-stop-tab", action: "restore", rank: 1 },
  });
  assert.equal(restore.status, 200);
  const stoppedAfter = await api(ctx, "/api/v1/trends/ranking?tab=stopped", { token: HUB_TOKEN });
  assert.equal(stoppedAfter.json.items.some((x) => x.item_id === "item-stop-tab"), false);

  await enqueue(ctx, { kind: "item_detail", ref: "item-replay-1" });
  const leased = await lease(ctx);
  const firstDone = await complete(ctx, {
    task_id: leased.json.task_id,
    lease_id: leased.json.lease_id,
    ok: true,
    items: [],
  });
  assert.equal(firstDone.status, 200);

  const replayNoLease = await complete(ctx, {
    task_id: leased.json.task_id,
    ok: true,
    items: [],
  });
  assert.equal(replayNoLease.status, 409);
  assert.equal(replayNoLease.json.error, "LEASE_MISMATCH_OR_EXPIRED");
});

test("对抗回归：被动入库锁定请求头出口、忽略 body 伪造且零消耗主动配额，旧 /api/v1/ingest/passive 已下线返回 404", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx, { egressId: "egress-a" });
  await setupProbes(ctx, { egressId });

  const res = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    ingestToken: INGEST_TOKEN,
    headers: { "x-egress-id": egressId },
    body: {
      egress_id: "egress-b",
      action: "forged-action",
      items: [
        { item_id: "item-header-lock-1", title: "锁定出口商品", price: 49, wantCnt: 8, ts: Date.now() },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ingested, 1);

  const overview = await guardOverview(ctx);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.list_reads, 0);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.detail_reads, 0);
  assert.equal(overview.egress_ledger[egressId].counters.window_24h.success, 0);
  assert.equal(overview.egress_ledger["egress-b"], undefined);

  const legacyRemoved = await api(ctx, "/api/v1/ingest/passive", {
    method: "POST",
    ingestToken: INGEST_TOKEN,
    body: { items: [] },
  });
  assert.equal(legacyRemoved.status, 404);
});

test("对抗回归：被动入库超 maxBatch 返回 400，极端 ts 回退当前时间", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });

  const tooMany = Array.from({ length: 201 }, (_, i) => ({ item_id: `old-over-${i}` }));
  const badBatch = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    ingestToken: INGEST_TOKEN,
    body: { egress_id: egressId, items: tooMany },
  });
  assert.equal(badBatch.status, 400);

  const extreme = await api(ctx, "/api/ingest/passive", {
    method: "POST",
    ingestToken: INGEST_TOKEN,
    body: {
      egress_id: egressId,
      items: [
        {
          item_id: "item-old-ts-1",
          title: "极端时间戳商品",
          price: 19,
          wantCnt: 4,
          ts: Date.UTC(1999, 0, 1),
        },
      ],
    },
  });
  assert.equal(extreme.status, 200);
  assert.equal(extreme.json.ingested, 1);

  const detail = await api(ctx, "/api/v1/trends/items/item-old-ts-1", { token: HUB_TOKEN });
  assert.equal(detail.status, 200);
  assert.ok(detail.json.item.eval.lastTs > Date.UTC(2025, 0, 1));
  assert.ok(detail.json.item.points[detail.json.item.points.length - 1].ts > Date.UTC(2025, 0, 1));
});

test("对抗回归：guard/report 透传 lease_id 立即核销 pending_leases 且不双计数", async (t) => {
  const ctx = await startHub(t);
  const { egressId } = await setupWorker(ctx);
  await setupProbes(ctx, { egressId });
  await enqueue(ctx, { kind: "item_detail", ref: "detail-report-lease-1" });
  const leased = await lease(ctx);
  assert.equal(leased.status, 200);
  assert.equal(leased.json.kind, "item_detail");

  const before = await guardOverview(ctx);
  assert.equal(before.egress_ledger[egressId].pending_leases_count, 1);

  const report = await api(ctx, "/api/v1/guard/report", {
    method: "POST",
    token: HUB_TOKEN,
    body: {
      egress_id: egressId,
      source: "ext_worker",
      action: "detail",
      outcome: "success",
      lease_id: leased.json.lease_id,
    },
  });
  assert.equal(report.status, 200);
  assert.equal(report.json.ok, true);

  const after = await guardOverview(ctx);
  assert.equal(after.egress_ledger[egressId].pending_leases_count, 0);
  assert.equal(after.egress_ledger[egressId].counters.window_24h.detail_reads, 1);
  assert.equal(after.egress_ledger[egressId].counters.window_24h.success, 1);
});

test("对抗回归：worker/reset 完整闭环 login_required -> expired -> 401 -> 200 -> 再次领取", async (t) => {
  const ctx = await startHub(t);
  await setupWorker(ctx);
  await setupProbes(ctx, { egressId: "egress-worker-1" });
  await enqueue(ctx, { kind: "seller_list", ref: "list-reset-loop" });

  const firstLease = await lease(ctx);
  assert.equal(firstLease.status, 200);
  assert.equal(firstLease.json.kind, "seller_list");

  const loginFail = await complete(ctx, {
    task_id: firstLease.json.task_id,
    lease_id: firstLease.json.lease_id,
    ok: false,
    error: "login_required",
  });
  assert.equal(loginFail.status, 200);

  const overviewExpired = await api(ctx, "/api/guard/overview", { token: HUB_TOKEN });
  assert.equal(
    overviewExpired.json.workers.find((w) => w.worker_id === "worker-1").effective_state,
    "expired"
  );

  const blockedLease = await lease(ctx);
  assert.equal(blockedLease.status, 204);
  assert.equal(blockedLease.text, "");

  const resetNoToken = await api(ctx, "/api/worker/reset", {
    method: "POST",
    body: { worker_id: "worker-1" },
  });
  assert.equal(resetNoToken.status, 401);

  const resetOk = await api(ctx, "/api/worker/reset", {
    method: "POST",
    token: HUB_TOKEN,
    body: { worker_id: "worker-1" },
  });
  assert.equal(resetOk.status, 200);
  assert.equal(resetOk.json.ok, true);
  assert.equal(resetOk.json.state, "idle");

  // 对非 expired Worker 再次调用 reset 必须返回 409 WORKER_NOT_EXPIRED
  const resetIdleAgain = await api(ctx, "/api/worker/reset", {
    method: "POST",
    token: HUB_TOKEN,
    body: { worker_id: "worker-1" },
  });
  assert.equal(resetIdleAgain.status, 409);
  assert.equal(resetIdleAgain.json.error, "WORKER_NOT_EXPIRED");

  const relapsed = await lease(ctx);
  assert.equal(relapsed.status, 200);
  assert.equal(relapsed.json.task_id, firstLease.json.task_id);
  assert.equal(relapsed.json.kind, "seller_list");
});

test("对抗回归：createHubServer 拒绝缺少 getCooldownWindows 的 riskGuard，start 重入幂等", async (t) => {
  const noop = async () => ({});
  const baseDeps = {
    config: {},
    store: {
      appendEvent: noop,
      listEvents: noop,
      readHandoffs: noop,
      writeHandoffs: noop,
    },
    monitorAdapter: { handleWebhook: noop, listRecent: noop },
    sellerAdapter: {
      verifyBearer: () => false,
      handleAgentCallback: noop,
      verifyWebhookSignature: () => false,
      handleSellerEvent: noop,
      listRecent: noop,
    },
    handoffService: { listHandoffs: noop, upsertHandoff: noop },
    runtimeStatus: { getCapabilities: noop, getStatus: noop },
  };
  const riskGuardMissingCooldown = {
    getOverview: noop,
    updateHostProbe: noop,
    updateEgressProbe: noop,
    checkPermit: noop,
    reportOutcome: noop,
    setKillSwitch: noop,
    ackManualReset: noop,
    recordPassiveSnapshots: noop,
    extendLease: noop,
  };
  assert.throws(
    () => createHubServer({ ...baseDeps, riskGuard: riskGuardMissingCooldown }),
    /getCooldownWindows/
  );

  const riskGuardMissingExtendLease = {
    getOverview: noop,
    updateHostProbe: noop,
    updateEgressProbe: noop,
    checkPermit: noop,
    reportOutcome: noop,
    setKillSwitch: noop,
    ackManualReset: noop,
    recordPassiveSnapshots: noop,
    getCooldownWindows: noop,
  };
  assert.throws(
    () => createHubServer({ ...baseDeps, riskGuard: riskGuardMissingExtendLease }),
    /extendLease/
  );

  const taskQueueMissingReset = {
    recordHello: noop,
    verifyWorkerToken: () => true,
    leaseNextTask: noop,
    completeTask: noop,
    recordVerifyState: noop,
    getWorkersOverview: () => [],
  };
  assert.throws(
    () => createHubServer({ ...baseDeps, taskQueue: taskQueueMissingReset }),
    /resetWorkerState/
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-worker-trends-e2e-start-"));
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: HUB_TOKEN,
    XY_INGEST_TOKEN: INGEST_TOKEN,
  });
  t.after(async () => {
    try {
      await built.hub.stop();
    } finally {
      built.trendsService.flushIndexSync();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const [a, b] = await Promise.all([built.hub.start(), built.hub.start()]);
  const c = await built.hub.start();
  assert.equal(a.port, b.port);
  assert.equal(b.port, c.port);
  assert.equal(built.hub.server.listenerCount("request"), 1);
  assert.equal(built.hub.server.listenerCount("listening"), 1);
});
