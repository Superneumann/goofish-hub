/**
 * hub/integrations/follow-sell/upstream-puller.mjs
 * 上游数据插槽（Pull-to-Push 游标回流）— Fail-Closed 降级桩
 *
 * 【先验核实结论（xianyu_follow_sell-master 只读源码核查）】
 * 1. 对方 SQLite 内部虽有 hot_snapshots 表，但 FastAPI 所有路由（hot.py / items.py / sellers.py /
 *    queue.py / system.py）均未暴露任何历史快照只读 GET 接口，也无 since / after_id 增量游标参数；
 * 2. GET /api/hot 仅返回 hot_items 当前聚合行，且 HOT_WANT 未采 seller_id（seller_id 常为空串），
 *    同时 hot_items / new_items 表字段对缺失的 price / want_cnt / browse_cnt 默认填 0，违背 v1.5
 *    `null` vs `0` 契约纪律。
 *
 * 依据 v1.5 封板规则第 1.2 / 3.3 节：
 * - 自动降级关闭上游 Pull-to-Push 回流模块，严禁猜测不存在的路由或向 Hub 灌入缺 seller_id / 假零值数据；
 * - 启动与单次拉取均显式记录 `upstream_pull_disabled_no_readonly_api`，零请求发往 :8600 与 :18780；
 * - 不影响下游跟卖推送、marks 回写与明星店名单同步。
 */

export const UPSTREAM_SNAPSHOT_API_AVAILABLE = false;
export const UPSTREAM_DEGRADE_REASON = "upstream_pull_disabled_no_readonly_api";

function logEvent(logger, level, payload) {
  if (!logger) return;
  const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
  if (typeof fn === "function") {
    fn.call(logger, payload);
  }
}

export function createUpstreamPuller(config = {}, { guard, logger = null } = {}) {
  if (!guard || typeof guard.isEnabled !== "function") {
    throw new Error("UPSTREAM_PULLER_REQUIRES_GUARD");
  }

  let degradedLogged = false;

  function recordDegradeOnce(phase) {
    if (degradedLogged) return;
    degradedLogged = true;
    logEvent(logger, "warn", {
      event: UPSTREAM_DEGRADE_REASON,
      phase,
      detail:
        "xianyu_follow_sell 未暴露可用只读历史快照 GET 接口（无 hot_snapshots 路由、无 since/after_id 游标、缺稳定 seller_id 且缺失数值默认填 0），按 Fail-Closed 降级跳过上游回流",
    });
  }

  function start() {
    if (!guard.isEnabled()) {
      return {
        started: false,
        skipped: true,
        degraded: false,
        reason: "integration_disabled",
      };
    }

    recordDegradeOnce("start");
    return {
      started: false,
      skipped: true,
      degraded: true,
      reason: UPSTREAM_DEGRADE_REASON,
    };
  }

  async function pullOnce() {
    if (!guard.isEnabled()) {
      return {
        ok: true,
        skipped: true,
        degraded: false,
        reason: "integration_disabled",
        pulled: 0,
        forwarded: 0,
      };
    }

    recordDegradeOnce("pull_once");
    return {
      ok: true,
      skipped: true,
      degraded: true,
      reason: UPSTREAM_DEGRADE_REASON,
      pulled: 0,
      forwarded: 0,
    };
  }

  function stop() {
    return { stopped: true };
  }

  function getStatus() {
    return {
      available: UPSTREAM_SNAPSHOT_API_AVAILABLE,
      running: false,
      degraded: true,
      reason: guard.isEnabled() ? UPSTREAM_DEGRADE_REASON : "integration_disabled",
    };
  }

  return {
    start,
    pullOnce,
    stop,
    getStatus,
  };
}
