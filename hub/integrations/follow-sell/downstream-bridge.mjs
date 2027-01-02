/**
 * hub/integrations/follow-sell/downstream-bridge.mjs
 * 下游业务插槽桥接：Hub 爆款榜 -> :8600 /api/hot/batch -> 回写 Hub /api/v1/trends/marks
 *
 * 硬约束：
 * - 所有发往 :8600 的请求必须经由 guard.safeFollowSellFetch("POST", "/api/hot/batch", payload)
 * - 绝不触发任何自动发布/确认上架动作
 * - 本地原子落盘 pushed-items.json 防重复推送
 * - 若 :8600 推送失败，绝不提前回写 marks
 */

import path from "node:path";
import {
  isSafeKey,
  readJsonSafeSync,
  toNullProtoMap,
  writeJsonAtomicSync,
} from "./state-store.mjs";

const ITEM_URL_PREFIX = "https://www.goofish.com/item?id=";

function buildEmptyState() {
  return {
    schema_version: 1,
    updated_at: null,
    items: Object.create(null),
  };
}

function loadPushedState(filePath) {
  const raw = readJsonSafeSync(filePath, buildEmptyState);
  return {
    schema_version: 1,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
    items: toNullProtoMap(raw.items),
  };
}

function extractConfirmedItemIds(sentItems, responseData) {
  const failedSet = new Set();
  if (Array.isArray(responseData?.failed)) {
    for (const entry of responseData.failed) {
      if (typeof entry === "string") {
        failedSet.add(entry.trim());
      } else if (entry && typeof entry === "object") {
        const id = entry.item_id ?? entry.id;
        if (typeof id === "string" && id.trim() !== "") {
          failedSet.add(id.trim());
        }
      }
    }
  }

  const hasExplicitLists =
    Array.isArray(responseData?.added) || Array.isArray(responseData?.existing);
  if (hasExplicitLists) {
    const confirmed = new Set();
    for (const id of responseData?.added || []) {
      if (typeof id === "string" && id.trim() !== "") confirmed.add(id.trim());
    }
    for (const id of responseData?.existing || []) {
      if (typeof id === "string" && id.trim() !== "") confirmed.add(id.trim());
    }
    return sentItems
      .map((it) => it.item_id)
      .filter((id) => confirmed.has(id) && !failedSet.has(id));
  }

  return sentItems.map((it) => it.item_id).filter((id) => !failedSet.has(id));
}

function formatHotBatchText(items) {
  const lines = [];
  for (const item of items) {
    const safeId = encodeURIComponent(item.item_id);
    lines.push(`${ITEM_URL_PREFIX}${safeId}`);
  }
  return lines.join("\n");
}

function logEvent(logger, level, payload) {
  if (!logger) return;
  const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
  if (typeof fn === "function") {
    fn.call(logger, payload);
  }
}

export function createDownstreamBridge(
  config,
  { guard, hubClient, stateFilePath = null, logger = null, now = () => Date.now() } = {},
) {
  if (!guard || typeof guard.safeFollowSellFetch !== "function") {
    throw new Error("DOWNSTREAM_BRIDGE_REQUIRES_GUARD");
  }
  if (!hubClient || typeof hubClient.getTrendsRanking !== "function") {
    throw new Error("DOWNSTREAM_BRIDGE_REQUIRES_HUB_CLIENT");
  }

  const downstreamCfg = config?.follow_sell?.downstream || {};
  const resolvedStatePath =
    stateFilePath || path.join(config?.stateDir || ".", "pushed-items.json");

  let state = loadPushedState(resolvedStatePath);
  let timer = null;

  function persist(nowMs) {
    state.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomicSync(resolvedStatePath, state);
  }

  function isCandidateEligible(item) {
    if (!item || typeof item !== "object") return false;
    if (!isSafeKey(item.item_id)) return false;
    if (item.dismissed === true || item.tier === "C") return false;
    if (downstreamCfg.pinned_only === true && item.pinned !== true) return false;
    if (
      downstreamCfg.min_score !== null &&
      downstreamCfg.min_score !== undefined &&
      Number.isFinite(Number(downstreamCfg.min_score)) &&
      Number.isFinite(Number(item.trendScore))
    ) {
      if (Number(item.trendScore) < Number(downstreamCfg.min_score)) {
        return false;
      }
    }
    return true;
  }

  async function syncOnce() {
    // 一键切回纯自研总开关：关闭时零发包（不查 :18780 也不碰 :8600）
    if (!guard.isEnabled()) {
      return {
        ok: true,
        skipped: true,
        reason: "integration_disabled",
        pushed: [],
        marks_written: [],
        already_pushed: 0,
      };
    }

    if (!guard.isDownstreamPushEnabled()) {
      return {
        ok: true,
        skipped: true,
        reason: "downstream_push_disabled",
        pushed: [],
        marks_written: [],
        already_pushed: 0,
      };
    }

    const nowMs = now();
    state = loadPushedState(resolvedStatePath);

    // 1. 拉取本机 Hub 爆款榜
    let rankingRes;
    try {
      rankingRes = await hubClient.getTrendsRanking({
        tab: downstreamCfg.tab || "rising",
        view: downstreamCfg.view || null,
        category: downstreamCfg.category || null,
        min_score: downstreamCfg.min_score ?? null,
        min_price: downstreamCfg.min_price ?? null,
        max_price: downstreamCfg.max_price ?? null,
        limit: downstreamCfg.limit ?? 20,
      });
    } catch (err) {
      logEvent(logger, "error", {
        event: "downstream_ranking_fetch_error",
        error: String(err?.message || err),
      });
      return {
        ok: false,
        skipped: false,
        error: "hub_ranking_fetch_failed",
        detail: String(err?.message || err),
        pushed: [],
        marks_written: [],
      };
    }

    if (!rankingRes.ok || !Array.isArray(rankingRes.data?.items)) {
      logEvent(logger, "error", {
        event: "downstream_ranking_bad_response",
        status: rankingRes.status,
      });
      return {
        ok: false,
        skipped: false,
        error: "hub_ranking_invalid_response",
        status: rankingRes.status,
        pushed: [],
        marks_written: [],
      };
    }

    const rankedItems = rankingRes.data.items;
    const toPush = [];
    const pendingMarkRetries = [];
    let alreadyPushed = 0;

    for (let idx = 0; idx < rankedItems.length; idx += 1) {
      const raw = rankedItems[idx];
      if (!isCandidateEligible(raw)) continue;
      const itemId = raw.item_id.trim();
      const existing = state.items[itemId];
      if (existing) {
        if (existing.mark_written === true) {
          alreadyPushed += 1;
          continue;
        }
        // 已确认推至 :8600 但上次 marks 回写失败：仅补写 marks，不重复推送 :8600
        pendingMarkRetries.push({ item_id: itemId, rank: idx + 1, score: raw.trendScore ?? null });
        continue;
      }
      toPush.push({
        item_id: itemId,
        rank: idx + 1,
        score: raw.trendScore ?? null,
      });
    }

    const marksWritten = [];
    const markFailed = [];
    const pushedIds = [];

    const markAction = downstreamCfg.mark_action || "adopt";
    const markReason = downstreamCfg.mark_reason || "pushed_to_follow_sell";
    const batchTag = downstreamCfg.tag || "hub-bridge";

    // 先补写此前遗留的 marks
    for (const pending of pendingMarkRetries) {
      try {
        const markRes = await hubClient.postTrendMark({
          item_id: pending.item_id,
          action: markAction,
          reason: markReason,
          rank: pending.rank,
        });
        if (markRes.ok) {
          state.items[pending.item_id].mark_written = true;
          state.items[pending.item_id].mark_written_at = new Date(nowMs).toISOString();
          marksWritten.push(pending.item_id);
        } else {
          markFailed.push({ item_id: pending.item_id, status: markRes.status });
        }
      } catch (err) {
        markFailed.push({ item_id: pending.item_id, error: String(err?.message || err) });
      }
    }
    if (marksWritten.length > 0) {
      persist(nowMs);
    }

    if (toPush.length === 0) {
      return {
        ok: markFailed.length === 0,
        skipped: false,
        pushed: pushedIds,
        marks_written: marksWritten,
        mark_failed: markFailed,
        already_pushed: alreadyPushed,
      };
    }

    // 2. 经由安全护栏推送至 :8600 POST /api/hot/batch（绝不触发自动上架）
    const payload = {
      text: formatHotBatchText(toPush),
      tag: batchTag,
    };

    let pushRes;
    try {
      pushRes = await guard.safeFollowSellFetch("POST", "/api/hot/batch", payload);
    } catch (err) {
      logEvent(logger, "error", {
        event: "downstream_follow_sell_push_error",
        count: toPush.length,
        error: String(err?.message || err),
      });
      // Fail-Closed：推送异常时绝不回写 marks、绝不落盘 pushed-items
      return {
        ok: false,
        skipped: false,
        error: "follow_sell_push_failed",
        detail: String(err?.message || err),
        pushed: [],
        marks_written: marksWritten,
        mark_failed: markFailed,
        already_pushed: alreadyPushed,
      };
    }

    if (pushRes.skipped) {
      return {
        ok: true,
        skipped: true,
        reason: pushRes.reason || "integration_disabled",
        pushed: [],
        marks_written: marksWritten,
        already_pushed: alreadyPushed,
      };
    }

    if (!pushRes.ok) {
      logEvent(logger, "error", {
        event: "downstream_follow_sell_push_http_error",
        status: pushRes.status,
        count: toPush.length,
      });
      // Fail-Closed：:8600 返回非 2xx 时绝不提前回写 marks
      return {
        ok: false,
        skipped: false,
        error: "follow_sell_http_error",
        status: pushRes.status,
        pushed: [],
        marks_written: marksWritten,
        mark_failed: markFailed,
        already_pushed: alreadyPushed,
      };
    }

    const confirmedIds = extractConfirmedItemIds(toPush, pushRes.data);
    const byId = new Map(toPush.map((it) => [it.item_id, it]));

    // 3. 确认推送成功后，先记录已推送防重复，再逐条回写 Hub marks（触发 Tier C + eval-events）
    for (const itemId of confirmedIds) {
      const meta = byId.get(itemId);
      pushedIds.push(itemId);
      state.items[itemId] = {
        item_id: itemId,
        pushed_at: new Date(nowMs).toISOString(),
        tag: batchTag,
        score: meta?.score ?? null,
        mark_action: markAction,
        mark_written: false,
      };
    }
    if (confirmedIds.length > 0) {
      persist(nowMs);
    }

    for (const itemId of confirmedIds) {
      const meta = byId.get(itemId);
      try {
        const markRes = await hubClient.postTrendMark({
          item_id: itemId,
          action: markAction,
          reason: markReason,
          rank: meta?.rank ?? null,
        });
        if (markRes.ok) {
          state.items[itemId].mark_written = true;
          state.items[itemId].mark_written_at = new Date(nowMs).toISOString();
          marksWritten.push(itemId);
        } else {
          markFailed.push({ item_id: itemId, status: markRes.status });
          logEvent(logger, "error", {
            event: "downstream_mark_writeback_http_error",
            item_id: itemId,
            status: markRes.status,
          });
        }
      } catch (err) {
        markFailed.push({ item_id: itemId, error: String(err?.message || err) });
        logEvent(logger, "error", {
          event: "downstream_mark_writeback_error",
          item_id: itemId,
          error: String(err?.message || err),
        });
      }
    }

    if (confirmedIds.length > 0) {
      persist(nowMs);
    }

    return {
      ok: markFailed.length === 0,
      skipped: false,
      pushed: pushedIds,
      marks_written: marksWritten,
      mark_failed: markFailed,
      already_pushed: alreadyPushed,
    };
  }

  function start() {
    if (!guard.isEnabled()) {
      return { started: false, skipped: true, reason: "integration_disabled" };
    }
    if (!guard.isDownstreamPushEnabled()) {
      return { started: false, skipped: true, reason: "downstream_push_disabled" };
    }
    if (timer !== null) {
      return { started: true, already_running: true };
    }
    const intervalMs = Math.max(5000, Number(downstreamCfg.poll_interval_ms) || 300000);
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
      pushed_count: Object.keys(state.items).length,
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
