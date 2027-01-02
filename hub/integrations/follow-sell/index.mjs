/**
 * hub/integrations/follow-sell/index.mjs
 * follow-sell 外部插件桥接总控入口（完全收口于 hub/integrations/follow-sell/，零污染 hub/src/）
 *
 * 仅通过本机标准 HTTP JSON 插槽与 :18780 和 :8600 互通：
 * - 支持一键切回纯自研模式（follow_sell.enabled = false 默认关闭，热关闭立即停掉所有定时器并零发包）
 */

import { fileURLToPath } from "node:url";
import { loadFollowSellConfig } from "./config.mjs";
import { createFollowSellGuard } from "./guard.mjs";
import { createHubSlotClient } from "./hub-client.mjs";
import { createDownstreamBridge } from "./downstream-bridge.mjs";
import { createSellerSync } from "./seller-sync.mjs";
import { createUpstreamPuller } from "./upstream-puller.mjs";

function createDefaultLogger() {
  return {
    info(payload) {
      console.log(JSON.stringify({ level: "info", ts: new Date().toISOString(), ...payload }));
    },
    warn(payload) {
      console.warn(JSON.stringify({ level: "warn", ts: new Date().toISOString(), ...payload }));
    },
    error(payload) {
      console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), ...payload }));
    },
    debug() {},
  };
}

export function createFollowSellBridge(
  rawConfig = null,
  {
    configPath = null,
    env = process.env,
    stateDir = undefined,
    fetchImpl = globalThis.fetch,
    logger = null,
    now = () => Date.now(),
  } = {},
) {
  const config = loadFollowSellConfig({
    configPath,
    overrides: rawConfig,
    env,
    ...(stateDir ? { stateDir } : {}),
  });

  const activeLogger = logger || createDefaultLogger();
  const guard = createFollowSellGuard(config, { fetchImpl, logger: activeLogger });
  const hubClient = createHubSlotClient(config, { fetchImpl });

  const downstream = createDownstreamBridge(config, {
    guard,
    hubClient,
    logger: activeLogger,
    now,
  });

  const sellerSync = createSellerSync(config, {
    guard,
    hubClient,
    logger: activeLogger,
    now,
  });

  const upstream = createUpstreamPuller(config, {
    guard,
    hubClient,
    logger: activeLogger,
    now,
  });

  function start() {
    if (!guard.isEnabled()) {
      return {
        started: false,
        skipped: true,
        reason: "integration_disabled",
        downstream: { started: false, skipped: true, reason: "integration_disabled" },
        seller_sync: { started: false, skipped: true, reason: "integration_disabled" },
        upstream: { started: false, skipped: true, reason: "integration_disabled" },
      };
    }

    const d = downstream.start();
    const s = sellerSync.start();
    const u = upstream.start();
    return {
      started: Boolean(d.started || s.started || u.started),
      skipped: false,
      downstream: d,
      seller_sync: s,
      upstream: u,
    };
  }

  function stop() {
    downstream.stop();
    sellerSync.stop();
    upstream.stop();
    return { stopped: true };
  }

  /**
   * 一键切回纯自研模式总开关：
   * - 设为 false 时立即停止所有定时轮询，后续一切调用直接返回 { skipped: true, reason: "integration_disabled" }
   */
  function setEnabled(nextEnabled) {
    const enabled = guard.setEnabled(nextEnabled);
    if (!enabled) {
      stop();
    }
    return { enabled };
  }

  async function runOnce() {
    if (!guard.isEnabled()) {
      return {
        ok: true,
        skipped: true,
        reason: "integration_disabled",
        downstream: { ok: true, skipped: true, reason: "integration_disabled" },
        seller_sync: { ok: true, skipped: true, reason: "integration_disabled" },
        upstream: { ok: true, skipped: true, reason: "integration_disabled" },
      };
    }

    const downstreamResult = await downstream.syncOnce();
    const sellerSyncResult = await sellerSync.syncOnce();
    const upstreamResult = await upstream.pullOnce();

    return {
      ok: Boolean(downstreamResult.ok && sellerSyncResult.ok && upstreamResult.ok),
      skipped: false,
      downstream: downstreamResult,
      seller_sync: sellerSyncResult,
      upstream: upstreamResult,
    };
  }

  function getStatus() {
    return {
      enabled: guard.isEnabled(),
      follow_sell_base_url: guard.getBaseUrl(),
      hub_base_url: hubClient.baseUrl,
      allowed_routes: guard.allowedRoutes,
      downstream: downstream.getStateSnapshot(),
      seller_sync: sellerSync.getStateSnapshot(),
      upstream: upstream.getStatus(),
    };
  }

  return {
    config,
    guard,
    hubClient,
    downstream,
    sellerSync,
    upstream,
    start,
    stop,
    setEnabled,
    runOnce,
    getStatus,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const onceMode = process.argv.includes("--once");
  const bridge = createFollowSellBridge();
  if (onceMode) {
    bridge
      .runOnce()
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exitCode = res.ok ? 0 : 1;
      })
      .catch((err) => {
        console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
        process.exitCode = 1;
      });
  } else {
    const started = bridge.start();
    console.log(JSON.stringify({ event: "follow_sell_bridge_boot", ...started }, null, 2));
    const shutdown = () => {
      bridge.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
}
