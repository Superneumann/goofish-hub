/**
 * hub/src/seller-pool.mjs
 * 双层池状态管理与 baseline_seeded_at 冷启动建档护栏（v1.5 第三步）
 *
 * 统一持久化维护：
 *   1. star_sellers（明星店高频层 + baseline_seeded_at Fail-Closed 冷启动防炸榜）
 *   2. rising_candidates（基于 SnapshotStore 双轨聚合新星候选单 + dismissed_candidates 防复现）
 *   3. watch_keywords + radar_enabled（赛道扫词雷达池与热切换总开关）
 *
 * 落盘方式：临时文件 + fsync + close + rename 原子替换（兼容 Windows EPERM/EBUSY 短退避重试）。
 */

import fs from "node:fs";
import path from "node:path";

const DAY_MS = 24 * 3600 * 1000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INACTIVE_STATUSES = new Set(["sold", "off", "delisted", "offline", "deleted", "已售", "已下架"]);
const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);

// 初始经验值，待实测校准（所有阈值外置可配置，禁止硬编码死值）
export const DEFAULT_SELLER_POOL_CONFIG = {
  candidateLookbackDays: 7, // 初始经验值，待实测校准
  minHotItems: 2, // 初始经验值，待实测校准
  hotWantThreshold: 20, // 初始经验值，待实测校准
  radarEnabled: true, // 总开关，支持接口热切换
  radarDefaultMaxPages: 2, // 初始经验值，待实测校准（默认 2~3 页）
};

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function isSafeId(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed !== "" && trimmed.length <= 128 && !FORBIDDEN_KEYS.has(trimmed);
}

function isInactiveStatus(status) {
  if (typeof status !== "string") return false;
  return INACTIVE_STATUSES.has(status.trim().toLowerCase());
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomicSync(targetPath, payload) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, content, "utf8");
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
      if ((err?.code === "EPERM" || err?.code === "EBUSY") && i < delays.length) {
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

function cloneStarSeller(entry) {
  if (!entry) return null;
  const out = {
    seller_id: entry.seller_id,
    category: entry.category,
    enabled: Boolean(entry.enabled),
    added_at: entry.added_at,
    baseline_seeded_at: isFiniteNum(entry.baseline_seeded_at) ? entry.baseline_seeded_at : null,
    last_swept_at: isFiniteNum(entry.last_swept_at) ? entry.last_swept_at : null,
  };
  if (typeof entry.note === "string" && entry.note !== "") {
    out.note = entry.note;
  }
  return out;
}

function cloneWatchKeyword(entry) {
  if (!entry) return null;
  return {
    keyword: entry.keyword,
    category: entry.category,
    enabled: Boolean(entry.enabled),
    max_pages: entry.max_pages,
    last_scanned_at: isFiniteNum(entry.last_scanned_at) ? entry.last_scanned_at : null,
  };
}

export class SellerPoolService {
  constructor({ dataDir = path.resolve("data/hub"), config = {} } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.config = {
      ...DEFAULT_SELLER_POOL_CONFIG,
      ...(config && typeof config === "object" ? config : {}),
    };
    this.filePath = path.join(this.dataDir, "seller-pool.json");
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.state = this._loadState();
  }

  _initialState() {
    return {
      schema_version: 1,
      updated_at: null,
      radar_enabled: Boolean(this.config.radarEnabled),
      star_sellers: Object.create(null),
      dismissed_candidates: Object.create(null),
      watch_keywords: Object.create(null),
      observed_sellers: Object.create(null),
    };
  }

  _loadState() {
    const base = this._initialState();
    if (!fs.existsSync(this.filePath)) {
      return base;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return base;
      }
      base.updated_at = typeof raw.updated_at === "string" ? raw.updated_at : null;
      if (typeof raw.radar_enabled === "boolean") {
        base.radar_enabled = raw.radar_enabled;
      }

      if (raw.star_sellers && typeof raw.star_sellers === "object") {
        for (const [id, entry] of Object.entries(raw.star_sellers)) {
          if (!isSafeId(id) || !entry || typeof entry !== "object") continue;
          const category = typeof entry.category === "string" ? entry.category.trim() : "";
          if (!category) continue;
          base.star_sellers[id] = {
            seller_id: id,
            category,
            enabled: entry.enabled !== false,
            added_at: isFiniteNum(entry.added_at) ? Math.trunc(entry.added_at) : Date.now(),
            baseline_seeded_at: isFiniteNum(entry.baseline_seeded_at)
              ? Math.trunc(entry.baseline_seeded_at)
              : null,
            last_swept_at: isFiniteNum(entry.last_swept_at) ? Math.trunc(entry.last_swept_at) : null,
            ...(typeof entry.note === "string" && entry.note.trim() !== ""
              ? { note: entry.note.trim().slice(0, 200) }
              : {}),
          };
        }
      }

      if (raw.dismissed_candidates && typeof raw.dismissed_candidates === "object") {
        for (const [id, entry] of Object.entries(raw.dismissed_candidates)) {
          if (!isSafeId(id) || !entry || typeof entry !== "object") continue;
          base.dismissed_candidates[id] = {
            seller_id: id,
            dismissed_at: isFiniteNum(entry.dismissed_at) ? Math.trunc(entry.dismissed_at) : Date.now(),
            reason: typeof entry.reason === "string" ? entry.reason.trim().slice(0, 200) : "",
          };
        }
      }

      if (raw.watch_keywords && typeof raw.watch_keywords === "object") {
        for (const [kw, entry] of Object.entries(raw.watch_keywords)) {
          if (!isSafeId(kw) || !entry || typeof entry !== "object") continue;
          const category = typeof entry.category === "string" ? entry.category.trim() : "";
          if (!category) continue;
          const maxPages =
            Number.isInteger(entry.max_pages) && entry.max_pages >= 1 && entry.max_pages <= 10
              ? entry.max_pages
              : this.config.radarDefaultMaxPages;
          base.watch_keywords[kw] = {
            keyword: kw,
            category,
            enabled: entry.enabled !== false,
            max_pages: maxPages,
            last_scanned_at: isFiniteNum(entry.last_scanned_at)
              ? Math.trunc(entry.last_scanned_at)
              : null,
          };
        }
      }

      if (raw.observed_sellers && typeof raw.observed_sellers === "object") {
        for (const [id, entry] of Object.entries(raw.observed_sellers)) {
          if (!isSafeId(id) || !entry || typeof entry !== "object") continue;
          base.observed_sellers[id] = {
            seller_id: id,
            last_seen_at: isFiniteNum(entry.last_seen_at) ? Math.trunc(entry.last_seen_at) : 0,
            origins: Array.isArray(entry.origins) ? entry.origins.filter((x) => typeof x === "string") : [],
            source_kinds: Array.isArray(entry.source_kinds)
              ? entry.source_kinds.filter((x) => typeof x === "string")
              : [],
            keywords: Array.isArray(entry.keywords) ? entry.keywords.filter((x) => typeof x === "string") : [],
          };
        }
      }
      return base;
    } catch {
      return base;
    }
  }

  _persist(nowMs = Date.now()) {
    this.state.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomicSync(this.filePath, this.state);
  }

  // -------------------- 1.1 明星店池（star_sellers）与冷启动建档 --------------------

  /**
   * 收录明星店（人工晋升入口）
   * - 新收录默认 baseline_seeded_at = null（待建档态），自动移出候选单（并清除 dismissed 记录）
   * - 若已存在同 seller_id，仅更新元数据，绝不重置已封板的 baseline_seeded_at
   */
  addStarSeller({ seller_id, category, enabled = true, note = "", nowMs = Date.now() } = {}) {
    if (!isSafeId(seller_id)) {
      const err = new Error("INVALID_SELLER_ID");
      err.statusCode = 400;
      throw err;
    }
    const id = seller_id.trim();
    const cat = typeof category === "string" ? category.trim() : "";
    if (!cat || cat.length > 64) {
      const err = new Error("INVALID_CATEGORY");
      err.statusCode = 400;
      throw err;
    }

    const cleanNote = typeof note === "string" ? note.trim().slice(0, 200) : "";
    const existing = hasOwn(this.state.star_sellers, id) ? this.state.star_sellers[id] : null;
    if (existing) {
      existing.category = cat;
      existing.enabled = Boolean(enabled);
      if (cleanNote !== "") existing.note = cleanNote;
      else if (note === "") delete existing.note;
    } else {
      const record = {
        seller_id: id,
        category: cat,
        enabled: Boolean(enabled),
        added_at: Math.trunc(nowMs),
        baseline_seeded_at: null,
        last_swept_at: null,
      };
      if (cleanNote !== "") {
        record.note = cleanNote;
      }
      this.state.star_sellers[id] = record;
    }

    // 晋升为明星店后，自动移出忽略单
    if (hasOwn(this.state.dismissed_candidates, id)) {
      delete this.state.dismissed_candidates[id];
    }

    this._persist(nowMs);
    return cloneStarSeller(this.state.star_sellers[id]);
  }

  promoteCandidate(params) {
    return this.addStarSeller(params);
  }

  getStarSeller(sellerId) {
    if (!isSafeId(sellerId)) return null;
    const id = sellerId.trim();
    if (!hasOwn(this.state.star_sellers, id)) return null;
    return cloneStarSeller(this.state.star_sellers[id]);
  }

  listStarSellers({ enabledOnly = false, category = null } = {}) {
    const catFilter = typeof category === "string" && category.trim() !== "" ? category.trim() : null;
    const out = [];
    for (const entry of Object.values(this.state.star_sellers)) {
      if (enabledOnly && !entry.enabled) continue;
      if (catFilter && entry.category !== catFilter) continue;
      out.push(cloneStarSeller(entry));
    }
    // 待建档（baseline_seeded_at === null）排在最前，其次按 added_at 升序
    out.sort((a, b) => {
      const aPending = a.baseline_seeded_at === null ? 0 : 1;
      const bPending = b.baseline_seeded_at === null ? 0 : 1;
      if (aPending !== bPending) return aPending - bPending;
      return a.added_at - b.added_at;
    });
    return out;
  }

  /**
   * 整店扫描回执结算与冷启动建档封板（Fail-Closed）
   * - 仅当 completed === true && !riskHit && !emptyPage && !error 时才封板 baseline_seeded_at
   * - 任何失败、风控中断或异常空页，baseline_seeded_at 必须保持 null
   */
  recordSellerSweepResult({
    seller_id,
    completed = false,
    riskHit = false,
    emptyPage = false,
    error = null,
    sweptAt = Date.now(),
  } = {}) {
    if (!isSafeId(seller_id)) {
      return { ok: false, updated: false, reason: "invalid_seller_id" };
    }
    const id = seller_id.trim();
    if (!hasOwn(this.state.star_sellers, id)) {
      return { ok: false, updated: false, reason: "not_star_seller" };
    }

    const seller = this.state.star_sellers[id];
    const ts = isFiniteNum(sweptAt) ? Math.trunc(sweptAt) : Date.now();
    const isCleanComplete = Boolean(completed) && !riskHit && !emptyPage && !error;

    if (!isCleanComplete) {
      // Fail-Closed：失败不封板，baseline_seeded_at 严格保持原状（待建档则保持 null）
      return {
        ok: true,
        updated: false,
        seeded_now: false,
        seller: cloneStarSeller(seller),
      };
    }

    let seededNow = false;
    seller.last_swept_at = ts;
    if (seller.baseline_seeded_at === null) {
      seller.baseline_seeded_at = ts;
      seededNow = true;
    }
    this._persist(ts);
    return {
      ok: true,
      updated: true,
      seeded_now: seededNow,
      seller: cloneStarSeller(seller),
    };
  }

  /**
   * 新品判定硬口径：
   * 必须同时满足 seller.baseline_seeded_at !== null 且 first_seen_at > seller.baseline_seeded_at
   */
  isNewListingForStarSeller(sellerId, itemIdOrFirstSeenAt, { snapshotStore = null } = {}) {
    const seller = this.getStarSeller(sellerId);
    if (!seller || !seller.enabled || seller.baseline_seeded_at === null) {
      return false;
    }
    let firstSeenAt = null;
    if (isFiniteNum(itemIdOrFirstSeenAt)) {
      firstSeenAt = itemIdOrFirstSeenAt;
    } else if (
      typeof itemIdOrFirstSeenAt === "string" &&
      snapshotStore &&
      typeof snapshotStore.getDedupeState === "function"
    ) {
      const state = snapshotStore.getDedupeState(itemIdOrFirstSeenAt);
      firstSeenAt = state && isFiniteNum(state.first_seen_at) ? state.first_seen_at : null;
    }
    if (!isFiniteNum(firstSeenAt)) {
      return false;
    }
    return firstSeenAt > seller.baseline_seeded_at;
  }

  // -------------------- 1.2 新星卖家候选单（rising_candidates） --------------------

  /**
   * 记录快照中观测到的卖家轨迹（来源仅用于候选单索引，绝不替代 SnapshotStore 窗口查询）
   */
  observeSnapshots(records = [], { nowMs = Date.now() } = {}) {
    let changed = false;
    for (const rec of records || []) {
      if (!rec || typeof rec !== "object") continue;
      if (!isSafeId(rec.seller_id)) continue;
      const sellerId = rec.seller_id.trim();
      const ts = isFiniteNum(rec.captured_at)
        ? Math.trunc(rec.captured_at)
        : isFiniteNum(rec.ts)
          ? Math.trunc(rec.ts)
          : Math.trunc(nowMs);
      const origin = typeof rec.source_origin === "string" ? rec.source_origin : null;
      const kind = typeof rec.source_kind === "string" ? rec.source_kind : null;
      const keyword = typeof rec.keyword === "string" && rec.keyword.trim() !== "" ? rec.keyword.trim() : null;

      let entry = hasOwn(this.state.observed_sellers, sellerId)
        ? this.state.observed_sellers[sellerId]
        : null;
      if (!entry) {
        entry = {
          seller_id: sellerId,
          last_seen_at: ts,
          origins: [],
          source_kinds: [],
          keywords: [],
        };
        this.state.observed_sellers[sellerId] = entry;
        changed = true;
      } else if (ts > entry.last_seen_at) {
        entry.last_seen_at = ts;
        changed = true;
      }

      if (origin && !entry.origins.includes(origin)) {
        entry.origins.push(origin);
        changed = true;
      }
      if (kind && !entry.source_kinds.includes(kind)) {
        entry.source_kinds.push(kind);
        changed = true;
      }
      if (keyword && !entry.keywords.includes(keyword) && entry.keywords.length < 20) {
        entry.keywords.push(keyword);
        changed = true;
      }
    }
    if (changed) {
      this._persist(nowMs);
    }
    return { changed };
  }

  dismissCandidate({ seller_id, reason = "", nowMs = Date.now() } = {}) {
    if (!isSafeId(seller_id)) {
      const err = new Error("INVALID_SELLER_ID");
      err.statusCode = 400;
      throw err;
    }
    const id = seller_id.trim();
    this.state.dismissed_candidates[id] = {
      seller_id: id,
      dismissed_at: Math.trunc(nowMs),
      reason: typeof reason === "string" ? reason.trim().slice(0, 200) : "",
    };
    this._persist(nowMs);
    return { ...this.state.dismissed_candidates[id] };
  }

  isDismissedCandidate(sellerId) {
    if (!isSafeId(sellerId)) return false;
    return hasOwn(this.state.dismissed_candidates, sellerId.trim());
  }

  /**
   * 聚合新星卖家候选单（双轨汇聚：self_passive 主轨 + search_radar 辅轨）
   * - 仅通过 SnapshotStore.getSellerItems / getDedupeState 读取窗口数据，严禁读底层文件
   * - 自动排除已在 star_sellers 或 dismissed_candidates 的卖家
   * - 规则参数全部外置配置（初始经验值待校准）
   */
  getRisingCandidates({
    snapshotStore,
    sellerIds = null,
    nowMs = Date.now(),
    config = null,
  } = {}) {
    if (!snapshotStore || typeof snapshotStore.getSellerItems !== "function") {
      return [];
    }

    const cfg = {
      ...this.config,
      ...(config && typeof config === "object" ? config : {}),
    };
    const lookbackDays = isFiniteNum(cfg.candidateLookbackDays) && cfg.candidateLookbackDays > 0
      ? cfg.candidateLookbackDays
      : DEFAULT_SELLER_POOL_CONFIG.candidateLookbackDays;
    const minHotItems = isFiniteNum(cfg.minHotItems) && cfg.minHotItems >= 1
      ? Math.trunc(cfg.minHotItems)
      : DEFAULT_SELLER_POOL_CONFIG.minHotItems;
    const hotWantThreshold = isFiniteNum(cfg.hotWantThreshold) && cfg.hotWantThreshold >= 0
      ? cfg.hotWantThreshold
      : DEFAULT_SELLER_POOL_CONFIG.hotWantThreshold;

    const sinceMs = nowMs - lookbackDays * DAY_MS;

    const candidateSellerSet = new Set();
    for (const id of Object.keys(this.state.observed_sellers)) {
      candidateSellerSet.add(id);
    }
    if (Array.isArray(sellerIds)) {
      for (const rawId of sellerIds) {
        if (isSafeId(rawId)) candidateSellerSet.add(rawId.trim());
      }
    }

    const results = [];

    for (const sellerId of candidateSellerSet) {
      if (hasOwn(this.state.star_sellers, sellerId)) continue;
      if (hasOwn(this.state.dismissed_candidates, sellerId)) continue;

      const sellerItems = snapshotStore.getSellerItems(sellerId, sinceMs);
      if (!Array.isArray(sellerItems) || sellerItems.length === 0) continue;

      const hotItems = [];
      const sourceOrigins = new Set();
      const sourceKinds = new Set();
      const keywords = new Set();

      for (const item of sellerItems) {
        if (!item || typeof item !== "object") continue;
        const dedupeState =
          typeof snapshotStore.getDedupeState === "function"
            ? snapshotStore.getDedupeState(item.item_id)
            : null;
        const effectiveStatus = dedupeState?.last_status ?? item.last_status ?? "unknown";
        if (isInactiveStatus(effectiveStatus)) continue;

        // 仅汇聚主轨（self_passive）与辅轨（search_radar）
        const itemOrigins = Array.isArray(item.source_origins)
          ? item.source_origins
          : item.source_origin
            ? [item.source_origin]
            : [];
        const itemKinds = Array.isArray(item.source_kinds)
          ? item.source_kinds
          : item.source_kind
            ? [item.source_kind]
            : [];

        const isPassiveTrack = itemOrigins.includes("self_passive") || itemKinds.includes("passive_browse");
        const isRadarTrack = itemKinds.includes("search_radar");
        if (!isPassiveTrack && !isRadarTrack) continue;

        if (!isFiniteNum(item.want_cnt) || item.want_cnt < hotWantThreshold) continue;

        if (isPassiveTrack) sourceOrigins.add("self_passive");
        if (isRadarTrack) {
          sourceKinds.add("search_radar");
          if (itemOrigins.includes("self_worker")) sourceOrigins.add("self_worker");
        }
        if (isPassiveTrack) sourceKinds.add("passive_browse");
        if (typeof item.keyword === "string" && item.keyword.trim() !== "") {
          keywords.add(item.keyword.trim());
        }

        hotItems.push({
          item_id: item.item_id,
          title: item.title || "",
          price: isFiniteNum(item.last_price) ? item.last_price : null,
          want_cnt: item.want_cnt,
          approx_capped: Boolean(item.approx_capped),
          source_origin: item.source_origin || (isPassiveTrack ? "self_passive" : "self_worker"),
          source_kind: item.source_kind || (isRadarTrack ? "search_radar" : "passive_browse"),
          keyword: item.keyword || null,
          last_captured_at: item.last_captured_at,
        });
      }

      if (hotItems.length < minHotItems) continue;

      hotItems.sort((a, b) => b.want_cnt - a.want_cnt || b.last_captured_at - a.last_captured_at);
      const totalWantCnt = hotItems.reduce((sum, it) => sum + it.want_cnt, 0);

      results.push({
        seller_id: sellerId,
        hot_item_count: hotItems.length,
        total_want_cnt: totalWantCnt,
        tracks: [
          ...(sourceOrigins.has("self_passive") ? ["self_passive"] : []),
          ...(sourceKinds.has("search_radar") ? ["search_radar"] : []),
        ],
        source_origins: Array.from(sourceOrigins),
        source_kinds: Array.from(sourceKinds),
        keywords: Array.from(keywords),
        sample_items: hotItems.slice(0, 5),
      });
    }

    results.sort(
      (a, b) =>
        b.hot_item_count - a.hot_item_count ||
        b.total_want_cnt - a.total_want_cnt ||
        a.seller_id.localeCompare(b.seller_id),
    );
    return results;
  }

  // -------------------- 1.3 赛道扫词雷达池（watch_keywords）与总开关 --------------------

  isRadarEnabled() {
    return Boolean(this.state.radar_enabled);
  }

  setRadarEnabled(enabled, { nowMs = Date.now() } = {}) {
    if (typeof enabled !== "boolean") {
      const err = new Error("RADAR_ENABLED_BOOLEAN_REQUIRED");
      err.statusCode = 400;
      throw err;
    }
    this.state.radar_enabled = enabled;
    this._persist(nowMs);
    return { radar_enabled: this.state.radar_enabled };
  }

  upsertWatchKeyword({
    keyword,
    category,
    enabled = true,
    max_pages = null,
    nowMs = Date.now(),
  } = {}) {
    if (!isSafeId(keyword)) {
      const err = new Error("INVALID_KEYWORD");
      err.statusCode = 400;
      throw err;
    }
    const kw = keyword.trim();
    const cat = typeof category === "string" ? category.trim() : "";
    if (!cat || cat.length > 64) {
      const err = new Error("INVALID_CATEGORY");
      err.statusCode = 400;
      throw err;
    }
    const pages =
      Number.isInteger(max_pages) && max_pages >= 1 && max_pages <= 10
        ? max_pages
        : this.config.radarDefaultMaxPages;

    const existing = hasOwn(this.state.watch_keywords, kw) ? this.state.watch_keywords[kw] : null;
    this.state.watch_keywords[kw] = {
      keyword: kw,
      category: cat,
      enabled: Boolean(enabled),
      max_pages: pages,
      last_scanned_at: existing ? existing.last_scanned_at : null,
    };
    this._persist(nowMs);
    return cloneWatchKeyword(this.state.watch_keywords[kw]);
  }

  listWatchKeywords({ enabledOnly = false, category = null } = {}) {
    const catFilter = typeof category === "string" && category.trim() !== "" ? category.trim() : null;
    const out = [];
    for (const entry of Object.values(this.state.watch_keywords)) {
      if (enabledOnly && !entry.enabled) continue;
      if (catFilter && entry.category !== catFilter) continue;
      out.push(cloneWatchKeyword(entry));
    }
    out.sort((a, b) => {
      const aTs = a.last_scanned_at ?? -1;
      const bTs = b.last_scanned_at ?? -1;
      return aTs - bTs || a.keyword.localeCompare(b.keyword);
    });
    return out;
  }

  markKeywordScanned(keyword, scannedAt = Date.now()) {
    if (!isSafeId(keyword)) return null;
    const kw = keyword.trim();
    if (!hasOwn(this.state.watch_keywords, kw)) return null;
    const ts = isFiniteNum(scannedAt) ? Math.trunc(scannedAt) : Date.now();
    this.state.watch_keywords[kw].last_scanned_at = ts;
    this._persist(ts);
    return cloneWatchKeyword(this.state.watch_keywords[kw]);
  }
}

export function createSellerPoolService(opts) {
  return new SellerPoolService(opts);
}
