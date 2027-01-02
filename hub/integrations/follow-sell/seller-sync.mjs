/**
 * hub/integrations/follow-sell/seller-sync.mjs
 * 明星店名单同步：Hub 已人工确认收录的 star_sellers -> :8600 POST /api/sellers
 *
 * 硬约束：
 * - 仅同步 seller_id 与非凭据元信息（严禁传递 Cookie/Token）
 * - 本地原子落盘 synced-sellers.json 做差量比对，避免冗余请求
 * - 失败时 Fail-Closed 记录与指数退避，不影响 Hub 内 extension-worker/ 既有整店巡检
 */

import path from "node:path";
import {
  isSafeKey,
  readJsonSafeSync,
  toNullProtoMap,
  writeJsonAtomicSync,
} from "./state-store.mjs";

const SELLER_URL_PREFIX = "https://www.goofish.com/personal?userId=";

function buildEmptyState() {
  return {
    schema_version: 1,
    updated_at: null,
    consecutive_failures: 0,
    next_retry_at: 0,
    sellers: Object.create(null),
  };
}

function loadSyncState(filePath) {
  const raw = readJsonSafeSync(filePath, buildEmptyState);
  return {
    schema_version: 1,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
    consecutive_failures:
      Number.isInteger(raw.consecutive_failures) && raw.consecutive_failures >= 0
        ? raw.consecutive_failures
        : 0,
    next_retry_at:
      typeof raw.next_retry_at === "number" && Number.isFinite(raw.next_retry_at)
        ? raw.next_retry_at
        : 0,
    sellers: toNullProtoMap(raw.sellers),
  };
}

function logEvent(logger, level, payload) {
  if (!logger) return;
  const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
  if (typeof fn === "function") {
    fn.call(logger, payload);
  }
}

export function createSellerSync(
  config,
  { guard, hubClient, stateFilePath = null, logger = null, now = () => Date.now() } = {},
) {
  if (!guard || typeof guard.safeFollowSellFetch !== "function") {
    throw new Error("SELLER_SYNC_REQUIRES_GUARD");
  }
  if (!hubClient || typeof hubClient.getStarSellers !== "function") {
    throw new Error("SELLER_SYNC_REQUIRES_HUB_CLIENT");
  }

  const syncCfg = config?.follow_sell?.seller_sync || {};
  const resolvedStatePath =
    stateFilePath || path.join(config?.stateDir || ".", "synced-sellers.json");

  const intervalSec = Math.min(3600, Math.max(30, Number(syncCfg.interval_sec) || 120));
  const maxScroll = Math.min(10, Math.max(1, Number(syncCfg.max_scroll) || 3));
  const backoffBaseMs = Math.max(1000, Number(syncCfg.backoff_base_ms) || 30000);
  const backoffMaxMs = Math.max(backoffBaseMs, Number(syncCfg.backoff_max_ms) || 600000);

  let state = loadSyncState(resolvedStatePath);
  let timer = null;

  function persist(nowMs) {
    state.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomicSync(resolvedStatePath, state);
  }

  function applyFailureBackoff(nowMs) {
    state.consecutive_failures += 1;
    const delay = Math.min(
      backoffMaxMs,
      backoffBaseMs * Math.pow(2, Math.max(0, state.consecutive_failures - 1)),
    );
    state.next_retry_at = nowMs + delay;
    persist(nowMs);
    return state.next_retry_at;
  }

  function clearBackoff(nowMs) {
    if (state.consecutive_failures !== 0 || state.next_retry_at !== 0) {
      state.consecutive_failures = 0;
      state.next_retry_at = 0;
      persist(nowMs);
    }
  }

  async function syncOnce({ force = false } = {}) {
    // 一键切回纯自研总开关：关闭时零请求
    if (!guard.isEnabled()) {
      return {
        ok: true,
        skipped: true,
        reason: "integration_disabled",
        synced: [],
        failed: [],
        already_synced: 0,
      };
    }

    if (!guard.isSellerSyncEnabled()) {
      return {
        ok: true,
        skipped: true,
        reason: "seller_sync_disabled",
        synced: [],
        failed: [],
        already_synced: 0,
      };
    }

    const nowMs = now();
    state = loadSyncState(resolvedStatePath);

    if (!force && state.next_retry_at > nowMs) {
      return {
        ok: true,
        skipped: true,
        reason: "backoff_active",
        next_retry_at: state.next_retry_at,
        synced: [],
        failed: [],
      };
    }

    // 1. 拉取本机 Hub 已启用明星店名单
    let sellersRes;
    try {
      sellersRes = await hubClient.getStarSellers({
        enabledOnly: true,
        category: syncCfg.category || null,
      });
    } catch (err) {
      const retryAt = applyFailureBackoff(nowMs);
      logEvent(logger, "error", {
        event: "seller_sync_hub_fetch_error",
        error: String(err?.message || err),
        next_retry_at: retryAt,
      });
      return {
        ok: false,
        skipped: false,
        error: "hub_star_sellers_fetch_failed",
        detail: String(err?.message || err),
        next_retry_at: retryAt,
        synced: [],
        failed: [],
      };
    }

    if (!sellersRes.ok || !Array.isArray(sellersRes.data?.sellers)) {
      const retryAt = applyFailureBackoff(nowMs);
      logEvent(logger, "error", {
        event: "seller_sync_hub_bad_response",
        status: sellersRes.status,
        next_retry_at: retryAt,
      });
      return {
        ok: false,
        skipped: false,
        error: "hub_star_sellers_invalid_response",
        status: sellersRes.status,
        next_retry_at: retryAt,
        synced: [],
        failed: [],
      };
    }

    const hubSellers = sellersRes.data.sellers;
    const toSync = [];
    let alreadySynced = 0;

    for (const entry of hubSellers) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.enabled === false) continue;
      if (!isSafeKey(entry.seller_id)) continue;
      const sellerId = entry.seller_id.trim();
      if (state.sellers[sellerId]) {
        alreadySynced += 1;
        continue;
      }
      toSync.push({
        seller_id: sellerId,
        category: typeof entry.category === "string" ? entry.category.trim().slice(0, 64) : "",
        note: typeof entry.note === "string" ? entry.note.trim().slice(0, 120) : "",
      });
    }

    if (toSync.length === 0) {
      clearBackoff(nowMs);
      return {
        ok: true,
        skipped: false,
        synced: [],
        failed: [],
        already_synced: alreadySynced,
      };
    }

    const synced = [];
    const failed = [];

    for (const seller of toSync) {
      // 严格匹配 :8600 SellerCreate 契约，仅含 seller_id 与非凭据备注
      const nick = seller.note || seller.category || "";
      const payload = {
        seller_url: `${SELLER_URL_PREFIX}${encodeURIComponent(seller.seller_id)}`,
        nick,
        interval_sec: intervalSec,
        max_scroll: maxScroll,
      };

      try {
        const res = await guard.safeFollowSellFetch("POST", "/api/sellers", payload);
        if (res.skipped) {
          return {
            ok: true,
            skipped: true,
            reason: res.reason || "integration_disabled",
            synced,
            failed,
            already_synced: alreadySynced,
          };
        }
        if (res.ok) {
          state.sellers[seller.seller_id] = {
            seller_id: seller.seller_id,
            category: seller.category,
            synced_at: new Date(nowMs).toISOString(),
          };
          synced.push(seller.seller_id);
          persist(nowMs);
        } else {
          failed.push({ seller_id: seller.seller_id, status: res.status });
          logEvent(logger, "error", {
            event: "seller_sync_push_http_error",
            seller_id: seller.seller_id,
            status: res.status,
          });
        }
      } catch (err) {
        failed.push({ seller_id: seller.seller_id, error: String(err?.message || err) });
        logEvent(logger, "error", {
          event: "seller_sync_push_error",
          seller_id: seller.seller_id,
          error: String(err?.message || err),
        });
      }
    }

    if (failed.length > 0) {
      const retryAt = applyFailureBackoff(nowMs);
      return {
        ok: false,
        skipped: false,
        synced,
        failed,
        already_synced: alreadySynced,
        next_retry_at: retryAt,
      };
    }

    clearBackoff(nowMs);
    return {
      ok: true,
      skipped: false,
      synced,
      failed: [],
      already_synced: alreadySynced,
    };
  }

  function start() {
    if (!guard.isEnabled()) {
      return { started: false, skipped: true, reason: "integration_disabled" };
    }
    if (!guard.isSellerSyncEnabled()) {
      return { started: false, skipped: true, reason: "seller_sync_disabled" };
    }
    if (timer !== null) {
      return { started: true, already_running: true };
    }
    const intervalMs = Math.max(5000, Number(syncCfg.poll_interval_ms) || 300000);
    timer = setInterval(() => {
      if (!guard.isEnabled()) {
        stop();
        return;
      }
      void syncOnce();
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
    return { started: true, interval_ms: intervalMs };
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    return { stopped: true };
  }

  function getStateSnapshot() {
    return {
      state_path: resolvedStatePath,
      synced_count: Object.keys(state.sellers).length,
      consecutive_failures: state.consecutive_failures,
      next_retry_at: state.next_retry_at,
      running: timer !== null,
    };
  }

  return {
    syncOnce,
    start,
    stop,
    getStateSnapshot,
  };
}
