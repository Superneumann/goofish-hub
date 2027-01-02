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

function readClampedInteger(env, keys, fallback, { min = 0, max = 16 } = {}) {
  const value = readString(env, keys, null);
  if (value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, parsed));
}

function readNumber(env, keys, fallback, { min = -Infinity, max = Infinity } = {}) {
  const value = readString(env, keys, null);
  if (value === null) {
    return fallback;
  }
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
    return parsed;
  }
  return fallback;
}

function readCsvList(env, keys, fallback = null) {
  const value = readString(env, keys, null);
  if (value === null) {
    return fallback;
  }
  const parts = value
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : fallback;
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

function resolveStorageBackend(candidate) {
  const normalized = typeof candidate === "string" ? candidate.trim().toLowerCase() : "";
  if (normalized === "" || normalized === "file") {
    return "file";
  }
  if (normalized === "sqlite") {
    return "sqlite";
  }
  throw new Error(`INVALID_CONFIG: storage.backend 仅允许 file 或 sqlite（当前值: ${candidate}）`);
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

  const dataDir = path.resolve(readString(source, ["XIANYU_HUB_DATA_DIR", "HUB_DATA_DIR"], "data/hub"));
  const storageBackend = resolveStorageBackend(
    readString(source, ["XY_STORAGE_BACKEND", "XIANYU_STORAGE_BACKEND"], "file"),
  );
  const rawSqlitePath = readString(source, ["XY_STORAGE_SQLITE_PATH", "XIANYU_STORAGE_SQLITE_PATH"], "");
  const sqlitePath = rawSqlitePath ? path.resolve(rawSqlitePath) : path.join(dataDir, "snapshots.sqlite");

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
    dataDir,
    storage: {
      backend: storageBackend,
      sqlitePath,
    },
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
      detailPerHour: readInteger(source, ["XY_GUARD_DETAIL_PER_HOUR"], 10, { min: 1, max: 500 }),
      detailPerDay: readInteger(source, ["XY_GUARD_DETAIL_PER_DAY"], 45, { min: 1, max: 5000 }),
      listPerHour: readInteger(source, ["XY_GUARD_LIST_PER_HOUR"], 20, { min: 1, max: 500 }),
      listPerDay: readInteger(source, ["XY_GUARD_LIST_PER_DAY"], 120, { min: 1, max: 5000 }),
      probeTtlSec: readInteger(source, ["XY_GUARD_PROBE_TTL_SEC"], 300, { min: 10, max: 3600 }),
      maxIngestBatch: readInteger(source, ["XY_GUARD_MAX_INGEST_BATCH"], 200, { min: 1, max: 1000 }),
      maxFutureDriftMs: readInteger(source, ["XY_INGEST_MAX_FUTURE_DRIFT_MS"], 300000, { min: 1000, max: 86400000 }),
      batchIdCacheMax: readInteger(source, ["XY_INGEST_BATCH_CACHE_MAX"], 2000, { min: 1, max: 50000 }),
      batchIdCacheTtlMs: readInteger(source, ["XY_INGEST_BATCH_CACHE_TTL_MS"], 600000, { min: 1000, max: 86400000 }),
      dedupeWindowMinutes: readInteger(source, ["XY_DEDUPE_WINDOW_MIN"], 30, { min: 1, max: 1440 }),
      sellerEgressId: readString(source, ["XY_GUARD_SELLER_EGRESS_ID"], "egress-seller-default"),
      monitorEgressId: readString(source, ["XY_GUARD_MONITOR_EGRESS_ID"], "egress-monitor-default"),
      pacing: {
        tiers: [
          {
            weight: 0.7,
            minMs: readInteger(source, ["XY_GUARD_PACING_FAST_MIN_MS"], 6000, { min: 0, max: 300000 }),
            maxMs: readInteger(source, ["XY_GUARD_PACING_FAST_MAX_MS"], 14000, { min: 0, max: 300000 }),
          },
          {
            weight: 0.2,
            minMs: readInteger(source, ["XY_GUARD_PACING_MID_MIN_MS"], 15000, { min: 0, max: 300000 }),
            maxMs: readInteger(source, ["XY_GUARD_PACING_MID_MAX_MS"], 28000, { min: 0, max: 300000 }),
          },
          {
            weight: 0.1,
            minMs: readInteger(source, ["XY_GUARD_PACING_SLOW_MIN_MS"], 45000, { min: 0, max: 600000 }),
            maxMs: readInteger(source, ["XY_GUARD_PACING_SLOW_MAX_MS"], 90000, { min: 0, max: 600000 }),
          },
        ],
      },
      burst: {
        enabled: readBoolean(source, ["XY_GUARD_BURST_ENABLED"], true),
        listMin: readInteger(source, ["XY_GUARD_BURST_LIST_MIN"], 8, { min: 1, max: 500 }),
        listMax: readInteger(source, ["XY_GUARD_BURST_LIST_MAX"], 15, { min: 1, max: 500 }),
        detailMin: readInteger(source, ["XY_GUARD_BURST_DETAIL_MIN"], 2, { min: 1, max: 500 }),
        detailMax: readInteger(source, ["XY_GUARD_BURST_DETAIL_MAX"], 4, { min: 1, max: 500 }),
        cooldownMinMs:
          readInteger(source, ["XY_GUARD_BURST_COOLDOWN_MIN_SEC"], 25 * 60, { min: 1, max: 86400 }) * 1000,
        cooldownMaxMs:
          readInteger(source, ["XY_GUARD_BURST_COOLDOWN_MAX_SEC"], 45 * 60, { min: 1, max: 86400 }) * 1000,
      },
      quietWindow: {
        enabled: readBoolean(source, ["XY_GUARD_QUIET_ENABLED"], true),
        startHour: readInteger(source, ["XY_GUARD_QUIET_START_HOUR"], 1, { min: 0, max: 23 }),
        endHour: readInteger(source, ["XY_GUARD_QUIET_END_HOUR"], 7, { min: 0, max: 23 }),
        mode: readString(source, ["XY_GUARD_QUIET_MODE"], "pause"),
        quarterMultiplier: readInteger(source, ["XY_GUARD_QUIET_QUARTER_MULTIPLIER"], 4, { min: 1, max: 24 }),
        timezoneOffsetMin:
          readString(source, ["XY_GUARD_QUIET_TZ_OFFSET_MIN"], null) !== null
            ? readInteger(source, ["XY_GUARD_QUIET_TZ_OFFSET_MIN"], 0, { min: -720, max: 840 })
            : null,
        enforceInGuard: readBoolean(source, ["XY_GUARD_QUIET_ENFORCE_IN_GUARD"], false),
      },
      polling: {
        intervalsMs: {
          new: readInteger(source, ["XY_POLL_NEW_MIN"], 30, { min: 1, max: 1440 }) * 60 * 1000,
          hot: readInteger(source, ["XY_POLL_HOT_MIN"], 60, { min: 1, max: 1440 }) * 60 * 1000,
          warm: readInteger(source, ["XY_POLL_WARM_MIN"], 120, { min: 1, max: 1440 }) * 60 * 1000,
          cold: readInteger(source, ["XY_POLL_COLD_MIN"], 240, { min: 1, max: 1440 }) * 60 * 1000,
          zeroGrowth: readInteger(source, ["XY_POLL_ZERO_GROWTH_HOURS"], 24, { min: 1, max: 168 }) * 3600 * 1000,
        },
        newAgeHours: readInteger(source, ["XY_POLL_NEW_AGE_HOURS"], 24, { min: 1, max: 168 }),
        hotMinWantDelta24: readInteger(source, ["XY_POLL_HOT_MIN_WANT_DELTA24"], 5, { min: 1, max: 1000 }),
        hotMinBrowseDelta24: readInteger(source, ["XY_POLL_HOT_MIN_BROWSE_DELTA24"], 50, { min: 1, max: 10000 }),
        warmMinWantDelta24: readInteger(source, ["XY_POLL_WARM_MIN_WANT_DELTA24"], 1, { min: 0, max: 1000 }),
        warmMinBrowseDelta24: readInteger(source, ["XY_POLL_WARM_MIN_BROWSE_DELTA24"], 10, { min: 0, max: 10000 }),
        zeroGrowthDemoteHours: readInteger(source, ["XY_POLL_ZERO_GROWTH_DEMOTE_HOURS"], 48, { min: 1, max: 720 }),
        zombieArchiveHours: readInteger(source, ["XY_POLL_ZOMBIE_ARCHIVE_HOURS"], 168, { min: 24, max: 2160 }),
      },
    },
    trends: {
      indexFlushDebounceMs: readInteger(source, ["XY_TRENDS_FLUSH_DEBOUNCE_MS"], 2000, { min: 0, max: 60000 }),
      // 以下选品与共振阈值均为初始经验值，待实测校准
      storeMedian: {
        baselineLookbackDays: readInteger(source, ["XY_TRENDS_BASELINE_LOOKBACK_DAYS"], 14, { min: 1, max: 90 }),
        minStoreSamples: readInteger(source, ["XY_TRENDS_MIN_STORE_SAMPLES"], 5, { min: 1, max: 100 }),
        ratioThreshold: readNumber(source, ["XY_TRENDS_BREAKOUT_RATIO"], 2.0, { min: 1.0, max: 20.0 }),
        minBreakoutDelta: readInteger(source, ["XY_TRENDS_MIN_BREAKOUT_DELTA"], 5, { min: 1, max: 1000 }),
        maxStaleHours: readInteger(source, ["XY_TRENDS_STORE_MEDIAN_MAX_STALE_HOURS"], 96, { min: 1, max: 720 }),
      },
      resonance: {
        windowHours: readInteger(source, ["XY_RESONANCE_WINDOW_HOURS"], 48, { min: 1, max: 336 }),
        jaccardMin: readNumber(source, ["XY_RESONANCE_JACCARD_MIN"], 0.45, { min: 0.05, max: 1.0 }),
        priceDiffMax: readNumber(source, ["XY_RESONANCE_PRICE_DIFF_MAX"], 0.25, { min: 0.0, max: 1.0 }),
        minSellers: readInteger(source, ["XY_RESONANCE_MIN_SELLERS"], 2, { min: 2, max: 50 }),
        stopWords: readCsvList(source, ["XY_RESONANCE_STOP_WORDS"], null),
        imageMaxHamming: readClampedInteger(source, ["XY_RESONANCE_IMAGE_MAX_HAMMING"], 6, { min: 0, max: 16 }),
      },
    },
    selection: {
      // 以下双层池与 80/20 主动采集配额参数均为初始经验值，待实测校准
      candidateLookbackDays: readInteger(source, ["XY_CANDIDATE_LOOKBACK_DAYS"], 7, { min: 1, max: 90 }),
      minHotItems: readInteger(source, ["XY_CANDIDATE_MIN_HOT_ITEMS"], 2, { min: 1, max: 50 }),
      hotWantThreshold: readInteger(source, ["XY_CANDIDATE_HOT_WANT_THRESHOLD"], 20, { min: 1, max: 10000 }),
      radarEnabled: readBoolean(source, ["XY_RADAR_ENABLED"], true),
      radarDefaultMaxPages: readInteger(source, ["XY_RADAR_MAX_PAGES"], 2, { min: 1, max: 10 }),
      sellerListMaxPages: readInteger(source, ["XY_SELLER_LIST_MAX_PAGES"], 3, { min: 1, max: 10 }),
      dispatchQuota: {
        starSellerRatio: readNumber(source, ["XY_DISPATCH_STAR_RATIO"], 0.8, { min: 0.0, max: 1.0 }),
        searchRadarRatio: readNumber(source, ["XY_DISPATCH_RADAR_RATIO"], 0.2, { min: 0.0, max: 1.0 }),
        detailFunnelRatio: readNumber(source, ["XY_DISPATCH_DETAIL_FUNNEL_RATIO"], 0.05, { min: 0.0, max: 1.0 }),
      },
    },
  };
}

export { LOOPBACK_HOST, DEFAULT_PORT };
