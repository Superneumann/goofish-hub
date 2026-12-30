import test from "node:test";
import assert from "node:assert/strict";
import {
  escapeHtml,
  normalizeEgressList,
  getBannerSeverity,
  formatCountdown,
  calcQuotaUsage,
  normalizePausedScopes,
  getIsolationMeta,
  normalizeRecentEvents,
} from "../web/src/lib/guard-view.mjs";

const NOW = 1_800_000_000_000;

test("getBannerSeverity: CLOSED 正常态", () => {
  const res = getBannerSeverity(
    {
      global_guard: { circuit_state: "CLOSED", kill_switch: false },
      egress_ledger: [
        { egress_id: "e1", health_status: "CLOSED", isolation_ok: true },
      ],
      recent_events: [],
    },
    NOW,
  );
  assert.equal(res.level, "normal");
  assert.equal(res.tone, "success");
  assert.equal(res.primaryEgressId, null);
  assert.equal(res.backoffLevel, 0);
});

test("getBannerSeverity: COOLDOWN L1/L2/L3 文案与权重", () => {
  for (const [level, label] of [[1, "L1: 1h"], [2, "L2: 6h"], [3, "L3: 24h"]]) {
    const res = getBannerSeverity(
      {
        egress_ledger: [
          {
            egress_id: "e1",
            health_status: "COOLDOWN",
            backoff: { level },
            cooldown_until: NOW + 60_000,
          },
        ],
        recent_events: [{ egress_id: "e1", risk_code: "R-100" }],
      },
      NOW,
    );
    assert.equal(res.level, "cooldown");
    assert.equal(res.tone, "warning");
    assert.equal(res.backoffLevel, level);
    assert.match(res.detail, new RegExp(label));
    assert.equal(res.lastRiskCode, "R-100");
    assert.equal(res.cooldownUntil, NOW + 60_000);
  }
});

test("getBannerSeverity: OPEN_MANUAL 人工解锁态", () => {
  const res = getBannerSeverity(
    { egress_ledger: [{ egress_id: "e2", health_status: "OPEN_MANUAL" }] },
    NOW,
  );
  assert.equal(res.level, "manual");
  assert.equal(res.tone, "danger");
  assert.equal(res.primaryEgressId, "e2");
});

test("getBannerSeverity: FAIL_CLOSED 故障关闭态", () => {
  const res = getBannerSeverity(
    {
      egress_ledger: [{ egress_id: "e3", health_status: "FAIL_CLOSED" }],
      recent_events: [{ egress_id: "e3", risk_code: "R-503" }],
    },
    NOW,
  );
  assert.equal(res.level, "critical");
  assert.equal(res.tone, "danger");
  assert.equal(res.primaryEgressId, "e3");
  assert.equal(res.lastRiskCode, "R-503");
});

test("getBannerSeverity: KILL_SWITCH 最高优先级", () => {
  const res = getBannerSeverity(
    {
      global_guard: {
        kill_switch: true,
        kill_reason: "紧急止损",
        kill_triggered_at: NOW - 1000,
      },
      egress_ledger: [{ egress_id: "e3", health_status: "FAIL_CLOSED" }],
    },
    NOW,
  );
  assert.equal(res.level, "critical");
  assert.equal(res.title, "全局急停已开启");
  assert.match(res.detail, /紧急止损/);
  assert.equal(res.triggeredAt, NOW - 1000);
});

test("getBannerSeverity: 混合多出口按最高优先级裁决", () => {
  const base = [
    { egress_id: "a", health_status: "CLOSED", isolation_ok: true },
    {
      egress_id: "b",
      health_status: "COOLDOWN",
      backoff: { level: 1 },
      cooldown_until: NOW + 10_000,
    },
  ];
  const cooldown = getBannerSeverity({ egress_ledger: base }, NOW);
  assert.equal(cooldown.level, "cooldown");
  assert.equal(cooldown.backoffLevel, 1);

  const manual = getBannerSeverity(
    { egress_ledger: [...base, { egress_id: "c", health_status: "OPEN_MANUAL" }] },
    NOW,
  );
  assert.equal(manual.level, "manual");
  assert.equal(manual.primaryEgressId, "c");

  const critical = getBannerSeverity(
    {
      egress_ledger: [
        ...base,
        { egress_id: "c", health_status: "OPEN_MANUAL" },
        { egress_id: "d", health_status: "FAIL_CLOSED" },
      ],
    },
    NOW,
  );
  assert.equal(critical.level, "critical");
  assert.equal(critical.primaryEgressId, "d");

  const kill = getBannerSeverity(
    {
      global_guard: { kill_switch: true },
      egress_ledger: [
        { egress_id: "d", health_status: "FAIL_CLOSED" },
      ],
    },
    NOW,
  );
  assert.equal(kill.level, "critical");
  assert.equal(kill.title, "全局急停已开启");
});

test("getBannerSeverity: 多 COOLDOWN 出口选最高等级", () => {
  const res = getBannerSeverity(
    {
      egress_ledger: [
        {
          egress_id: "a",
          health_status: "COOLDOWN",
          backoff: { level: 1 },
          cooldown_until: NOW + 1000,
        },
        {
          egress_id: "b",
          health_status: "COOLDOWN",
          backoff: { level: 3 },
          cooldown_until: NOW + 2000,
        },
      ],
    },
    NOW,
  );
  assert.equal(res.backoffLevel, 3);
  assert.equal(res.primaryEgressId, "b");
});

test("getBannerSeverity: 脏数据兜底", () => {
  const a = getBannerSeverity(null, NOW);
  assert.equal(a.level, "normal");
  const b = getBannerSeverity(undefined, NaN);
  assert.equal(b.level, "normal");
  const c = getBannerSeverity({ egress_ledger: "bad", recent_events: "bad" }, NOW);
  assert.equal(c.level, "normal");
});

test("formatCountdown: > 1h、mm:ss、归零、过期与非法值", () => {
  const overOneHour = formatCountdown(NOW + 3 * 3600_000 + 5 * 60_000 + 9_000, NOW);
  assert.equal(overOneHour.text, "3h 05m");
  assert.equal(overOneHour.expired, false);
  assert.equal(overOneHour.remainingMs, 3 * 3600_000 + 5 * 60_000 + 9_000);

  const mmss = formatCountdown(NOW + 9 * 60_000 + 5_000, NOW);
  assert.equal(mmss.text, "09:05");
  assert.equal(mmss.expired, false);

  const zero = formatCountdown(NOW, NOW);
  assert.equal(zero.text, "00:00");
  assert.equal(zero.remainingMs, 0);
  assert.equal(zero.expired, true);

  const negative = formatCountdown(NOW - 5000, NOW);
  assert.equal(negative.text, "00:00");
  assert.equal(negative.expired, true);

  for (const args of [[null, NOW], [NOW, null], [NaN, NOW], [NOW, NaN], [undefined, undefined]]) {
    const res = formatCountdown(args[0], args[1]);
    assert.equal(res.text, "00:00");
    assert.equal(res.expired, true);
  }
});

test("calcQuotaUsage: 0%、79%、80%、100%、150% 与非法边界", () => {
  const zero = calcQuotaUsage(0, 100);
  assert.equal(zero.percent, 0);
  assert.equal(zero.level, "normal");

  const p79 = calcQuotaUsage(79, 100);
  assert.equal(p79.percent, 79);
  assert.equal(p79.level, "normal");

  const p80 = calcQuotaUsage(80, 100);
  assert.equal(p80.percent, 80);
  assert.equal(p80.level, "warning");

  const p100 = calcQuotaUsage(100, 100);
  assert.equal(p100.percent, 100);
  assert.equal(p100.level, "danger");

  const over = calcQuotaUsage(150, 100);
  assert.equal(over.percent, 100);
  assert.equal(over.rawPercent, 150);
  assert.equal(over.level, "danger");

  const zeroLimit = calcQuotaUsage(10, 0);
  assert.equal(zeroLimit.limit, 0);
  assert.equal(zeroLimit.percent, 0);
  assert.equal(zeroLimit.level, "normal");

  const negative = calcQuotaUsage(-5, -10);
  assert.equal(negative.used, 0);
  assert.equal(negative.limit, 0);
  assert.equal(negative.level, "normal");

  const dirty = calcQuotaUsage("x", null);
  assert.equal(dirty.used, 0);
  assert.equal(dirty.limit, 0);
  assert.equal(dirty.percent, 0);
});

test("escapeHtml: XSS 载荷与完整字符转义", () => {
  assert.equal(
    escapeHtml("<img src=x onerror=alert(1)>"),
    "&lt;img src=x onerror=alert(1)&gt;",
  );
  assert.equal(
    escapeHtml('"><script>alert(1)</script>'),
    "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;",
  );
  assert.equal(escapeHtml("'"), "&#39;");
  assert.equal(escapeHtml("a & b"), "a &amp; b");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(123), "123");
});

test("normalizeEgressList: 空账本、数组/对象排序与脏条目剔除", () => {
  assert.deepEqual(normalizeEgressList(null), []);
  assert.deepEqual(normalizeEgressList([]), []);
  assert.deepEqual(normalizeEgressList("bad"), []);

  const fromObj = normalizeEgressList({
    b: { egress_id: " b " },
    a: { egress_id: "a" },
    broken: { egress_id: "" },
    num: { egress_id: 12 },
  });
  assert.deepEqual(
    fromObj.map((e) => e.egress_id),
    ["a", "b"],
  );

  const fromArr = normalizeEgressList([
    null,
    "str",
    { egress_id: "z" },
    { egress_id: "a" },
  ]);
  assert.deepEqual(
    fromArr.map((e) => e.egress_id),
    ["a", "z"],
  );
});

test("getIsolationMeta: 隔离结果与冲突红标", () => {
  assert.deepEqual(getIsolationMeta(null), { tone: "neutral", label: "未探活 / 未知" });
  assert.equal(getIsolationMeta({ isolation_ok: true }).tone, "success");
  assert.equal(getIsolationMeta({ isolation_ok: true }).label, "已与主号隔离");

  const overlap = getIsolationMeta({
    isolation_ok: false,
    health_status: "CLOSED",
    public_ip_masked: "1.2.*.*",
  });
  assert.equal(overlap.tone, "danger");
  assert.match(overlap.label, /与主号本机 IP 重合/);

  const failed = getIsolationMeta({
    isolation_ok: false,
    health_status: "CLOSED",
    public_ip_masked: "unknown",
  });
  assert.equal(failed.tone, "danger");
  assert.equal(failed.label, "探活失败");

  const unknown = getIsolationMeta({
    isolation_ok: false,
    health_status: "UNKNOWN",
  });
  assert.deepEqual(unknown, { tone: "neutral", label: "未探活 / 未知" });
});

test("normalizePausedScopes: 声明覆盖与兜底推导", () => {
  const declared = normalizePausedScopes({
    paused_scopes: { monitor_crawl: true, auto_pricing: false },
    global_guard: { kill_switch: true },
  });
  assert.equal(declared.length, 5);
  const byKey = Object.fromEntries(declared.map((s) => [s.key, s]));
  assert.equal(byKey.monitor_crawl.paused, true);
  assert.equal(byKey.auto_pricing.paused, false);
  assert.equal(byKey.draft_publish.paused, true);
  assert.equal(byKey.rate_followup.paused, true);

  const derived = normalizePausedScopes({
    global_guard: { circuit_state: "FAIL_CLOSED" },
    egress_ledger: [],
  });
  assert.ok(derived.every((s) => s.paused === true));

  const cooldownOnly = normalizePausedScopes({
    egress_ledger: [{ egress_id: "e", health_status: "COOLDOWN" }],
  });
  const cd = Object.fromEntries(cooldownOnly.map((s) => [s.key, s]));
  assert.equal(cd.monitor_crawl.paused, true);
  assert.equal(cd.auto_pricing.paused, false);

  const dirty = normalizePausedScopes(null);
  assert.equal(dirty.length, 5);
  assert.ok(dirty.every((s) => s.paused === false));
});

test("normalizeRecentEvents: 空数据、脏数据兜底与最近 20 条倒序截断", () => {
  assert.deepEqual(normalizeRecentEvents(null), []);
  assert.deepEqual(normalizeRecentEvents("bad"), []);

  const dirty = normalizeRecentEvents([null, "x", { type: "RISK_HIT" }]);
  assert.equal(dirty.length, 1);
  assert.equal(dirty[0].egressId, "全局");
  assert.equal(dirty[0].isRisk, true);

  const many = [];
  for (let i = 0; i < 30; i += 1) {
    many.push({ ts: i, type: `T${i}`, egress_id: `e${i}`, ok: true });
  }
  const recent = normalizeRecentEvents(many);
  assert.equal(recent.length, 20);
  assert.equal(recent[0].egressId, "e29");
  assert.equal(recent[19].egressId, "e10");
  assert.equal(recent[0].outcome, "ok");

  const limited = normalizeRecentEvents(many, 3);
  assert.equal(limited.length, 3);
  assert.equal(limited[0].egressId, "e29");

  const badLimit = normalizeRecentEvents(many, -1);
  assert.equal(badLimit.length, 20);
});

test("normalizeRecentEvents: ACK_MANUAL_RESET 展示备注与 cookie_updated，risk_hit 标记告警", () => {
  const items = normalizeRecentEvents([
    {
      ts: NOW - 2000,
      type: "OUTCOME",
      egress_id: "eg-1",
      outcome: "risk_hit",
    },
    {
      ts: NOW - 1000,
      type: "ACK_MANUAL_RESET",
      egress_id: "eg-1",
      note: "已完成滑块验证",
      cookie_updated: true,
      health_status: "HEALTHY",
    },
  ]);
  assert.equal(items.length, 2);
  assert.match(items[0].detail, /已完成滑块验证/);
  assert.match(items[0].detail, /Cookie/);
  assert.equal(items[1].isRisk, true);
});
