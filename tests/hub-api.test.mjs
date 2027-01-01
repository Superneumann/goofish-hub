import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createHubServer } from "../hub/src/server.mjs";
import { createMonitorAdapter } from "../hub/src/adapters/monitor-adapter.mjs";
import { createOpsLogger } from "../hub/src/ops-logger.mjs";

const AGENT_TOKEN = "Bearer test-token";
const WEBHOOK_SIGNATURE = "sig-ok";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-hub-api-"));
}

function createDeps() {
  const state = {
    monitorEvents: [],
    sellerEvents: [],
    handoffs: [{ handoff_id: "handoff-1", revision: 1 }],
  };

  const store = {
    async appendEvent(channel, payload) {
      return { channel, payload };
    },
    async listEvents(channel) {
      if (channel === "monitor") {
        return state.monitorEvents;
      }
      return state.sellerEvents;
    },
    async readHandoffs() {
      return state.handoffs;
    },
    async writeHandoffs() {
      return undefined;
    },
  };

  const monitorAdapter = {
    async handleWebhook(payload) {
      const event = { id: `monitor-${state.monitorEvents.length + 1}`, payload };
      state.monitorEvents.push(event);
      return event;
    },
    async listRecent(limit) {
      return state.monitorEvents.slice(-limit);
    },
  };

  const sellerAdapter = {
    verifyBearer(authorization) {
      return authorization === AGENT_TOKEN;
    },
    handleAgentCallback(payload) {
      return { handled: true, payload };
    },
    verifyWebhookSignature(raw, signature) {
      return typeof signature === "string" && signature === WEBHOOK_SIGNATURE && typeof raw === "string";
    },
    async handleSellerEvent(payload) {
      const event = { id: `seller-${state.sellerEvents.length + 1}`, payload };
      state.sellerEvents.push(event);
      return event;
    },
    async listRecent(limit) {
      return state.sellerEvents.slice(-limit);
    },
  };

  const handoffService = {
    async listHandoffs() {
      return state.handoffs;
    },
    async upsertHandoff(payload) {
      const handoff = { handoff_id: payload.handoff_id, revision: payload.revision };
      state.handoffs = [handoff];
      return { handoff };
    },
  };

  const runtimeStatus = {
    getCapabilities() {
      return ["monitor", "seller", "handoff"];
    },
    async getStatus() {
      return { runtime: { ok: true, mode: "test" } };
    },
  };

  return { state, store, monitorAdapter, sellerAdapter, handoffService, runtimeStatus };
}

async function startTestServer(t) {
  const dir = createTempDir();
  const deps = createDeps();
  const hub = createHubServer({ config: { host: "127.0.0.1", port: 0 }, ...deps });

  const listening = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(listening.host, "127.0.0.1");
  assert.ok(listening.port > 0);

  return { baseUrl: `http://127.0.0.1:${listening.port}`, deps, dir };
}

test("createHubServer 绑定 127.0.0.1 且 health 返回服务信息", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const response = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "xianyu-hub");
  assert.ok(Number.isInteger(body.port) && body.port > 0);
  assert.ok(Number.isInteger(body.uptimeSec) && body.uptimeSec >= 0);
});

test("capabilities 与 status 路由返回运行时信息", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const capabilitiesResponse = await fetch(`${baseUrl}/api/v1/capabilities`);
  assert.equal(capabilitiesResponse.status, 200);
  const capabilities = await capabilitiesResponse.json();
  assert.deepEqual(capabilities.capabilities, ["monitor", "seller", "handoff"]);

  const statusResponse = await fetch(`${baseUrl}/api/v1/status`);
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.ok, true);
  assert.deepEqual(status.runtime, { ok: true, mode: "test" });
  assert.deepEqual(status.counts, { monitor: 0, seller: 0, handoffs: 1 });
});

test("monitor webhook 与 monitor events 全链路可用", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const postResponse = await fetch(`${baseUrl}/api/v1/webhooks/monitor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ item_id: "abc" }),
  });
  assert.equal(postResponse.status, 200);
  const postBody = await postResponse.json();
  assert.equal(postBody.ok, true);
  assert.equal(postBody.event.payload.item_id, "abc");

  const listResponse = await fetch(`${baseUrl}/api/v1/monitor/events?limit=10`);
  assert.equal(listResponse.status, 200);
  const listBody = await listResponse.json();
  assert.equal(listBody.ok, true);
  assert.equal(listBody.events.length, 1);
});

test("agent 回调鉴权失败返回 401，正确凭证返回 200", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const unauthorized = await fetch(`${baseUrl}/api/v1/agent/ydisks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task: "deliver" }),
  });
  assert.equal(unauthorized.status, 401);

  const authorized = await fetch(`${baseUrl}/api/v1/agent/ydisks`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: AGENT_TOKEN },
    body: JSON.stringify({ task: "deliver" }),
  });
  assert.equal(authorized.status, 200);
  const body = await authorized.json();
  assert.equal(body.ok, true);
  assert.equal(body.handled, true);
});

test("seller webhook 签名校验失败返回 401，正确签名返回 200", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const unauthorized = await fetch(`${baseUrl}/api/v1/webhooks/seller`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-signature": "bad" },
    body: JSON.stringify({ order_id: "1" }),
  });
  assert.equal(unauthorized.status, 401);

  const authorized = await fetch(`${baseUrl}/api/v1/webhooks/seller`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-signature": WEBHOOK_SIGNATURE },
    body: JSON.stringify({ order_id: "1" }),
  });
  assert.equal(authorized.status, 200);
  const body = await authorized.json();
  assert.equal(body.ok, true);
  assert.equal(body.event.payload.order_id, "1");

  const listResponse = await fetch(`${baseUrl}/api/v1/seller/events`);
  assert.equal(listResponse.status, 200);
  const listBody = await listResponse.json();
  assert.equal(listBody.events.length, 1);
});

test("handoffs 支持 GET 列表与 POST 写入", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const listResponse = await fetch(`${baseUrl}/api/v1/handoffs`);
  assert.equal(listResponse.status, 200);
  const listBody = await listResponse.json();
  assert.equal(listBody.ok, true);
  assert.equal(listBody.handoffs.length, 1);

  const upsertResponse = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: AGENT_TOKEN },
    body: JSON.stringify({ handoff_id: "handoff-2", revision: 2 }),
  });
  assert.equal(upsertResponse.status, 200);
  const upsertBody = await upsertResponse.json();
  assert.equal(upsertBody.ok, true);
  assert.equal(upsertBody.handoff.handoff_id, "handoff-2");
  assert.equal(upsertBody.handoff.revision, 2);

  const relistResponse = await fetch(`${baseUrl}/api/v1/handoffs`);
  const relistBody = await relistResponse.json();
  assert.equal(relistBody.handoffs[0].handoff_id, "handoff-2");
});

test("非法 JSON 返回 400", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const monitorResponse = await fetch(`${baseUrl}/api/v1/webhooks/monitor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{ not-json",
  });
  assert.equal(monitorResponse.status, 400);

  const handoffResponse = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: AGENT_TOKEN },
    body: "}{",
  });
  assert.equal(handoffResponse.status, 400);
});

test("未知路由返回 404", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const response = await fetch(`${baseUrl}/api/v1/does-not-exist`);
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "not_found");
});

test("并发请求全部成功且事件不丢失", async (t) => {
  const { baseUrl, deps } = await startTestServer(t);

  const total = 20;
  const responses = await Promise.all(
    Array.from({ length: total }, (_, index) =>
      fetch(`${baseUrl}/api/v1/webhooks/monitor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seq: index }),
      }),
    ),
  );

  for (const response of responses) {
    assert.equal(response.status, 200);
  }

  const listResponse = await fetch(`${baseUrl}/api/v1/monitor/events?limit=100`);
  const listBody = await listResponse.json();
  assert.equal(listBody.events.length, total);
  assert.equal(deps.state.monitorEvents.length, total);
});

test("handoffs 写接口鉴权、JSON content-type 与回环 Origin 对抗校验", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const noToken = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handoff_id: "handoff-3", revision: 3 }),
  });
  assert.equal(noToken.status, 401);

  const badContentType = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: AGENT_TOKEN },
    body: JSON.stringify({ handoff_id: "handoff-3", revision: 3 }),
  });
  assert.equal(badContentType.status, 415);

  const evilOrigin = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: AGENT_TOKEN,
      origin: "https://evil.example",
    },
    body: JSON.stringify({ handoff_id: "handoff-3", revision: 3 }),
  });
  assert.equal(evilOrigin.status, 403);
  const evilBody = await evilOrigin.json();
  assert.equal(evilBody.error, "forbidden_origin");

  const evilReferer = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: AGENT_TOKEN,
      referer: "https://evil.example/page",
    },
    body: JSON.stringify({ handoff_id: "handoff-3", revision: 3 }),
  });
  assert.equal(evilReferer.status, 403);

  const malformedOrigin = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: AGENT_TOKEN,
      origin: "not-a-valid-url",
    },
    body: JSON.stringify({ handoff_id: "handoff-3", revision: 3 }),
  });
  assert.equal(malformedOrigin.status, 403);

  const emptyNoContentType = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: { authorization: AGENT_TOKEN },
    body: "",
  });
  assert.equal(emptyNoContentType.status, 200);
});

test("monitor-adapter 接收 null、空串与布尔价格时归一化为 null", async () => {
  const appended = [];
  const monitorAdapter = createMonitorAdapter({
    store: {
      async appendEvent(channel, event) {
        appended.push({ channel, event });
        return event;
      },
      async listEvents() {
        return appended.map((entry) => entry.event);
      },
    },
  });

  for (const price of [null, "", true, false, "   "]) {
    const normalized = await monitorAdapter.handleWebhook({
      item_id: `item-${String(price)}`,
      title: "空值价格测试",
      price,
    });
    assert.equal(normalized.price, null);
  }

  const valid = await monitorAdapter.handleWebhook({
    item_id: "item-valid",
    title: "正常价格测试",
    price: "12.5",
  });
  assert.equal(valid.price, 12.5);
  assert.equal(appended.length, 6);
  assert.ok(appended.every((entry) => entry.channel === "monitor"));
});

test("monitor-adapter 接入 opsLogger.track 并在兜底前统计原始字段命中率与错误画像", async () => {
  const dir = createTempDir();
  try {
    const logDir = path.join(dir, "logs");
    const opsLogger = createOpsLogger({ project: "xianyu-hub", logDir });
    const monitorAdapter = createMonitorAdapter({
      opsLogger,
      store: {
        async appendEvent(_channel, event) {
          return event;
        },
        async listEvents() {
          return [];
        },
      },
    });

    const normalized = await monitorAdapter.handleWebhook({
      item_id: "xy-item-1",
      title: "闲鱼测试商品",
      price: 0,
    });
    assert.ok(normalized.receivedAt);

    await assert.rejects(
      () => monitorAdapter.handleWebhook({}),
      (err) => err && err.statusCode === 400
    );

    await opsLogger.flush();
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const raw = fs.readFileSync(path.join(logDir, `telemetry-${monthKey}.jsonl`), "utf8");
    const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);

    assert.equal(lines[0].v, 1);
    assert.equal(lines[0].module, "monitor-adapter");
    assert.equal(lines[0].op, "normalizePayload");
    assert.equal(lines[0].ok, true);
    assert.equal(lines[0].traceId, "xy-item-1");
    assert.deepEqual(lines[0].fields, {
      checked: 6,
      hit: 3,
      missing: ["keyword", "url", "receivedAt"],
      hitRate: 0.5,
    });

    assert.equal(lines[1].ok, false);
    assert.equal(lines[1].errorType, "Error");
    assert.match(lines[1].errorMessage, /title or item_id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
