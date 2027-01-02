/**
 * hub/services/trends.mjs
 * 闲鱼爆款斜率引擎（v1 MVP，零外部依赖 Node.js ESM）
 * - 纯函数 evaluateItemTrend 可零 I/O 单测
 * - 修复：
 *   1) counter_reset 改为截断更早脏点并基于后续正常数据重算（不再毒害整周）
 *   2) getRanking / daily_top_snapshot 实时复核 maxStaleHours (96h) 过期失效
 *   3) 启动时从 index.json 回填 lastWritten 去重缓存
 *   4) ingestSnapshots 与 rebuildIndex 统一防竞态，并支持可选 indexFlushDebounceMs 防抖落盘
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createSnapshotStore } from '../snapshot-store.mjs';
import { SNAPSHOT_BACKEND_SYMBOL, SNAPSHOT_WINDOW_ITEMS_SYMBOL } from '../snapshot-store-common.mjs';
import {
  DEFAULT_STOP_WORDS,
  extractResonanceTokens,
  hammingDistance64,
  jaccardSimilarity,
  normalizeDhash,
} from '../text-utils.mjs';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const FORBIDDEN_ITEM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MIN_VALID_TS_MS = Date.UTC(2020, 0, 1);

function sanitizeTs(rawTs, nowMs) {
  if (!isNum(rawTs)) return nowMs;
  if (rawTs < MIN_VALID_TS_MS || rawTs > nowMs + DAY_MS) return nowMs;
  return rawTs;
}

export const TREND_DEFAULTS = {
  // 窗口与去重
  ingestDedupMinutes: 30,
  heartbeatHours: 6,
  hotWindowDays: 7,
  anchor24RangeHours: [8, 36],
  anchor72RangeHours: [36, 108],
  minPrevSpanHours: 12,
  maxStaleHours: 96,

  // 评分权重、基准与门槛（经验初始值，待实盘校准）
  weights: { vel: 0.40, acc: 0.30, rel: 0.15, conv: 0.15 },
  deltaRef24: 40,
  accelCv: 0.25,
  relDampingK: 15,
  convRef: 0.10,
  convPriorWant: 1,
  convPriorBrowse: 25,
  browseOnlyScale: 15,
  browseOnlyConfidence: 0.75,
  hotMinSpanHours: 20,
  hotMinSamples: 3,
  hotMinWantBase: 20,
  hotMinDelta24: 12,
  hotMinAccel: 1.35,
  hotMinScore: 70,
  earlyMinDelta24: 5,
  earlyMinScore: 45,
  peakAccelMax: 0.55,
  peakPrevVelMin: 0.50,
  steadyWantBase: 15,
  minActiveDelta24: 3,

  // 5 条护栏阈值与惩罚乘数
  spikePenalty: 0.50,
  baitMaxPrice: 1.0,
  baitPricePenalty: 0.25,
  priceDropWarnPct: 0.20,
  priceDropWarnPenalty: 0.60,
  priceDropSeverePct: 0.35,
  priceDropSeverePenalty: 0.35,
  priceJumpBaitRatio: 1.00,
  priceJumpBaitBaseMax: 10,
  priceJumpBaitPenalty: 0.50,
  priceUpBonus: 5,
  capThresholds: [1000],
  capFlatMinHours: 12,
  approxStepThreshold: 10000,
  approxStepSize: 1000,
  lowConvMinBrowseDelta: 200,
  lowConvMaxWbr24: 0.01,
  lowConvPenalty: 0.80,
  inactiveStatuses: ['sold', 'off', 'delisted', 'offline', 'deleted', '已售', '已下架'],

  // 新品超店均线（初始经验值，待实测校准）
  storeMedian: {
    baselineLookbackDays: 14,
    minStoreSamples: 5,
    ratioThreshold: 2.0,
    minBreakoutDelta: 5,
    maxStaleHours: 96,
  },

  // 明星店 48h 弱共振榜 v1（初始经验值，待实测校准）
  resonance: {
    windowHours: 48,
    jaccardMin: 0.45,
    priceDiffMax: 0.25,
    minSellers: 2,
    stopWords: DEFAULT_STOP_WORDS,
    imageMaxHamming: 6,
  },
};

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows 兼容安全原子写：write -> fsync -> close -> rename（遇 EPERM/EBUSY 短退避重试） */
export function writeJsonAtomicSync(targetPath, dataObj) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const content = JSON.stringify(dataObj, null, 2);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const delays = [50, 150, 400];
  for (let i = 0; i <= delays.length; i += 1) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && i < delays.length) {
        sleepSync(delays[i]);
        continue;
      }
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
  }
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundTo(v, digits = 1) {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function utcMonthStr(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 7);
}

function prevUtcMonthStr(tsMs) {
  const d = new Date(tsMs);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return prev.toISOString().slice(0, 7);
}

function localDateStr(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 合并乱序与同 ts 点（保留非 null 字段及 approx_capped） */
export function normalizePoints(rawPoints) {
  const byTs = new Map();
  for (const p of rawPoints || []) {
    if (!p) continue;
    const ts = isNum(p.ts) ? p.ts : isNum(p.captured_at) ? p.captured_at : null;
    if (ts === null) continue;
    const wantCnt = isNum(p.wantCnt) ? p.wantCnt : isNum(p.want_cnt) ? p.want_cnt : null;
    const browseCnt = isNum(p.browseCnt) ? p.browseCnt : isNum(p.browse_cnt) ? p.browse_cnt : null;
    const prev = byTs.get(ts);
    if (!prev) {
      byTs.set(ts, {
        ts,
        source: p.source || p.source_origin || 'ext_passive',
        egress_id: p.egress_id || null,
        action: p.action || (p.source_kind === 'item_detail' ? 'detail' : p.source_kind ? 'list' : null),
        title: p.title ?? '',
        price: isNum(p.price) ? p.price : null,
        wantCnt,
        browseCnt,
        approx_capped: Boolean(p.approx_capped),
        status: p.status || 'on_sale',
      });
    } else {
      if (p.title) prev.title = p.title;
      if (isNum(p.price)) prev.price = p.price;
      if (wantCnt !== null) prev.wantCnt = wantCnt;
      if (browseCnt !== null) prev.browseCnt = browseCnt;
      if (p.approx_capped) prev.approx_capped = true;
      if (p.status && p.status !== 'unknown') prev.status = p.status;
      if (p.source || p.source_origin) prev.source = p.source || p.source_origin;
      if (p.egress_id) prev.egress_id = p.egress_id;
    }
  }
  return Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);
}

function findAnchor(points, targetTs, minTs, maxTs, field) {
  const candidates = points.filter((p) => p.ts >= minTs && p.ts <= maxTs && isNum(p[field]));
  if (candidates.length === 0) return null;

  // 若存在精确点或紧邻左右两点（间隔 <= 24h）做线性插值
  let left = null;
  let right = null;
  for (const p of candidates) {
    if (p.ts === targetTs) {
      return { ts: p.ts, val: p[field], browse: isNum(p.browseCnt) ? p.browseCnt : null };
    }
    if (p.ts < targetTs) left = p;
    if (p.ts > targetTs && !right) right = p;
  }
  if (left && right && right.ts - left.ts <= DAY_MS) {
    const ratio = (targetTs - left.ts) / (right.ts - left.ts);
    const val = left[field] + ratio * (right[field] - left[field]);
    const browse =
      isNum(left.browseCnt) && isNum(right.browseCnt)
        ? left.browseCnt + ratio * (right.browseCnt - left.browseCnt)
        : null;
    return { ts: targetTs, val, browse };
  }

  let best = candidates[0];
  let bestDist = Math.abs(best.ts - targetTs);
  for (const p of candidates) {
    const d = Math.abs(p.ts - targetTs);
    if (d < bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return { ts: best.ts, val: best[field], browse: isNum(best.browseCnt) ? best.browseCnt : null };
}

function crossesCooldown(prevTs, currTs, cooldownWindows) {
  if (!Array.isArray(cooldownWindows) || cooldownWindows.length === 0) return false;
  return cooldownWindows.some((w) => isNum(w.from) && isNum(w.to) && w.from < currTs && w.to > prevTs);
}

/**
 * 纯算分函数（零 I/O，便于 node:test 单测）
 */
export function evaluateItemTrend(rawPoints, opts = {}) {
  const cfg = { ...TREND_DEFAULTS, ...(opts.config || {}) };
  const weights = { ...TREND_DEFAULTS.weights, ...(opts.config?.weights || {}) };
  const cooldownWindows = opts.cooldownWindows || [];
  const flags = new Set();

  const sorted = normalizePoints(rawPoints);
  if (sorted.length === 0) {
    return { stage: 'stale_or_noise', trendScore: 0, flags: ['no_data'], pointsCount: 0 };
  }

  const latest = sorted[sorted.length - 1];
  const nowMs = isNum(opts.nowMs) ? opts.nowMs : latest.ts;
  const windowStart = latest.ts - cfg.hotWindowDays * DAY_MS;
  let pts = sorted.filter((p) => p.ts >= windowStart);

  // 基础元信息
  const baseOut = {
    title: latest.title,
    price: latest.price,
    wantNow: latest.wantCnt,
    browseNow: latest.browseCnt,
    status: latest.status,
    lastTs: latest.ts,
    lastSource: latest.source,
    pointsCount: pts.length,
    projDelta24: null,
    accel: null,
    wbr24: null,
    spanHours: 0,
    hourSpan: null,
    subScores: { vel: null, acc: null, rel: null, conv: null },
  };

  // 1. 非在售或过期
  const statusStr = String(latest.status || '').toLowerCase();
  if (cfg.inactiveStatuses.some((s) => String(s).toLowerCase() === statusStr)) {
    flags.add('inactive_status');
    return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
  }
  if ((nowMs - latest.ts) / HOUR_MS > cfg.maxStaleHours) {
    flags.add('stale_expired');
    return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
  }

  // 2. 确定主计数指标（wantCnt 优先，缺 wantCnt 且 browseCnt 可用则降级纯浏览）
  const wantPts = pts.filter((p) => isNum(p.wantCnt));
  const browsePts = pts.filter((p) => isNum(p.browseCnt));
  let metricField = 'wantCnt';
  let browseOnlyMode = false;
  if (wantPts.length === 0 && browsePts.length > 0) {
    metricField = 'browseCnt';
    browseOnlyMode = true;
    flags.add('browse_only_mode');
  } else if (wantPts.length === 0 && browsePts.length === 0) {
    flags.add('all_null');
    return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
  }

  let metricPts = pts.filter((p) => isNum(p[metricField]));

  // 3. 计数器暴跌重置检测：截断重置点之前的历史脏数据，允许重置后攒够新数据自动恢复
  let resetIdx = -1;
  for (let i = 1; i < metricPts.length; i += 1) {
    const prev = metricPts[i - 1][metricField];
    const curr = metricPts[i][metricField];
    if (prev >= 15 && curr < 0.70 * prev && prev - curr >= 10) {
      resetIdx = i;
    }
  }
  if (resetIdx >= 0) {
    flags.add('counter_reset');
    const resetTs = metricPts[resetIdx].ts;
    metricPts = metricPts.slice(resetIdx);
    pts = pts.filter((p) => p.ts >= resetTs);
    baseOut.pointsCount = pts.length;
  }

  // 4. 冷却空洞首点检测
  const postCooldownRebaseline =
    metricPts.length >= 2 &&
    crossesCooldown(metricPts[metricPts.length - 2].ts, metricPts[metricPts.length - 1].ts, cooldownWindows);
  if (postCooldownRebaseline) {
    flags.add('post_cooldown_rebaseline');
  }

  // 主指标新鲜度以实际参与评分的最新点为准，避免新 browseCnt 给陈旧 wantCnt 续命
  if (metricPts.length > 0) {
    const newestMetricTs = metricPts[metricPts.length - 1].ts;
    baseOut.lastTs = newestMetricTs;
    if ((nowMs - newestMetricTs) / HOUR_MS > cfg.maxStaleHours) {
      flags.add('stale_expired');
      return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
    }
  }

  // 5. 冷启动与最小跨度检查
  const totalSpanHours =
    metricPts.length >= 2 ? (metricPts[metricPts.length - 1].ts - metricPts[0].ts) / HOUR_MS : 0;
  baseOut.spanHours = roundTo(totalSpanHours, 2);
  if (metricPts.length < 2 || totalSpanHours < cfg.anchor24RangeHours[0]) {
    flags.add('insufficient_span');
    return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
  }

  // 6. 24h 锚点与归一化增量
  const newestM = metricPts[metricPts.length - 1];
  const anchor24 = findAnchor(
    metricPts,
    newestM.ts - 24 * HOUR_MS,
    newestM.ts - cfg.anchor24RangeHours[1] * HOUR_MS,
    newestM.ts - cfg.anchor24RangeHours[0] * HOUR_MS,
    metricField
  );
  if (!anchor24) {
    flags.add('no_24h_anchor');
    return { ...baseOut, stage: 'stale_or_noise', trendScore: 0, flags: [...flags] };
  }

  const dt24Hours = (newestM.ts - anchor24.ts) / HOUR_MS;
  baseOut.spanHours = roundTo(dt24Hours, 2);
  baseOut.hourSpan = [new Date(anchor24.ts).getHours(), new Date(newestM.ts).getHours()];

  // 万级近似步长扣除（1.2万等）
  let rawDiff24 = Math.max(0, newestM[metricField] - anchor24.val);
  const isApproxStep =
    newestM[metricField] >= cfg.approxStepThreshold &&
    (newestM[metricField] % cfg.approxStepSize === 0 || newestM.approx_capped);
  if (isApproxStep) {
    if (rawDiff24 <= cfg.approxStepSize) {
      flags.add('approx_uncertain');
      rawDiff24 = 0;
    } else {
      rawDiff24 -= cfg.approxStepSize;
    }
  }

  const scale = browseOnlyMode ? cfg.browseOnlyScale : 1;
  const v24 = rawDiff24 / scale / dt24Hours;
  const projDelta24 = v24 * 24;
  baseOut.projDelta24 = roundTo(projDelta24, 2);

  // 7. 72h 前期速率与 accel（遵守 approx_capped === true 降噪规则：截断态不参与原始 accel 极值冲榜）
  let vPrev = null;
  let accel = null;
  const isApproxCappedLatest = Boolean(newestM.approx_capped);
  if (isApproxCappedLatest) {
    flags.add('approx_capped_suppressed');
  } else {
    const anchor72 = findAnchor(
      metricPts,
      newestM.ts - 72 * HOUR_MS,
      newestM.ts - cfg.anchor72RangeHours[1] * HOUR_MS,
      Math.min(newestM.ts - cfg.anchor72RangeHours[0] * HOUR_MS, anchor24.ts - cfg.minPrevSpanHours * HOUR_MS),
      metricField
    );
    if (anchor72 && anchor24.ts - anchor72.ts >= cfg.minPrevSpanHours * HOUR_MS) {
      const dtPrevHours = (anchor24.ts - anchor72.ts) / HOUR_MS;
      const prevDiff = Math.max(0, anchor24.val - anchor72.val);
      vPrev = prevDiff / scale / dtPrevHours;
      accel = (v24 + cfg.accelCv) / (vPrev + cfg.accelCv);
      baseOut.accel = roundTo(accel, 4);
    } else {
      flags.add('no_72h_baseline');
    }
  }

  // 8. wbr24 与 browseCnt 缺失降级
  let wbr24 = null;
  let deltaBrowse24 = null;
  if (!browseOnlyMode) {
    const browseValid = isNum(latest.browseCnt) && isNum(latest.wantCnt) && latest.wantCnt <= latest.browseCnt;
    if (!browseValid) {
      flags.add('browse_missing');
    } else {
      if (isNum(anchor24.browse)) {
        deltaBrowse24 = Math.max(0, latest.browseCnt - anchor24.browse);
      }
      if (isNum(deltaBrowse24) && deltaBrowse24 >= 20) {
        wbr24 = (Math.max(0, latest.wantCnt - anchor24.val) + cfg.convPriorWant) / (deltaBrowse24 + cfg.convPriorBrowse);
      } else if (latest.browseCnt >= 30) {
        wbr24 = (latest.wantCnt + cfg.convPriorWant) / (latest.browseCnt + cfg.convPriorBrowse);
      } else {
        flags.add('browse_missing');
      }
    }
  }
  if (isNum(wbr24)) {
    baseOut.wbr24 = roundTo(wbr24, 4);
  }

  // 9. 护栏 3：1000+ 封顶检测
  let capped1000 = false;
  if (!browseOnlyMode) {
    const capVal = latest.wantCnt;
    const hitsCap = latest.approx_capped || cfg.capThresholds.includes(capVal);
    if (hitsCap && isNum(capVal)) {
      let flatStartTs = newestM.ts;
      let flatCount = 1;
      for (let i = metricPts.length - 2; i >= 0; i -= 1) {
        if (metricPts[i].wantCnt === capVal) {
          flatStartTs = metricPts[i].ts;
          flatCount += 1;
        } else {
          break;
        }
      }
      if (flatCount >= 2 && (newestM.ts - flatStartTs) / HOUR_MS >= cfg.capFlatMinHours) {
        capped1000 = true;
        flags.add('capped_1000_plus');
      }
    }
  }

  // 10. 护栏 2：单段毛刺检测（冷却断档首点跳过毛刺惩罚）
  let pSpike = 1.0;
  let spikeUnconfirmed = false;
  if (!postCooldownRebaseline && rawDiff24 >= 15) {
    const recent24Pts = metricPts.filter((p) => p.ts >= anchor24.ts);
    for (let i = 1; i < recent24Pts.length; i += 1) {
      const segDt = (recent24Pts[i].ts - recent24Pts[i - 1].ts) / HOUR_MS;
      const segDy = Math.max(0, recent24Pts[i][metricField] - recent24Pts[i - 1][metricField]);
      if (segDt > 0 && segDt <= 2 && segDy >= 15 && segDy / rawDiff24 >= 0.85) {
        const afterPts = recent24Pts.slice(i);
        const afterSpan =
          afterPts.length >= 2 ? (afterPts[afterPts.length - 1].ts - afterPts[0].ts) / HOUR_MS : 0;
        const afterDy =
          afterPts.length >= 2
            ? Math.max(0, afterPts[afterPts.length - 1][metricField] - afterPts[0][metricField]) / scale
            : 0;
        const afterRate = afterSpan > 0 ? afterDy / afterSpan : 0;
        if (!(afterSpan >= 4 && afterRate >= Math.max(0.30, 0.30 * v24))) {
          spikeUnconfirmed = true;
          pSpike = cfg.spikePenalty;
          flags.add('spike_unconfirmed');
        }
        break;
      }
    }
  }

  // 11. 护栏 4：价格异常检测（72h 内）
  let pPrice = 1.0;
  let priceUpBonus = 0;
  let priceBlocked = false;
  const recent72Prices = pts
    .filter((p) => p.ts >= latest.ts - 72 * HOUR_MS && isNum(p.price))
    .map((p) => p.price);

  if (isNum(latest.price) && latest.price <= cfg.baitMaxPrice) {
    pPrice = Math.min(pPrice, cfg.baitPricePenalty);
    priceBlocked = true;
    flags.add('bait_price');
  } else if (recent72Prices.length >= 2 && isNum(latest.price)) {
    const maxP = Math.max(...recent72Prices);
    const minP = Math.min(...recent72Prices);
    const firstP = recent72Prices[0];
    if (maxP > 0 && (maxP - latest.price) / maxP >= cfg.priceDropSeverePct) {
      pPrice = Math.min(pPrice, cfg.priceDropSeverePenalty);
      priceBlocked = true;
      flags.add('price_cut');
    } else if (maxP > 0 && (maxP - latest.price) / maxP >= cfg.priceDropWarnPct) {
      pPrice = Math.min(pPrice, cfg.priceDropWarnPenalty);
      priceBlocked = true;
      flags.add('price_cut');
    } else if (minP <= cfg.priceJumpBaitBaseMax && minP > 0 && (latest.price - minP) / minP >= cfg.priceJumpBaitRatio) {
      pPrice = Math.min(pPrice, cfg.priceJumpBaitPenalty);
      priceBlocked = true;
      flags.add('price_jump_bait');
    } else if (firstP > 0 && latest.price > firstP && (latest.price - firstP) / firstP <= 0.50 && projDelta24 >= cfg.earlyMinDelta24) {
      priceUpBonus = cfg.priceUpBonus;
      flags.add('price_up_demand');
    }
  }

  // 12. 护栏 5：高曝光低转化
  let pConv = 1.0;
  if (isNum(deltaBrowse24) && deltaBrowse24 >= cfg.lowConvMinBrowseDelta && isNum(wbr24) && wbr24 < cfg.lowConvMaxWbr24) {
    pConv = cfg.lowConvPenalty;
    flags.add('low_conv');
  }

  // 13. 四项子分动态归一化
  const sVel = Math.min(1, Math.log(1 + projDelta24) / Math.log(1 + cfg.deltaRef24));
  const sAcc = isNum(accel)
    ? clamp((Math.log(accel) - Math.log(0.5)) / (Math.log(3.0) - Math.log(0.5)), 0, 1)
    : null;
  const baseWant24 = anchor24.val / scale;
  const sRel = Math.min(1, projDelta24 / (baseWant24 + cfg.relDampingK) / 0.50);
  const sConv = isNum(wbr24) ? Math.min(1, wbr24 / cfg.convRef) : null;

  baseOut.subScores = {
    vel: roundTo(sVel, 4),
    acc: isNum(sAcc) ? roundTo(sAcc, 4) : null,
    rel: roundTo(sRel, 4),
    conv: isNum(sConv) ? roundTo(sConv, 4) : null,
  };

  let weightedSum = weights.vel * sVel + weights.rel * sRel;
  let weightDenom = weights.vel + weights.rel;
  if (isNum(sAcc)) {
    weightedSum += weights.acc * sAcc;
    weightDenom += weights.acc;
  }
  if (isNum(sConv)) {
    weightedSum += weights.conv * sConv;
    weightDenom += weights.conv;
  }
  const rawScore = (weightedSum / weightDenom) * 100;
  const cMode = browseOnlyMode ? cfg.browseOnlyConfidence : 1.0;
  const trendScore = roundTo(clamp(rawScore * pPrice * pSpike * pConv * cMode + priceUpBonus, 0, 100), 1);

  // 14. 5 态短路判定
  const wantNowEff =
    metricField === 'wantCnt'
      ? isNum(latest.wantCnt)
        ? latest.wantCnt
        : newestM.wantCnt
      : latest.browseCnt / cfg.browseOnlyScale;
  let stage = 'stale_or_noise';

  if (projDelta24 < cfg.minActiveDelta24 && wantNowEff < cfg.steadyWantBase && !capped1000) {
    stage = 'stale_or_noise';
  } else if (
    !capped1000 &&
    !isApproxCappedLatest &&
    isNum(accel) &&
    ((isNum(vPrev) && vPrev >= cfg.peakPrevVelMin) || wantNowEff >= 40) &&
    accel <= cfg.peakAccelMax
  ) {
    stage = 'peaked_falling';
  } else if (
    !browseOnlyMode &&
    !isApproxCappedLatest &&
    !postCooldownRebaseline &&
    totalSpanHours >= cfg.hotMinSpanHours &&
    metricPts.length >= cfg.hotMinSamples &&
    isNum(accel) &&
    wantNowEff >= cfg.hotMinWantBase &&
    projDelta24 >= cfg.hotMinDelta24 &&
    accel >= cfg.hotMinAccel &&
    !spikeUnconfirmed &&
    !priceBlocked &&
    trendScore >= cfg.hotMinScore
  ) {
    stage = 'rising_hot';
  } else if (
    !isApproxCappedLatest &&
    ((projDelta24 >= cfg.earlyMinDelta24 && trendScore >= cfg.earlyMinScore) ||
      (projDelta24 >= cfg.hotMinDelta24 && (spikeUnconfirmed || postCooldownRebaseline || totalSpanHours < cfg.hotMinSpanHours)))
  ) {
    stage = 'early_signal';
  } else if (capped1000 || isApproxCappedLatest || (wantNowEff >= cfg.steadyWantBase && projDelta24 >= cfg.minActiveDelta24)) {
    stage = 'steady';
  } else {
    stage = 'stale_or_noise';
  }

  return {
    ...baseOut,
    stage,
    trendScore,
    flags: [...flags],
  };
}

const INACTIVE_STATUS_SET = new Set(['sold', 'off', 'delisted', 'offline', 'deleted', '已售', '已下架']);

function isInactiveStatusVal(status) {
  if (typeof status !== 'string') return false;
  return INACTIVE_STATUS_SET.has(status.trim().toLowerCase());
}

/** 确定性中位数计算（升序排序；偶数取中间两项均值） */
export function computeMedian(values) {
  const nums = (Array.isArray(values) ? values : []).filter(isNum).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return nums[mid];
  return (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * 基于 SnapshotStore.getItemSeries 返回的升序点位计算有效非负 24h want_cnt 增量 delta_24h
 * - 完整兼容 browse_cnt === null（不依赖 browse_cnt，严禁将 null 转为 0）
 * - 最新点处于 approx_capped 截断态时标记 capped，避免跨档阶跃误冲榜
 */
export function computeDelta24hFromSeries(series) {
  const validPts = (Array.isArray(series) ? series : [])
    .filter((p) => p && isNum(p.captured_at) && isNum(p.want_cnt))
    .slice()
    .sort((a, b) => a.captured_at - b.captured_at);
  if (validPts.length < 2) return null;

  const latest = validPts[validPts.length - 1];
  const targetTs = latest.captured_at - DAY_MS;
  const minTs = latest.captured_at - 36 * HOUR_MS;

  // 在 [latest - 36h, latest) 窗内寻找最接近 latest - 24h 的基线点
  const earlierPts = validPts.slice(0, -1).filter((p) => p.captured_at >= minTs && p.captured_at < latest.captured_at);
  if (earlierPts.length === 0) return null;

  let anchor = earlierPts[0];
  let bestDist = Math.abs(anchor.captured_at - targetTs);
  for (const pt of earlierPts) {
    const d = Math.abs(pt.captured_at - targetTs);
    if (d < bestDist) {
      anchor = pt;
      bestDist = d;
    }
  }

  const rawDelta = latest.want_cnt - anchor.want_cnt;
  if (!Number.isFinite(rawDelta) || rawDelta < 0) return null;
  return {
    delta_24h: rawDelta,
    latest_want_cnt: latest.want_cnt,
    latest_captured_at: latest.captured_at,
    anchor_captured_at: anchor.captured_at,
    approx_capped: Boolean(latest.approx_capped),
  };
}

/**
 * 新品超店均线（store_median_breakout）纯查询实现
 * - 严格仅通过 snapshotStore.getSellerItems / getDedupeState / getItemSeries 读取，严禁直接读底层文件
 * - 严格执行 baseline_seeded_at 冷启动建档护栏：仅 first_seen_at > baseline_seeded_at 的新品参与计算
 * - 小样本防误报：sample_count >= minStoreSamples（默认 5）
 * - 零中位数兜底：delta_24h > median_14d * ratioThreshold 且 delta_24h >= minBreakoutDelta
 */
export function computeStoreMedianBreakouts({
  snapshotStore,
  sellerPool,
  marks = {},
  nowMs = Date.now(),
  config = {},
  category = null,
} = {}) {
  if (!snapshotStore || !sellerPool) return [];
  const cfg = {
    ...TREND_DEFAULTS.storeMedian,
    ...(config && typeof config === 'object' ? config : {}),
  };
  const lookbackDays = isNum(cfg.baselineLookbackDays) && cfg.baselineLookbackDays > 0 ? cfg.baselineLookbackDays : 14;
  const minSamples = isNum(cfg.minStoreSamples) && cfg.minStoreSamples >= 1 ? Math.trunc(cfg.minStoreSamples) : 5;
  const ratioThreshold = isNum(cfg.ratioThreshold) && cfg.ratioThreshold > 0 ? cfg.ratioThreshold : 2.0;
  const minBreakoutDelta = isNum(cfg.minBreakoutDelta) && cfg.minBreakoutDelta >= 0 ? cfg.minBreakoutDelta : 5;
  const maxStaleHours = isNum(cfg.maxStaleHours) && cfg.maxStaleHours > 0 ? cfg.maxStaleHours : 96;

  const sinceMs = nowMs - lookbackDays * DAY_MS;
  const sellers = sellerPool.listStarSellers({ enabledOnly: true, category });
  const breakouts = [];

  for (const seller of sellers) {
    // 冷启动防炸榜：未封板明星店严禁进入新品均线计算
    if (!isNum(seller.baseline_seeded_at)) continue;

    const sellerItems = snapshotStore.getSellerItems(seller.seller_id, sinceMs);
    if (!Array.isArray(sellerItems) || sellerItems.length === 0) continue;

    const eligibleNewItems = [];
    for (const item of sellerItems) {
      if (!item || !item.item_id) continue;
      const dedupeState = snapshotStore.getDedupeState(item.item_id);
      if (!dedupeState || !isNum(dedupeState.first_seen_at)) continue;
      // 硬口径：必须 first_seen_at > baseline_seeded_at
      if (dedupeState.first_seen_at <= seller.baseline_seeded_at) continue;
      // 剔除非在售商品
      if (isInactiveStatusVal(dedupeState.last_status)) continue;

      const series = snapshotStore.getItemSeries(item.item_id, sinceMs);
      const deltaInfo = computeDelta24hFromSeries(series);
      if (!deltaInfo) continue;

      // 过滤超过新鲜度窗口未更新的停更旧品，避免过期新品长期霸榜
      if ((nowMs - deltaInfo.latest_captured_at) / HOUR_MS > maxStaleHours) continue;

      const isCapped = Boolean(dedupeState.approx_capped) || deltaInfo.approx_capped;
      if (isCapped) continue;

      eligibleNewItems.push({
        item,
        dedupeState,
        delta_24h: deltaInfo.delta_24h,
        latest_want_cnt: deltaInfo.latest_want_cnt,
        latest_captured_at: deltaInfo.latest_captured_at,
      });
    }

    const sampleCount = eligibleNewItems.length;
    if (sampleCount < minSamples) continue;

    const median14d = computeMedian(eligibleNewItems.map((x) => x.delta_24h));
    if (!isNum(median14d)) continue;

    for (const cand of eligibleNewItems) {
      const mark = hasOwn(marks, cand.item.item_id) ? marks[cand.item.item_id] : null;
      if (mark?.dismissed || mark?.tier === 'C') continue;

      const meetsRatio = cand.delta_24h > median14d * ratioThreshold;
      const meetsMinDelta = cand.delta_24h >= minBreakoutDelta;
      if (!meetsRatio || !meetsMinDelta) continue;

      breakouts.push({
        item_id: cand.item.item_id,
        seller_id: seller.seller_id,
        category: seller.category,
        title: cand.item.title || '',
        price: isNum(cand.dedupeState.last_price) ? cand.dedupeState.last_price : cand.item.last_price ?? null,
        want_cnt: cand.latest_want_cnt,
        browse_cnt: isNum(cand.item.browse_cnt) ? cand.item.browse_cnt : null,
        status: cand.dedupeState.last_status,
        first_seen_at: cand.dedupeState.first_seen_at,
        last_captured_at: cand.latest_captured_at,
        breakout: true,
        delta_24h: cand.delta_24h,
        store_median_14d: roundTo(median14d, 2),
        sample_count: sampleCount,
        breakout_ratio: median14d > 0 ? roundTo(cand.delta_24h / median14d, 2) : null,
      });
    }
  }

  breakouts.sort((a, b) => b.delta_24h - a.delta_24h || (b.breakout_ratio ?? 0) - (a.breakout_ratio ?? 0));
  return breakouts;
}

/**
 * 明星店 48h 弱共振榜（v1 零依赖确定性实现）
 * - 严格通过 snapshotStore.getSellerItems / getDedupeState 读取，严禁直接读底层文件
 * - 仅限 star_sellers 中 enabled && baseline_seeded_at !== null 的卖家
 * - 仅限 first_seen_at > baseline_seeded_at 且 48h 窗口内在售新品
 * - 仅同 category 内、不同 seller_id 间比对，Jaccard >= 0.45 且对称价差 <= 25%
 * - 连通分量聚类，仅保留 >= 2 家不同明星店的簇
 */
export function computeResonanceClusters({
  snapshotStore,
  sellerPool,
  marks = {},
  nowMs = Date.now(),
  config = {},
  category = null,
} = {}) {
  if (!snapshotStore || !sellerPool) return [];
  const cfg = {
    ...TREND_DEFAULTS.resonance,
    ...(config && typeof config === 'object' ? config : {}),
  };
  const windowHours = isNum(cfg.windowHours) && cfg.windowHours > 0 ? cfg.windowHours : 48;
  const jaccardMin = isNum(cfg.jaccardMin) && cfg.jaccardMin > 0 ? cfg.jaccardMin : 0.45;
  const priceDiffMax = isNum(cfg.priceDiffMax) && cfg.priceDiffMax >= 0 ? cfg.priceDiffMax : 0.25;
  const minSellers = isNum(cfg.minSellers) && cfg.minSellers >= 2 ? Math.trunc(cfg.minSellers) : 2;
  const stopWords = Array.isArray(cfg.stopWords) && cfg.stopWords.length > 0 ? cfg.stopWords : DEFAULT_STOP_WORDS;
  const imageMaxHamming = Number.isInteger(cfg.imageMaxHamming)
    ? Math.max(0, Math.min(16, cfg.imageMaxHamming))
    : 6;

  const windowMs = windowHours * HOUR_MS;
  const sinceMs = nowMs - windowMs;
  const sellers = sellerPool.listStarSellers({ enabledOnly: true, category });

  // 按 category 分组收集符合条件的候选新品
  const byCategory = new Map();

  for (const seller of sellers) {
    if (!isNum(seller.baseline_seeded_at)) continue;

    const sellerItems = snapshotStore.getSellerItems(seller.seller_id, sinceMs);
    if (!Array.isArray(sellerItems) || sellerItems.length === 0) continue;

    for (const item of sellerItems) {
      if (!item || !item.item_id) continue;
      const mark = hasOwn(marks, item.item_id) ? marks[item.item_id] : null;
      if (mark?.dismissed || mark?.tier === 'C') continue;

      const dedupeState = snapshotStore.getDedupeState(item.item_id);
      if (!dedupeState || !isNum(dedupeState.first_seen_at)) continue;
      // 严禁存量建档商品进入共振榜
      if (dedupeState.first_seen_at <= seller.baseline_seeded_at) continue;
      // 严禁超出 48h 窗口（或未来时间）的商品进入共振榜
      const ageMs = nowMs - dedupeState.first_seen_at;
      if (ageMs < 0 || ageMs > windowMs) continue;
      // 严禁已售/下架商品进入共振榜
      if (isInactiveStatusVal(dedupeState.last_status)) continue;

      const price = isNum(dedupeState.last_price) ? dedupeState.last_price : item.last_price;
      if (!isNum(price) || price <= 0) continue;

      const title = item.title || '';
      const tokens = extractResonanceTokens(title, stopWords);
      const normalizedDhash = normalizeDhash(item.cover_dhash);
      if (tokens.size === 0 && normalizedDhash === null) continue;

      const candidate = {
        item_id: item.item_id,
        seller_id: seller.seller_id,
        category: seller.category,
        title,
        price,
        want_cnt: isNum(item.want_cnt) ? item.want_cnt : null,
        first_seen_at: dedupeState.first_seen_at,
        cover_dhash: item.cover_dhash ?? null,
        normalized_dhash: normalizedDhash,
        tokens,
      };

      let list = byCategory.get(seller.category);
      if (!list) {
        list = [];
        byCategory.set(seller.category, list);
      }
      list.push(candidate);
    }
  }

  const clusters = [];

  for (const [cat, items] of byCategory.entries()) {
    if (items.length < minSellers) continue;

    // 建图：仅同赛道、不同 seller_id、对称价差 <= priceDiffMax，且文本 Jaccard 或图像汉明距离至少一路命中
    const adj = Array.from({ length: items.length }, () => []);
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i];
        const b = items[j];
        if (a.seller_id === b.seller_id) continue;

        const maxP = Math.max(a.price, b.price);
        if (maxP <= 0) continue;
        const priceDiff = Math.abs(a.price - b.price) / maxP;
        if (priceDiff > priceDiffMax) continue;

        const sim = a.tokens.size > 0 && b.tokens.size > 0 ? jaccardSimilarity(a.tokens, b.tokens) : 0;
        const textMatched = sim >= jaccardMin;
        const dist =
          a.normalized_dhash !== null && b.normalized_dhash !== null
            ? hammingDistance64(a.normalized_dhash, b.normalized_dhash)
            : null;
        const imageMatched = dist !== null && dist <= imageMaxHamming;
        if (!textMatched && !imageMatched) continue;

        adj[i].push({ to: j, sim, dist, textMatched, imageMatched });
        adj[j].push({ to: i, sim, dist, textMatched, imageMatched });
      }
    }

    // BFS 连通分量聚类
    const visited = new Uint8Array(items.length);
    for (let start = 0; start < items.length; start += 1) {
      if (visited[start] || adj[start].length === 0) continue;

      const queue = [start];
      visited[start] = 1;
      const compIndices = [];
      let maxJaccard = 0;
      let hasTextEdge = false;
      let hasImageEdge = false;
      let minHamming = null;

      while (queue.length > 0) {
        const cur = queue.shift();
        compIndices.push(cur);
        for (const edge of adj[cur]) {
          if (edge.sim > maxJaccard) maxJaccard = edge.sim;
          if (edge.textMatched) hasTextEdge = true;
          if (edge.imageMatched) hasImageEdge = true;
          if (edge.imageMatched && edge.dist !== null) {
            if (minHamming === null || edge.dist < minHamming) minHamming = edge.dist;
          }
          if (!visited[edge.to]) {
            visited[edge.to] = 1;
            queue.push(edge.to);
          }
        }
      }

      const matchMode = hasTextEdge && hasImageEdge ? 'both' : hasImageEdge ? 'image' : 'text';

      const members = compIndices.map((idx) => items[idx]);
      const distinctSellers = new Set(members.map((m) => m.seller_id));
      if (distinctSellers.size < minSellers) continue;

      members.sort((a, b) => a.first_seen_at - b.first_seen_at || a.item_id.localeCompare(b.item_id));
      const prices = members.map((m) => m.price);
      clusters.push({
        cluster_id: `res-${cat}-${members[0].item_id}`,
        label: '疑似同款共振',
        needs_manual_review: true,
        category: cat,
        seller_count: distinctSellers.size,
        item_count: members.length,
        max_jaccard: roundTo(maxJaccard, 4),
        match_mode: matchMode,
        min_hamming: minHamming,
        price_range: {
          min: Math.min(...prices),
          max: Math.max(...prices),
        },
        items: members.map((m) => ({
          item_id: m.item_id,
          seller_id: m.seller_id,
          title: m.title,
          price: m.price,
          want_cnt: m.want_cnt,
          first_seen_at: m.first_seen_at,
          cover_dhash: m.cover_dhash ?? null,
        })),
      });
    }
  }

  clusters.sort((a, b) => {
    const base =
      b.seller_count - a.seller_count ||
      b.max_jaccard - a.max_jaccard;
    if (base !== 0) return base;
    const hamA = a.min_hamming ?? 999;
    const hamB = b.min_hamming ?? 999;
    if (hamA !== hamB) return hamA - hamB;
    return (
      b.item_count - a.item_count ||
      a.cluster_id.localeCompare(b.cluster_id)
    );
  });
  return clusters;
}

const FEEDBACK_ACTION_MAP = {
  pin: 'adopted',
  adopt: 'adopted',
  to_draft: 'adopted',
  missed_hot: 'adopted',
  open_link: 'adopted',
  unpin: 'modified',
  restore: 'modified',
  dismiss: 'ignored',
  ignore: 'ignored',
};

export class TrendsService {
  constructor({
    dataDir = path.resolve('hub/data/trends'),
    config = {},
    indexFlushDebounceMs = 0,
    opsLogger = null,
    snapshotStore = null,
    sellerPool = null,
  } = {}) {
    this.dataDir = dataDir;
    this.config = {
      ...TREND_DEFAULTS,
      ...config,
      storeMedian: {
        ...TREND_DEFAULTS.storeMedian,
        ...(config?.storeMedian || {}),
      },
      resonance: {
        ...TREND_DEFAULTS.resonance,
        ...(config?.resonance || {}),
        stopWords:
          Array.isArray(config?.resonance?.stopWords) && config.resonance.stopWords.length > 0
            ? config.resonance.stopWords
            : TREND_DEFAULTS.resonance.stopWords,
      },
    };
    this.indexFlushDebounceMs = Math.max(0, Number(indexFlushDebounceMs) || 0);
    this.opsLogger = opsLogger;
    this.sellerPool = sellerPool;
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.snapshotStore =
      snapshotStore ||
      createSnapshotStore({
        dataDir: this.dataDir,
        dedupeWindowMs: this.config.ingestDedupMinutes * 60 * 1000,
      });

    this.indexPath = path.join(this.dataDir, 'index.json');
    this.marksPath = path.join(this.dataDir, 'marks.json');
    this.quarantinePath = path.join(this.dataDir, 'quarantine-corrupt.log');

    this.lastWritten = new Map();
    this.writeChain = Promise.resolve();
    this._indexDirty = false;
    this._flushTimer = null;
    this._rebuilding = false;
    this._pendingDuringRebuild = [];

    this._marksCorrupt = false;
    this.index = this._loadJson(this.indexPath, { meta: { lastTopSnapshotDate: null, updatedAt: null }, items: {} });
    this.marks = this._loadJson(this.marksPath, {});
    this._hydrateLastWritten();
  }

  /** 启动时从 index.json 回填最近一次落盘摘要，避免重启丢失 30 分钟去重窗 */
  _hydrateLastWritten() {
    for (const [itemId, entry] of Object.entries(this.index.items || {})) {
      const pts = entry?.points;
      if (!Array.isArray(pts) || pts.length === 0) continue;
      const last = pts[pts.length - 1];
      if (!isNum(last?.ts)) continue;
      this.lastWritten.set(itemId, {
        ts: last.ts,
        price: isNum(last.price) ? last.price : null,
        wantCnt: isNum(last.wantCnt) ? last.wantCnt : null,
        browseCnt: isNum(last.browseCnt) ? last.browseCnt : null,
        status: last.status || 'on_sale',
      });
    }
  }

  _loadJson(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      try {
        fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`);
      } catch (err) {
        console.warn('[trends] corrupt backup failed:', err?.message || err);
      }
      if (filePath === this.marksPath) {
        this._marksCorrupt = true;
      }
      return fallback;
    }
  }

  _serialize(fn) {
    this.writeChain = this.writeChain.then(fn, fn);
    return this.writeChain;
  }

  /** 立即原子落盘 index.json（生产模式开启防抖时，退出或 rebuild 前自动调用） */
  flushIndexSync() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this._indexDirty) return false;
    writeJsonAtomicSync(this.indexPath, this.index);
    this._indexDirty = false;
    return true;
  }

  _scheduleIndexFlush() {
    this._indexDirty = true;
    if (this.indexFlushDebounceMs <= 0) {
      this.flushIndexSync();
      return;
    }
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      if (!this._rebuilding && this._indexDirty) {
        try {
          writeJsonAtomicSync(this.indexPath, this.index);
          this._indexDirty = false;
        } catch (err) {
          console.warn('[trends] debounced index flush failed:', err?.message || err);
        }
      }
    }, this.indexFlushDebounceMs);
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
  }

  /** 读取时实时校验 maxStaleHours (96h) 过期失效，防止无新快照的老品永久霸榜 */
  _effectiveEval(entry, nowMs) {
    const ev = entry?.eval;
    if (!ev) return null;
    if (isNum(ev.lastTs) && (nowMs - ev.lastTs) / HOUR_MS > this.config.maxStaleHours) {
      const flags = Array.isArray(ev.flags) ? [...ev.flags] : [];
      if (!flags.includes('stale_expired')) flags.push('stale_expired');
      return { ...ev, stage: 'stale_or_noise', trendScore: 0, flags };
    }
    return ev;
  }

  _appendEvalEvent(evt) {
    try {
      const month = utcMonthStr(evt.ts || Date.now());
      const file = path.join(this.dataDir, `eval-events-${month}.ndjson`);
      fs.appendFileSync(file, JSON.stringify(evt) + '\n', 'utf8');
    } catch (err) {
      console.warn('[trends] eval-events append failed:', err?.message || err);
    }
  }

  _maybeWriteDailyTopSnapshot(nowMs = Date.now()) {
    const today = localDateStr(nowMs);
    if (this.index.meta?.lastTopSnapshotDate === today) return false;

    const stageCounts = { rising_hot: 0, early_signal: 0, steady: 0, peaked_falling: 0, stale_or_noise: 0 };
    const rising = [];
    for (const [itemId, entry] of Object.entries(this.index.items || {})) {
      const ev = this._effectiveEval(entry, nowMs);
      const st = ev?.stage || 'stale_or_noise';
      if (stageCounts[st] !== undefined) stageCounts[st] += 1;
      const mark = this.marks[itemId];
      if (mark?.dismissed || mark?.tier === 'C') continue;
      if (st === 'rising_hot' || st === 'early_signal') {
        const flags = ev?.flags || [];
        const hardBlocked =
          !mark?.pinned &&
          (flags.includes('bait_price') || flags.includes('price_cut') || flags.includes('price_jump_bait'));
        if (!hardBlocked) {
          rising.push({ itemId, stage: st, score: ev?.trendScore || 0, pinned: Boolean(mark?.pinned) });
        }
      }
    }
    rising.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.stage !== b.stage) return a.stage === 'rising_hot' ? -1 : 1;
      return b.score - a.score;
    });

    this._appendEvalEvent({
      ts: nowMs,
      type: 'daily_top_snapshot',
      date: today,
      top10: rising.slice(0, 10).map((x) => x.itemId),
      stageCounts,
    });
    this.index.meta = { ...(this.index.meta || {}), lastTopSnapshotDate: today, updatedAt: new Date(nowMs).toISOString() };
    this._indexDirty = true;
    this.flushIndexSync();
    return true;
  }

  _applyRowToIndex(itemId, row, cooldownWindows) {
    if (!itemId || FORBIDDEN_ITEM_KEYS.has(itemId)) return;
    const existing = hasOwn(this.index.items, itemId) ? this.index.items[itemId] : { points: [] };
    const cutoff = row.ts - this.config.hotWindowDays * DAY_MS;
    const mergedPts = normalizePoints([...(existing.points || []), row]).filter((p) => p.ts >= cutoff);
    const evalRes = evaluateItemTrend(mergedPts, { config: this.config, cooldownWindows, nowMs: row.ts });
    this.index.items[itemId] = { points: mergedPts, eval: evalRes };
  }

  /**
   * 接收经 SnapshotStore.appendBatch 落盘后的标准快照，仅更新内存索引与趋势评分（不重复写 NDJSON）
   */
  applyNormalizedSnapshots(records = [], { cooldownWindows = [], nowMs = Date.now() } = {}) {
    let applied = 0;
    for (const rec of records || []) {
      const itemId = String(rec?.item_id || '').trim();
      if (!itemId || FORBIDDEN_ITEM_KEYS.has(itemId)) continue;
      const ts = sanitizeTs(rec.captured_at ?? rec.ts, nowMs);
      const row = {
        ts,
        source: String(rec.source_origin || rec.source || 'external_other').slice(0, 64),
        egress_id: rec.egress_id ? String(rec.egress_id).slice(0, 64) : null,
        action: rec.source_kind === 'item_detail' ? 'detail' : 'list',
        item_id: itemId,
        title: String(rec.title || '').slice(0, 80),
        price: isNum(rec.price) ? rec.price : null,
        wantCnt: isNum(rec.want_cnt) ? rec.want_cnt : isNum(rec.wantCnt) ? rec.wantCnt : null,
        browseCnt: isNum(rec.browse_cnt) ? rec.browse_cnt : isNum(rec.browseCnt) ? rec.browseCnt : null,
        approx_capped: Boolean(rec.approx_capped),
        status: String(rec.status || 'unknown').slice(0, 32),
      };

      const prevWritten = this.lastWritten.get(itemId);
      if (!prevWritten || row.ts >= prevWritten.ts) {
        this.lastWritten.set(itemId, {
          ts: row.ts,
          price: row.price,
          wantCnt: row.wantCnt,
          browseCnt: row.browseCnt,
          status: row.status,
        });
      }

      if (this._rebuilding) {
        this._pendingDuringRebuild.push({ itemId, row, cooldownWindows });
      } else {
        this._applyRowToIndex(itemId, row, cooldownWindows);
      }
      applied += 1;
    }

    if (applied > 0 && !this._rebuilding) {
      this.index.meta = { ...(this.index.meta || {}), updatedAt: new Date(nowMs).toISOString() };
      this._scheduleIndexFlush();
    }
    if (!this._rebuilding) {
      this._maybeWriteDailyTopSnapshot(nowMs);
    }
    return { applied };
  }

  /** 接收快照流：统一经 SnapshotStore 执行 30 分钟分层去重与落盘 -> 增量更新 index.json（支持防抖与 rebuild 防竞态） */
  ingestSnapshots({ egressId = 'unknown', source = 'ext_passive', action = 'list', items = [], cooldownWindows = [], nowMs = Date.now() }) {
    const safeSource = String(source || 'ext_passive').slice(0, 64);
    const safeEgressId = String(egressId || 'unknown').slice(0, 64);
    const safeAction = String(action || 'list').slice(0, 32);
    const inferredSourceKind =
      safeAction === 'detail'
        ? 'item_detail'
        : safeAction === 'search'
          ? 'search_radar'
          : safeSource === 'ext_passive'
            ? 'passive_browse'
            : 'seller_list';
    const inferredSourceOrigin =
      safeSource === 'ext_passive'
        ? 'self_passive'
        : safeSource === 'ext_worker'
          ? 'self_worker'
          : 'external_other';

    const preparedRows = [];
    const rowsByKey = new Map();

    for (const raw of items || []) {
      const itemId = String(raw?.item_id || '').trim();
      if (!itemId || FORBIDDEN_ITEM_KEYS.has(itemId)) continue;
      const ts = sanitizeTs(raw.ts ?? raw.captured_at, nowMs);
      const rawStatus = String(raw.status || 'on_sale').slice(0, 32);
      const row = {
        ts,
        captured_at: ts,
        source: safeSource,
        source_origin: inferredSourceOrigin,
        egress_id: safeEgressId,
        action: safeAction,
        source_kind: inferredSourceKind,
        item_id: itemId,
        seller_id: typeof raw.seller_id === 'string' && raw.seller_id.trim() !== '' ? raw.seller_id.trim() : null,
        keyword: typeof raw.keyword === 'string' && raw.keyword.trim() !== '' ? raw.keyword.trim() : null,
        title: String(raw.title || '').slice(0, 80),
        price: isNum(raw.price) ? raw.price : null,
        wantCnt: isNum(raw.wantCnt) ? raw.wantCnt : isNum(raw.want_cnt) ? raw.want_cnt : null,
        want_cnt: isNum(raw.wantCnt) ? raw.wantCnt : isNum(raw.want_cnt) ? raw.want_cnt : null,
        wantRaw: typeof raw.wantRaw === 'string' ? raw.wantRaw.slice(0, 64) : null,
        approx_capped: Boolean(raw.approx_capped),
        browseCnt: isNum(raw.browseCnt) ? raw.browseCnt : isNum(raw.browse_cnt) ? raw.browse_cnt : null,
        browse_cnt: isNum(raw.browseCnt) ? raw.browseCnt : isNum(raw.browse_cnt) ? raw.browse_cnt : null,
        status: rawStatus,
        rawStatus,
        publish_or_polish_ts: isNum(raw.publish_or_polish_ts) ? raw.publish_or_polish_ts : null,
        cover_dhash: normalizeDhash(raw.cover_dhash),
      };
      preparedRows.push(row);
      const key = `${itemId}|${ts}`;
      let q = rowsByKey.get(key);
      if (!q) {
        q = [];
        rowsByKey.set(key, q);
      }
      q.push(row);
    }

    const storeRes = this.snapshotStore.appendBatch(preparedRows, {
      dedupeWindowMs: this.config.ingestDedupMinutes * 60 * 1000,
    });
    const written = storeRes.accepted;
    const deduped = storeRes.deduped;

    for (const acc of storeRes.acceptedRecords || []) {
      const key = `${acc.item_id}|${acc.captured_at}`;
      const q = rowsByKey.get(key);
      const row = (q && q.length > 0 ? q.shift() : null) || {
        ts: acc.captured_at,
        source: safeSource,
        egress_id: safeEgressId,
        action: safeAction,
        item_id: acc.item_id,
        title: acc.title,
        price: acc.price,
        wantCnt: acc.want_cnt,
        browseCnt: acc.browse_cnt,
        approx_capped: acc.approx_capped,
        status: acc.status,
      };

      const prevWritten = this.lastWritten.get(acc.item_id);
      if (!prevWritten || row.ts >= prevWritten.ts) {
        this.lastWritten.set(acc.item_id, {
          ts: row.ts,
          price: row.price,
          wantCnt: row.wantCnt,
          browseCnt: row.browseCnt,
          status: row.status,
        });
      }

      if (this._rebuilding) {
        this._pendingDuringRebuild.push({ itemId: acc.item_id, row, cooldownWindows });
      } else {
        this._applyRowToIndex(acc.item_id, row, cooldownWindows);
      }
    }

    if (written > 0 && !this._rebuilding) {
      this.index.meta = { ...(this.index.meta || {}), updatedAt: new Date(nowMs).toISOString() };
      this._scheduleIndexFlush();
    }
    if (!this._rebuilding) {
      this._maybeWriteDailyTopSnapshot(nowMs);
    }

    return { received: (items || []).length, written, deduped };
  }

  /** 重建 index.json：SQLite 后端严格走 SnapshotStore 滚动窗口分批重建（绝不读 NDJSON），文件后端走跨 UTC 月流式扫描 */
  async rebuildIndex({ nowMs = Date.now(), cooldownWindowsByEgress = {}, windowHours = null } = {}) {
    return this._serialize(async () => {
      this.flushIndexSync();
      this._rebuilding = true;
      this._pendingDuringRebuild = [];
      const startMs = Date.now();
      try {
        const effectiveWindowMs =
          isNum(windowHours) && windowHours > 0 ? windowHours * HOUR_MS : this.config.hotWindowDays * DAY_MS;
        const cutoff = nowMs - effectiveWindowMs;
        const isSqliteBackend =
          this.snapshotStore?.[SNAPSHOT_BACKEND_SYMBOL] === 'sqlite' &&
          typeof this.snapshotStore?.[SNAPSHOT_WINDOW_ITEMS_SYMBOL] === 'function';

        const items = {};
        let scannedLines = 0;
        let corruptLines = 0;

        if (isSqliteBackend) {
          let afterItemId = '';
          const pageLimit = 500;
          while (true) {
            const batchIds = this.snapshotStore[SNAPSHOT_WINDOW_ITEMS_SYMBOL](cutoff, {
              limit: pageLimit,
              afterItemId,
            });
            if (!Array.isArray(batchIds) || batchIds.length === 0) break;

            for (const itemId of batchIds) {
              if (!itemId || FORBIDDEN_ITEM_KEYS.has(itemId)) continue;
              const series = this.snapshotStore.getItemSeries(itemId, cutoff);
              if (!Array.isArray(series) || series.length === 0) continue;
              scannedLines += series.length;
              const normalized = normalizePoints(series).filter((p) => p.ts >= cutoff);
              if (normalized.length === 0) continue;
              const egressId = normalized[normalized.length - 1].egress_id;
              const cw = cooldownWindowsByEgress[egressId] || [];
              items[itemId] = {
                points: normalized,
                eval: evaluateItemTrend(normalized, { config: this.config, cooldownWindows: cw, nowMs }),
              };
            }

            afterItemId = batchIds[batchIds.length - 1];
            if (batchIds.length < pageLimit) break;
          }
        } else {
          const months = [prevUtcMonthStr(nowMs), utcMonthStr(nowMs)];
          const grouped = new Map();

          for (const m of months) {
            const file = path.join(this.dataDir, `snapshots-${m}.ndjson`);
            if (!fs.existsSync(file)) continue;
            const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
            for await (const line of rl) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              scannedLines += 1;
              try {
                const obj = JSON.parse(trimmed);
                const tsVal = isNum(obj?.ts) ? obj.ts : isNum(obj?.captured_at) ? obj.captured_at : null;
                const id = obj?.item_id ? String(obj.item_id).trim() : '';
                if (!obj || !id || FORBIDDEN_ITEM_KEYS.has(id) || tsVal === null) throw new Error('missing_required_fields');
                if (!isNum(obj.ts)) obj.ts = tsVal;
                if (obj.status === 'unknown' && typeof obj.rawStatus === 'string' && obj.rawStatus.trim() !== '') {
                  obj.status = obj.rawStatus;
                }
                if (!grouped.has(id)) grouped.set(id, []);
                grouped.get(id).push(obj);
              } catch {
                corruptLines += 1;
                fs.appendFileSync(this.quarantinePath, `[${new Date().toISOString()}] ${m}: ${trimmed}\n`, 'utf8');
              }
            }
          }

          for (const [itemId, pts] of grouped.entries()) {
            const normalized = normalizePoints(pts).filter((p) => p.ts >= cutoff);
            if (normalized.length === 0) continue;
            const egressId = normalized[normalized.length - 1].egress_id;
            const cw = cooldownWindowsByEgress[egressId] || [];
            items[itemId] = {
              points: normalized,
              eval: evaluateItemTrend(normalized, { config: this.config, cooldownWindows: cw, nowMs }),
            };
          }
        }

        this.index = {
          meta: {
            lastTopSnapshotDate: this.index.meta?.lastTopSnapshotDate || null,
            updatedAt: new Date(nowMs).toISOString(),
          },
          items,
        };

        // 补回 rebuild 扫描期间并发到达的增量快照，避免覆盖丢失
        for (const pending of this._pendingDuringRebuild) {
          this._applyRowToIndex(pending.itemId, pending.row, pending.cooldownWindows);
        }
        this._pendingDuringRebuild = [];
        this._hydrateLastWritten();

        this._indexDirty = true;
        this.flushIndexSync();
        this._maybeWriteDailyTopSnapshot(nowMs);

        return {
          scannedLines,
          corruptLines,
          itemCount: Object.keys(this.index.items).length,
          backend: isSqliteBackend ? 'sqlite' : 'file',
          elapsedMs: Date.now() - startMs,
        };
      } finally {
        this._rebuilding = false;
      }
    });
  }

  setSellerPool(sellerPool) {
    this.sellerPool = sellerPool;
  }

  /** 计算新品超店均线命中列表（严格经由 SnapshotStore 查询接口，不读底层文件） */
  computeStoreMedianBreakouts({ nowMs = Date.now(), sellerPool = null, config = null, category = null } = {}) {
    const activePool = sellerPool || this.sellerPool;
    return computeStoreMedianBreakouts({
      snapshotStore: this.snapshotStore,
      sellerPool: activePool,
      marks: this.marks,
      nowMs,
      config: { ...this.config.storeMedian, ...(config || {}) },
      category,
    });
  }

  /** 计算明星店 48h 弱共振榜（严格经由 SnapshotStore 查询接口，不读底层文件） */
  computeResonanceClusters({ nowMs = Date.now(), sellerPool = null, config = null, category = null } = {}) {
    const activePool = sellerPool || this.sellerPool;
    return computeResonanceClusters({
      snapshotStore: this.snapshotStore,
      sellerPool: activePool,
      marks: this.marks,
      nowMs,
      config: { ...this.config.resonance, ...(config || {}) },
      category,
    });
  }

  /** 双 Tab 榜单查询（实时复核 96h 过期失效 + 顺手触发跨天懒快照 + 可选附加新品超店均线） */
  getRanking({ tab = 'rising', view = null, category = null, minPrice = null, maxPrice = null, minScore = null, limit = 50, q = '', nowMs = Date.now() } = {}) {
    this._maybeWriteDailyTopSnapshot(nowMs);
    const queryLower = String(q || '').trim().toLowerCase();
    const breakouts = this.sellerPool
      ? this.computeStoreMedianBreakouts({ nowMs, category })
      : [];
    const breakoutByItem = new Map(breakouts.map((b) => [b.item_id, b]));

    if (view === 'breakout') {
      const filteredBreakouts = breakouts
        .filter((b) => {
          if (isNum(minPrice) && (!isNum(b.price) || b.price < minPrice)) return false;
          if (isNum(maxPrice) && (!isNum(b.price) || b.price > maxPrice)) return false;
          if (queryLower && !b.item_id.toLowerCase().includes(queryLower) && !String(b.title || '').toLowerCase().includes(queryLower)) {
            return false;
          }
          return true;
        })
        .map((b) => ({
          ...b,
          store_median_breakout: {
            breakout: b.breakout,
            delta_24h: b.delta_24h,
            store_median_14d: b.store_median_14d,
            sample_count: b.sample_count,
            breakout_ratio: b.breakout_ratio,
          },
        }));
      return filteredBreakouts.slice(0, limit);
    }

    const rows = [];

    for (const [itemId, entry] of Object.entries(this.index.items || {})) {
      const ev = this._effectiveEval(entry, nowMs);
      if (!ev) continue;
      const mark = this.marks[itemId] || {};
      const flags = ev.flags || [];
      const hardPriceBlocked =
        flags.includes('bait_price') || flags.includes('price_cut') || flags.includes('price_jump_bait');

      if (tab === 'rising') {
        if (mark.dismissed || mark.tier === 'C') continue;
        if (flags.includes('stale_expired')) continue;
        if (!mark.pinned) {
          if (ev.stage !== 'rising_hot' && ev.stage !== 'early_signal') continue;
          if (hardPriceBlocked) continue;
        }
      } else if (tab === 'stopped') {
        if (!mark.dismissed && mark.tier !== 'C') continue;
      } else {
        if (mark.dismissed || mark.tier === 'C') continue;
        if (flags.includes('stale_expired')) continue;
        const isDemoted =
          ev.stage === 'peaked_falling' ||
          hardPriceBlocked ||
          flags.includes('spike_unconfirmed') ||
          flags.includes('low_conv') ||
          flags.includes('capped_1000_plus');
        if (!isDemoted) continue;
      }

      if (isNum(minPrice) && (!isNum(ev.price) || ev.price < minPrice)) continue;
      if (isNum(maxPrice) && (!isNum(ev.price) || ev.price > maxPrice)) continue;
      if (isNum(minScore) && ev.trendScore < minScore) continue;
      if (queryLower && !itemId.toLowerCase().includes(queryLower) && !String(ev.title || '').toLowerCase().includes(queryLower)) {
        continue;
      }

      const b = breakoutByItem.get(itemId);
      const row = {
        item_id: itemId,
        ...ev,
        pinned: Boolean(mark.pinned),
        dismissed: Boolean(mark.dismissed),
        tier: mark.tier || 'B',
      };
      if (b) {
        row.store_median_breakout = {
          breakout: b.breakout,
          delta_24h: b.delta_24h,
          store_median_14d: b.store_median_14d,
          sample_count: b.sample_count,
          breakout_ratio: b.breakout_ratio,
        };
      }
      rows.push(row);
    }

    rows.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (tab === 'rising' && a.stage !== b.stage) return a.stage === 'rising_hot' ? -1 : 1;
      return b.trendScore - a.trendScore;
    });

    return rows.slice(0, limit);
  }

  getItemDetail(itemId, nowMs = Date.now()) {
    const id = String(itemId);
    const entry = hasOwn(this.index.items, id) ? this.index.items[id] : null;
    if (!entry) return null;
    return {
      item_id: id,
      points: entry.points,
      eval: this._effectiveEval(entry, nowMs),
      mark: hasOwn(this.marks, id) ? this.marks[id] : null,
    };
  }

  isItemStopped(itemId) {
    const id = String(itemId);
    const mark = hasOwn(this.marks, id) ? this.marks[id] : null;
    if (mark?.dismissed || mark?.tier === 'C') return true;
    const ev = hasOwn(this.index.items, id) ? this.index.items[id]?.eval : null;
    return Boolean(ev?.flags?.includes('inactive_status'));
  }

  /** 人工操作 + Tier C 停采联动 + 无感埋点（支持 adopt / ignore 与既有动作） */
  recordMarkAction({ item_id, action, reason = null, rank = null, nowMs = Date.now() }) {
    const id = String(item_id || '').trim();
    const validActions = new Set([
      'pin',
      'unpin',
      'dismiss',
      'ignore',
      'adopt',
      'restore',
      'to_draft',
      'open_link',
      'missed_hot',
    ]);
    if (!id || FORBIDDEN_ITEM_KEYS.has(id) || !validActions.has(action)) {
      throw new Error('INVALID_MARK_ACTION');
    }

    const mark = { pinned: false, dismissed: false, adopted: false, tier: 'B', ...(this.marks[id] || {}) };
    if (action === 'pin') {
      mark.pinned = true;
      mark.dismissed = false;
      mark.tier = 'A';
    } else if (action === 'unpin') {
      mark.pinned = false;
    } else if (action === 'dismiss' || action === 'ignore') {
      mark.dismissed = true;
      mark.pinned = false;
      mark.tier = 'C';
      mark.reason = reason || '';
    } else if (action === 'adopt') {
      mark.adopted = true;
      mark.dismissed = false;
      mark.pinned = false;
      mark.tier = 'C';
      mark.reason = reason || '';
    } else if (action === 'restore') {
      mark.dismissed = false;
      mark.adopted = false;
      mark.tier = 'B';
    } else if (action === 'missed_hot') {
      mark.pinned = true;
      mark.dismissed = false;
      mark.tier = 'A';
    }

    if (['pin', 'unpin', 'dismiss', 'ignore', 'adopt', 'restore', 'missed_hot'].includes(action)) {
      if (this._marksCorrupt) {
        const err = new Error('MARKS_STORE_CORRUPT');
        err.code = 'MARKS_STORE_CORRUPT';
        err.statusCode = 503;
        throw err;
      }
      mark.updatedAt = new Date(nowMs).toISOString();
      this.marks[id] = mark;
      writeJsonAtomicSync(this.marksPath, this.marks);
    }

    const ev = this._effectiveEval(this.index.items?.[id], nowMs) || {};
    this._appendEvalEvent({
      ts: nowMs,
      type: 'user_action',
      item_id: id,
      action,
      reason,
      rank,
      stage: ev.stage ?? null,
      score: ev.trendScore ?? null,
      price: ev.price ?? null,
      wantNow: ev.wantNow ?? null,
      projDelta24: ev.projDelta24 ?? null,
      accel: ev.accel ?? null,
      wbr24: ev.wbr24 ?? null,
      spanHours: ev.spanHours ?? null,
      hourSpan: ev.hourSpan ?? null,
      flags: ev.flags ?? [],
    });

    if (this.opsLogger && typeof this.opsLogger.emitFeedback === 'function') {
      try {
        this.opsLogger.emitFeedback(id, FEEDBACK_ACTION_MAP[action] || action, {
          module: 'trends',
          itemId: id,
          at: new Date(nowMs).toISOString(),
          meta: {
            markAction: action,
            tier: mark.tier,
            pinned: mark.pinned,
            dismissed: mark.dismissed,
            ...(reason ? { reason } : {}),
            ...(rank !== null && rank !== undefined ? { rank } : {}),
            ...(ev.stage !== null && ev.stage !== undefined ? { stage: ev.stage } : {}),
            ...(ev.trendScore !== null && ev.trendScore !== undefined ? { score: ev.trendScore } : {}),
          },
        });
      } catch {}
    }

    return { ok: true, item_id: id, tier: mark.tier, pinned: mark.pinned, dismissed: mark.dismissed };
  }
}

export function createTrendsService(opts) {
  return new TrendsService(opts);
}