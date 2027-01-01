/**
 * hub-core.test.mjs
 * 覆盖 trends.mjs 必跑 7 项对抗单测 + task-queue.mjs 调度单测 + 5 项 Bug 修复回归测试
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateItemTrend, createTrendsService, normalizePoints } from '../hub/src/services/trends.mjs';
import { TaskQueue } from '../hub/src/services/task-queue.mjs';
import { extractIp, probeWithFallback, validateHubBase, parsePositiveIntEnv, runOnce } from '../hub/src/services/probe-daemon.mjs';
import { createOpsLogger } from '../hub/src/ops-logger.mjs';

const H = 3600 * 1000;
const BASE_TS = Date.UTC(2026, 11, 28, 0, 0, 0);

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xy-hub-test-'));
}

// 1. 乱序 ts 与同 ts 半空/完整行合并
test('1. 乱序 ts 排序与同 ts 非空字段合并', () => {
  const merged = normalizePoints([
    { ts: BASE_TS + 2 * H, price: 50, wantCnt: 20, browseCnt: null },
    { ts: BASE_TS, price: null, wantCnt: 10, browseCnt: 200 },
    { ts: BASE_TS, price: 50, wantCnt: null, browseCnt: null, approx_capped: true },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].ts, BASE_TS);
  assert.equal(merged[0].price, 50);
  assert.equal(merged[0].wantCnt, 10);
  assert.equal(merged[0].browseCnt, 200);
  assert.equal(merged[0].approx_capped, true);
});

// 2. 跨 UTC 月窗口拼接 + 半行损坏 NDJSON 容错跳过
test('2. 跨 UTC 月拼接与损坏 NDJSON 行隔离', async () => {
  const dir = mkTmpDir();
  const decFile = path.join(dir, 'snapshots-2026-12.ndjson');
  const janFile = path.join(dir, 'snapshots-2027-01.ndjson');

  const t0 = Date.UTC(2026, 11, 30, 0, 0, 0);
  const t1 = Date.UTC(2026, 11, 31, 0, 0, 0);
  const t2 = Date.UTC(2027, 0, 1, 0, 0, 0);
  const t3 = Date.UTC(2027, 0, 2, 0, 0, 0);

  fs.writeFileSync(
    decFile,
    [
      JSON.stringify({ ts: t0, item_id: 'cross1', title: '跨月品', price: 49, wantCnt: 18, browseCnt: 300, status: 'on_sale' }),
      '{"ts": 123, "corrupt_half_line',
      JSON.stringify({ ts: t1, item_id: 'cross1', title: '跨月品', price: 49, wantCnt: 24, browseCnt: 410, status: 'on_sale' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    janFile,
    [
      JSON.stringify({ ts: t2, item_id: 'cross1', title: '跨月品', price: 49, wantCnt: 32, browseCnt: 540, status: 'on_sale' }),
      JSON.stringify({ ts: t3, item_id: 'cross1', title: '跨月品', price: 49, wantCnt: 60, browseCnt: 840, status: 'on_sale' }),
    ].join('\n') + '\n'
  );

  const svc = createTrendsService({ dataDir: dir });
  const res = await svc.rebuildIndex({ nowMs: t3 });
  assert.equal(res.corruptLines, 1);
  assert.equal(res.itemCount, 1);
  const detail = svc.getItemDetail('cross1', t3);
  assert.equal(detail.eval.stage, 'rising_hot');
  assert.equal(detail.eval.trendScore, 92.4);
});

// 3. 四组基准算例精确回归（A / B / C / D1 / D2）
test('3. 四组基准算例精确断言 (A / B / C / D1 / D2)', () => {
  const resA = evaluateItemTrend([
    { ts: BASE_TS, price: 29.9, wantCnt: 4, browseCnt: null },
    { ts: BASE_TS + 8 * H, price: 29.9, wantCnt: 8, browseCnt: null },
    { ts: BASE_TS + 16 * H, price: 29.9, wantCnt: 11, browseCnt: null },
  ]);
  assert.equal(resA.projDelta24, 10.5);
  assert.equal(resA.trendScore, 75.1);
  assert.equal(resA.stage, 'early_signal');
  assert.ok(resA.flags.includes('browse_missing'));
  assert.ok(resA.flags.includes('no_72h_baseline'));

  const ptsB = [
    { ts: BASE_TS, price: 49.0, wantCnt: 18, browseCnt: 300 },
    { ts: BASE_TS + 24 * H, price: 49.0, wantCnt: 24, browseCnt: 410 },
    { ts: BASE_TS + 48 * H, price: 49.0, wantCnt: 32, browseCnt: 540 },
    { ts: BASE_TS + 60 * H, price: 49.0, wantCnt: 44, browseCnt: 690 },
    { ts: BASE_TS + 72 * H, price: 49.0, wantCnt: 60, browseCnt: 840 },
  ];
  const resB = evaluateItemTrend(ptsB);
  assert.equal(resB.projDelta24, 28.0);
  assert.equal(resB.accel, 2.6154);
  assert.equal(resB.wbr24, 0.0892);
  assert.equal(resB.trendScore, 92.4);
  assert.equal(resB.stage, 'rising_hot');
  assert.deepEqual(resB.flags, []);

  const resC = evaluateItemTrend([
    { ts: BASE_TS, price: 68.0, wantCnt: 110, browseCnt: null },
    { ts: BASE_TS + 24 * H, price: 68.0, wantCnt: 152, browseCnt: null },
    { ts: BASE_TS + 48 * H, price: 68.0, wantCnt: 188, browseCnt: null },
    { ts: BASE_TS + 72 * H, price: 68.0, wantCnt: 194, browseCnt: null },
  ]);
  assert.equal(resC.projDelta24, 6.0);
  assert.equal(resC.accel, 0.2667);
  assert.equal(resC.trendScore, 25.7);
  assert.equal(resC.stage, 'peaked_falling');

  const resD1 = evaluateItemTrend([
    { ts: BASE_TS, price: 89.0, wantCnt: 760, browseCnt: null },
    { ts: BASE_TS + 24 * H, price: 89.0, wantCnt: 910, browseCnt: null },
    { ts: BASE_TS + 48 * H, price: 89.0, wantCnt: 1000, browseCnt: null },
    { ts: BASE_TS + 72 * H, price: 89.0, wantCnt: 1000, browseCnt: null },
  ]);
  assert.ok(resD1.flags.includes('capped_1000_plus'));
  assert.equal(resD1.stage, 'steady');

  const resD2 = evaluateItemTrend(ptsB.map((p) => ({ ...p, price: 0.1 })));
  assert.ok(resD2.flags.includes('bait_price'));
  assert.equal(resD2.trendScore, 23.1);
  assert.notEqual(resD2.stage, 'rising_hot');
});

// 4. null 降级与脏数防护
test('4. null 降级与 wantCnt > browseCnt 脏数防护', () => {
  const allNull = evaluateItemTrend([
    { ts: BASE_TS, wantCnt: null, browseCnt: null },
    { ts: BASE_TS + 24 * H, wantCnt: null, browseCnt: null },
  ]);
  assert.equal(allNull.stage, 'stale_or_noise');

  const browseOnly = evaluateItemTrend([
    { ts: BASE_TS, price: 50, wantCnt: null, browseCnt: 100 },
    { ts: BASE_TS + 24 * H, price: 50, wantCnt: null, browseCnt: 600 },
    { ts: BASE_TS + 48 * H, price: 50, wantCnt: null, browseCnt: 1500 },
  ]);
  assert.ok(browseOnly.flags.includes('browse_only_mode'));
  assert.notEqual(browseOnly.stage, 'rising_hot');

  const inverted = evaluateItemTrend([
    { ts: BASE_TS, price: 50, wantCnt: 50, browseCnt: 20 },
    { ts: BASE_TS + 24 * H, price: 50, wantCnt: 70, browseCnt: 30 },
  ]);
  assert.ok(inverted.flags.includes('browse_missing'));
  assert.equal(inverted.wbr24, null);
});

// 5. 暴跌重置截断恢复 + 1.2万步长 + 改价拦截 + cooldownWindows 首点保护
test('5. 暴跌重置截断与恢复、万级步长、改价拦截与冷却断档期保护', () => {
  // 刚暴跌时无后续点：归 stale_or_noise
  const resetRes = evaluateItemTrend([
    { ts: BASE_TS, price: 50, wantCnt: 100 },
    { ts: BASE_TS + 24 * H, price: 50, wantCnt: 40 },
  ]);
  assert.ok(resetRes.flags.includes('counter_reset'));
  assert.equal(resetRes.stage, 'stale_or_noise');

  // 暴跌重置后攒满 72h 正常数据：应截断更早点并恢复正常评分为 rising_hot
  const recoveredRes = evaluateItemTrend([
    { ts: BASE_TS, price: 49, wantCnt: 200 },
    { ts: BASE_TS + 12 * H, price: 49, wantCnt: 18, browseCnt: 300 },
    { ts: BASE_TS + 36 * H, price: 49, wantCnt: 24, browseCnt: 410 },
    { ts: BASE_TS + 60 * H, price: 49, wantCnt: 32, browseCnt: 540 },
    { ts: BASE_TS + 72 * H, price: 49, wantCnt: 44, browseCnt: 690 },
    { ts: BASE_TS + 84 * H, price: 49, wantCnt: 60, browseCnt: 840 },
  ]);
  assert.ok(recoveredRes.flags.includes('counter_reset'));
  assert.equal(recoveredRes.stage, 'rising_hot');

  const wanRes = evaluateItemTrend([
    { ts: BASE_TS, price: 50, wantCnt: 11000, approx_capped: true },
    { ts: BASE_TS + 24 * H, price: 50, wantCnt: 12000, approx_capped: true },
  ]);
  assert.ok(wanRes.flags.includes('approx_uncertain'));
  assert.equal(wanRes.projDelta24, 0);

  const cutRes = evaluateItemTrend([
    { ts: BASE_TS, price: 100, wantCnt: 20 },
    { ts: BASE_TS + 24 * H, price: 100, wantCnt: 25 },
    { ts: BASE_TS + 48 * H, price: 70, wantCnt: 55 },
  ]);
  assert.ok(cutRes.flags.includes('price_cut'));
  assert.notEqual(cutRes.stage, 'rising_hot');

  const cwRes = evaluateItemTrend(
    [
      { ts: BASE_TS, price: 49, wantCnt: 18 },
      { ts: BASE_TS + 24 * H, price: 49, wantCnt: 24 },
      { ts: BASE_TS + 48 * H, price: 49, wantCnt: 32 },
      { ts: BASE_TS + 72 * H, price: 49, wantCnt: 60 },
    ],
    { cooldownWindows: [{ from: BASE_TS + 50 * H, to: BASE_TS + 60 * H, code: 'RGV587' }] }
  );
  assert.ok(cwRes.flags.includes('post_cooldown_rebaseline'));
  assert.notEqual(cwRes.stage, 'rising_hot');
});

// 6 & 7. 原子写、Tier C 联动、无感埋点、重启去重回填、96h 过期自动下榜
test('6 & 7. 无感埋点、Tier C 联动、重启去重与 96h 过期自动下榜', () => {
  const dir = mkTmpDir();
  const svc1 = createTrendsService({ dataDir: dir });
  const t0 = Date.UTC(2026, 11, 29, 2, 0, 0);
  const t1 = Date.UTC(2026, 11, 30, 2, 0, 0);

  // 写入一个 rising_hot 样本
  svc1.ingestSnapshots({
    egressId: 'egress-1',
    items: [
      { ts: t0 - 72 * H, item_id: 'hot1', title: '爆款品', price: 49, wantCnt: 18, browseCnt: 300 },
      { ts: t0 - 48 * H, item_id: 'hot1', title: '爆款品', price: 49, wantCnt: 24, browseCnt: 410 },
      { ts: t0 - 24 * H, item_id: 'hot1', title: '爆款品', price: 49, wantCnt: 32, browseCnt: 540 },
      { ts: t0, item_id: 'hot1', title: '爆款品', price: 49, wantCnt: 60, browseCnt: 840 },
    ],
    nowMs: t0,
  });
  const rankNow = svc1.getRanking({ nowMs: t0 });
  assert.equal(rankNow.length, 1);
  assert.equal(rankNow[0].item_id, 'hot1');

  // 超过 96h 无新快照：不调 rebuild 也必须自动下榜
  const rankStale = svc1.getRanking({ nowMs: t0 + 100 * H });
  assert.equal(rankStale.length, 0);

  // 模拟进程重启重新加载 index.json：同日不重复写 daily_top_snapshot，且 30 分钟内同值自动去重
  const svc2 = createTrendsService({ dataDir: dir });
  const dedupRes = svc2.ingestSnapshots({
    egressId: 'egress-1',
    items: [{ ts: t0 + 10 * 60 * 1000, item_id: 'hot1', title: '爆款品', price: 49, wantCnt: 60, browseCnt: 840 }],
    nowMs: t0 + 10 * 60 * 1000,
  });
  assert.equal(dedupRes.deduped, 1);

  svc2.getRanking({ nowMs: t0 + 2 * H });
  svc2.getRanking({ nowMs: t1 });

  const markRes = svc2.recordMarkAction({ item_id: 'hot1', action: 'dismiss', reason: 'bait_price', rank: 1, nowMs: t1 });
  assert.equal(markRes.tier, 'C');
  assert.equal(svc2.isItemStopped('hot1'), true);

  const evalFile = path.join(dir, 'eval-events-2026-12.ndjson');
  const lines = fs
    .readFileSync(evalFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const dailySnaps = lines.filter((e) => e.type === 'daily_top_snapshot');
  const userActions = lines.filter((e) => e.type === 'user_action');
  // t0 1 条，t0+100h 跨天 1 条，t1 与 t0+100h 跨天（lastTopSnapshotDate 已是 2027-01-02）再记 1 条
  assert.ok(dailySnaps.length >= 2);
  assert.equal(userActions.length, 1);
  assert.equal(userActions[0].action, 'dismiss');
});

// 8. TaskQueue 鉴权、shade 释放预占与 3次升级、滑块续租、租约归属校验、幂等与裁剪
test('8. TaskQueue 预置 Token、租约归属校验、失败释放预占与滑块续租', async () => {
  const dir = mkTmpDir();
  const q = new TaskQueue({ dataDir: dir, leaseSec: 90, verifyGraceSec: 300, shadeEscalationCount: 3 });
  await q.registerWorker({ worker_id: 'collect_1', egress_id: 'egress-1', token: 'wk_super_secret_token_123456' });
  await q.registerWorker({ worker_id: 'collect_2', egress_id: 'egress-2', token: 'wk_another_secret_token_987654' });

  assert.equal(q.verifyWorkerToken('collect_1', 'wk_super_secret_token_123456'), true);
  assert.equal(q.verifyWorkerToken('collect_1', 'wrong'), false);

  const skipped = await q.enqueueTask({
    kind: 'item_detail',
    ref: 'stopped_item',
    url: 'https://www.goofish.com/item?id=stopped_item',
    isItemStopped: (id) => id === 'stopped_item',
  });
  assert.equal(skipped.skipped, true);

  let leaseSeq = 0;
  let riskHits = 0;
  let successReports = 0;
  let cancelReports = 0;
  const mockGuard = {
    checkPermit: async () => ({ allowed: true, lease_id: `lease_${++leaseSeq}` }),
    reportOutcome: async ({ outcome }) => {
      if (outcome === 'risk_hit') riskHits += 1;
      if (outcome === 'success') successReports += 1;
      if (outcome === 'cancel') cancelReports += 1;
    },
    getCooldownWindows: async () => [],
    extendLease: async ({ nowMs, extendMs }) => ({ ok: true, extended: true, expires_at: nowMs + extendMs }),
  };

  const now = Date.now();
  const { task } = await q.enqueueTask({
    kind: 'item_detail',
    ref: 'item_99',
    url: 'https://www.goofish.com/item?id=item_99',
    dueAtMs: now - 1000,
    nowMs: now,
  });

  // 连续 2 次 shade 必须释放预占（cancelReports += 2），第 3 次升级为 risk_hit
  for (let i = 1; i <= 3; i += 1) {
    const leased = await q.leaseNextTask({ worker_id: 'collect_1', guard: mockGuard, nowMs: now + i * 120_000 });
    assert.equal(leased.task_id, task.id);
    assert.equal(leased.ref, 'item_99');

    // 验证其他 worker 或错误 lease_id 无法篡改在途任务
    const badRes = await q.completeTask({
      worker_id: 'collect_2',
      task_id: task.id,
      lease_id: leased.lease_id,
      ok: false,
      error: 'timeout',
      guard: mockGuard,
      nowMs: now + i * 120_000 + 500,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, 'LEASE_MISMATCH_OR_EXPIRED');

    await q.completeTask({
      worker_id: 'collect_1',
      task_id: task.id,
      lease_id: leased.lease_id,
      ok: false,
      error: 'shade',
      guard: mockGuard,
      nowMs: now + i * 120_000 + 1000,
    });
  }
  assert.equal(cancelReports, 2);
  assert.equal(riskHits, 1);

  // 滑块 waiting 自动延长租约 300s，120s 后不会被 sweepExpiredLeases 误回收
  const tVerifyBase = now + 500_000;
  const leasedVerify = await q.leaseNextTask({ worker_id: 'collect_1', guard: mockGuard, nowMs: tVerifyBase });
  const vRes = await q.recordVerifyState({
    worker_id: 'collect_1',
    task_id: leasedVerify.task_id,
    state: 'waiting',
    guard: mockGuard,
    nowMs: tVerifyBase + 10_000,
  });
  assert.ok(vRes.lease_until_ms >= tVerifyBase + 310_000);
  assert.equal(await q.sweepExpiredLeases(tVerifyBase + 150_000, mockGuard), 0);

  // 正常完成 + 重复回传幂等验证
  const r1 = await q.completeTask({
    worker_id: 'collect_1',
    task_id: leasedVerify.task_id,
    lease_id: leasedVerify.lease_id,
    ok: true,
    items: [{ item_id: 'item_99', price: 49, wantCnt: 30, browseCnt: null }],
    guard: mockGuard,
    nowMs: tVerifyBase + 160_000,
  });
  const r2 = await q.completeTask({
    worker_id: 'collect_1',
    task_id: leasedVerify.task_id,
    lease_id: leasedVerify.lease_id,
    ok: true,
    items: [{ item_id: 'item_99', price: 49, wantCnt: 30, browseCnt: null }],
    guard: mockGuard,
    nowMs: tVerifyBase + 161_000,
  });
  assert.equal(r1.idempotent_replay, false);
  assert.equal(r2.idempotent_replay, true);
  assert.equal(successReports, 1);
});

// 8b. 并发领活与并发回传写竞态对抗：同一任务绝不双派发
test('8b. TaskQueue 并发 leaseNextTask 仅一方拿到任务，无重复派发', async () => {
  const dir = mkTmpDir();
  const q = new TaskQueue({ dataDir: dir, leaseSec: 90 });
  await q.registerWorker({ worker_id: 'w1', egress_id: 'egress-a', token: 'wk_concurrent_token_111111' });
  await q.registerWorker({ worker_id: 'w2', egress_id: 'egress-b', token: 'wk_concurrent_token_222222' });

  let leaseSeq = 0;
  const guard = {
    checkPermit: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { allowed: true, lease_id: `lease_c_${++leaseSeq}` };
    },
    reportOutcome: async () => {},
    getCooldownWindows: async () => [],
    extendLease: async ({ nowMs, extendMs }) => ({ ok: true, extended: true, expires_at: nowMs + extendMs }),
  };

  const now = Date.now();
  await q.enqueueTask({
    kind: 'item_detail',
    ref: 'race_item',
    url: 'https://www.goofish.com/item?id=race_item',
    dueAtMs: now - 1000,
    nowMs: now,
  });

  const [a, b] = await Promise.all([
    q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now }),
    q.leaseNextTask({ worker_id: 'w2', guard, nowMs: now }),
  ]);
  const got = [a, b].filter((x) => x !== null);
  assert.equal(got.length, 1);
  assert.equal(got[0].ref, 'race_item');
  assert.equal(leaseSeq, 1);
});

// 9. probe-daemon 多格式 IP 解析与多源降级探活
test('9. probe-daemon 多格式 IP 提取与多源故障降级', async () => {
  assert.equal(extractIp('{"ip":"114.114.114.114"}'), '114.114.114.114');
  assert.equal(extractIp('当前 IP：223.5.5.5  来自于：中国 浙江 杭州 电信'), '223.5.5.5');
  assert.equal(extractIp('183.240.1.9\n'), '183.240.1.9');
  assert.equal(extractIp('invalid html error'), null);

  const tried = [];
  const res = await probeWithFallback(['http://bad1', 'http://good2', 'http://unused3'], async (u) => {
    tried.push(u);
    if (u === 'http://good2') return { ok: true, public_ip: '223.5.5.5', source: u };
    return { ok: false, public_ip: null, source: u };
  });
  assert.equal(res.ok, true);
  assert.equal(res.public_ip, '223.5.5.5');
  assert.deepEqual(tried, ['http://bad1', 'http://good2']);
});

// 10. 审查回归：乱序历史快照不误去重、服务端来源锁定、原型键防护与 stopped 分桶
test('10. TrendsService 乱序回填、来源锁定、极端 ts 回退与原型键防护', () => {
  const dir = mkTmpDir();
  const svc = createTrendsService({ dataDir: dir });
  const now = Date.UTC(2026, 11, 31, 12, 0, 0);

  const first = svc.ingestSnapshots({
    egressId: 'eg-real',
    source: 'ext_passive',
    action: 'list',
    nowMs: now,
    items: [
      {
        item_id: 'oo-1',
        ts: now,
        source: 'ext_worker',
        egress_id: 'eg-fake',
        action: 'detail',
        title: '乱序品',
        price: 50,
        wantCnt: 10,
        status: 's'.repeat(60),
        wantRaw: 'w'.repeat(90),
      },
    ],
  });
  assert.equal(first.written, 1);
  const stored = svc.getItemDetail('oo-1', now).points[0];
  assert.equal(stored.source, 'ext_passive');
  assert.equal(stored.egress_id, 'eg-real');
  assert.equal(stored.action, 'list');
  assert.equal(stored.status.length, 32);
  const ndjsonLines = fs
    .readFileSync(path.join(dir, 'snapshots-2026-12.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(ndjsonLines[0].wantRaw.length, 64);

  // 延迟 10 分钟到达的同值历史点不可被误去重，且不能倒退 lastWritten
  const backfilled = svc.ingestSnapshots({
    egressId: 'eg-real',
    source: 'ext_passive',
    action: 'list',
    nowMs: now,
    items: [{ item_id: 'oo-1', ts: now - 10 * 60 * 1000, title: '乱序品', price: 50, wantCnt: 10, status: stored.status }],
  });
  assert.equal(backfilled.written, 1);
  assert.equal(backfilled.deduped, 0);
  assert.equal(svc.lastWritten.get('oo-1').ts, now);

  // 极端 ts 回退到 nowMs，避免生成异常月份文件
  svc.ingestSnapshots({
    egressId: 'eg-real',
    source: 'ext_passive',
    action: 'list',
    nowMs: now,
    items: [{ item_id: 'ts-bad', ts: Date.UTC(1999, 0, 1), title: '异常时间戳', price: 10, wantCnt: 1 }],
  });
  assert.equal(svc.getItemDetail('ts-bad', now).points[0].ts, now);

  // 原型键防护
  assert.equal(svc.getItemDetail('constructor', now), null);
  assert.equal(svc.isItemStopped('toString'), false);

  // dismiss 进入 stopped，不混在 rising 或 demoted
  svc.recordMarkAction({ item_id: 'oo-1', action: 'dismiss', nowMs: now });
  assert.equal(svc.getRanking({ tab: 'rising', nowMs: now }).some((x) => x.item_id === 'oo-1'), false);
  assert.equal(svc.getRanking({ tab: 'demoted', nowMs: now }).some((x) => x.item_id === 'oo-1'), false);
  assert.equal(svc.getRanking({ tab: 'stopped', nowMs: now }).some((x) => x.item_id === 'oo-1'), true);
});

// 11. 审查回归：幂等重放缺 lease_id 拒收、shade 重试上限与 expired 恢复
test('11. TaskQueue 缺 lease_id 拒重放、shade 达上限 failed 与 resetWorkerState 恢复', async () => {
  const dir = mkTmpDir();
  const q = new TaskQueue({ dataDir: dir, leaseSec: 90, maxVerifyMiss: 2, shadeEscalationCount: 5 });
  await q.registerWorker({ worker_id: 'w1', egress_id: 'eg-1', token: 'wk_review_token_123456' });
  let seq = 0;
  const guard = {
    checkPermit: async () => ({ allowed: true, lease_id: `lease_r_${++seq}` }),
    reportOutcome: async () => {},
    getCooldownWindows: async () => [],
    extendLease: async ({ nowMs, extendMs }) => ({ ok: true, extended: true, expires_at: nowMs + extendMs }),
  };
  const now = Date.now();
  const { task: tDone } = await q.enqueueTask({
    kind: 'item_detail',
    ref: 'done-item',
    url: 'https://www.goofish.com/item?id=done-item',
    dueAtMs: now - 1000,
    nowMs: now,
  });
  const leased = await q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now });
  await q.completeTask({ worker_id: 'w1', task_id: tDone.id, lease_id: leased.lease_id, ok: true, items: [], guard, nowMs: now });
  const missingLeaseReplay = await q.completeTask({ worker_id: 'w1', task_id: tDone.id, ok: true, items: [], guard, nowMs: now });
  assert.equal(missingLeaseReplay.ok, false);
  assert.equal(missingLeaseReplay.error, 'LEASE_MISMATCH_OR_EXPIRED');

  // shade 连续达 maxVerifyMiss(2) 后置 failed
  const { task: tShade } = await q.enqueueTask({
    kind: 'item_detail',
    ref: 'shade-item',
    url: 'https://www.goofish.com/item?id=shade-item',
    dueAtMs: now - 1000,
    nowMs: now,
  });
  const s1 = await q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now });
  await q.completeTask({ worker_id: 'w1', task_id: tShade.id, lease_id: s1.lease_id, ok: false, error: 'shade', guard, nowMs: now });
  const s2 = await q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now + 61_000 });
  const rShade = await q.completeTask({ worker_id: 'w1', task_id: tShade.id, lease_id: s2.lease_id, ok: false, error: 'shade', guard, nowMs: now + 61_000 });
  assert.equal(rShade.state, 'failed');

  // login_required -> expired -> resetWorkerState 恢复
  const { task: tLogin } = await q.enqueueTask({
    kind: 'item_detail',
    ref: 'login-item',
    url: 'https://www.goofish.com/item?id=login-item',
    dueAtMs: now - 1000,
    nowMs: now + 70_000,
  });
  const l1 = await q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now + 70_000 });
  await q.completeTask({ worker_id: 'w1', task_id: tLogin.id, lease_id: l1.lease_id, ok: false, error: 'login_required', guard, nowMs: now + 70_000 });
  assert.equal(q.workers.w1.state, 'expired');
  const reset = await q.resetWorkerState('w1', now + 80_000);
  assert.equal(reset.ok, true);
  assert.equal(q.workers.w1.state, 'idle');
});
// 12. Task 4.1 对抗边界：probe-daemon 环境校验与抛错降级
test('12. Task 4.1 probe-daemon validateHubBase / parsePositiveIntEnv 与 throw 降级', async () => {
  assert.equal(validateHubBase('http://127.0.0.1:18780'), 'http://127.0.0.1:18780');
  assert.equal(validateHubBase('http://localhost:18780'), 'http://localhost:18780');
  assert.equal(validateHubBase('http://[::1]:18780'), 'http://[::1]:18780');
  assert.throws(() => validateHubBase('http://example.com:18780'));
  assert.throws(() => validateHubBase('https://192.168.1.5:18780'));
  assert.throws(() => validateHubBase('ftp://127.0.0.1:18780'));
  assert.throws(() => validateHubBase(''));

  assert.equal(parsePositiveIntEnv('15', 10), 15);
  assert.equal(parsePositiveIntEnv(undefined, 10), 10);
  assert.throws(() => parsePositiveIntEnv('abc', 10));
  assert.throws(() => parsePositiveIntEnv('0', 10));
  assert.throws(() => parsePositiveIntEnv('-5', 10));

  const tried = [];
  const res = await probeWithFallback(['http://throws', 'http://rejects', 'http://good'], async (u) => {
    tried.push(u);
    if (u === 'http://throws') throw new Error('boom');
    if (u === 'http://rejects') return Promise.reject(new Error('network'));
    return { ok: true, public_ip: '223.5.5.5', source: u };
  });
  assert.equal(res.ok, true);
  assert.equal(res.public_ip, '223.5.5.5');
  assert.deepEqual(tried, ['http://throws', 'http://rejects', 'http://good']);
});

// 13. Task 4.1 对抗边界：陈旧 wantCnt 不被新 browseCnt 续命
test('13. Task 4.1 持续新 browseCnt 不给陈旧 wantCnt（>96h）续命', () => {
  const now = BASE_TS + 150 * H;
  const res = evaluateItemTrend(
    [
      { ts: BASE_TS, price: 49, wantCnt: 10, browseCnt: null },
      { ts: BASE_TS + 24 * H, price: 49, wantCnt: 20, browseCnt: null },
      { ts: BASE_TS + 48 * H, price: 49, wantCnt: 30, browseCnt: null },
      { ts: BASE_TS + 120 * H, price: 49, wantCnt: null, browseCnt: 999 },
    ],
    { nowMs: now }
  );
  assert.equal(res.stage, 'stale_or_noise');
  assert.equal(res.trendScore, 0);
  assert.ok(res.flags.includes('stale_expired'));
});

// 14. Task 4.1 对抗边界：demoted 榜单排除 stale_expired
test('14. Task 4.1 demoted 榜单排除 stale_expired', () => {
  const dir = mkTmpDir();
  try {
    const svc = createTrendsService({ dataDir: dir });
    const t3 = BASE_TS + 72 * H;
    svc.ingestSnapshots({
      egressId: 'eg-real',
      source: 'ext_passive',
      action: 'list',
      nowMs: t3,
      items: [
        { item_id: 'peak-1', ts: BASE_TS, title: '峰值品', price: 68, wantCnt: 110, status: 'on_sale' },
        { item_id: 'peak-1', ts: BASE_TS + 24 * H, title: '峰值品', price: 68, wantCnt: 152, status: 'on_sale' },
        { item_id: 'peak-1', ts: BASE_TS + 48 * H, title: '峰值品', price: 68, wantCnt: 188, status: 'on_sale' },
        { item_id: 'peak-1', ts: t3, title: '峰值品', price: 68, wantCnt: 194, status: 'on_sale' },
      ],
    });
    const fresh = svc.getRanking({ tab: 'demoted', nowMs: t3 });
    assert.equal(fresh.some((x) => x.item_id === 'peak-1'), true);
    const stale = svc.getRanking({ tab: 'demoted', nowMs: t3 + 200 * H });
    assert.equal(stale.some((x) => x.item_id === 'peak-1'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 15. Task 4.1 对抗边界：marks.json 损坏保留备份且拒绝静默覆盖
test('15. Task 4.1 marks.json 损坏保留 .corrupt-* 备份且 recordMarkAction 拒绝静默覆盖', () => {
  const dir = mkTmpDir();
  try {
    const marksPath = path.join(dir, 'marks.json');
    fs.writeFileSync(marksPath, '{broken-json', 'utf8');
    const svc = createTrendsService({ dataDir: dir });
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('marks.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{broken-json');

    let err = null;
    try {
      svc.recordMarkAction({ item_id: 'x1', action: 'pin', nowMs: BASE_TS });
    } catch (e) {
      err = e;
    }
    assert.ok(err);
    assert.equal(err.code, 'MARKS_STORE_CORRUPT');
    assert.equal(err.statusCode, 503);
    assert.equal(fs.readFileSync(marksPath, 'utf8'), '{broken-json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 16. Task 4.1 对抗边界：recordVerifyState 同步调用 extendLease 与 __proto__ worker 拒绝
test('16. Task 4.1 recordVerifyState 同步调用 guard.extendLease 且 __proto__ worker 拒绝', async () => {
  const dir = mkTmpDir();
  try {
    const q = new TaskQueue({ dataDir: dir, leaseSec: 90, verifyGraceSec: 300 });
    await q.registerWorker({ worker_id: 'w1', egress_id: 'eg-1', token: 'wk_extend_token_123456' });
    const protoRes = await q.recordHello({ worker_id: '__proto__' });
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.error, 'INVALID_WORKER_ID');

    const extendCalls = [];
    let seq = 0;
    const guard = {
      checkPermit: async () => ({ allowed: true, lease_id: `lease_v_${++seq}` }),
      reportOutcome: async () => {},
      getCooldownWindows: async () => [],
      extendLease: async (args) => {
        extendCalls.push(args);
        return { ok: true, extended: true, expires_at: args.nowMs + args.extendMs };
      },
    };
    const now = BASE_TS;
    const { task } = await q.enqueueTask({
      kind: 'item_detail',
      ref: 'verify-item',
      url: 'https://www.goofish.com/item?id=verify-item',
      dueAtMs: now - 1000,
      nowMs: now,
    });
    const leased = await q.leaseNextTask({ worker_id: 'w1', guard, nowMs: now });
    assert.equal(leased.task_id, task.id);

    const verifyNow = now + 5000;
    const res = await q.recordVerifyState({
      worker_id: 'w1',
      task_id: task.id,
      state: 'waiting',
      guard,
      nowMs: verifyNow,
    });
    assert.equal(res.ok, true);
    assert.equal(extendCalls.length, 1);
    assert.deepEqual(extendCalls[0], {
      egressId: 'eg-1',
      leaseId: leased.lease_id,
      extendMs: 300 * 1000,
      nowMs: verifyNow,
    });

    // 非 expired Worker 调用 resetWorkerState 必须拒绝
    const badReset = await q.resetWorkerState('w1', verifyNow);
    assert.equal(badReset.ok, false);
    assert.equal(badReset.error, 'WORKER_NOT_EXPIRED');

    // guard.extendLease 返回 extended:false 时不得单边延长本地租约
    const beforeTask = q.taskStore.tasks.find((t) => t.id === task.id);
    const leaseBeforeFail = beforeTask.lease_until_ms;
    const failGuardFalse = {
      extendLease: async () => ({ ok: true, extended: false, expires_at: null }),
    };
    const resFalse = await q.recordVerifyState({
      worker_id: 'w1',
      task_id: task.id,
      state: 'waiting',
      guard: failGuardFalse,
      nowMs: verifyNow + 10_000,
    });
    assert.equal(resFalse.ok, false);
    assert.equal(resFalse.error, 'GUARD_LEASE_EXTEND_FAILED');
    assert.equal(beforeTask.lease_until_ms, leaseBeforeFail);

    // guard.extendLease 抛错时也不得单边延长本地租约
    const failGuardThrow = {
      extendLease: async () => {
        throw new Error('disk_full');
      },
    };
    const resThrow = await q.recordVerifyState({
      worker_id: 'w1',
      task_id: task.id,
      state: 'waiting',
      guard: failGuardThrow,
      nowMs: verifyNow + 20_000,
    });
    assert.equal(resThrow.ok, false);
    assert.equal(resThrow.error, 'GUARD_LEASE_EXTEND_FAILED');
    assert.equal(beforeTask.lease_until_ms, leaseBeforeFail);

    // guard === null 时 waiting 也不得单边延长本地租约
    const resNoGuard = await q.recordVerifyState({
      worker_id: 'w1',
      task_id: task.id,
      state: 'waiting',
      guard: null,
      nowMs: verifyNow + 30_000,
    });
    assert.equal(resNoGuard.ok, false);
    assert.equal(resNoGuard.error, 'GUARD_LEASE_EXTEND_FAILED');
    assert.equal(beforeTask.lease_until_ms, leaseBeforeFail);

    // 对不存在或已非 leased 的任务上报 waiting 必须返回 LEASE_MISMATCH_OR_EXPIRED
    const resMissingTask = await q.recordVerifyState({
      worker_id: 'w1',
      task_id: 999999,
      state: 'waiting',
      guard,
      nowMs: verifyNow + 40_000,
    });
    assert.equal(resMissingTask.ok, false);
    assert.equal(resMissingTask.error, 'LEASE_MISMATCH_OR_EXPIRED');
    assert.equal(extendCalls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 17. probe-daemon runOnce 4 阶段独立故障隔离
test('17. probe-daemon runOnce 四阶段独立隔离（host/egress probe & report）', async () => {
  const posted = [];
  const res = await runOnce({
    urls: ['http://probe.example/ip'],
    failThreshold: 1,
    streak: { host: 0, egress: 0 },
    directProbe: async () => {
      throw new Error('host_probe_boom');
    },
    proxyProbe: async () => ({ ok: true, public_ip: '203.0.113.9', source: 'http://probe.example/ip' }),
    post: async (pathname, payload) => {
      posted.push({ pathname, payload });
      if (pathname === '/api/guard/probe/host') throw new Error('host_report_boom');
      return { ok: true };
    },
  });
  assert.equal(res.hostRes.ok, false);
  assert.equal(res.egressRes.ok, true);
  assert.ok(posted.some((p) => p.pathname === '/api/guard/probe/host' && p.payload.ok === false));
  assert.ok(posted.some((p) => p.pathname === '/api/guard/probe/egress' && p.payload.ok === true));

  const posted2 = [];
  const res2 = await runOnce({
    urls: ['http://probe.example/ip'],
    failThreshold: 1,
    streak: { host: 0, egress: 0 },
    directProbe: async () => ({ ok: true, public_ip: '198.51.100.2', source: 'http://probe.example/ip' }),
    proxyProbe: async () => {
      throw new Error('egress_probe_boom');
    },
    post: async (pathname, payload) => {
      posted2.push({ pathname, payload });
      if (pathname === '/api/guard/probe/egress') throw new Error('egress_report_boom');
      return { ok: true };
    },
  });
  assert.equal(res2.hostRes.ok, true);
  assert.equal(res2.egressRes.ok, false);
  assert.ok(posted2.some((p) => p.pathname === '/api/guard/probe/host' && p.payload.ok === true));
  assert.ok(posted2.some((p) => p.pathname === '/api/guard/probe/egress' && p.payload.ok === false));
});

test('18. recordMarkAction 接入 opsLogger.emitFeedback 映射标准动作且损坏时不误发', async () => {
  const dir = mkTmpDir();
  try {
    const logDir = path.join(dir, 'logs');
    const opsLogger = createOpsLogger({ project: 'xianyu-hub', logDir });
    const svc = createTrendsService({ dataDir: path.join(dir, 'trends'), opsLogger });

    svc.recordMarkAction({ item_id: 'xy-item-1', action: 'pin', rank: 1, nowMs: Date.UTC(2027, 0, 15, 4, 0, 0) });
    svc.recordMarkAction({ item_id: 'xy-item-1', action: 'restore', nowMs: Date.UTC(2027, 0, 15, 4, 1, 0) });
    svc.recordMarkAction({ item_id: 'xy-item-1', action: 'dismiss', reason: 'low_margin', nowMs: Date.UTC(2027, 0, 15, 4, 2, 0) });

    await opsLogger.flush();
    const raw = fs.readFileSync(path.join(logDir, 'feedback-2027-01.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.deepEqual(lines.map((item) => item.action), ['adopted', 'modified', 'ignored']);
    assert.deepEqual(lines.map((item) => item.meta.markAction), ['pin', 'restore', 'dismiss']);
    assert.ok(lines.every((item) => item.v === 1 && item.traceId === 'xy-item-1' && item.module === 'trends'));
    assert.equal(lines[2].meta.reason, 'low_margin');

    const corruptDir = path.join(dir, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'marks.json'), '{bad', 'utf8');
    const corruptLogDir = path.join(dir, 'corrupt-logs');
    const corruptLogger = createOpsLogger({ project: 'xianyu-hub', logDir: corruptLogDir });
    const corruptSvc = createTrendsService({ dataDir: corruptDir, opsLogger: corruptLogger });
    assert.throws(() => corruptSvc.recordMarkAction({ item_id: 'xy-bad', action: 'pin' }), /MARKS_STORE_CORRUPT/);
    await corruptLogger.flush();
    assert.equal(fs.existsSync(path.join(corruptLogDir, 'feedback-2027-01.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
