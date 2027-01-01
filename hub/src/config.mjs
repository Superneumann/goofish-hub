import path from "node:path";

const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_ALIASES = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"]);
const DEFAULT_PORT = 18780;
const DEFAULT_MONITOR_URL = "http://127.0.0.1:8000";
const DEFAULT_YDISKS_URL = "http://127.0.0.1:8080";
const DEFAULT_LLM_TIMEOUT_MS = 8000;
const DEFAULT_SOLVER_URL = "http://127.0.0.1:18781";
const DEFAULT_SOLVER_TIMEOUT_MS = 65000;
const DEFAULT_PRICING_MAX_ROUNDS = 5;
const DEFAULT_CLI_TIMEOUT_MS = 30000;

function readString(env, keys, fallback) {
  const list = Array.isArray(keys) ? keys : [keys];
  for (const key of list) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return fallback;
}

function resolveHost(candidate) {
  if (typeof candidate === "string" && LOOPBACK_ALIASES.has(candidate.trim().toLowerCase())) {
    return LOOPBACK_HOST;
  }
  return LOOPBACK_HOST;
}

function readBoolean(env, keys, fallback) {
  const value = readString(env, keys, null);
  if (value === null) {
    return fallback;
  }
  const normalized = value.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return fallback;
}

function readInteger(env, keys, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = readString(env, keys, null);
  if (value === null) {
    return fallback;
  }
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
    return parsed;
  }
  return fallback;
}

function resolveLoopbackBaseUrl(candidate, fallback, label) {
  const raw = typeof candidate === "string" && candidate.trim() !== "" ? candidate.trim() : fallback;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`INVALID_CONFIG: ${label} 必须为合法 URL（仅限 loopback）`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`INVALID_CONFIG: ${label} 仅允许 http/https 协议`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_ALIASES.has(hostname)) {
    throw new Error(`INVALID_CONFIG: ${label} 仅允许绑定 127.0.0.1 / localhost / ::1`);
  }
  return parsed.origin;
}

function resolvePort(candidate) {
  if (typeof candidate === "string" && candidate.trim() !== "") {
    const parsed = Number(candidate.trim());
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0 && candidate <= 65535) {
    return candidate;
  }
  return DEFAULT_PORT;
}

export function loadHubConfig(env = process.env) {
  const source = env && typeof env === "object" ? env : {};

  const llmBaseUrl = readString(source, ["XY_LLM_BASE_URL", "XIANYU_LLM_BASE_URL"], "");
  const llmApiKey = readString(source, ["XY_LLM_API_KEY", "XIANYU_LLM_API_KEY"], "");
  const solverBaseUrl = resolveLoopbackBaseUrl(
    readString(source, ["XY_SOLVER_BASE_URL", "XIANYU_SOLVER_BASE_URL"], DEFAULT_SOLVER_URL),
    DEFAULT_SOLVER_URL,
    "solver.baseUrl"
  );

  return {
    host: resolveHost(readString(source, ["XIANYU_HUB_HOST", "HUB_HOST"], LOOPBACK_HOST)),
    port: resolvePort(readString(source, ["XIANYU_HUB_PORT", "HUB_PORT"], "")),
    dataDir: path.resolve(readString(source, ["XIANYU_HUB_DATA_DIR", "HUB_DATA_DIR"], "data/hub")),
    nativeDir: path.resolve(readString(source, ["XIANYU_HUB_NATIVE_DIR", "HUB_NATIVE_DIR"], "runtime/native")),
    webDistDir: path.resolve(readString(source, ["XIANYU_HUB_WEB_DIST_DIR", "HUB_WEB_DIST_DIR"], "web/dist")),
    agentToken: readString(source, ["XIANYU_HUB_AGENT_TOKEN", "HUB_AGENT_TOKEN"], ""),
    webhookSecret: readString(source, ["XIANYU_HUB_WEBHOOK_SECRET", "HUB_WEBHOOK_SECRET"], ""),
    monitorUrl: readString(source, ["XIANYU_MONITOR_URL", "HUB_MONITOR_URL"], DEFAULT_MONITOR_URL),
    ydisksUrl: readString(source, ["XIANYU_YDISKS_URL", "HUB_YDISKS_URL"], DEFAULT_YDISKS_URL),
    llm: {
      baseUrl: llmBaseUrl,
      apiKey: llmApiKey,
      model: readString(source, ["XY_LLM_MODEL", "XIANYU_LLM_MODEL"], ""),
      timeoutMs: readInteger(source, ["XY_LLM_TIMEOUT_MS", "XIANYU_LLM_TIMEOUT_MS"], DEFAULT_LLM_TIMEOUT_MS, { min: 1 }),
      available: llmBaseUrl !== "" && llmApiKey !== "",
    },
    pricing: {
      enabled: readBoolean(source, ["XY_PRICING_ENABLED"], false),
      rulesPath: path.resolve(readString(source, ["XY_PRICING_RULES_PATH"], "data/hub/pricing-rules.json")),
      maxRounds: readInteger(source, ["XY_PRICING_MAX_ROUNDS"], DEFAULT_PRICING_MAX_ROUNDS, { min: 1 }),
      llmFallbackToRule: readBoolean(source, ["XY_PRICING_LLM_FALLBACK_TO_RULE"], true),
    },
    ops: {
      rateFollowupEnabled: readBoolean(source, ["XY_RATE_FOLLOWUP_ENABLED"], false),
      rateFollowupDryRun: readBoolean(source, ["XY_RATE_FOLLOWUP_DRY_RUN"], true),
      rateFollowupCooldownSec: readInteger(source, ["XY_RATE_FOLLOWUP_COOLDOWN_SEC"], 0, { min: 0 }),
      ydisksApiToken: readString(source, ["XY_YDISKS_API_TOKEN"], ""),
      alertWebhookUrl: readString(source, ["XY_ALERT_WEBHOOK_URL"], ""),
    },
    solver: {
      baseUrl: solverBaseUrl,
      secret: readString(source, ["XY_SLIDER_REMOTE_SECRET"], ""),
      timeoutMs: readInteger(source, ["XY_SOLVER_TIMEOUT_MS"], DEFAULT_SOLVER_TIMEOUT_MS, { min: 1 }),
    },
    listing: {
      goofishBin: readString(source, ["XY_GOOFISH_BIN"], ""),
      livePublishEnabled: readBoolean(source, ["XY_LISTING_LIVE_PUBLISH_ENABLED"], false),
      cliTimeoutMs: readInteger(source, ["XY_LISTING_CLI_TIMEOUT_MS"], DEFAULT_CLI_TIMEOUT_MS, { min: 1 }),
    },
    guard: {
      ingestToken: readString(source, ["XY_INGEST_TOKEN"], ""),
      hubToken: readString(source, ["XY_HUB_TOKEN", "XIANYU_HUB_AGENT_TOKEN"], ""),
      ipHashSalt: readString(source, ["XY_GUARD_IP_HASH_SALT"], ""),
      detailPerHour: readInteger(source, ["XY_GUARD_DETAIL_PER_HOUR"], 15, { min: 1, max: 500 }),
      detailPerDay: readInteger(source, ["XY_GUARD_DETAIL_PER_DAY"], 45, { min: 1, max: 5000 }),
      listPerHour: readInteger(source, ["XY_GUARD_LIST_PER_HOUR"], 20, { min: 1, max: 500 }),
      listPerDay: readInteger(source, ["XY_GUARD_LIST_PER_DAY"], 120, { min: 1, max: 5000 }),
      probeTtlSec: readInteger(source, ["XY_GUARD_PROBE_TTL_SEC"], 300, { min: 10, max: 3600 }),
      maxIngestBatch: readInteger(source, ["XY_GUARD_MAX_INGEST_BATCH"], 200, { min: 1, max: 1000 }),
      sellerEgressId: readString(source, ["XY_GUARD_SELLER_EGRESS_ID"], "egress-seller-default"),
      monitorEgressId: readString(source, ["XY_GUARD_MONITOR_EGRESS_ID"], "egress-monitor-default"),
    },
    trends: {
      indexFlushDebounceMs: readInteger(source, ["XY_TRENDS_FLUSH_DEBOUNCE_MS"], 2000, { min: 0, max: 60000 }),
    },
  };
}

export { LOOPBACK_HOST, DEFAULT_PORT };
