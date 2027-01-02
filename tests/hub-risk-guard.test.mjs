import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { loadHubConfig } from "../hub/src/config.mjs";
import { createRiskGuardService, maskIp } from "../hub/src/services/risk-guard.mjs";
import { createHubServer } from "../hub/src/server.mjs";
import { buildHub } from "../hub/src/index.mjs";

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

test("loadHubConfig 默认详情风控参数已按实测校准收紧（保留环境变量覆盖）", () => {
  const defaults = loadHubConfig({});
  assert.equal(defaults.guard.detailPerHour, 10);
  assert.equal(defaults.guard.detailPerDay, 45);
  assert.equal(defaults.guard.burst.detailMin, 2);
  assert.equal(defaults.guard.burst.detailMax, 4);

  const overridden = loadHubConfig({
    XY_GUARD_DETAIL_PER_HOUR: "18",
    XY_GUARD_BURST_DETAIL_MIN: "3",
    XY_GUARD_BURST_DETAIL_MAX: "6",
  });
  assert.equal(overridden.guard.detailPerHour, 18);
  assert.equal(overridden.guard.burst.detailMin, 3);
  assert.equal(overridden.guard.burst.detailMax, 6);
});

test("正常路径：探活、permit、配额累计与被动快照落盘脱敏", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 本用例验证连续 2 次 detail 后的配额累计，显式固定 burst 阈值避免随机触发默认 detailMin=2 脉冲冷却
  const { service, dataDir } = createGuard({
    dir,
    config: { guard: { burst: { detailMin: 3, detailMax: 5 } } },
  });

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
  assert.equal(permit.remaining_detail_today, 45);

  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  const after = await service.checkPermit({ egressId: "eg-1", action: "detail" });
  assert.equal(after.allowed, true);
  assert.equal(after.remaining_detail_today, 43);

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

  const response = await fetch(`http://127.0.0.1:${listening.port}/api/ingest/passive`, {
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
    await probeHealthy(service);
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
  const missingResponse = await fetch(`${noTokenServer.baseUrl}/api/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(missingResponse.status, 503);

  const server = await startGuardServer(t, { ingestToken: "ingest-secret" });
  const wrongResponse = await fetch(`${server.baseUrl}/api/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-ingest-token": "wrong-secret" },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(wrongResponse.status, 401);

  const okResponse = await fetch(`${server.baseUrl}/api/ingest/passive`, {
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

  const extOriginResponse = await fetch(`${server.baseUrl}/api/ingest/passive`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": "ingest-secret",
      origin: "chrome-extension://abcdefghijklmnop",
    },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(extOriginResponse.status, 200);

  const evilOriginResponse = await fetch(`${server.baseUrl}/api/ingest/passive`, {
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

    const restarted = createGuard({
      dir,
      nowImpl,
      store: createJsonStore(dir),
      config: { guard: { detailPerHour: 500, detailPerDay: 5000 } },
    });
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
    await probeHealthy(service);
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

test("P0-1：主机未探活、探活失败或主机 IP 变更为同 IP 均触发 fail-closed", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });

    const beforeHost = await service.updateEgressProbe({
      egressId: "eg-early",
      ok: true,
      publicIp: "198.51.100.20",
    });
    assert.equal(beforeHost.isolation_ok, false);
    assert.equal(beforeHost.health_status, "FAIL_CLOSED");
    assert.equal((await service.checkPermit({ egressId: "eg-early" })).allowed, false);

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: false });
    const afterHostFail = await service.updateEgressProbe({
      egressId: "eg-host-fail",
      ok: true,
      publicIp: "198.51.100.21",
    });
    assert.equal(afterHostFail.isolation_ok, false);
    assert.equal(afterHostFail.health_status, "FAIL_CLOSED");

    await probeHealthy(service, "eg-live", "203.0.113.10", "198.51.100.22");
    assert.equal((await service.checkPermit({ egressId: "eg-live" })).allowed, true);

    await service.updateHostProbe({ publicIp: "198.51.100.22", ok: true });
    const collided = await service.getOverview();
    assert.equal(collided.egress_ledger["eg-live"].isolation_ok, false);
    assert.equal(collided.egress_ledger["eg-live"].health_status, "FAIL_CLOSED");
    assert.equal(
      (await service.checkPermit({ egressId: "eg-live" })).reason,
      "EGRESS_FAIL_CLOSED_OR_UNISOLATED",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1：IPv6 等价写法规范化后触发重合拦截且掩码准确", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    assert.equal(maskIp("2001:db8::1"), "2001:db8:*:*");
    assert.equal(maskIp("2001:0db8::1"), "2001:db8:*:*");
    assert.equal(maskIp("2001:db8:0:0:0:0:0:1"), "2001:db8:*:*");
    assert.equal(maskIp("2001::1"), "2001:0:*:*");

    await service.updateHostProbe({ publicIp: "2001:db8::1", ok: true });
    for (const candidate of ["2001:0db8::1", "2001:db8:0:0:0:0:0:1", " 2001:DB8::1 "]) {
      const res = await service.updateEgressProbe({
        egressId: "eg-v6",
        ok: true,
        publicIp: candidate,
      });
      assert.equal(res.isolation_ok, false);
      assert.equal(res.health_status, "FAIL_CLOSED");
      assert.equal(res.public_ip_masked, "2001:db8:*:*");
    }
    const overview = await service.getOverview();
    assert.ok(overview.recent_events.some((ev) => ev.type === "IP_ISOLATION_VIOLATION"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-4：只读 getOverview 与 checkPermit 不写盘也不改变 updated_at", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service);

    const stateFile = path.join(dir, "state", "risk_guard.json");
    const mtimeBefore = fs.statSync(stateFile).mtimeMs;
    const overviewBefore = await service.getOverview();
    const updatedBefore = overviewBefore.updated_at;

    now += 60_000;
    const permit = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(permit.allowed, true);
    const overviewAfter = await service.getOverview();
    assert.equal(overviewAfter.updated_at, updatedBefore);
    assert.equal(fs.statSync(stateFile).mtimeMs, mtimeBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 与回归缺口：kill-switch、list/day 配额、null 数值、非法 egressId、端到端 risk_signal 与 ack-reset 400", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { service } = createGuard({
    dir,
    config: { guard: { listPerHour: 2, detailPerHour: 10, detailPerDay: 2 } },
  });
  await probeHealthy(service);

  await service.setKillSwitch(true, "emergency");
  assert.equal((await service.checkPermit({ egressId: "eg-1" })).reason, "GLOBAL_KILL_SWITCH");
  await service.setKillSwitch(false);
  assert.equal((await service.checkPermit({ egressId: "eg-1" })).allowed, true);

  await service.reportOutcome({ egressId: "eg-1", action: "list", outcome: "success" });
  await service.reportOutcome({ egressId: "eg-1", action: "list", outcome: "success" });
  assert.equal((await service.checkPermit({ egressId: "eg-1", action: "list" })).reason, "LIST_HOURLY_QUOTA_EXCEEDED");

  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  await service.reportOutcome({ egressId: "eg-1", action: "detail", outcome: "success" });
  assert.equal((await service.checkPermit({ egressId: "eg-1", action: "detail" })).reason, "DETAIL_DAILY_QUOTA_EXCEEDED");

  await assert.rejects(
    () => service.recordPassiveSnapshots({ egressId: "../bad egress!", items: [{ item_id: "1" }] }),
    (error) => error && error.statusCode === 400,
  );
  await service.recordPassiveSnapshots({
    egressId: "eg-null",
    items: [{ item_id: "item-null", title: "缺值商品", price: null, wantCnt: undefined, browseCnt: "" }],
  });
  const trendsDir = path.join(dir, "trends");
  const trendFile = fs.readdirSync(trendsDir).find((name) => name.endsWith(".ndjson"));
  const saved = JSON.parse(fs.readFileSync(path.join(trendsDir, trendFile), "utf8").trim());
  assert.equal(saved.price, null);
  assert.equal(saved.wantCnt, null);
  assert.equal(saved.browseCnt, null);

  const server = await startGuardServer(t, { ingestToken: "ingest-secret", agentToken: "agent-secret" });
  const badUri = await fetch(`${server.baseUrl}/api/v1/guard/egress/%E0%A4%A/ack-reset`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer agent-secret" },
    body: JSON.stringify({}),
  });
  assert.equal(badUri.status, 400);

  const e2eRisk = await fetch(`${server.baseUrl}/api/ingest/passive`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-ingest-token": "ingest-secret" },
    body: JSON.stringify({
      egress_id: "eg-e2e",
      risk_signal: { code: "RGV587", action: "detail" },
      items: [],
    }),
  });
  assert.equal(e2eRisk.status, 200);
  const afterE2e = await (await fetch(`${server.baseUrl}/api/v1/guard/overview`)).json();
  assert.equal(afterE2e.guard.egress_ledger["eg-e2e"].health_status, "COOLDOWN");
  assert.equal(afterE2e.guard.egress_ledger["eg-e2e"].counters.window_1h.detail_reads, 1);
});

test("对抗边界：IPv4-mapped IPv6 与前导零 IPv4 归一化后触发重合拦截", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });

    const mapped = await service.updateEgressProbe({
      egressId: "eg-mapped",
      ok: true,
      publicIp: "::ffff:203.0.113.10",
    });
    assert.equal(mapped.public_ip_masked, "203.0.*.*");
    assert.equal(mapped.isolation_ok, false);
    assert.equal(mapped.health_status, "FAIL_CLOSED");

    const leadingZero = await service.updateEgressProbe({
      egressId: "eg-leading-zero",
      ok: true,
      publicIp: "203.000.113.010",
    });
    assert.equal(leadingZero.public_ip_masked, "203.0.*.*");
    assert.equal(leadingZero.isolation_ok, false);
    assert.equal(leadingZero.health_status, "FAIL_CLOSED");

    const overview = await service.getOverview();
    assert.ok(overview.recent_events.some((ev) => ev.type === "IP_ISOLATION_VIOLATION"));
    assert.equal(
      (await service.checkPermit({ egressId: "eg-mapped" })).reason,
      "EGRESS_FAIL_CLOSED_OR_UNISOLATED",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界：COOLDOWN 与 OPEN_MANUAL 状态下探针成功不得洗白锁定", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service, "eg-cool", "203.0.113.10", "198.51.100.20");

    const risk = await service.reportOutcome({
      egressId: "eg-cool",
      outcome: "risk_hit",
      riskCode: "RGV587",
    });
    assert.equal(risk.health_status, "COOLDOWN");

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: false });
    const afterHostFail = await service.getOverview();
    assert.equal(afterHostFail.egress_ledger["eg-cool"].health_status, "COOLDOWN");

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    const reprobed = await service.updateEgressProbe({
      egressId: "eg-cool",
      ok: true,
      publicIp: "198.51.100.20",
    });
    assert.equal(reprobed.health_status, "COOLDOWN");
    assert.equal(reprobed.isolation_ok, true);
    assert.equal(
      (await service.checkPermit({ egressId: "eg-cool" })).reason,
      "COOLDOWN_ACTIVE",
    );

    await probeHealthy(service, "eg-manual", "203.0.113.10", "198.51.100.21");
    for (let i = 0; i < 4; i += 1) {
      await service.reportOutcome({
        egressId: "eg-manual",
        outcome: "risk_hit",
        riskCode: "RGV587",
      });
    }
    const manualBefore = await service.getOverview();
    assert.equal(manualBefore.egress_ledger["eg-manual"].health_status, "OPEN_MANUAL");

    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    const manualAfter = await service.updateEgressProbe({
      egressId: "eg-manual",
      ok: true,
      publicIp: "198.51.100.21",
    });
    assert.equal(manualAfter.health_status, "OPEN_MANUAL");
    assert.equal(manualAfter.requires_manual_ack, true);
    assert.equal(
      (await service.checkPermit({ egressId: "eg-manual" })).reason,
      "OPEN_MANUAL_ACK_REQUIRED",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界：checkPermit 非法 egressId 抛 400", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    for (const badId of ["", "../bad", "eg space", undefined]) {
      await assert.rejects(
        () => service.checkPermit({ egressId: badId }),
        (error) => error && error.statusCode === 400,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗边界 HTTP：kill-switch 缺 enabled 返回 400 不解禁，permit 跨站 Origin 返回 403", async (t) => {
  const server = await startGuardServer(t, { ingestToken: "ingest-secret" });
  const authHeaders = {
    "content-type": "application/json",
    authorization: AGENT_TOKEN,
  };

  const enable = await fetch(`${server.baseUrl}/api/v1/guard/kill-switch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ enabled: true, reason: "emergency" }),
  });
  assert.equal(enable.status, 200);
  assert.equal((await enable.json()).global_guard.kill_switch, true);

  const missingEnabled = await fetch(`${server.baseUrl}/api/v1/guard/kill-switch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(missingEnabled.status, 400);
  assert.equal((await missingEnabled.json()).error, "enabled_boolean_required");

  const nonBoolean = await fetch(`${server.baseUrl}/api/v1/guard/kill-switch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ enabled: "true" }),
  });
  assert.equal(nonBoolean.status, 400);

  const overview = await (
    await fetch(`${server.baseUrl}/api/v1/guard/overview`)
  ).json();
  assert.equal(overview.guard.global_guard.kill_switch, true);

  const evilPermit = await fetch(
    `${server.baseUrl}/api/v1/guard/permit?egress_id=eg-1&action=detail`,
    { headers: { origin: "https://evil.example" } },
  );
  assert.equal(evilPermit.status, 403);
  assert.equal((await evilPermit.json()).error, "forbidden_origin");

  const localPermit = await fetch(
    `${server.baseUrl}/api/v1/guard/permit?egress_id=eg-1&action=detail`,
    { headers: { origin: "http://127.0.0.1" } },
  );
  assert.equal(localPermit.status, 429);
  const localBody = await localPermit.json();
  assert.equal(localBody.ok, false);
  assert.equal(localBody.reason, "GLOBAL_KILL_SWITCH");
});

test("buildHub 全链路：risk.triggered -> 退避熔断 -> publish 拦截 -> 急停拦截", async (t) => {
  const dir = createTempDir();
  const env = {
    ...process.env,
    XIANYU_HUB_HOST: "127.0.0.1",
    XIANYU_HUB_PORT: "0",
    XIANYU_HUB_DATA_DIR: dir,
    XIANYU_HUB_AGENT_TOKEN: "agent-secret",
    XIANYU_HUB_WEBHOOK_SECRET: "",
  };
  const { hub } = buildHub(env);
  const listening = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${listening.port}`;
  const authHeaders = {
    "content-type": "application/json",
    authorization: "Bearer agent-secret",
  };

  const draftResponse = await fetch(`${baseUrl}/api/v1/listings/drafts`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ title: "全链路测试草稿", price: 12.5 }),
  });
  assert.equal(draftResponse.status, 200);
  const draft = (await draftResponse.json()).draft;
  assert.ok(draft && draft.draftId);

  const blockedBeforeProbe = await fetch(
    `${baseUrl}/api/v1/listings/drafts/${encodeURIComponent(draft.draftId)}/publish`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmed: true }),
    },
  );
  assert.equal(blockedBeforeProbe.status, 429);
  const blockedBeforeProbeBody = await blockedBeforeProbe.json();
  assert.equal(blockedBeforeProbeBody.code, "RISK_GUARD_BLOCKED");
  assert.equal(blockedBeforeProbeBody.error, "EGRESS_FAIL_CLOSED_OR_UNISOLATED");

  const hostProbe = await fetch(`${baseUrl}/api/v1/guard/host/probe`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ public_ip: "203.0.113.10", ok: true }),
  });
  assert.equal(hostProbe.status, 200);
  const egressProbe = await fetch(`${baseUrl}/api/v1/guard/egress/probe`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      egress_id: "egress-seller-default",
      public_ip: "198.51.100.20",
      ok: true,
    }),
  });
  assert.equal(egressProbe.status, 200);
  assert.equal((await egressProbe.json()).egress.health_status, "HEALTHY");

  const riskWebhook = await fetch(`${baseUrl}/api/v1/webhooks/seller`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "risk.triggered", item_id: "item-risk-1", risk_code: "RGV587" }),
  });
  assert.equal(riskWebhook.status, 200);

  const overview = await (await fetch(`${baseUrl}/api/v1/guard/overview`)).json();
  assert.equal(overview.guard.egress_ledger["egress-seller-default"].health_status, "COOLDOWN");

  const blockedByCooldown = await fetch(
    `${baseUrl}/api/v1/listings/drafts/${encodeURIComponent(draft.draftId)}/publish`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmed: true }),
    },
  );
  assert.equal(blockedByCooldown.status, 429);
  const blockedByCooldownBody = await blockedByCooldown.json();
  assert.equal(blockedByCooldownBody.code, "RISK_GUARD_BLOCKED");
  assert.equal(blockedByCooldownBody.error, "COOLDOWN_ACTIVE");

  const killSwitch = await fetch(`${baseUrl}/api/v1/guard/kill-switch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ enabled: true, reason: "manual_stop" }),
  });
  assert.equal(killSwitch.status, 200);

  const permitResponse = await fetch(
    `${baseUrl}/api/v1/guard/permit?egress_id=egress-seller-default&action=detail`,
  );
  assert.equal(permitResponse.status, 429);
  const permitBody = await permitResponse.json();
  assert.equal(permitBody.reason, "GLOBAL_KILL_SWITCH");

  const blockedByKillSwitch = await fetch(
    `${baseUrl}/api/v1/listings/drafts/${encodeURIComponent(draft.draftId)}/publish`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmed: true }),
    },
  );
  assert.equal(blockedByKillSwitch.status, 429);
  const blockedByKillSwitchBody = await blockedByKillSwitch.json();
  assert.equal(blockedByKillSwitchBody.code, "RISK_GUARD_BLOCKED");
  assert.equal(blockedByKillSwitchBody.error, "GLOBAL_KILL_SWITCH");
});

test("脱敏回归：overview 响应不包含完整原始 IP、ingest token 或 agent token", async (t) => {
  const server = await startGuardServer(t, { ingestToken: "XY_INGEST_TOKEN" });
  await server.riskGuard.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  await server.riskGuard.updateEgressProbe({
    egressId: "eg-1",
    ok: true,
    publicIp: "198.51.100.20",
  });

  const response = await fetch(`${server.baseUrl}/api/v1/guard/overview`);
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const forbidden of [
    "203.0.113.10",
    "198.51.100.20",
    "XY_INGEST_TOKEN",
    "agent-secret",
  ]) {
    assert.equal(text.includes(forbidden), false, `overview 不应暴露 ${forbidden}`);
  }
  const body = JSON.parse(text);
  assert.equal(body.guard.host_network.direct_public_ip_masked, "203.0.*.*");
  assert.equal(body.guard.egress_ledger["eg-1"].public_ip_masked, "198.51.*.*");
});

test("paused_scopes 状态映射：CLOSED、COOLDOWN、FAIL_CLOSED、KILL_SWITCH 与静默护栏", async (t) => {
  const closedDir = createTempDir();
  t.after(() => fs.rmSync(closedDir, { recursive: true, force: true }));
  const closed = createGuard({ dir: closedDir });
  await probeHealthy(closed.service);

  const closedOverview = await closed.service.getOverview();
  assert.deepEqual(closedOverview.paused_scopes, {
    monitor_crawl: false,
    ext_auto_refresh: false,
    draft_publish: false,
    rate_followup: false,
    auto_pricing: false,
  });
  assert.ok(closedOverview.global_guard.protected_never_restart.includes("ydisks_seller_engine"));

  await closed.service.reportOutcome({
    egressId: "eg-1",
    outcome: "risk_hit",
    riskCode: "RGV587",
  });
  const cooldownOverview = await closed.service.getOverview();
  assert.equal(cooldownOverview.egress_ledger["eg-1"].health_status, "COOLDOWN");
  assert.deepEqual(cooldownOverview.paused_scopes, {
    monitor_crawl: true,
    ext_auto_refresh: true,
    draft_publish: true,
    rate_followup: false,
    auto_pricing: false,
  });
  assert.ok(cooldownOverview.global_guard.protected_never_restart.includes("ydisks_seller_engine"));

  await closed.service.setKillSwitch(true, "emergency");
  const killOverview = await closed.service.getOverview();
  assert.equal(killOverview.global_guard.kill_switch, true);
  assert.deepEqual(killOverview.paused_scopes, {
    monitor_crawl: true,
    ext_auto_refresh: true,
    draft_publish: true,
    rate_followup: true,
    auto_pricing: true,
  });
  assert.ok(killOverview.global_guard.protected_never_restart.includes("ydisks_seller_engine"));

  const failDir = createTempDir();
  t.after(() => fs.rmSync(failDir, { recursive: true, force: true }));
  const failClosed = createGuard({ dir: failDir });
  await failClosed.service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  const conflicted = await failClosed.service.updateEgressProbe({
    egressId: "eg-1",
    ok: true,
    publicIp: "203.0.113.10",
  });
  assert.equal(conflicted.health_status, "FAIL_CLOSED");
  const failOverview = await failClosed.service.getOverview();
  assert.deepEqual(failOverview.paused_scopes, {
    monitor_crawl: true,
    ext_auto_refresh: true,
    draft_publish: true,
    rate_followup: true,
    auto_pricing: true,
  });
  assert.ok(failOverview.global_guard.protected_never_restart.includes("ydisks_seller_engine"));
});

test("cookie_updated 回归：ack-reset HTTP 准确记录 true，未传默认 false", async (t) => {
  const server = await startGuardServer(t);
  await probeHealthy(server.riskGuard);
  const authHeaders = {
    "content-type": "application/json",
    authorization: AGENT_TOKEN,
  };

  await server.riskGuard.reportOutcome({
    egressId: "eg-1",
    outcome: "risk_hit",
    riskCode: "RGV587",
  });
  const withFlag = await fetch(`${server.baseUrl}/api/v1/guard/egress/eg-1/ack-reset`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ note: "已更换小号 Cookie", cookie_updated: true }),
  });
  assert.equal(withFlag.status, 200);
  const overviewWithFlag = await (
    await fetch(`${server.baseUrl}/api/v1/guard/overview`)
  ).json();
  const lastTrue = [...overviewWithFlag.guard.recent_events]
    .reverse()
    .find((ev) => ev.type === "ACK_MANUAL_RESET" && ev.note === "已更换小号 Cookie");
  assert.ok(lastTrue, "应存在 ACK_MANUAL_RESET 事件");
  assert.equal(lastTrue.cookie_updated, true);

  await server.riskGuard.reportOutcome({
    egressId: "eg-1",
    outcome: "risk_hit",
    riskCode: "RGV587",
  });
  const withoutFlag = await fetch(`${server.baseUrl}/api/v1/guard/egress/eg-1/ack-reset`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ note: "仅人工验证" }),
  });
  assert.equal(withoutFlag.status, 200);
  const overviewWithoutFlag = await (
    await fetch(`${server.baseUrl}/api/v1/guard/overview`)
  ).json();
  const lastFalse = [...overviewWithoutFlag.guard.recent_events]
    .reverse()
    .find((ev) => ev.type === "ACK_MANUAL_RESET" && ev.note === "仅人工验证");
  assert.ok(lastFalse, "应存在 ACK_MANUAL_RESET 事件");
  assert.equal(lastFalse.cookie_updated, false);
});

test("探活 TTL：301s 过期后拒绝派发并返回 PROBE_STALE_OR_MISSING", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 31, 8, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service);
    const fresh = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(fresh.allowed, true);

    now += 301 * 1000;
    const stale = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(stale.allowed, false);
    assert.equal(stale.reason, "PROBE_STALE_OR_MISSING");
    assert.equal(stale.retry_after_sec, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("leaseId 预占：cancel 释放预占且不扣日配额", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    await probeHealthy(service);
    const reserved = await service.checkPermit({ egressId: "eg-1", action: "detail", reserve: true });
    assert.equal(reserved.allowed, true);
    assert.ok(reserved.lease_id);
    assert.equal(reserved.remaining_detail_today, 44);

    const midOverview = await service.getOverview();
    assert.equal(midOverview.egress_ledger["eg-1"].pending_leases_count, 1);

    const cancelled = await service.reportOutcome({
      egressId: "eg-1",
      action: "detail",
      outcome: "cancel",
      leaseId: reserved.lease_id,
    });
    assert.equal(cancelled.pending_leases_count, 0);

    const after = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(after.allowed, true);
    assert.equal(after.remaining_detail_today, 45);
    const overview = await service.getOverview();
    assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.detail_reads, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("leaseId 预占：reserve + success 不重复计双份", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    await probeHealthy(service);
    const reserved = await service.checkPermit({ egressId: "eg-1", action: "detail", reserve: true });
    assert.equal(reserved.allowed, true);
    assert.ok(reserved.lease_id);

    await service.reportOutcome({
      egressId: "eg-1",
      action: "detail",
      outcome: "success",
      leaseId: reserved.lease_id,
    });
    const after = await service.checkPermit({ egressId: "eg-1", action: "detail" });
    assert.equal(after.allowed, true);
    assert.equal(after.remaining_detail_today, 44);
    const overview = await service.getOverview();
    assert.equal(overview.egress_ledger["eg-1"].counters.window_1h.detail_reads, 1);
    assert.equal(overview.egress_ledger["eg-1"].pending_leases_count, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("list_per_day：达日上限后拒派 LIST_DAILY_QUOTA_EXCEEDED", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({
      dir,
      config: { guard: { listPerHour: 10, listPerDay: 2 } },
    });
    await probeHealthy(service);
    for (let i = 0; i < 2; i += 1) {
      const reserved = await service.checkPermit({ egressId: "eg-1", action: "list", reserve: true });
      assert.equal(reserved.allowed, true);
      await service.reportOutcome({
        egressId: "eg-1",
        action: "list",
        outcome: "success",
        leaseId: reserved.lease_id,
      });
    }
    const blocked = await service.checkPermit({ egressId: "eg-1", action: "list" });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "LIST_DAILY_QUOTA_EXCEEDED");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cooldown_history：连续 RGV587 记录窗口并通过 getCooldownWindows 返回", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 31, 9, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service);
    await service.reportOutcome({ egressId: "eg-1", outcome: "risk_hit", riskCode: "RGV587" });
    now += 1000;
    await service.reportOutcome({ egressId: "eg-1", outcome: "risk_hit", riskCode: "RGV587" });

    const windows = await service.getCooldownWindows("eg-1");
    assert.equal(windows.length, 2);
    assert.equal(windows[0].from, Date.UTC(2026, 11, 31, 9, 0, 0));
    assert.equal(windows[0].to, Date.UTC(2026, 11, 31, 9, 0, 1));
    assert.equal(windows[1].from, Date.UTC(2026, 11, 31, 9, 0, 1));
    assert.equal(windows[1].to, now + 6 * 3_600_000);
    assert.deepEqual(await service.getCooldownWindows("eg-unknown"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4.1 对抗边界：不同非法 IP 字符串仍判 FAIL_CLOSED", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    const host = await service.updateHostProbe({ publicIp: "invalid-host-ip", ok: true });
    assert.equal(host.probe_ok, false);
    assert.equal(host.direct_public_ip_masked, "unknown");

    const egress = await service.updateEgressProbe({
      egressId: "eg-bad-ip",
      ok: true,
      publicIp: "invalid-egress-ip",
    });
    assert.equal(egress.health_status, "FAIL_CLOSED");
    assert.equal(egress.isolation_ok, false);

    const permit = await service.checkPermit({ egressId: "eg-bad-ip", action: "detail" });
    assert.equal(permit.allowed, false);
    assert.equal(permit.reason, "EGRESS_FAIL_CLOSED_OR_UNISOLATED");
    const overview = await service.getOverview();
    assert.equal(overview.global_guard.circuit_state, "FAIL_CLOSED");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4.1 对抗边界：含 constructor 脏键的历史 ledger 不导致 updateHostProbe 抛错", async () => {
  const dir = createTempDir();
  try {
    const dirtyState = {
      egress_ledger: {
        constructor: { public_ip_hash: null, health_status: "HEALTHY" },
        "eg-1": { public_ip_hash: null, health_status: "HEALTHY", requires_ip_isolation: true },
      },
    };
    const fakeStore = {
      state: dirtyState,
      async readState() {
        return structuredClone(this.state);
      },
      async updateState(_namespace, mutator) {
        const next = mutator(structuredClone(this.state));
        this.state = next;
        return structuredClone(next);
      },
    };
    const { service } = createGuard({ dir, store: fakeStore });
    const host = await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    assert.equal(host.probe_ok, true);
    assert.equal(host.direct_public_ip_masked, "203.0.*.*");
    const ledgerKeys = Object.keys(fakeStore.state.egress_ledger);
    assert.ok(ledgerKeys.includes("eg-1"));
    assert.equal(ledgerKeys.includes("constructor"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4.1 对抗边界：extendLease 延长有效预占且不存在 lease 返回 extended:false", async () => {
  const dir = createTempDir();
  try {
    let now = Date.UTC(2026, 11, 31, 10, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await probeHealthy(service);
    const reserved = await service.checkPermit({ egressId: "eg-1", action: "detail", reserve: true });
    assert.equal(reserved.allowed, true);
    assert.ok(reserved.lease_id);

    const extendMs = 300_000;
    const extended = await service.extendLease({
      egressId: "eg-1",
      leaseId: reserved.lease_id,
      extendMs,
      nowMs: now + 400_000,
    });
    assert.equal(extended.ok, true);
    assert.equal(extended.extended, true);
    assert.equal(extended.expires_at, now + 400_000 + extendMs);

    const missing = await service.extendLease({
      egressId: "eg-1",
      leaseId: "lease-does-not-exist",
      extendMs,
      nowMs: now + 10_000,
    });
    assert.equal(missing.ok, true);
    assert.equal(missing.extended, false);
    assert.equal(missing.expires_at, null);

    const unknownEgress = await service.extendLease({
      egressId: "eg-unknown",
      leaseId: reserved.lease_id,
      extendMs,
      nowMs: now + 10_000,
    });
    assert.equal(unknownEgress.extended, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4.1 对抗边界：recordPassiveSnapshots 极端 ts 回退 now", async () => {
  const dir = createTempDir();
  try {
    const now = Date.UTC(2027, 0, 2, 12, 0, 0);
    const { service } = createGuard({ dir, nowImpl: () => now });
    await service.recordPassiveSnapshots({
      items: [
        { item_id: "ts-1999", ts: Date.UTC(1999, 0, 1), price: 10, wantCnt: 1 },
        { item_id: "ts-future", ts: now + 10 * 365 * 86400_000, price: 12, wantCnt: 2 },
      ],
    });
    const file = path.join(dir, "trends", "snapshots-2027-01.ndjson");
    const rows = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.ts, now);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4.1 对抗边界：updateEgressProbe 超大 meta 被截断不膨胀", async () => {
  const dir = createTempDir();
  try {
    const { service } = createGuard({ dir });
    await service.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
    const egress = await service.updateEgressProbe({
      egressId: "eg-1",
      ok: true,
      publicIp: "198.51.100.20",
      meta: { blob: "x".repeat(50_000) },
    });
    assert.deepEqual(egress.meta, { truncated: true });
    const overview = await service.getOverview();
    assert.ok(JSON.stringify(overview).length < 50_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
