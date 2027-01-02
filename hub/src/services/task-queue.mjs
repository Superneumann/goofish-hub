/**
 * hub/task-queue.mjs
 * 零依赖 Node.js Hub 任务派发与双模扩展 Worker 调度器
 * - 服务端按 due_at_ms 控节奏（绝不下发 wait_ms 让 MV3 SW 死等）
 * - 预置强 Token 鉴权（/hello 只校验，不反向签发）
 * - 修复：
 *   1) completeTask 强校验 worker_id / lease_id 归属，防止超时迟到旧 Worker 覆盖新任务
 *   2) shade / login_required / timeout / 租约超时 全部向 RiskGuard 核销释放预占 lease，防止白扣 45/天 配额
 *   3) recordVerifyState('waiting') 自动延长服务端租约（默认 300s），避免拖滑块时被误回收
 *   4) 自动裁剪 72h 前或超量的终态任务，防止 tasks.json 无限膨胀
 *   5) 所有写操作经内部 promise chain `_withLock` 串行化，避免并发领活/回传写竞态
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomicSync } from './trends.mjs';
import {
  DEFAULT_PACING_CONFIG,
  DEFAULT_QUIET_WINDOW_CONFIG,
  sampleHumanDelayMs,
  evaluateQuietWindow,
} from './risk-guard.mjs';

const SHADE_RE = /shade/i;
const HARD_RISK_RE = /(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i;
const OFFLINE_MS = 3 * 60 * 1000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
const INACTIVE_STATUSES = new Set(['sold', 'off', 'delisted', 'offline', 'deleted', '已售', '已下架']);

export const DEFAULT_POLL_TIER_CONFIG = {
  intervalsMs: {
    new: 30 * 60 * 1000,
    hot: 60 * 60 * 1000,
    warm: 120 * 60 * 1000,
    cold: 240 * 60 * 1000,
    zeroGrowth: 24 * HOUR_MS,
  },
  newAgeHours: 24,
  hotMinWantDelta24: 5,
  hotMinBrowseDelta24: 50,
  warmMinWantDelta24: 1,
  warmMinBrowseDelta24: 10,
  zeroGrowthDemoteHours: 48,
  zombieArchiveHours: 7 * 24,
};

// 主动列表采集配额比例（初始经验值，待实测校准）
export const DEFAULT_DISPATCH_QUOTA_CONFIG = {
  starSellerRatio: 0.8, // 初始经验值，待实测校准
  searchRadarRatio: 0.2, // 初始经验值，待实测校准
  detailFunnelRatio: 0.05, // 初始经验值，待实测校准
};

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 冷热分层轮询 + 僵尸淘汰 + approx_capped 封顶大爆款豁免纯函数
 * - 封顶商品（approx_capped === true）在售态（onsale / unknown）严禁因表面增量为 0 降频或僵尸归档
 * - 一旦 last_status 变为 sold / off 或人工忽略，立即停采归档
 */
export function evaluateItemPollPolicy({
  dedupeState = null,
  series = [],
  isManuallyDismissed = false,
  nowMs = Date.now(),
  config = DEFAULT_POLL_TIER_CONFIG,
  quietWindow = DEFAULT_QUIET_WINDOW_CONFIG,
} = {}) {
  const cfg = {
    ...DEFAULT_POLL_TIER_CONFIG,
    ...(config && typeof config === 'object' ? config : {}),
    intervalsMs: {
      ...DEFAULT_POLL_TIER_CONFIG.intervalsMs,
      ...(config && typeof config === 'object' && config.intervalsMs ? config.intervalsMs : {}),
    },
  };

  if (isManuallyDismissed) {
    return {
      tier: 'archived',
      shouldPoll: false,
      reason: 'manual_dismissed',
      nextIntervalMs: null,
      stagnantHours: 0,
      approxCappedExempt: false,
    };
  }

  const rawStatus = String(dedupeState?.last_status || 'unknown').trim().toLowerCase();
  if (INACTIVE_STATUSES.has(rawStatus)) {
    return {
      tier: 'archived',
      shouldPoll: false,
      reason: 'inactive_status',
      nextIntervalMs: null,
      stagnantHours: 0,
      approxCappedExempt: false,
    };
  }

  const qw = evaluateQuietWindow(nowMs, quietWindow);
  const applyQuiet = (baseMs) =>
    qw.inQuietWindow && qw.mode === 'quarter' ? Math.round(baseMs * qw.intervalMultiplier) : baseMs;

  const sorted = (Array.isArray(series) ? series : [])
    .filter((p) => p && isFiniteNum(p.captured_at))
    .slice()
    .sort((a, b) => a.captured_at - b.captured_at);

  const firstSeenAt = isFiniteNum(dedupeState?.first_seen_at)
    ? dedupeState.first_seen_at
    : sorted.length > 0
      ? sorted[0].captured_at
      : nowMs;
  const ageHours = Math.max(0, (nowMs - firstSeenAt) / HOUR_MS);

  // 计算 24h 增量与连续零增长时长
  let deltaWant24 = 0;
  let deltaBrowse24 = 0;
  let stagnantHours = 0;

  if (sorted.length > 0) {
    const latest = sorted[sorted.length - 1];
    const cutoff24 = nowMs - DAY_MS;
    const windowPts = sorted.filter((p) => p.captured_at >= cutoff24);
    const wantPts = windowPts.filter((p) => isFiniteNum(p.want_cnt));
    const browsePts = windowPts.filter((p) => isFiniteNum(p.browse_cnt));
    if (wantPts.length >= 2) {
      deltaWant24 = Math.max(0, wantPts[wantPts.length - 1].want_cnt - wantPts[0].want_cnt);
    }
    if (browsePts.length >= 2) {
      deltaBrowse24 = Math.max(0, browsePts[browsePts.length - 1].browse_cnt - browsePts[0].browse_cnt);
    }

    // 向前回溯数值完全未增长的最早点（分别跟踪最近非空 want_cnt 与 browse_cnt，避免列表空 browse_cnt 掩盖浏览增长）
    let latestWant = null;
    let latestBrowse = null;
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      if (latestWant === null && isFiniteNum(sorted[i].want_cnt)) latestWant = sorted[i].want_cnt;
      if (latestBrowse === null && isFiniteNum(sorted[i].browse_cnt)) latestBrowse = sorted[i].browse_cnt;
      if (latestWant !== null && latestBrowse !== null) break;
    }

    let flatStartTs = latest.captured_at;
    for (let i = sorted.length - 2; i >= 0; i -= 1) {
      const p = sorted[i];
      const sameWant =
        latestWant !== null && isFiniteNum(p.want_cnt) ? p.want_cnt === latestWant : true;
      const sameBrowse =
        latestBrowse !== null && isFiniteNum(p.browse_cnt) ? p.browse_cnt === latestBrowse : true;
      if (sameWant && sameBrowse) {
        flatStartTs = p.captured_at;
      } else {
        break;
      }
    }
    stagnantHours = Math.max(0, (nowMs - flatStartTs) / HOUR_MS);
  } else if (dedupeState) {
    const lastActive = Math.max(
      isFiniteNum(dedupeState.last_detail_at) ? dedupeState.last_detail_at : -Infinity,
      isFiniteNum(dedupeState.last_list_at) ? dedupeState.last_list_at : -Infinity,
      isFiniteNum(dedupeState.first_seen_at) ? dedupeState.first_seen_at : -Infinity,
    );
    if (Number.isFinite(lastActive)) {
      stagnantHours = Math.max(0, (nowMs - lastActive) / HOUR_MS);
    }
  }

  // 封顶大爆款豁免：在售/未知态下严禁因表面增量为 0 降频或僵尸归档
  const isOnSaleOrUnknown =
    rawStatus === 'onsale' || rawStatus === 'on_sale' || rawStatus === 'unknown' || rawStatus === '';
  const isCappedExempt = Boolean(dedupeState?.approx_capped) && isOnSaleOrUnknown;

  if (isCappedExempt) {
    const baseMs =
      deltaWant24 >= cfg.hotMinWantDelta24 || deltaBrowse24 >= cfg.hotMinBrowseDelta24
        ? cfg.intervalsMs.hot
        : cfg.intervalsMs.warm;
    if (!qw.allowed) {
      return {
        tier: 'hot',
        shouldPoll: false,
        reason: 'quiet_hours_paused',
        nextIntervalMs: baseMs,
        stagnantHours,
        approxCappedExempt: true,
      };
    }
    return {
      tier: 'hot',
      shouldPoll: true,
      reason: 'approx_capped_exempt',
      nextIntervalMs: applyQuiet(baseMs),
      stagnantHours,
      approxCappedExempt: true,
    };
  }

  // 非封顶商品：超期无动静僵尸归档（默认 7d）
  if (stagnantHours >= cfg.zombieArchiveHours && deltaWant24 === 0 && deltaBrowse24 === 0) {
    return {
      tier: 'archived',
      shouldPoll: false,
      reason: 'zombie_archived',
      nextIntervalMs: null,
      stagnantHours,
      approxCappedExempt: false,
    };
  }

  // 连续 48~72h 零增长降频至 24h
  if (stagnantHours >= cfg.zeroGrowthDemoteHours && deltaWant24 === 0 && deltaBrowse24 === 0) {
    return {
      tier: 'cold_demoted',
      shouldPoll: qw.allowed,
      reason: qw.allowed ? 'zero_growth_demoted' : 'quiet_hours_paused',
      nextIntervalMs: applyQuiet(cfg.intervalsMs.zeroGrowth),
      stagnantHours,
      approxCappedExempt: false,
    };
  }

  let tier = 'cold';
  let baseMs = cfg.intervalsMs.cold;
  if (ageHours <= cfg.newAgeHours) {
    tier = 'new';
    baseMs = cfg.intervalsMs.new;
  } else if (deltaWant24 >= cfg.hotMinWantDelta24 || deltaBrowse24 >= cfg.hotMinBrowseDelta24) {
    tier = 'hot';
    baseMs = cfg.intervalsMs.hot;
  } else if (deltaWant24 >= cfg.warmMinWantDelta24 || deltaBrowse24 >= cfg.warmMinBrowseDelta24) {
    tier = 'warm';
    baseMs = cfg.intervalsMs.warm;
  }

  return {
    tier,
    shouldPoll: qw.allowed,
    reason: qw.allowed ? null : 'quiet_hours_paused',
    nextIntervalMs: applyQuiet(baseMs),
    stagnantHours,
    approxCappedExempt: false,
  };
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || '')).digest('hex');
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/** 服务端人味节拍延迟：默认 70% 6-14s / 20% 15-28s / 10% 45-90s（支持外置配置与注入 RNG） */
export function pickServerDueDelayMs({
  pacing = DEFAULT_PACING_CONFIG,
  randomImpl = Math.random,
  quietWindow = null,
  nowMs = Date.now(),
} = {}) {
  const baseMs = sampleHumanDelayMs({ pacing, randomImpl });
  if (quietWindow) {
    const qw = evaluateQuietWindow(nowMs, quietWindow);
    if (qw.inQuietWindow && qw.mode === 'quarter') {
      return Math.round(baseMs * qw.intervalMultiplier);
    }
  }
  return baseMs;
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class TaskQueue {
  constructor({
    dataDir = path.resolve('hub/data'),
    leaseSec = 90,
    verifyGraceSec = 300,
    maxAttempts = 3,
    maxVerifyMiss = 5,
    shadeEscalationCount = 3,
    finishedRetentionHours = 72,
    maxFinishedTasks = 500,
    snapshotStore = null,
    sellerPool = null,
    dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
    pacing = DEFAULT_PACING_CONFIG,
    quietWindow = { ...DEFAULT_QUIET_WINDOW_CONFIG, enabled: false },
    pollTierConfig = DEFAULT_POLL_TIER_CONFIG,
    dispatchQuota = DEFAULT_DISPATCH_QUOTA_CONFIG,
    sellerListMaxPages = 3,
    randomImpl = Math.random,
  } = {}) {
    this.dataDir = dataDir;
    this.leaseSec = leaseSec;
    this.verifyGraceSec = verifyGraceSec;
    this.maxAttempts = maxAttempts;
    this.maxVerifyMiss = maxVerifyMiss;
    this.shadeEscalationCount = shadeEscalationCount;
    this.finishedRetentionHours = finishedRetentionHours;
    this.maxFinishedTasks = maxFinishedTasks;
    this.snapshotStore = snapshotStore;
    this.sellerPool = sellerPool;
    this.dedupeWindowMs =
      Number.isFinite(dedupeWindowMs) && dedupeWindowMs >= 0
        ? dedupeWindowMs
        : DEFAULT_DEDUPE_WINDOW_MS;
    this.pacing = pacing || DEFAULT_PACING_CONFIG;
    this.quietWindow = quietWindow || { ...DEFAULT_QUIET_WINDOW_CONFIG, enabled: false };
    this.pollTierConfig = pollTierConfig || DEFAULT_POLL_TIER_CONFIG;
    this.dispatchQuota = {
      ...DEFAULT_DISPATCH_QUOTA_CONFIG,
      ...(dispatchQuota && typeof dispatchQuota === 'object' ? dispatchQuota : {}),
    };
    this.sellerListMaxPages =
      Number.isInteger(sellerListMaxPages) && sellerListMaxPages >= 1 && sellerListMaxPages <= 10
        ? sellerListMaxPages
        : 3;
    this.randomImpl = typeof randomImpl === 'function' ? randomImpl : Math.random;

    fs.mkdirSync(this.dataDir, { recursive: true });
    this.workersPath = path.join(this.dataDir, 'workers.json');
    this.tasksPath = path.join(this.dataDir, 'tasks.json');

    this.workers = this._loadJson(this.workersPath, {});
    this.taskStore = this._loadJson(this.tasksPath, {
      nextId: 1,
      tasks: [],
      dispatch_stats: { seller_list: 0, search_radar: 0, item_detail: 0 },
    });
    if (!this.taskStore.dispatch_stats || typeof this.taskStore.dispatch_stats !== 'object') {
      this.taskStore.dispatch_stats = { seller_list: 0, search_radar: 0, item_detail: 0 };
    }

    this._lock = Promise.resolve();
  }

  setSellerPool(sellerPool) {
    this.sellerPool = sellerPool;
  }

  _normalizedListRatios() {
    const rawStar = Number(this.dispatchQuota?.starSellerRatio);
    const rawRadar = Number(this.dispatchQuota?.searchRadarRatio);
    const star = Number.isFinite(rawStar) && rawStar >= 0 ? rawStar : DEFAULT_DISPATCH_QUOTA_CONFIG.starSellerRatio;
    const radar = Number.isFinite(rawRadar) && rawRadar >= 0 ? rawRadar : DEFAULT_DISPATCH_QUOTA_CONFIG.searchRadarRatio;
    const sum = star + radar;
    if (sum <= 0) return { starRatio: 0.8, radarRatio: 0.2 };
    return { starRatio: star / sum, radarRatio: radar / sum };
  }

  _isSellerPendingBaseline(sellerId, pool) {
    const activePool = pool || this.sellerPool;
    if (!activePool || typeof activePool.getStarSeller !== 'function') return false;
    const seller = activePool.getStarSeller(sellerId);
    return Boolean(seller && seller.enabled && seller.baseline_seeded_at === null);
  }

  _sortLeaseCandidates(candidates, activePool) {
    if (!activePool) {
      return candidates.slice().sort((a, b) => a.due_at_ms - b.due_at_ms || a.id - b.id);
    }

    const radarEnabled = typeof activePool.isRadarEnabled === 'function'
      ? activePool.isRadarEnabled()
      : true;
    const filtered = radarEnabled
      ? candidates
      : candidates.filter((t) => t.kind !== 'search_radar');

    const stats = this.taskStore.dispatch_stats || { seller_list: 0, search_radar: 0, item_detail: 0 };
    const starDone = Number(stats.seller_list) || 0;
    const radarDone = Number(stats.search_radar) || 0;
    const totalList = starDone + radarDone;
    const { starRatio, radarRatio } = this._normalizedListRatios();

    // 按外置配额比例计算当前 deficit（亏空大的轨道优先调度）
    const starDeficit = (totalList + 1) * starRatio - starDone;
    const radarDeficit = (totalList + 1) * radarRatio - radarDone;
    const preferRadarOverRegularStar = radarEnabled && radarRatio > 0 && radarDeficit > starDeficit;

    const scoreCandidate = (t) => {
      if (t.kind === 'seller_list' && this._isSellerPendingBaseline(t.ref, activePool)) {
        return 0; // 待建档明星店最高优先级，确保尽快完成首轮存量基线
      }
      if (t.kind === 'search_radar') {
        return preferRadarOverRegularStar ? 1 : 2;
      }
      if (t.kind === 'seller_list') {
        return preferRadarOverRegularStar ? 2 : 1;
      }
      return 1;
    };

    return filtered.slice().sort((a, b) => {
      const pa = scoreCandidate(a);
      const pb = scoreCandidate(b);
      if (pa !== pb) return pa - pb;
      return a.due_at_ms - b.due_at_ms || a.id - b.id;
    });
  }

  /**
   * 按外置 80/20 配额比例从双层池生成主动列表任务：
   * - 优先为 baseline_seeded_at === null 的待建档明星店入队 seller_list
   * - 受 radar_enabled 总开关控制；关闭时不生成 search_radar，全部额度分配给 star_sellers
   */
  async schedulePoolTasks({
    sellerPool = null,
    batchBudget = 10,
    nowMs = Date.now(),
    sellerUrlBuilder = (sellerId) => `https://www.goofish.com/personal?userId=${encodeURIComponent(sellerId)}`,
    radarUrlBuilder = (keyword) => `https://www.goofish.com/search?q=${encodeURIComponent(keyword)}`,
  } = {}) {
    const pool = sellerPool || this.sellerPool;
    if (!pool) return { scheduled: [], star_count: 0, radar_count: 0 };

    const budget = Math.max(1, Math.trunc(Number(batchBudget) || 10));
    const radarEnabled = typeof pool.isRadarEnabled === 'function' ? pool.isRadarEnabled() : true;
    const { starRatio, radarRatio } = this._normalizedListRatios();

    const enabledStars = typeof pool.listStarSellers === 'function' ? pool.listStarSellers({ enabledOnly: true }) : [];
    const enabledKeywords =
      radarEnabled && typeof pool.listWatchKeywords === 'function'
        ? pool.listWatchKeywords({ enabledOnly: true })
        : [];

    let targetRadar = radarEnabled && enabledKeywords.length > 0 ? Math.round(budget * radarRatio) : 0;
    if (radarEnabled && enabledKeywords.length > 0 && radarRatio > 0 && targetRadar === 0 && budget >= 2) {
      targetRadar = 1;
    }
    const targetStar = Math.max(0, budget - targetRadar);

    const activeRefs = new Set(
      this.taskStore.tasks
        .filter((t) => t.state === 'pending' || t.state === 'leased')
        .map((t) => `${t.kind}:${t.ref}`),
    );

    const scheduled = [];
    let starCount = 0;
    let radarCount = 0;

    // 1. 优先调度待建档明星店（listStarSellers 已将 baseline_seeded_at === null 排在最前）
    for (const seller of enabledStars) {
      if (starCount >= targetStar) break;
      const key = `seller_list:${seller.seller_id}`;
      if (activeRefs.has(key)) continue;
      const res = await this.enqueueTask({
        kind: 'seller_list',
        ref: seller.seller_id,
        seller_id: seller.seller_id,
        category: seller.category,
        max_pages: this.sellerListMaxPages,
        url: sellerUrlBuilder(seller.seller_id, seller),
        dueAtMs: nowMs,
        nowMs,
      });
      if (!res.skipped) {
        scheduled.push(res.task);
        activeRefs.add(key);
        starCount += 1;
      }
    }

    // 2. 扫词雷达（受 radar_enabled 控制）
    if (radarEnabled) {
      for (const kw of enabledKeywords) {
        if (radarCount >= targetRadar) break;
        const key = `search_radar:${kw.keyword}`;
        if (activeRefs.has(key)) continue;
        const res = await this.enqueueTask({
          kind: 'search_radar',
          ref: kw.keyword,
          keyword: kw.keyword,
          category: kw.category,
          max_pages: kw.max_pages,
          url: radarUrlBuilder(kw.keyword, kw),
          dueAtMs: nowMs,
          nowMs,
        });
        if (!res.skipped) {
          scheduled.push(res.task);
          activeRefs.add(key);
          radarCount += 1;
        }
      }
    }

    return { scheduled, star_count: starCount, radar_count: radarCount, radar_enabled: radarEnabled };
  }

  _nextDueDelayMs(nowMs = Date.now()) {
    return pickServerDueDelayMs({
      pacing: this.pacing,
      randomImpl: this.randomImpl,
      quietWindow: this.quietWindow,
      nowMs,
    });
  }

  /**
   * 评估指定单品的冷热分层轮询与封顶豁免策略
   */
  evaluateItemPolling(itemId, { snapshotStore = null, isManuallyDismissed = false, nowMs = Date.now() } = {}) {
    const store = snapshotStore || this.snapshotStore;
    const dedupeState = store && typeof store.getDedupeState === 'function' ? store.getDedupeState(itemId) : null;
    const series =
      store && typeof store.getItemSeries === 'function'
        ? store.getItemSeries(itemId, 0)
        : [];
    return evaluateItemPollPolicy({
      dedupeState,
      series,
      isManuallyDismissed,
      nowMs,
      config: this.pollTierConfig,
      quietWindow: this.quietWindow,
    });
  }

  /**
   * 派活层 30 分钟分层去重判定：
   * - last_detail_at 在 30m 内：跳过重复 item_detail 与该单品列表任务
   * - 仅 last_list_at 在 30m 内：仅跳过同级列表重复派活，绝不阻断 item_detail 升级派发
   * - 待建档明星店（baseline_seeded_at === null）首轮中途失败后的 seller_list 重试豁免 30m 列表去重，防重试被直接 skipped
   */
  _getDispatchDedupeReason(task, store, nowMs, activePool = null) {
    if (!store || typeof store.getDedupeState !== 'function') return null;
    const withinWindow = (ts) =>
      typeof ts === 'number' && Number.isFinite(ts) && nowMs >= ts && nowMs - ts < this.dedupeWindowMs;

    if (task.kind === 'item_detail') {
      const state = store.getDedupeState(task.ref);
      if (state && withinWindow(state.last_detail_at)) {
        return 'dedupe_detail_30m';
      }
      return null;
    }

    if (task.kind === 'seller_list' || task.kind === 'search_radar') {
      if (task.kind === 'seller_list' && this._isSellerPendingBaseline(task.seller_id || task.ref, activePool)) {
        return null;
      }
      const itemKey = task.item_id || task.ref;
      const state = store.getDedupeState(itemKey);
      if (state && (withinWindow(state.last_detail_at) || withinWindow(state.last_list_at))) {
        return 'dedupe_list_30m';
      }
      if (task.kind === 'seller_list' && !state && typeof store.getSellerItems === 'function') {
        const sellerItems = store.getSellerItems(task.ref, nowMs - this.dedupeWindowMs);
        if (Array.isArray(sellerItems) && sellerItems.some((it) => withinWindow(it.last_seller_list_at))) {
          return 'dedupe_seller_list_30m';
        }
      }
    }
    return null;
  }

  _withLock(fn) {
    const run = this._lock.then(
      () => fn(),
      () => fn()
    );
    this._lock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  _loadJson(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return fallback;
    }
  }

  _saveWorkers() {
    writeJsonAtomicSync(this.workersPath, this.workers);
  }

  _saveTasks() {
    writeJsonAtomicSync(this.tasksPath, this.taskStore);
  }

  async _reportOutcome(guard, payload) {
    if (guard && typeof guard.reportOutcome === 'function') {
      await guard.reportOutcome(payload);
    }
  }

  async _getCooldownWindows(guard, egressId) {
    if (guard && typeof guard.getCooldownWindows === 'function') {
      const windows = await guard.getCooldownWindows(egressId);
      return Array.isArray(windows) ? windows : [];
    }
    return [];
  }

  _pruneFinishedTasks(nowMs = Date.now()) {
    const cutoffMs = nowMs - this.finishedRetentionHours * HOUR_MS;
    const active = [];
    const finished = [];

    for (const t of this.taskStore.tasks) {
      if (t.state === 'done' || t.state === 'failed' || t.state === 'skipped') {
        const updatedMs = Date.parse(t.updated_at || t.created_at || '') || 0;
        if (updatedMs >= cutoffMs) finished.push({ t, updatedMs });
      } else {
        active.push(t);
      }
    }

    if (finished.length > this.maxFinishedTasks) {
      finished.sort((a, b) => b.updatedMs - a.updatedMs);
      finished.length = this.maxFinishedTasks;
    }

    const nextList = [...active, ...finished.map((x) => x.t)];
    const removed = this.taskStore.tasks.length - nextList.length;
    if (removed > 0) {
      this.taskStore.tasks = nextList;
      this._saveTasks();
    }
    return removed;
  }

  /** 裁剪过期或超量的终态任务，避免 tasks.json 无限膨胀 */
  async pruneFinishedTasks(nowMs = Date.now()) {
    return this._withLock(() => this._pruneFinishedTasks(nowMs));
  }

  /** 管理侧预注册 Worker 与预置强 Token（绝不通过 /hello 下发） */
  async registerWorker({ worker_id, egress_id, account = '', token }) {
    if (!worker_id || !egress_id || !token || String(token).length < 16) {
      throw new Error('INVALID_WORKER_REGISTRATION');
    }
    return this._withLock(() => {
      this.workers[worker_id] = {
        worker_id,
        account: account || worker_id,
        egress_id,
        token_hash: sha256Hex(token),
        version: '',
        last_seen_ms: 0,
        state: 'offline',
        consecutive_shade: 0,
        verify_state: null,
        last_err: null,
        created_at: new Date().toISOString(),
      };
      this._saveWorkers();
      return { worker_id, egress_id, registered: true };
    });
  }

  verifyWorkerToken(workerId, rawToken) {
    if (!workerId || !hasOwn(this.workers, workerId)) return false;
    const w = this.workers[workerId];
    if (!w || !rawToken) return false;
    return safeEqualHex(w.token_hash, sha256Hex(rawToken));
  }

  /** POST /api/worker/hello：仅校验预置 Token 并更新心跳 */
  async recordHello({ worker_id, version = '', nowMs = Date.now() }) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) throw new Error('UNKNOWN_WORKER');
      const w = this.workers[worker_id];
      w.last_seen_ms = nowMs;
      if (version) w.version = version;
      if (w.state === 'offline') w.state = 'idle';
      this._saveWorkers();
      return { ok: true, poll_sec: 30, server_time: new Date(nowMs).toISOString() };
    });
  }

  /** 管理侧恢复因 login_required 进入 expired 状态的 Worker */
  async resetWorkerState(worker_id, nowMs = Date.now()) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) {
        return { ok: false, error: 'UNKNOWN_WORKER' };
      }
      const w = this.workers[worker_id];
      if (w.state !== 'expired') {
        return { ok: false, error: 'WORKER_NOT_EXPIRED', state: w.state };
      }
      w.state = 'idle';
      w.last_err = null;
      w.consecutive_shade = 0;
      w.verify_state = null;
      w.last_seen_ms = nowMs;
      this._saveWorkers();
      return { ok: true, worker_id, state: w.state };
    });
  }

  /** 入队任务（自动跳过 Tier C / 已下架 / 僵尸归档商品；由服务端写入 due_at_ms 控节奏） */
  async enqueueTask({
    kind,
    ref,
    url,
    item_id = null,
    seller_id = null,
    keyword = null,
    category = null,
    max_pages = null,
    want = ['images', 'browse_cnt', 'want_cnt', 'title', 'price', 'desc'],
    dueAtMs = null,
    click_on_sale_tab = false,
    isItemStopped = null,
    snapshotStore = null,
    nowMs = Date.now(),
  }) {
    return this._withLock(() => {
      if (kind === 'item_detail' && typeof isItemStopped === 'function' && isItemStopped(ref)) {
        return { skipped: true, reason: 'TIER_C_OR_INACTIVE' };
      }
      const activeStore = snapshotStore || this.snapshotStore;
      if (kind === 'item_detail' && activeStore) {
        const pollVerdict = this.evaluateItemPolling(ref, {
          snapshotStore: activeStore,
          isManuallyDismissed: false,
          nowMs,
        });
        if (pollVerdict.tier === 'archived') {
          return { skipped: true, reason: pollVerdict.reason.toUpperCase() };
        }
      }
      const id = this.taskStore.nextId;
      this.taskStore.nextId += 1;
      const task = {
        id,
        kind, // 'seller_list' | 'search_radar' | 'item_detail'
        ref: String(ref),
        item_id: item_id != null ? String(item_id) : null,
        seller_id: seller_id != null ? String(seller_id) : kind === 'seller_list' ? String(ref) : null,
        keyword: keyword != null ? String(keyword) : kind === 'search_radar' ? String(ref) : null,
        category: category != null ? String(category) : null,
        max_pages: Number.isInteger(max_pages) && max_pages > 0 ? max_pages : null,
        url: String(url),
        want,
        click_on_sale_tab: Boolean(click_on_sale_tab),
        state: 'pending', // pending | leased | done | failed | skipped
        worker_id: null,
        lease_id: null,
        lease_until_ms: 0,
        last_worker_id: null,
        last_lease_id: null,
        attempts: 0,
        verify_miss: 0,
        due_at_ms: typeof dueAtMs === 'number' ? dueAtMs : nowMs + this._nextDueDelayMs(nowMs),
        result: null,
        err: null,
        created_at: new Date(nowMs).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
      };
      this.taskStore.tasks.push(task);
      this._saveTasks();
      return { skipped: false, task };
    });
  }

  async _sweepExpiredLeases(nowMs = Date.now(), guard = null) {
    let reclaimed = 0;
    let workerChanged = false;
    for (const t of this.taskStore.tasks) {
      if (t.state === 'leased' && t.lease_until_ms > 0 && nowMs > t.lease_until_ms) {
        const expiredWorker = t.worker_id ? this.workers[t.worker_id] : null;
        const expiredLeaseId = t.lease_id;
        const action = t.kind === 'item_detail' ? 'detail' : 'list';

        if (guard && expiredWorker && expiredLeaseId) {
          try {
            await this._reportOutcome(guard, {
              egressId: expiredWorker.egress_id,
              source: 'ext_worker',
              action,
              outcome: 'cancel',
              riskCode: 'LEASE_TIMEOUT',
              leaseId: expiredLeaseId,
            });
          } catch (err) {
            console.warn('[task-queue] sweep release failed:', err?.message || err);
          }
        }
        if (expiredWorker && expiredWorker.state === 'busy') {
          expiredWorker.state = 'idle';
          expiredWorker.verify_state = null;
          workerChanged = true;
        }

        t.attempts += 1;
        t.lease_id = null;
        t.lease_until_ms = 0;
        t.worker_id = null;
        if (t.attempts >= this.maxAttempts) {
          t.state = 'failed';
          t.err = 'lease_timeout_max_attempts';
        } else {
          t.state = 'pending';
          t.due_at_ms = nowMs + this._nextDueDelayMs(nowMs);
          t.err = 'lease_timeout';
        }
        t.updated_at = new Date(nowMs).toISOString();
        reclaimed += 1;
      }
    }
    if (reclaimed > 0) this._saveTasks();
    if (workerChanged) this._saveWorkers();
    this._pruneFinishedTasks(nowMs);
    return reclaimed;
  }

  /** 回收超时租约任务（异步通知 RiskGuard 释放失效预占 lease） */
  async sweepExpiredLeases(nowMs = Date.now(), guard = null) {
    return this._withLock(() => this._sweepExpiredLeases(nowMs, guard));
  }

  /** GET /api/worker/task：过凌晨休眠 + 80/20 配额排序 + 派活分层去重 + RiskGuard 门禁与配额后派活，无活或受阻返回 null (204) */
  async leaseNextTask({ worker_id, guard, isItemStopped = null, snapshotStore = null, sellerPool = null, nowMs = Date.now() }) {
    return this._withLock(async () => {
      await this._sweepExpiredLeases(nowMs, guard);
      const w = this.workers[worker_id];
      if (!w || w.state === 'expired') return null;

      // 凌晨休眠窗（mode === 'pause' 时暂停派活）
      const qw = evaluateQuietWindow(nowMs, this.quietWindow);
      if (!qw.allowed) return null;

      // 单窗口串行：若该 worker 已有在途任务，不再并发派发
      const busy = this.taskStore.tasks.some((t) => t.state === 'leased' && t.worker_id === worker_id);
      if (busy) return null;

      const activeStore = snapshotStore || this.snapshotStore;
      const activePool = sellerPool || this.sellerPool;
      const rawCandidates = this.taskStore.tasks.filter((t) => t.state === 'pending' && t.due_at_ms <= nowMs);
      const candidates = this._sortLeaseCandidates(rawCandidates, activePool);

      for (const task of candidates) {
        if (task.kind === 'item_detail' && typeof isItemStopped === 'function' && isItemStopped(task.ref)) {
          task.state = 'skipped';
          task.err = 'tier_c_stopped';
          task.updated_at = new Date(nowMs).toISOString();
          this._saveTasks();
          continue;
        }

        if (task.kind === 'item_detail' && activeStore) {
          const pollVerdict = this.evaluateItemPolling(task.ref, {
            snapshotStore: activeStore,
            isManuallyDismissed: false,
            nowMs,
          });
          if (pollVerdict.tier === 'archived') {
            task.state = 'skipped';
            task.err = pollVerdict.reason;
            task.updated_at = new Date(nowMs).toISOString();
            this._saveTasks();
            continue;
          }
        }

        const dedupeReason = this._getDispatchDedupeReason(task, activeStore, nowMs, activePool);
        if (dedupeReason) {
          task.state = 'skipped';
          task.err = dedupeReason;
          task.updated_at = new Date(nowMs).toISOString();
          this._saveTasks();
          continue;
        }

        const action = task.kind === 'item_detail' ? 'detail' : 'list';
        const permit = await guard.checkPermit({ egressId: w.egress_id, action, reserve: true });
        if (!permit.allowed) {
          const reason = String(permit.reason || '');
          if (
            reason === 'GLOBAL_KILL_SWITCH' ||
            reason === 'PROBE_STALE_OR_MISSING' ||
            reason === 'EGRESS_FAIL_CLOSED_OR_UNISOLATED' ||
            reason === 'OPEN_MANUAL_ACK_REQUIRED' ||
            reason === 'COOLDOWN_ACTIVE' ||
            reason === 'BURST_COOLDOWN_ACTIVE' ||
            reason === 'QUIET_HOURS_PAUSED'
          ) {
            break;
          }
          continue; // 若 detail 超限，仍允许尝试 list 任务
        }

        task.state = 'leased';
        task.worker_id = worker_id;
        task.lease_id = permit.lease_id;
        task.lease_until_ms = nowMs + this.leaseSec * 1000;
        task.updated_at = new Date(nowMs).toISOString();
        w.state = 'busy';
        w.last_seen_ms = nowMs;

        if (!this.taskStore.dispatch_stats) {
          this.taskStore.dispatch_stats = { seller_list: 0, search_radar: 0, item_detail: 0 };
        }
        if (task.kind === 'seller_list' || task.kind === 'search_radar' || task.kind === 'item_detail') {
          this.taskStore.dispatch_stats[task.kind] = (Number(this.taskStore.dispatch_stats[task.kind]) || 0) + 1;
        }

        this._saveTasks();
        this._saveWorkers();

        // 绝不下发 wait_ms，扩展领到立刻开页；透传 ref / keyword / category / max_pages 便于扩展核对目标报文
        const leasedPayload = {
          task_id: task.id,
          lease_id: permit.lease_id,
          kind: task.kind,
          ref: task.ref,
          url: task.url,
          want: task.want,
          lease_sec: this.leaseSec,
          click_on_sale_tab: task.click_on_sale_tab,
        };
        if (task.seller_id) leasedPayload.seller_id = task.seller_id;
        if (task.keyword) leasedPayload.keyword = task.keyword;
        if (task.category) leasedPayload.category = task.category;
        if (task.max_pages) {
          leasedPayload.max_pages = task.max_pages;
        } else if (task.kind === 'seller_list') {
          leasedPayload.max_pages = this.sellerListMaxPages;
        }
        return leasedPayload;
      }

      return null;
    });
  }

  /** POST /api/worker/result：租约归属校验 + 幂等回写 + 全路径核销 lease + 轻/重风控分流 + 建档封板联动 */
  async completeTask({
    worker_id,
    task_id,
    lease_id = null,
    ok = false,
    error = null,
    risk = null,
    items = [],
    action = null,
    sweep_complete = null,
    empty_page = false,
    guard,
    trends = null,
    sellerPool = null,
    nowMs = Date.now(),
  }) {
    return this._withLock(async () => {
      const activePool = sellerPool || this.sellerPool;
      const w = worker_id && hasOwn(this.workers, worker_id) ? this.workers[worker_id] : null;
      const task = this.taskStore.tasks.find((t) => t.id === Number(task_id));
      if (!w || !task) return { ok: false, error: 'TASK_OR_WORKER_NOT_FOUND' };

      const effectiveAction = task.kind === 'item_detail' ? 'detail' : 'list';

      // 幂等重放保护：仅当同一 worker 且精确匹配 last_lease_id 时返回 idempotent_replay
      if (task.state === 'done') {
        const sameOwner =
          task.last_worker_id === worker_id &&
          (task.last_lease_id ? lease_id === task.last_lease_id : true);
        if (!sameOwner) {
          return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
        }
        w.last_seen_ms = nowMs;
        this._saveWorkers();
        return { ok: true, state: 'done', idempotent_replay: true, ingestStats: null };
      }

      // 强校验在途租约归属：防止超时被回收重派后，迟到旧 Worker 覆盖当前在途任务
      if (
        task.state !== 'leased' ||
        task.worker_id !== worker_id ||
        (task.lease_id && lease_id && task.lease_id !== lease_id) ||
        (task.lease_id && !lease_id)
      ) {
        return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }

      const activeLeaseId = task.lease_id || lease_id;

      const riskCode = risk?.code || null;
      const isHardRisk = HARD_RISK_RE.test(String(riskCode || '')) || HARD_RISK_RE.test(String(error || ''));
      const isShade = !isHardRisk && (error === 'shade' || SHADE_RE.test(String(riskCode || '')));

      if (!ok) {
        if (isShade) {
          const escalate = w.consecutive_shade + 1 >= this.shadeEscalationCount;
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: escalate ? 'risk_hit' : 'cancel',
            riskCode: escalate ? 'SHADE_3X_ESCALATED' : 'SHADE_RETRY',
            leaseId: activeLeaseId,
          });
          task.verify_miss += 1;
          if (task.verify_miss >= this.maxVerifyMiss) {
            task.state = 'failed';
            task.err = 'shade_max_verify_miss';
          } else {
            task.state = 'pending';
            task.due_at_ms = nowMs + 60 * 1000;
            task.err = 'shade';
          }
          w.consecutive_shade = escalate ? 0 : w.consecutive_shade + 1;
        } else if (isHardRisk) {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'risk_hit',
            riskCode: riskCode || 'RGV587',
            leaseId: activeLeaseId,
          });
          w.consecutive_shade = 0;
          task.attempts += 1;
          task.state = task.attempts >= this.maxAttempts ? 'failed' : 'pending';
          task.due_at_ms = nowMs + HOUR_MS;
          task.err = riskCode || error || 'risk_hit';
        } else if (error === 'login_required') {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: 'LOGIN_REQUIRED',
            leaseId: activeLeaseId,
          });
          w.state = 'expired';
          w.last_err = 'login_required';
          task.state = 'pending';
          task.err = 'login_required';
        } else if (error === 'gone') {
          if (trends && task.kind === 'item_detail') {
            const cooldownWindows = await this._getCooldownWindows(guard, w.egress_id);
            await trends.ingestSnapshots({
              egressId: w.egress_id,
              source: 'ext_worker',
              action: 'detail',
              items: [{ item_id: task.ref, status: 'delisted', ts: nowMs }],
              cooldownWindows,
              nowMs,
            });
          }
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: 'ITEM_GONE',
            leaseId: activeLeaseId,
          });
          task.state = 'done';
          task.last_worker_id = worker_id;
          task.last_lease_id = activeLeaseId;
          task.err = 'gone';
        } else if (error === 'fetch_failed' || error === 'empty_page' || error === 'http_error') {
          // 实际已发出请求但返回失败/空页：计入实际请求配额与 burst_count
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'fail',
            riskCode: String(error).toUpperCase(),
            leaseId: activeLeaseId,
          });
          task.attempts += 1;
          task.state = task.attempts >= this.maxAttempts ? 'failed' : 'pending';
          task.due_at_ms = nowMs + this._nextDueDelayMs(nowMs);
          task.err = error;
        } else {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: String(error || 'TIMEOUT').toUpperCase(),
            leaseId: activeLeaseId,
          });
          task.attempts += 1;
          task.state = task.attempts >= this.maxAttempts ? 'failed' : 'pending';
          task.due_at_ms = nowMs + this._nextDueDelayMs(nowMs);
          task.err = error || 'timeout';
        }

        if (activePool && task.kind === 'seller_list' && typeof activePool.recordSellerSweepResult === 'function') {
          activePool.recordSellerSweepResult({
            seller_id: task.seller_id || task.ref,
            completed: false,
            riskHit: isHardRisk || isShade,
            emptyPage: Boolean(empty_page) || error === 'empty_page',
            error: error || riskCode || 'failed',
            sweptAt: nowMs,
          });
        }

        if (error !== 'login_required') {
          w.state = 'idle';
        }
        w.verify_state = null;
        w.last_seen_ms = nowMs;
        task.lease_id = null;
        task.lease_until_ms = 0;
        task.worker_id = null;
        task.updated_at = new Date(nowMs).toISOString();

        this._saveTasks();
        this._saveWorkers();
        this._pruneFinishedTasks(nowMs);
        return { ok: true, state: task.state, escalated: isHardRisk };
      }

      // 成功路径：先入库趋势（幂等去重）并核销 lease，最后提交 done 落盘，防止失败被幂等重放吞掉
      let ingestStats = null;
      if (trends && Array.isArray(items) && items.length > 0) {
        const cooldownWindows = await this._getCooldownWindows(guard, w.egress_id);
        ingestStats = await trends.ingestSnapshots({
          egressId: w.egress_id,
          source: 'ext_worker',
          action: task.kind === 'search_radar' ? 'search' : effectiveAction,
          items,
          cooldownWindows,
          nowMs,
        });
      }
      if (activePool && Array.isArray(items) && items.length > 0 && typeof activePool.observeSnapshots === 'function') {
        activePool.observeSnapshots(
          items.map((it) => ({
            ...it,
            source_origin: it?.source_origin || 'self_worker',
            source_kind: it?.source_kind || task.kind,
            keyword: it?.keyword || task.keyword || null,
          })),
          { nowMs },
        );
      }

      // 明星店整店扫描回执结算（Fail-Closed 建档封板：仅完整成功且非空页才封板 baseline_seeded_at）
      let baselineResult = null;
      if (activePool && task.kind === 'seller_list' && typeof activePool.recordSellerSweepResult === 'function') {
        const isCleanComplete =
          !empty_page &&
          sweep_complete !== false &&
          (sweep_complete === true || (Array.isArray(items) && items.length > 0));
        baselineResult = activePool.recordSellerSweepResult({
          seller_id: task.seller_id || task.ref,
          completed: isCleanComplete,
          riskHit: false,
          emptyPage: Boolean(empty_page),
          error: isCleanComplete ? null : 'incomplete_or_empty_sweep',
          sweptAt: nowMs,
        });
      } else if (activePool && task.kind === 'search_radar' && typeof activePool.markKeywordScanned === 'function') {
        activePool.markKeywordScanned(task.keyword || task.ref, nowMs);
      }

      await this._reportOutcome(guard, {
        egressId: w.egress_id,
        source: 'ext_worker',
        action: effectiveAction,
        outcome: 'success',
        leaseId: activeLeaseId,
      });

      w.state = 'idle';
      w.verify_state = null;
      w.last_seen_ms = nowMs;
      w.consecutive_shade = 0;
      task.state = 'done';
      task.err = null;
      task.last_worker_id = worker_id;
      task.last_lease_id = activeLeaseId;
      task.worker_id = null;
      task.lease_id = null;
      task.lease_until_ms = 0;
      task.result = {
        count: (items || []).length,
        sweep_complete: sweep_complete !== null ? Boolean(sweep_complete) : null,
        updated_at: new Date(nowMs).toISOString(),
      };
      task.updated_at = new Date(nowMs).toISOString();
      this._saveTasks();
      this._saveWorkers();

      this._pruneFinishedTasks(nowMs);
      return { ok: true, state: 'done', idempotent_replay: false, ingestStats, baselineResult };
    });
  }

  /** POST /api/worker/verify：滑块等待态同步延长 RiskGuard 与 TaskQueue 双侧租约（fail-closed，避免单边续租分裂） */
  async recordVerifyState({ worker_id, task_id, state, guard = null, nowMs = Date.now() }) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    const candidate = await this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) return { error: 'UNKNOWN_WORKER' };
      const w = this.workers[worker_id];
      if (state !== 'waiting') {
        w.verify_state = { task_id: Number(task_id), state, updated_at: new Date(nowMs).toISOString() };
        w.last_seen_ms = nowMs;
        this._saveWorkers();
        return { done: true, result: { ok: true, verify_state: w.verify_state, lease_until_ms: null } };
      }
      const task = this.taskStore.tasks.find(
        (t) => t.id === Number(task_id) && t.state === 'leased' && t.worker_id === worker_id
      );
      if (!task) {
        return { error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }
      if (!guard || typeof guard.extendLease !== 'function' || !task.lease_id) {
        return { error: 'GUARD_LEASE_EXTEND_FAILED' };
      }
      return {
        done: false,
        egressId: w.egress_id,
        leaseId: task.lease_id,
        extendMs: this.verifyGraceSec * 1000,
      };
    });

    if (candidate.error) return { ok: false, error: candidate.error };
    if (candidate.done) return candidate.result;

    // 先同步延长 RiskGuard 预占租约（锁外执行避免死锁），失败则拒绝单边延长本地租约
    let guardExtended = false;
    try {
      const ext = await guard.extendLease({
        egressId: candidate.egressId,
        leaseId: candidate.leaseId,
        extendMs: candidate.extendMs,
        nowMs,
      });
      if (ext && ext.extended === true) {
        guardExtended = true;
      }
    } catch (err) {
      console.warn('[task-queue] extendLease failed:', err && err.message ? err.message : err);
      guardExtended = false;
    }

    if (!guardExtended) {
      return { ok: false, error: 'GUARD_LEASE_EXTEND_FAILED' };
    }

    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) return { ok: false, error: 'UNKNOWN_WORKER' };
      const w = this.workers[worker_id];
      const task = this.taskStore.tasks.find(
        (t) =>
          t.id === Number(task_id) &&
          t.state === 'leased' &&
          t.worker_id === worker_id &&
          t.lease_id === candidate.leaseId
      );
      if (!task) {
        return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }
      w.verify_state = { task_id: Number(task_id), state, updated_at: new Date(nowMs).toISOString() };
      w.last_seen_ms = nowMs;
      const extendedUntilMs = Math.max(task.lease_until_ms, nowMs + candidate.extendMs);
      task.lease_until_ms = extendedUntilMs;
      task.updated_at = new Date(nowMs).toISOString();
      this._saveTasks();
      this._saveWorkers();
      return { ok: true, verify_state: w.verify_state, lease_until_ms: extendedUntilMs };
    });
  }

  getWorkersOverview(nowMs = Date.now()) {
    return Object.values(this.workers).map((w) => {
      const online = w.last_seen_ms > 0 && nowMs - w.last_seen_ms <= OFFLINE_MS;
      return {
        worker_id: w.worker_id,
        account: w.account,
        egress_id: w.egress_id,
        version: w.version,
        online,
        effective_state: online ? w.state : 'offline',
        verify_state: w.verify_state,
        last_seen: w.last_seen_ms ? new Date(w.last_seen_ms).toISOString() : null,
      };
    });
  }
}

export function createTaskQueue(opts) {
  return new TaskQueue(opts);
}
