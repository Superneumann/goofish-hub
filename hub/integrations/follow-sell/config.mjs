/**
 * hub/integrations/follow-sell/config.mjs
 * 外置配置加载器（零外部依赖 ESM）
 * - 默认 follow_sell.enabled = false（一键切回纯自研安全默认值）
 * - Hub Token 仅通过环境变量（XY_HUB_TOKEN / XIANYU_HUB_AGENT_TOKEN）或未入库本地配置注入，绝不落入仓库模板
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CONFIG = Object.freeze({
  hub: Object.freeze({
    base_url: "http://127.0.0.1:18780",
    ingest_path: "/api/ingest/batch",
    ranking_path: "/api/v1/trends/ranking",
    marks_path: "/api/v1/trends/marks",
    star_sellers_path: "/api/v1/sellers/star",
    timeout_ms: 10000,
  }),
  follow_sell: Object.freeze({
    enabled: false,
    upstream_pull_enabled: false,
    downstream_push_enabled: true,
    seller_sync_enabled: true,
    base_url: "http://127.0.0.1:8600",
    timeout_ms: 15000,
    downstream: Object.freeze({
      tab: "rising",
      view: null,
      category: null,
      min_score: 60,
      min_price: null,
      max_price: null,
      limit: 20,
      pinned_only: false,
      tag: "hub-bridge",
      mark_action: "adopt",
      mark_reason: "pushed_to_follow_sell",
      poll_interval_ms: 300000,
    }),
    seller_sync: Object.freeze({
      category: null,
      interval_sec: 120,
      max_scroll: 3,
      backoff_base_ms: 30000,
      backoff_max_ms: 600000,
      poll_interval_ms: 300000,
    }),
    upstream: Object.freeze({
      poll_interval_ms: 300000,
      batch_size: 200,
    }),
  }),
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function parseBoolEnv(env, keys, fallback) {
  for (const key of keys) {
    const raw = env?.[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const norm = raw.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(norm)) return true;
    if (["0", "false", "no", "off"].includes(norm)) return false;
  }
  return fallback;
}

function parseStringEnv(env, keys, fallback) {
  for (const key of keys) {
    const raw = env?.[key];
    if (typeof raw === "string" && raw.trim() !== "") {
      return raw.trim();
    }
  }
  return fallback;
}

function parseNumberEnv(env, keys, fallback) {
  for (const key of keys) {
    const raw = env?.[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function readJsonFileIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`INVALID_CONFIG_FILE: ${filePath} 必须为 JSON 对象`);
  }
  return parsed;
}

/**
 * 合并默认配置、本地配置文件（可选）、显式覆盖项与环境变量
 */
export function loadFollowSellConfig({
  configPath = null,
  overrides = null,
  env = process.env,
  stateDir = MODULE_DIR,
} = {}) {
  const defaultLocalPath = path.join(MODULE_DIR, "config.local.json");
  const resolvedConfigPath = configPath ?? (fs.existsSync(defaultLocalPath) ? defaultLocalPath : null);
  const fileCfg = readJsonFileIfExists(resolvedConfigPath);
  const ov = isPlainObject(overrides) ? overrides : {};

  const fileHub = isPlainObject(fileCfg.hub) ? fileCfg.hub : {};
  const ovHub = isPlainObject(ov.hub) ? ov.hub : {};
  const fileFs = isPlainObject(fileCfg.follow_sell) ? fileCfg.follow_sell : {};
  const ovFs = isPlainObject(ov.follow_sell) ? ov.follow_sell : {};

  const fileDownstream = isPlainObject(fileFs.downstream) ? fileFs.downstream : {};
  const ovDownstream = isPlainObject(ovFs.downstream) ? ovFs.downstream : {};
  const fileSellerSync = isPlainObject(fileFs.seller_sync) ? fileFs.seller_sync : {};
  const ovSellerSync = isPlainObject(ovFs.seller_sync) ? ovFs.seller_sync : {};
  const fileUpstream = isPlainObject(fileFs.upstream) ? fileFs.upstream : {};
  const ovUpstream = isPlainObject(ovFs.upstream) ? ovFs.upstream : {};

  const hubToken = parseStringEnv(
    env,
    ["XY_HUB_TOKEN", "XIANYU_HUB_AGENT_TOKEN", "HUB_AGENT_TOKEN"],
    typeof ovHub.token === "string"
      ? ovHub.token
      : typeof fileHub.token === "string"
        ? fileHub.token
        : "",
  );

  const ingestToken = parseStringEnv(
    env,
    ["XY_INGEST_TOKEN"],
    typeof ovHub.ingest_token === "string"
      ? ovHub.ingest_token
      : typeof fileHub.ingest_token === "string"
        ? fileHub.ingest_token
        : "",
  );

  const merged = {
    stateDir: path.resolve(stateDir),
    hub: {
      ...DEFAULT_CONFIG.hub,
      ...fileHub,
      ...ovHub,
      base_url: parseStringEnv(
        env,
        ["XY_HUB_BASE_URL"],
        ovHub.base_url ?? fileHub.base_url ?? DEFAULT_CONFIG.hub.base_url,
      ),
      token: hubToken,
      ingest_token: ingestToken,
    },
    follow_sell: {
      ...DEFAULT_CONFIG.follow_sell,
      ...fileFs,
      ...ovFs,
      enabled: parseBoolEnv(
        env,
        ["XY_FOLLOW_SELL_ENABLED"],
        ovFs.enabled ?? fileFs.enabled ?? DEFAULT_CONFIG.follow_sell.enabled,
      ),
      upstream_pull_enabled: parseBoolEnv(
        env,
        ["XY_FOLLOW_SELL_UPSTREAM_PULL_ENABLED"],
        ovFs.upstream_pull_enabled ??
          fileFs.upstream_pull_enabled ??
          DEFAULT_CONFIG.follow_sell.upstream_pull_enabled,
      ),
      downstream_push_enabled: parseBoolEnv(
        env,
        ["XY_FOLLOW_SELL_DOWNSTREAM_PUSH_ENABLED"],
        ovFs.downstream_push_enabled ??
          fileFs.downstream_push_enabled ??
          DEFAULT_CONFIG.follow_sell.downstream_push_enabled,
      ),
      seller_sync_enabled: parseBoolEnv(
        env,
        ["XY_FOLLOW_SELL_SELLER_SYNC_ENABLED"],
        ovFs.seller_sync_enabled ??
          fileFs.seller_sync_enabled ??
          DEFAULT_CONFIG.follow_sell.seller_sync_enabled,
      ),
      base_url: parseStringEnv(
        env,
        ["XY_FOLLOW_SELL_BASE_URL"],
        ovFs.base_url ?? fileFs.base_url ?? DEFAULT_CONFIG.follow_sell.base_url,
      ),
      timeout_ms: parseNumberEnv(
        env,
        ["XY_FOLLOW_SELL_TIMEOUT_MS"],
        ovFs.timeout_ms ?? fileFs.timeout_ms ?? DEFAULT_CONFIG.follow_sell.timeout_ms,
      ),
      downstream: {
        ...DEFAULT_CONFIG.follow_sell.downstream,
        ...fileDownstream,
        ...ovDownstream,
      },
      seller_sync: {
        ...DEFAULT_CONFIG.follow_sell.seller_sync,
        ...fileSellerSync,
        ...ovSellerSync,
      },
      upstream: {
        ...DEFAULT_CONFIG.follow_sell.upstream,
        ...fileUpstream,
        ...ovUpstream,
      },
    },
  };

  return merged;
}
