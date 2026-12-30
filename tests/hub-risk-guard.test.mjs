import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { createRiskGuardService, maskIp } from "../hub/src/services/risk-guard.mjs";
import { createHubServer } from "../hub/src/server.mjs";

const AGENT_TOKEN = "Bearer test-token";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xy-guard-"));
}

function createGuard({ dir, nowImpl = () => Date.now(), config = {}, store } = {}) {
  const dataDir = dir ?? createTempDir();
  const resolvedStore = store ?? createJsonStore(dataDir);
  const service = createRiskGuardService({
    store: resolvedStore,
    config,
    dataDir,
    nowImpl,
  });
  return { service, store: resolvedStore, dataDir };
}

async function probeHealthy(service, egressId = "eg-1", hostIp = "203.0.113.10", egressIp = "198.51.100.20") {
  await service.updateHostProbe({ publicIp: hostIp, ok: true });
  return service.updateEgressProbe({ egressId, ok: true, publicIp: egressIp });
}

function createServerDeps({ store, riskGuard }) {
  const monitorAdapter = {
    async handleWebhook(payload) {
      return { id: "monitor-1", payload };
    },
    async listRecent() {
      return [];
    },
  };
  const sellerAdapter = {
    verifyBearer(authorization) {
      return authorization === AGENT_TOKEN;
    },
    handleAgentCallback(payload) {
      return { handled: true, payload };
    },
    verifyWebhookSignature() {
      return true;
    },
    async handleSellerEvent(payload) {
      return { id: "seller-1", payload };
    },
    async listRecent() {
      return [];
    },
  };
  const handoffService = {
    async listHandoffs() {
      return [];
    },
    async upsertHandoff() {
      return { handoff: {} };
    },
  };
  const runtimeStatus = {
    getCapabilities() {
      return ["monitor", "seller", "handoff"];
    },
    async getStatus() {
      return { runtime: { ok: true } };
    },
  };
  return { store, riskGuard, monitorAdapter, sellerAdapter, handoffService, runtimeStatus };
}

async function startGuardServer(t, { ingestToken = "", guardOverrides = {} } = {}) {
  const dir = createTempDir();
  const store = createJsonStore(dir);
  const config = {
    host: "127.0.0.1",
    port: 0,
    guard: {
      ingestToken,
      ipHashSalt: "",
      detailPerHour: 25,
      detailPerDay: 80,
      listPerHour: 20,
      maxIngestBatch: 200,
      ...guardOverrides,
    },
  };
  const riskGuard = createRiskGuardService({ store, config, dataDir: dir });
  const hub = createHubServer({ config, ...createServerDeps({ store, riskGuard }) });
  const listening = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { baseUrl: `http://127.0.0.1:${listening.port}`, dir, riskGuard };
}

test("正常路径：探活、permit、配额累计与被动快照落盘脱敏", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { service, dataDir } = createGuard({ dir });

  const host = await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  assert.equal(host.probe_ok, true);
  assert.equal(host.direct_public_ip_masked, "203.0.*.*");

  const egress = await service.updateEgressProbe({
    egressId: "eg-1",
    ok: true,
    publicIp: "198.51.100.20",
  });
  assert.equal(egress.health_status, "HEALTHY");
  assert.equal(egress.isolation_ok, true);

  const permit = await service.checkPermit({ egressId: "eg-1", action: "detail" });
  assert.equal(permit.allowed, true);
  assert.ok(permit.suggested_delay_ms >= 6000 && permit.suggested_delay_ms <= 90000);
  assert.equal(permit.remaining_detail_today, 80);

  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  const after = await service.checkPermit({ egressId: "eg-1", action: "detail" });
  assert.equal(after.allowed, true);
  assert.equal(after.remaining_detail_today, 78);

  const overview = await service.getOverview();
  assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.detail_reads, 2);
  assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.success, 2);

  const serverDir = createTempDir();
  t.after(() => fs.rmSync(serverDir, { recursive: true, force: true }));
  const store = createJsonStore(serverDir);
  const config = {
    host: "127.0.0.1",
    port: 0,
    guard: { ingestToken: "ingest-secret", maxIngestBatch: 200 },
  };
  const riskGuard = createRiskGuardService({ store, config, dataDir: serverDir });
  const hub = createHubServer({ config, ...createServerDeps({ store, riskGuard }) });
  const listening = await hub.start();
  t.after(() => hub.stop());

  const response = await fetch(`http://127.0.0.1:${listening.port}/api/v1/ingest/passive`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": "ingest-secret",
    },
    body: JSON.stringify({
      items: [
        {
          item_id: "item-1",
          title: "测试商品",
          price: "12.5",
          wantCnt: 3,
          browseCnt: 40,
          status: "在售",
          cookie: "secret-cookie",
          token: "secret-token",
          headers: { authorization: "secret-auth" },
        },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.ingested, 1);

  const trendsDir = path.join(serverDir, "trends");
  const files = fs.readdirSync(trendsDir).filter((name) => name.endsWith(".ndjson"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^snapshots-\d{4}-\d{2}\.ndjson$/);
  const content = fs.readFileSync(path.join(trendsDir, files[0]), "utf8");
  const record = JSON.parse(content.trim());
  assert.equal(record.item_id, "item-1");
  assert.equal(record.title, "测试商品");
  assert.equal(record.price, 12.5);
  assert.equal(record.source, "ext_passive");
  assert.equal(record.egress_id, "egress-ext-passive");
  for (const forbidden of ["cookie", "token", "headers", "authorization", "secret-cookie", "secret-token", "secret-auth"]) {
    assert.equal(content.includes(forbidden), false, `脏字段 ${forbidden} 不应落盘`);
  }
  assert.ok(dataDir);
});

test("对抗边界 1：滑动窗口跨整点突刺仍拒绝，满一小时后恢复", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 30, 16, 59, 50);
    const { service } = createGuard({
      dir,
      nowImpl: () => now,
      config: { guard: { detailPerHour: 3, detailPerDay: 100, listPerHour: 5 } },
    });
    await probeHealthy(service);

    for (let i = 0; i < 3; i += 1) {
      await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
    }

    now = Date.UTC(2026, 11, 30, 17, 0, 10);
    const blocked = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "DETAIL_HOURLY_QUOTA_EXCEEDED");

    now = Date.UTC(2026, 11, 30, 18, 0, 0);
    const resumed = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(resumed.allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界 2：fail-closed、IP 重合与掩码脱敏", async () => {
  const dir = createTempDir();
  try {
    const { service, store } = createGuard({ dir });

    const unknownPermit = await service.checkPermit({ egressId: "eg-unknown", action: "detail" });
    assert.equal(unknownPermit.allowed, false);
    assert.equal(unknownPermit.reason, "EGRESS_FAIL_CLOSED_OR_UNISOLATED");

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    const overlap = await service.updateEgressProbe({
      egressId: "eg-overlap",
      ok: true,
      publicIp: "203.0.113.10",
    });
    assert.equal(overlap.isolation_ok, false);
    assert.equal(overlap.health_status, "FAIL_CLOSED");
    const blocked = await service.checkPermit({ egressId: "eg-overlap", action: "detail" });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "EGRESS_FAIL_CLOSED_OR_UNISOLATED");

    assert.equal(maskIp("203.0.113.10"), "203.0.*.*");
    assert.equal(maskIp("2001:db8:abcd::1"), "2001:db8:*:*");
    assert.equal(maskIp("not-an-ip"), "unknown");
    assert.equal(maskIp(""), "unknown");
    assert.equal(maskIp(null), "unknown");

    const overview = await service.getOverview();
    const serialized = JSON.stringify(overview);
    assert.equal(serialized.includes("203.0.113.10"), false);
    assert.equal("ip_hash_salt" in overview, false);
    const rawState = await store.readState("risk_guard");
    assert.ok(typeof rawState.ip_hash_salt === "string" && rawState.ip_hash_salt.length > 0);
    assert.equal(serialized.includes(rawState.ip_hash_salt), false);
    assert.equal(overview.global_guard.circuit_state, "FAIL_CLOSED");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界 2：ingest 鉴权缺省拒绝、错 Token 401、正确 Token 200，写接口无 Bearer 401", async (t) => {
  const noTokenServer = await startGuardServer(t, { ingestToken: "" });
  const missingResponse = await fetch(`${noTokenServer.baseUrl}/api/v1/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(missingResponse.status, 503);

  const server = await startGuardServer(t, { ingestToken: "ingest-secret" });
  const wrongResponse = await fetch(`${server.baseUrl}/api/v1/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-ingest-token": "wrong-secret" },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(wrongResponse.status, 401);

  const okResponse = await fetch(`${server.baseUrl}/api/v1/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-ingest-token": "ingest-secret" },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(okResponse.status, 200);

  const reportResponse = await fetch(`${server.baseUrl}/api/v1/guard/report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ egress_id: "eg-1", outcome: "success" }),
  });
  assert.equal(reportResponse.status, 401);

  const killResponse = await fetch(`${server.baseUrl}/api/v1/guard/kill-switch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(killResponse.status, 401);

  const extOriginResponse = await fetch(`${server.baseUrl}/api/v1/ingest/passive`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": "ingest-secret",
      origin: "chrome-extension://abcdefghijklmnop",
    },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(extOriginResponse.status, 200);

  const evilOriginResponse = await fetch(`${server.baseUrl}/api/v1/ingest/passive`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": "ingest-secret",
      origin: "https://evil.example",
    },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(evilOriginResponse.status, 403);
});

test("对抗边界 3：并发重入不丢计数、退避持久化与重启恢复", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 30, 10, 0, 0);
    const nowImpl = () => now;
    const { service, store } = createGuard({
      dir,
      nowImpl,
      config: { guard: { detailPerHour: 500, detailPerDay: 5000 } },
    });
    await probeHealthy(service);

    await Promise.all(
      Array.from({ length: 20 }, () =>
        service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" }),
      ),
    );
    const overview = await service.getOverview();
    assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.detail_reads, 20);
    assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.success, 20);

    const risk1 = await service.reportOutcome({
      egressId: "eg-1",
      action: "detail",
      outcome: "risk_hit",
      riskCode: "RGV587",
    });
    assert.equal(risk1.backoff.level, 1);
    assert.equal(risk1.health_status, "COOLDOWN");
    assert.equal(risk1.cooldown_until, now + 3_600_000);

    const restarted = createGuard({ dir, nowImpl, store, config: { guard: { detailPerHour: 500, detailPerDay: 5000 } } });
    const persistedView = await restarted.service.getOverview();
    assert.equal(persistedView.egress_ledger["eg-1"].health_status, "COOLDOWN");
    assert.equal(persistedView.egress_ledger["eg-1"].backoff.level, 1);
    assert.equal(persistedView.egress_ledger["eg-1"].cooldown_until, now + 3_600_000);
    const cooldownPermit = await restarted.service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(cooldownPermit.allowed, false);
    assert.equal(cooldownPermit.reason, "COOLDOWN_ACTIVE");

    const risk2 = await restarted.service.reportOutcome({
      egressId: "eg-1",
      outcome: "risk_hit",
      riskCode: "FAIL_SYS_USER_VALIDATE",
    });
    assert.equal(risk2.backoff.level, 2);
    assert.equal(risk2.cooldown_until, now + 6 * 3_600_000);

    const risk3 = await restarted.service.reportOutcome({
      egressId: "eg-1",
      outcome: "risk_hit",
      riskCode: "x5sec",
    });
    assert.equal(risk3.backoff.level, 3);
    assert.equal(risk3.cooldown_until, now + 24 * 3_600_000);

    const risk4 = await restarted.service.reportOutcome({
      egressId: "eg-1",
      outcome: "risk_hit",
      riskCode: "RGV587",
    });
    assert.equal(risk4.backoff.level, 4);
    assert.equal(risk4.requires_manual_ack, true);
    assert.equal(risk4.cooldown_until, null);
    assert.equal(risk4.health_status, "OPEN_MANUAL");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界 3：冷却期满连续 3 次 success 恢复 HEALTHY", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service);

    const risk = await service.reportOutcome({
      egressId: "eg-1",
      outcome: "risk_hit",
      riskCode: "RGV587",
    });
    assert.equal(risk.health_status, "COOLDOWN");

    now = risk.cooldown_until + 1000;
    await service.reportOutcome({ egressId: "eg-1", outcome: "success" });
    await service.reportOutcome({ egressId: "eg-1", outcome: "success" });
    const before = await service.getOverview();
    assert.equal(before.egress_ledger["eg-1"].health_status, "COOLDOWN");

    const after = await service.reportOutcome({ egressId: "eg-1", outcome: "success" });
    assert.equal(after.health_status, "HEALTHY");
    assert.equal(after.backoff.level, 0);
    assert.equal(after.cooldown_until, null);

    const permit = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(permit.allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界 3：超大批次返回 400，未隔离出口 ackManualReset 仍 UNKNOWN 且拒绝放行", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });

    const items = Array.from({ length: 201 }, (_, index) => ({ item_id: `item-${index}` }));
    await assert.rejects(
      () => service.recordPassiveSnapshots({ items }),
      (error) => error && error.statusCode === 400,
    );

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    await service.updateEgressProbe({
      egressId: "eg-unisolated",
      ok: false,
      publicIp: "198.51.100.20",
    });
    const reset = await service.ackManualReset({ egressId: "eg-unisolated", note: "test" });
    assert.equal(reset.health_status, "UNKNOWN");
    assert.equal(reset.requires_manual_ack, false);

    const permit = await service.checkPermit({ egressId: "eg-unisolated", action: "detail" });
    assert.equal(permit.allowed, false);
    assert.equal(permit.reason, "EGRESS_FAIL_CLOSED_OR_UNISOLATED");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
