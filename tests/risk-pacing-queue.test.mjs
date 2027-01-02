/**
 * tests/risk-pacing-queue.test.mjs
 * 风控节拍、按 exit_id 持久化批次休眠、凌晨休眠、派活分层去重与 approx_capped 封顶豁免测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import {
  createRiskGuardService,
  sampleHumanDelayMs,
  evaluateQuietWindow,
} from "../hub/src/services/risk-guard.mjs";
import { TaskQueue, evaluateItemPollPolicy } from "../hub/src/services/task-queue.mjs";

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
// 2027-01-01 14:00:00 UTC+8 (06:00 UTC) — 白天非休眠窗
const DAYTIME_TS = Date.UTC(2027, 0, 1, 6, 0, 0);
// 2027-01-01 03:00:00 UTC+8 (2026-12-31 19:00 UTC) — 凌晨休眠窗内
const NIGHT_TS = Date.UTC(2026, 11, 31, 19, 0, 0);

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xy-risk-pacing-"));
}

async function probeBothExits(guard) {
  await guard.updateHostProbe({ publicIp: "203.0.113.10", ok: true });
  await guard.updateEgressProbe({ egressId: "exit-A", ok: true, publicIp: "198.51.100.11" });
  await guard.updateEgressProbe({ egressId: "exit-B", ok: true, publicIp: "198.51.100.12" });
}

test("按 exit_id 隔离：出口 A 达 N_detail 进入批次休眠后，出口 B 仍可正常领活", async () => {
  const dir = mkTmpDir();
  try {
    let now = DAYTIME_TS;
    const store = createJsonStore(dir);
    const guard = createRiskGuardService({
      store,
      dataDir: dir,
      nowImpl: () => now,
      randomImpl: () => 0.5,
      config: {
        guard: {
          detailPerHour: 100,
          detailPerDay: 200,
          listPerHour: 100,
          listPerDay: 200,
          burst: {
            enabled: true,
            detailMin: 3,
            detailMax: 3,
            listMin: 8,
            listMax: 8,
            cooldownMinMs: 25 * MIN_MS,
            cooldownMaxMs: 45 * MIN_MS,
          },
        },
      },
    });
    await probeBothExits(guard);

    const queue = new TaskQueue({
      dataDir: dir,
      quietWindow: { enabled: true, startHour: 1, endHour: 7, mode: "pause", timezoneOffsetMin: 480 },
    });
    await queue.registerWorker({ worker_id: "w-A", egress_id: "exit-A", token: "wk_token_exit_a_0123456789" });
    await queue.registerWorker({ worker_id: "w-B", egress_id: "exit-B", token: "wk_token_exit_b_0123456789" });

    // 出口 A 连续完成 3 次 item_detail 触发批次休眠
    for (let i = 1; i <= 3; i += 1) {
      await queue.enqueueTask({
        kind: "item_detail",
        ref: `item-a-${i}`,
        url: `https://example.invalid/item/a-${i}`,
        dueAtMs: now - 1000,
        nowMs: now,
      });
      const leased = await queue.leaseNextTask({ worker_id: "w-A", guard, nowMs: now });
      assert.ok(leased, `A 第 ${i} 次应领到任务`);
      await queue.completeTask({
        worker_id: "w-A",
        task_id: leased.task_id,
        lease_id: leased.lease_id,
        ok: true,
        items: [],
        guard,
        nowMs: now,
      });
      now += 10_000;
    }

    const pacingA = await guard.getExitPacingState("exit-A");
    assert.equal(pacingA.burst_count, 3);
    assert.ok(pacingA.cooldown_until > now);
    assert.ok(pacingA.cooldown_until >= now + 24 * MIN_MS && pacingA.cooldown_until <= now + 46 * MIN_MS);

    // 再入队 1 条任务：A 出口处于批次休眠被拦截，B 出口完全不受影响正常领活
    await queue.enqueueTask({
      kind: "item_detail",
      ref: "item-for-b",
      url: "https://example.invalid/item/b",
      dueAtMs: now - 1000,
      nowMs: now,
    });
    const blockedA = await queue.leaseNextTask({ worker_id: "w-A", guard, nowMs: now });
    assert.equal(blockedA, null);

    const permitA = await guard.checkPermit({ exitId: "exit-A", action: "detail" });
    assert.equal(permitA.allowed, false);
    assert.equal(permitA.reason, "BURST_COOLDOWN_ACTIVE");

    const leasedB = await queue.leaseNextTask({ worker_id: "w-B", guard, nowMs: now });
    assert.ok(leasedB);
    assert.equal(leasedB.ref, "item-for-b");

    // 取消未发出任务释放预占，不增加 burst_count
    const pacingBBefore = await guard.getExitPacingState("exit-B");
    await guard.reportOutcome({
      exitId: "exit-B",
      source: "ext_worker",
      action: "detail",
      outcome: "cancel",
      leaseId: leasedB.lease_id,
    });
    const pacingBAfter = await guard.getExitPacingState("exit-B");
    assert.equal(pacingBAfter.burst_count, pacingBBefore.burst_count);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("持久化恢复：出口 A 累计 burst_count 与 cooldown_until 重建实例后绝不归零", async () => {
  const dir = mkTmpDir();
  try {
    let now = DAYTIME_TS;
    const guardCfg = {
      guard: {
        detailPerHour: 100,
        detailPerDay: 200,
        burst: {
          enabled: true,
          detailMin: 3,
          detailMax: 3,
          cooldownMinMs: 30 * MIN_MS,
          cooldownMaxMs: 30 * MIN_MS,
        },
      },
    };

    const guard1 = createRiskGuardService({
      store: createJsonStore(dir),
      dataDir: dir,
      nowImpl: () => now,
      randomImpl: () => 0.5,
      config: guardCfg,
    });
    await probeBothExits(guard1);

    // 先完成 2 次（尚未触发休眠）
    await guard1.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "success" });
    now += 5000;
    await guard1.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "fail" });

    // 进程重启重建实例：burst_count 必须仍为 2 且 last_task_at 保留
    const guard2 = createRiskGuardService({
      store: createJsonStore(dir),
      dataDir: dir,
      nowImpl: () => now,
      randomImpl: () => 0.5,
      config: guardCfg,
    });
    const stateAfterRestart1 = await guard2.getExitPacingState("exit-A");
    assert.equal(stateAfterRestart1.burst_count, 2);
    assert.equal(stateAfterRestart1.last_task_at, now);
    assert.equal(stateAfterRestart1.cooldown_until, null);

    // 第 3 次触发 30 分钟批次休眠
    now += 5000;
    await guard2.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "success" });
    const expectedUntil = now + 30 * MIN_MS;

    // 再次重建实例：cooldown_until 与 burst_count 完整保留且继续拦截
    const guard3 = createRiskGuardService({
      store: createJsonStore(dir),
      dataDir: dir,
      nowImpl: () => now,
      randomImpl: () => 0.5,
      config: guardCfg,
    });
    const stateAfterRestart2 = await guard3.getExitPacingState("exit-A");
    assert.equal(stateAfterRestart2.burst_count, 3);
    assert.equal(stateAfterRestart2.cooldown_until, expectedUntil);

    const blocked = await guard3.checkPermit({ exitId: "exit-A", action: "detail" });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "BURST_COOLDOWN_ACTIVE");

    // 超过休眠期后重新探活放行并自动重置新一轮 burst
    now = expectedUntil + 1000;
    await probeBothExits(guard3);
    const resumed = await guard3.checkPermit({ exitId: "exit-A", action: "detail", reserve: true });
    assert.equal(resumed.allowed, true);
    const afterResume = await guard3.getExitPacingState("exit-A");
    assert.equal(afterResume.burst_count, 0);
    assert.equal(afterResume.cooldown_until, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("派活 30 分钟分层去重：last_list_at 拦截重复 seller_list 但放行 item_detail；last_detail_at 拦截重复 item_detail", async () => {
  const dir = mkTmpDir();
  try {
    const now = DAYTIME_TS;
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    snapStore.appendBatch([
      {
        item_id: "item-upgrade-1",
        captured_at: now - 10 * MIN_MS,
        price: 49,
        want_cnt: 30,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "seller-dup-1",
        title: "刚扫到列表的商品",
        status: "onsale",
      },
    ]);

    const queue = new TaskQueue({
      dataDir: dir,
      snapshotStore: snapStore,
      quietWindow: { enabled: false },
    });
    await queue.registerWorker({ worker_id: "w-1", egress_id: "eg-1", token: "wk_dedupe_token_0123456789" });

    let seq = 0;
    const mockGuard = {
      checkPermit: async () => ({ allowed: true, lease_id: `lease_${++seq}` }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
      extendLease: async ({ nowMs, extendMs }) => ({ ok: true, extended: true, expires_at: nowMs + extendMs }),
    };

    // 1. 同一卖家的重复 seller_list（10m < 30m）被拦截跳过
    const listTask = await queue.enqueueTask({
      kind: "seller_list",
      ref: "seller-dup-1",
      url: "https://example.invalid/seller/seller-dup-1",
      dueAtMs: now - 1000,
      nowMs: now,
    });
    // 2. 同一单品的 item_detail 升级任务必须放行
    const detailTask = await queue.enqueueTask({
      kind: "item_detail",
      ref: "item-upgrade-1",
      url: "https://example.invalid/item/item-upgrade-1",
      dueAtMs: now - 500,
      nowMs: now,
    });

    const leased = await queue.leaseNextTask({ worker_id: "w-1", guard: mockGuard, nowMs: now });
    assert.ok(leased);
    assert.equal(leased.kind, "item_detail");
    assert.equal(leased.ref, "item-upgrade-1");

    const storedList = queue.taskStore.tasks.find((t) => t.id === listTask.task.id);
    assert.equal(storedList.state, "skipped");
    assert.equal(storedList.err, "dedupe_seller_list_30m");

    // 完成后写入 item_detail 快照，再派重复 item_detail 必须被 30m 拦截
    await queue.completeTask({
      worker_id: "w-1",
      task_id: leased.task_id,
      lease_id: leased.lease_id,
      ok: true,
      items: [],
      guard: mockGuard,
      nowMs: now,
    });
    snapStore.appendBatch([
      {
        item_id: "item-upgrade-1",
        captured_at: now,
        price: 49,
        want_cnt: 30,
        browse_cnt: 500,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "seller-dup-1",
        title: "刚扫到列表的商品",
        status: "onsale",
      },
    ]);

    const dupDetail = await queue.enqueueTask({
      kind: "item_detail",
      ref: "item-upgrade-1",
      url: "https://example.invalid/item/item-upgrade-1",
      dueAtMs: now + 5 * MIN_MS - 1000,
      nowMs: now + 5 * MIN_MS,
    });
    const blockedDetail = await queue.leaseNextTask({
      worker_id: "w-1",
      guard: mockGuard,
      nowMs: now + 5 * MIN_MS,
    });
    assert.equal(blockedDetail, null);
    assert.equal(
      queue.taskStore.tasks.find((t) => t.id === dupDetail.task.id).err,
      "dedupe_detail_30m",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("凌晨休眠窗（01:00–07:00 pause/quarter）与非均匀人味节拍分布抽样验证", async () => {
  // 1. 非均匀节拍 70% 6~14s / 20% 15~28s / 10% 45~90s 确定性网格验证
  const samples = [];
  const N = 1000;
  for (let i = 0; i < N; i += 1) {
    const u = (i + 0.5) / N;
    samples.push(sampleHumanDelayMs({ randomImpl: () => u }));
  }
  const fast = samples.filter((ms) => ms >= 6000 && ms <= 14000).length;
  const mid = samples.filter((ms) => ms >= 15000 && ms <= 28000).length;
  const slow = samples.filter((ms) => ms >= 45000 && ms <= 90000).length;
  assert.equal(fast, 700);
  assert.equal(mid, 200);
  assert.equal(slow, 100);

  // 2. 凌晨休眠窗纯函数校验（UTC+8: 03:00 在窗内，14:00 在窗外）
  const pauseNight = evaluateQuietWindow(NIGHT_TS, {
    enabled: true,
    startHour: 1,
    endHour: 7,
    mode: "pause",
    timezoneOffsetMin: 480,
  });
  assert.equal(pauseNight.inQuietWindow, true);
  assert.equal(pauseNight.allowed, false);

  const quarterNight = evaluateQuietWindow(NIGHT_TS, {
    enabled: true,
    startHour: 1,
    endHour: 7,
    mode: "quarter",
    quarterMultiplier: 4,
    timezoneOffsetMin: 480,
  });
  assert.equal(quarterNight.inQuietWindow, true);
  assert.equal(quarterNight.allowed, true);
  assert.equal(quarterNight.intervalMultiplier, 4);

  const dayCheck = evaluateQuietWindow(DAYTIME_TS, {
    enabled: true,
    startHour: 1,
    endHour: 7,
    mode: "pause",
    timezoneOffsetMin: 480,
  });
  assert.equal(dayCheck.inQuietWindow, false);
  assert.equal(dayCheck.allowed, true);

  // 3. TaskQueue 在 pause 模式下 03:00 拒绝领活，14:00 放行
  const dir = mkTmpDir();
  try {
    const queue = new TaskQueue({
      dataDir: dir,
      quietWindow: { enabled: true, startHour: 1, endHour: 7, mode: "pause", timezoneOffsetMin: 480 },
    });
    await queue.registerWorker({ worker_id: "w-q", egress_id: "eg-q", token: "wk_quiet_token_0123456789" });
    const mockGuard = {
      checkPermit: async () => ({ allowed: true, lease_id: "lease_q_1" }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
    };
    await queue.enqueueTask({
      kind: "item_detail",
      ref: "quiet-item",
      url: "https://example.invalid/item/quiet",
      dueAtMs: NIGHT_TS - 1000,
      nowMs: NIGHT_TS,
    });

    assert.equal(await queue.leaseNextTask({ worker_id: "w-q", guard: mockGuard, nowMs: NIGHT_TS }), null);
    const dayLeased = await queue.leaseNextTask({ worker_id: "w-q", guard: mockGuard, nowMs: DAYTIME_TS });
    assert.ok(dayLeased);
    assert.equal(dayLeased.ref, "quiet-item");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("approx_capped 封顶豁免：在售封顶商品连续 72h+ / 10d+ 无变化不降频不归档；变 sold 立即停采", async () => {
  const dir = mkTmpDir();
  try {
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const t0 = DAYTIME_TS - 10 * DAY_MS;
    const t1 = DAYTIME_TS - 5 * DAY_MS;
    const t2 = DAYTIME_TS - 2 * HOUR_MS;

    // 1. 封顶大爆款（approx_capped: true）：连续 10 天 want_cnt 保持 999
    snapStore.appendBatch([
      {
        item_id: "mega-capped",
        captured_at: t0,
        price: 99,
        want_cnt: 999,
        browse_cnt: 12000,
        approx_capped: true,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-hot",
        status: "onsale",
      },
      {
        item_id: "mega-capped",
        captured_at: t1,
        price: 99,
        want_cnt: 999,
        browse_cnt: 12000,
        approx_capped: true,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-hot",
        status: "onsale",
      },
      {
        item_id: "mega-capped",
        captured_at: t2,
        price: 99,
        want_cnt: 999,
        browse_cnt: 12000,
        approx_capped: true,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-hot",
        status: "onsale",
      },
      // 2. 普通未封顶商品：连续 10 天零增长 -> 应僵尸归档
      {
        item_id: "normal-zombie",
        captured_at: t0,
        price: 39,
        want_cnt: 5,
        browse_cnt: 50,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-cold",
        status: "onsale",
      },
      {
        item_id: "normal-zombie",
        captured_at: t2,
        price: 39,
        want_cnt: 5,
        browse_cnt: 50,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-cold",
        status: "onsale",
      },
      // 3. 普通未封顶商品：连续 60h 零增长（48h <= 60h < 168h）-> 降频至 24h
      {
        item_id: "normal-demoted",
        captured_at: DAYTIME_TS - 60 * HOUR_MS,
        price: 39,
        want_cnt: 10,
        browse_cnt: 100,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-cold",
        status: "onsale",
      },
      {
        item_id: "normal-demoted",
        captured_at: t2,
        price: 39,
        want_cnt: 10,
        browse_cnt: 100,
        approx_capped: false,
        source_kind: "item_detail",
        source_origin: "self_worker",
        seller_id: "s-cold",
        status: "onsale",
      },
    ]);

    const queue = new TaskQueue({
      dataDir: dir,
      snapshotStore: snapStore,
      quietWindow: { enabled: false },
    });

    // 封顶商品：72h+ / 10d+ 零增长仍不降频、不归档
    const cappedVerdict = queue.evaluateItemPolling("mega-capped", { nowMs: DAYTIME_TS });
    assert.equal(cappedVerdict.shouldPoll, true);
    assert.equal(cappedVerdict.approxCappedExempt, true);
    assert.notEqual(cappedVerdict.tier, "archived");
    assert.notEqual(cappedVerdict.tier, "cold_demoted");
    assert.ok(cappedVerdict.nextIntervalMs < 24 * HOUR_MS);

    // 普通商品：60h 零增长降频至 24h
    const demotedVerdict = queue.evaluateItemPolling("normal-demoted", { nowMs: DAYTIME_TS });
    assert.equal(demotedVerdict.tier, "cold_demoted");
    assert.equal(demotedVerdict.nextIntervalMs, 24 * HOUR_MS);

    // 普通商品：10d 零增长自动僵尸归档，入队直接跳过
    const zombieVerdict = queue.evaluateItemPolling("normal-zombie", { nowMs: DAYTIME_TS });
    assert.equal(zombieVerdict.tier, "archived");
    assert.equal(zombieVerdict.reason, "zombie_archived");
    const zombieEnqueue = await queue.enqueueTask({
      kind: "item_detail",
      ref: "normal-zombie",
      url: "https://example.invalid/item/normal-zombie",
      nowMs: DAYTIME_TS,
    });
    assert.equal(zombieEnqueue.skipped, true);

    // 封顶商品在售期间可正常入队
    const cappedEnqueue = await queue.enqueueTask({
      kind: "item_detail",
      ref: "mega-capped",
      url: "https://example.invalid/item/mega-capped",
      dueAtMs: DAYTIME_TS - 1000,
      nowMs: DAYTIME_TS,
    });
    assert.equal(cappedEnqueue.skipped, false);

    // 一旦 status 变为 sold，封顶豁免立即终止，立刻停采归档
    snapStore.appendBatch([
      {
        item_id: "mega-capped",
        captured_at: DAYTIME_TS - 1 * MIN_MS,
        price: 99,
        want_cnt: 999,
        browse_cnt: 12000,
        approx_capped: true,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "s-hot",
        status: "sold",
      },
    ]);

    const soldVerdict = queue.evaluateItemPolling("mega-capped", { nowMs: DAYTIME_TS });
    assert.equal(soldVerdict.tier, "archived");
    assert.equal(soldVerdict.shouldPoll, false);
    assert.equal(soldVerdict.reason, "inactive_status");

    // 已入队待派发的封顶商品在 leaseNextTask 时也会因 status=sold 立即停采跳过
    await queue.registerWorker({ worker_id: "w-c", egress_id: "eg-c", token: "wk_capped_token_0123456789" });
    const mockGuard = {
      checkPermit: async () => ({ allowed: true, lease_id: "lease_c_1" }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
    };
    const leasedSold = await queue.leaseNextTask({ worker_id: "w-c", guard: mockGuard, nowMs: DAYTIME_TS });
    assert.equal(leasedSold, null);
    assert.equal(
      queue.taskStore.tasks.find((t) => t.id === cappedEnqueue.task.id).err,
      "inactive_status",
    );

    // 纯函数校验人工 dismiss 也立即停采封顶商品
    const dismissedVerdict = evaluateItemPollPolicy({
      dedupeState: { first_seen_at: t0, last_status: "onsale", approx_capped: true },
      isManuallyDismissed: true,
      nowMs: DAYTIME_TS,
    });
    assert.equal(dismissedVerdict.shouldPoll, false);
    assert.equal(dismissedVerdict.reason, "manual_dismissed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("对抗回归：批次休眠 25m–45m 窗内回执不抹掉剩余冷却；列表空 browse_cnt 不虚增停滞时长", async () => {
  const dir = mkTmpDir();
  try {
    let now = DAYTIME_TS;
    const guard = createRiskGuardService({
      store: createJsonStore(dir),
      dataDir: dir,
      nowImpl: () => now,
      randomImpl: () => 1, // 采样 cooldownMaxMs = 45m
      config: {
        guard: {
          detailPerHour: 100,
          detailPerDay: 200,
          burst: {
            enabled: true,
            detailMin: 2,
            detailMax: 2,
            cooldownMinMs: 25 * MIN_MS,
            cooldownMaxMs: 45 * MIN_MS,
          },
        },
      },
    });
    await probeBothExits(guard);
    await guard.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "success" });
    await guard.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "success" });
    const initialUntil = (await guard.getExitPacingState("exit-A")).cooldown_until;
    assert.ok(initialUntil >= now + 44 * MIN_MS);

    // 30 分钟后（> cooldownMinMs 25m，但仍在 45m 冷却期内）收到一条迟到回执，不得抹除剩余 15m 冷却
    now += 30 * MIN_MS;
    await probeBothExits(guard);
    await guard.reportOutcome({ exitId: "exit-A", source: "ext_worker", action: "detail", outcome: "success" });
    const midState = await guard.getExitPacingState("exit-A");
    assert.ok(midState.cooldown_until >= initialUntil);
    const blocked = await guard.checkPermit({ exitId: "exit-A", action: "detail" });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "BURST_COOLDOWN_ACTIVE");

    // 列表空 browse_cnt 跟在详情浏览增长后，不虚增 stagnantHours 触发提前降频/归档
    const verdict = evaluateItemPollPolicy({
      dedupeState: {
        first_seen_at: DAYTIME_TS - 8 * DAY_MS,
        last_status: "onsale",
        approx_capped: false,
      },
      series: [
        { captured_at: DAYTIME_TS - 8 * DAY_MS, want_cnt: 5, browse_cnt: 50 },
        { captured_at: DAYTIME_TS - 12 * HOUR_MS, want_cnt: 5, browse_cnt: 120 },
        { captured_at: DAYTIME_TS - 1 * HOUR_MS, want_cnt: 5, browse_cnt: null },
      ],
      nowMs: DAYTIME_TS,
    });
    assert.notEqual(verdict.tier, "archived");
    assert.notEqual(verdict.tier, "cold_demoted");
    assert.ok(verdict.stagnantHours <= 12.1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
