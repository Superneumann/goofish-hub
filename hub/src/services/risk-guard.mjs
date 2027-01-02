import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const STATE_NAMESPACE = "risk_guard";
const EGRESS_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const COOLDOWN_HISTORY_MS = 7 * DAY_MS;
const MAX_RECENT_EVENTS = 50;
const MAX_EVENT_LOG = 500;
const PROTECTED_NEVER_RESTART = ["ydisks_seller_engine"];

export const RISK_CODE_RE = /(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i;
export const BACKOFF_HOURS = [1, 6, 24];

export const DEFAULT_PACING_CONFIG = {
  tiers: [
    { weight: 0.7, minMs: 6000, maxMs: 14000 },
    { weight: 0.2, minMs: 15000, maxMs: 28000 },
    { weight: 0.1, minMs: 45000, maxMs: 90000 },
  ],
};

export const DEFAULT_BURST_CONFIG = {
  enabled: true,
  listMin: 8,
  listMax: 15,
  detailMin: 3,
  detailMax: 5,
  cooldownMinMs: 25 * 60 * 1000,
  cooldownMaxMs: 45 * 60 * 1000,
};

export const DEFAULT_QUIET_WINDOW_CONFIG = {
  enabled: true,
  startHour: 1,
  endHour: 7,
  mode: "pause",
  quarterMultiplier: 4,
  timezoneOffsetMin: null,
  enforceInGuard: false,
};

function clampUnitRandom(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 0.999999999;
  return n;
}

/**
 * 外置可配置的非均匀人味节拍采样（默认 70% 6~14s / 20% 15~28s / 10% 45~90s）
 * 支持注入确定性 randomImpl 以便单测。
 */
export function sampleHumanDelayMs({ pacing = DEFAULT_PACING_CONFIG, randomImpl = Math.random } = {}) {
  const rawTiers =
    pacing && typeof pacing === "object" && Array.isArray(pacing.tiers) && pacing.tiers.length > 0
      ? pacing.tiers
      : DEFAULT_PACING_CONFIG.tiers;
  const tiers = rawTiers
    .filter(
      (t) =>
        t &&
        typeof t === "object" &&
        Number.isFinite(t.weight) &&
        t.weight > 0 &&
        Number.isFinite(t.minMs) &&
        Number.isFinite(t.maxMs) &&
        t.maxMs >= t.minMs,
    );
  const activeTiers = tiers.length > 0 ? tiers : DEFAULT_PACING_CONFIG.tiers;
  const totalWeight = activeTiers.reduce((acc, t) => acc + t.weight, 0);
  const roll = clampUnitRandom(typeof randomImpl === "function" ? randomImpl() : Math.random()) * totalWeight;

  let cursor = 0;
  for (const tier of activeTiers) {
    const end = cursor + tier.weight;
    if (roll < end || tier === activeTiers[activeTiers.length - 1]) {
      const frac = tier.weight > 0 ? Math.min(1, Math.max(0, (roll - cursor) / tier.weight)) : 0;
      return Math.round(tier.minMs + frac * (tier.maxMs - tier.minMs));
    }
    cursor = end;
  }
  return activeTiers[0].minMs;
}

/**
 * 评估凌晨休眠窗（默认 01:00–07:00，支持 pause 休眠 / quarter 降频至 1/4 / off 关闭）
 */
export function evaluateQuietWindow(nowMs = Date.now(), quietConfig = DEFAULT_QUIET_WINDOW_CONFIG) {
  const cfg = { ...DEFAULT_QUIET_WINDOW_CONFIG, ...(quietConfig && typeof quietConfig === "object" ? quietConfig : {}) };
  const mode = typeof cfg.mode === "string" ? cfg.mode.trim().toLowerCase() : "pause";
  if (!cfg.enabled || mode === "off") {
    return { inQuietWindow: false, allowed: true, mode, intervalMultiplier: 1, reason: null };
  }

  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  const hour = Number.isFinite(cfg.timezoneOffsetMin)
    ? new Date(ts + cfg.timezoneOffsetMin * 60_000).getUTCHours()
    : new Date(ts).getHours();

  const startHour = Number.isInteger(cfg.startHour) ? cfg.startHour : 1;
  const endHour = Number.isInteger(cfg.endHour) ? cfg.endHour : 7;
  const inWindow =
    startHour === endHour
      ? false
      : startHour < endHour
        ? hour >= startHour && hour < endHour
        : hour >= startHour || hour < endHour;

  if (!inWindow) {
    return { inQuietWindow: false, allowed: true, mode, intervalMultiplier: 1, reason: null };
  }

  if (mode === "quarter") {
    const mult = Number.isFinite(cfg.quarterMultiplier) && cfg.quarterMultiplier > 0 ? cfg.quarterMultiplier : 4;
    return {
      inQuietWindow: true,
      allowed: true,
      mode: "quarter",
      intervalMultiplier: mult,
      reason: "QUIET_HOURS_QUARTER",
    };
  }

  return {
    inQuietWindow: true,
    allowed: false,
    mode: "pause",
    intervalMultiplier: Infinity,
    reason: "QUIET_HOURS_PAUSED",
  };
}

function sampleIntRange(minVal, maxVal, randomImpl) {
  const lo = Math.max(1, Math.trunc(Number(minVal) || 1));
  const hi = Math.max(lo, Math.trunc(Number(maxVal) || lo));
  if (lo === hi) return lo;
  const r = clampUnitRandom(typeof randomImpl === "function" ? randomImpl() : Math.random());
  return lo + Math.floor(r * (hi - lo + 1));
}

function sampleMsRange(minMs, maxMs, randomImpl) {
  const lo = Math.max(1000, Math.trunc(Number(minMs) || 1000));
  const hi = Math.max(lo, Math.trunc(Number(maxMs) || lo));
  if (lo === hi) return lo;
  const r = clampUnitRandom(typeof randomImpl === "function" ? randomImpl() : Math.random());
  return Math.round(lo + r * (hi - lo));
}

function emptyBurstState() {
  return {
    burst_count: 0,
    list_burst_count: 0,
    detail_burst_count: 0,
    list_limit: null,
    detail_limit: null,
    cooldown_until: null,
    last_task_at: null,
  };
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function parseIpv4(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const parts = raw.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

function expandIpv6(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim().toLowerCase();
  if (!value.includes(":")) {
    return null;
  }
  let zoneStripped = value.split("%")[0];
  if (zoneStripped.includes(".")) {
    const lastColon = zoneStripped.lastIndexOf(":");
    if (lastColon === -1) {
      return null;
    }
    const tail = parseIpv4(zoneStripped.slice(lastColon + 1));
    if (!tail) {
      return null;
    }
    const high = ((tail[0] << 8) | tail[1]).toString(16);
    const low = ((tail[2] << 8) | tail[3]).toString(16);
    zoneStripped = `${zoneStripped.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = zoneStripped.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parseGroup = (group) => {
    if (group === "") {
      return [];
    }
    return group.split(":");
  };
  const left = parseGroup(halves[0]);
  const right = halves.length === 2 ? parseGroup(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) {
    return null;
  }
  const normalized = [];
  for (const part of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) {
      return null;
    }
    normalized.push(parseInt(part, 16).toString(16));
  }
  return normalized;
}

function normalizeIp(ip) {
  if (typeof ip !== "string") {
    return "";
  }
  const trimmed = ip.trim().toLowerCase();
  if (trimmed === "") {
    return "";
  }
  if (trimmed.includes(":")) {
    const expanded = expandIpv6(trimmed);
    if (!expanded) {
      return "";
    }
    if (
      expanded.slice(0, 5).every((group) => group === "0") &&
      expanded[5] === "ffff"
    ) {
      const high = parseInt(expanded[6], 16);
      const low = parseInt(expanded[7], 16);
      return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return expanded.join(":");
  }
  const octets = parseIpv4(trimmed);
  return octets ? octets.join(".") : "";
}

export function computePausedScopes(state) {
  const globalGuard =
    state && typeof state === "object" &&
    state.global_guard && typeof state.global_guard === "object"
      ? state.global_guard
      : {};
  const entries =
    state && typeof state === "object" &&
    state.egress_ledger && typeof state.egress_ledger === "object"
      ? Object.values(state.egress_ledger)
      : [];
  const allPaused =
    globalGuard.kill_switch === true ||
    globalGuard.circuit_state === "FAIL_CLOSED";
  const linkBlocked = entries.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry.health_status === "OPEN_MANUAL" ||
        entry.health_status === "COOLDOWN"),
  );
  const monitorBlocked = allPaused || linkBlocked;
  return {
    monitor_crawl: monitorBlocked,
    ext_auto_refresh: monitorBlocked,
    draft_publish: monitorBlocked,
    rate_followup: allPaused,
    auto_pricing: allPaused,
  };
}

export function maskIp(ip) {
  if (typeof ip !== "string") {
    return "unknown";
  }
  const trimmed = ip.trim();
  if (trimmed === "") {
    return "unknown";
  }
  if (trimmed.includes(":")) {
    const expanded = expandIpv6(trimmed);
    if (!expanded) {
      return "unknown";
    }
    if (
      expanded.slice(0, 5).every((group) => group === "0") &&
      expanded[5] === "ffff"
    ) {
      const high = parseInt(expanded[6], 16);
      return `${high >> 8}.${high & 255}.*.*`;
    }
    return `${expanded[0]}:${expanded[1]}:*:*`;
  }
  const octets = parseIpv4(trimmed);
  if (!octets) {
    return "unknown";
  }
  return `${octets[0]}.${octets[1]}.*.*`;
}

function hashIp(ip, salt) {
  return crypto.createHash("sha256").update(`${salt}:${normalizeIp(ip)}`).digest("hex");
}

function toFiniteNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const FORBIDDEN_EGRESS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function toOptionalFiniteNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function truncateString(value, maxLength) {
  if (typeof value !== "string") {
    return "";
  }
  return value.slice(0, maxLength);
}

function emptyCounters() {
  return { success: 0, fail: 0, risk_hit: 0, detail_reads: 0, list_reads: 0 };
}

function createEgressEntry(egressId) {
  return {
    egress_id: egressId,
    health_status: "UNKNOWN",
    isolation_ok: false,
    requires_ip_isolation: true,
    requires_manual_ack: false,
    cooldown_until: null,
    post_cooldown_ok_streak: 0,
    public_ip_masked: "unknown",
    public_ip_hash: null,
    backoff: { level: 0, last_risk_at: null, last_cooldown_until: null },
    burst: emptyBurstState(),
    timestamps: { detail: [], list: [] },
    pending_leases: {},
    cooldown_history: [],
    counters: { window_1h: emptyCounters(), window_24h: emptyCounters() },
    event_log: [],
    meta: {},
    last_probed_at: null,
    updated_at: null,
  };
}

export function createRiskGuardService({
  store,
  config = {},
  dataDir,
  trendsService = null,
  nowImpl = () => Date.now(),
  randomImpl = () => Math.random(),
} = {}) {
  if (
    !store ||
    typeof store.readState !== "function" ||
    typeof store.updateState !== "function"
  ) {
    throw new TypeError("createRiskGuardService requires store.readState and store.updateState");
  }

  const guardConfig = config && typeof config === "object" && config.guard ? config.guard : {};
  const configuredSalt = isNonEmptyString(guardConfig.ipHashSalt)
    ? guardConfig.ipHashSalt
    : "";
  const policy = {
    detail_per_hour: toFiniteNumber(guardConfig.detailPerHour) || 15,
    detail_per_day: toFiniteNumber(guardConfig.detailPerDay) || 45,
    list_per_hour: toFiniteNumber(guardConfig.listPerHour) || 20,
    list_per_day: toFiniteNumber(guardConfig.listPerDay) || 120,
    probe_ttl_sec: toFiniteNumber(guardConfig.probeTtlSec) || 300,
    lease_ttl_ms: toFiniteNumber(guardConfig.leaseTtlMs) || 600000,
    max_ingest_batch: toFiniteNumber(guardConfig.maxIngestBatch) || 200,
  };
  const pacingPolicy =
    guardConfig.pacing && typeof guardConfig.pacing === "object"
      ? guardConfig.pacing
      : DEFAULT_PACING_CONFIG;
  const rawBurst = guardConfig.burst && typeof guardConfig.burst === "object" ? guardConfig.burst : {};
  const burstPolicy = {
    enabled: rawBurst.enabled !== undefined ? Boolean(rawBurst.enabled) : DEFAULT_BURST_CONFIG.enabled,
    listMin: Math.max(1, toFiniteNumber(rawBurst.listMin) || DEFAULT_BURST_CONFIG.listMin),
    listMax: Math.max(1, toFiniteNumber(rawBurst.listMax) || DEFAULT_BURST_CONFIG.listMax),
    detailMin: Math.max(1, toFiniteNumber(rawBurst.detailMin) || DEFAULT_BURST_CONFIG.detailMin),
    detailMax: Math.max(1, toFiniteNumber(rawBurst.detailMax) || DEFAULT_BURST_CONFIG.detailMax),
    cooldownMinMs: Math.max(1000, toFiniteNumber(rawBurst.cooldownMinMs) || DEFAULT_BURST_CONFIG.cooldownMinMs),
    cooldownMaxMs: Math.max(1000, toFiniteNumber(rawBurst.cooldownMaxMs) || DEFAULT_BURST_CONFIG.cooldownMaxMs),
  };
  const rawQuiet =
    guardConfig.quietWindow && typeof guardConfig.quietWindow === "object"
      ? guardConfig.quietWindow
      : {};
  const quietPolicy = { ...DEFAULT_QUIET_WINDOW_CONFIG, ...rawQuiet };
  const resolvedDataDir = isNonEmptyString(dataDir) ? path.resolve(dataDir) : null;

  function nowMs() {
    const value = Number(nowImpl());
    return Number.isFinite(value) ? value : Date.now();
  }

  function requireEgressId(egressId) {
    if (!isNonEmptyString(egressId) || !EGRESS_ID_RE.test(egressId)) {
      throw httpError("invalid egressId", 400);
    }
  }

  function initialState() {
    return {
      schema_version: 1,
      updated_at: null,
      ip_hash_salt: "",
      policy: { ...policy },
      global_guard: {
        kill_switch: false,
        kill_reason: null,
        kill_triggered_at: null,
        circuit_state: "CLOSED",
        protected_never_restart: [...PROTECTED_NEVER_RESTART],
      },
      host_network: {
        direct_public_ip_masked: "unknown",
        direct_public_ip_hash: null,
        last_probed_at: null,
        probe_ok: false,
      },
      egress_ledger: {},
      recent_events: [],
    };
  }

  function normalizeState(raw) {
    const base = initialState();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return base;
    }
    const state = { ...base, ...raw };
    state.policy = { ...policy };
    state.global_guard = {
      ...base.global_guard,
      ...(raw.global_guard && typeof raw.global_guard === "object" ? raw.global_guard : {}),
      protected_never_restart: [...PROTECTED_NEVER_RESTART],
    };
    state.host_network = {
      ...base.host_network,
      ...(raw.host_network && typeof raw.host_network === "object" ? raw.host_network : {}),
    };
    const rawLedger =
      raw.egress_ledger && typeof raw.egress_ledger === "object" && !Array.isArray(raw.egress_ledger)
        ? raw.egress_ledger
        : {};
    const filteredLedger = {};
    for (const [key, value] of Object.entries(rawLedger)) {
      if (FORBIDDEN_EGRESS_KEYS.has(key)) {
        continue;
      }
      filteredLedger[key] = value;
    }
    state.egress_ledger = filteredLedger;
    state.recent_events = Array.isArray(raw.recent_events) ? raw.recent_events : [];
    return state;
  }

  function ensureSalt(state) {
    if (!configuredSalt && !isNonEmptyString(state.ip_hash_salt)) {
      state.ip_hash_salt = crypto.randomBytes(16).toString("hex");
    }
    return configuredSalt || state.ip_hash_salt;
  }

  function currentSaltOf(state) {
    return configuredSalt || (isNonEmptyString(state.ip_hash_salt) ? state.ip_hash_salt : "");
  }

  function ensureEgress(state, egressId) {
    if (FORBIDDEN_EGRESS_KEYS.has(egressId)) {
      throw httpError("invalid_egress_id", 400);
    }
    let entry = hasOwn(state.egress_ledger, egressId) ? state.egress_ledger[egressId] : null;
    if (!entry || typeof entry !== "object") {
      entry = createEgressEntry(egressId);
      state.egress_ledger[egressId] = entry;
    }
    if (!entry.backoff || typeof entry.backoff !== "object") {
      entry.backoff = { level: 0, last_risk_at: null, last_cooldown_until: null };
    }
    if (!entry.burst || typeof entry.burst !== "object") {
      entry.burst = emptyBurstState();
    } else {
      entry.burst = {
        burst_count: Number.isInteger(entry.burst.burst_count) && entry.burst.burst_count >= 0 ? entry.burst.burst_count : 0,
        list_burst_count:
          Number.isInteger(entry.burst.list_burst_count) && entry.burst.list_burst_count >= 0
            ? entry.burst.list_burst_count
            : 0,
        detail_burst_count:
          Number.isInteger(entry.burst.detail_burst_count) && entry.burst.detail_burst_count >= 0
            ? entry.burst.detail_burst_count
            : 0,
        list_limit:
          Number.isInteger(entry.burst.list_limit) && entry.burst.list_limit > 0
            ? entry.burst.list_limit
            : null,
        detail_limit:
          Number.isInteger(entry.burst.detail_limit) && entry.burst.detail_limit > 0
            ? entry.burst.detail_limit
            : null,
        cooldown_until: Number.isFinite(entry.burst.cooldown_until) ? entry.burst.cooldown_until : null,
        last_task_at: Number.isFinite(entry.burst.last_task_at) ? entry.burst.last_task_at : null,
      };
    }
    if (!entry.timestamps || typeof entry.timestamps !== "object") {
      entry.timestamps = { detail: [], list: [] };
    }
    if (!Array.isArray(entry.timestamps.detail)) {
      entry.timestamps.detail = [];
    }
    if (!Array.isArray(entry.timestamps.list)) {
      entry.timestamps.list = [];
    }
    if (!entry.counters || typeof entry.counters !== "object") {
      entry.counters = { window_1h: emptyCounters(), window_24h: emptyCounters() };
    }
    if (!Array.isArray(entry.event_log)) {
      entry.event_log = [];
    }
    if (!entry.pending_leases || typeof entry.pending_leases !== "object" || Array.isArray(entry.pending_leases)) {
      entry.pending_leases = {};
    }
    if (!Array.isArray(entry.cooldown_history)) {
      entry.cooldown_history = [];
    }
    if (typeof entry.last_probed_at !== "string") {
      entry.last_probed_at = null;
    }
    if (!entry.meta || typeof entry.meta !== "object" || Array.isArray(entry.meta)) {
      entry.meta = {};
    }
    if (typeof entry.requires_ip_isolation !== "boolean") {
      entry.requires_ip_isolation = true;
    }
    if (typeof entry.isolation_ok !== "boolean") {
      entry.isolation_ok = false;
    }
    if (typeof entry.requires_manual_ack !== "boolean") {
      entry.requires_manual_ack = false;
    }
    if (typeof entry.post_cooldown_ok_streak !== "number") {
      entry.post_cooldown_ok_streak = 0;
    }
    if (typeof entry.health_status !== "string") {
      entry.health_status = "UNKNOWN";
    }
    return entry;
  }

  function trimEgressWindows(entry, now) {
    const dayCutoff = now - DAY_MS;
    const hourCutoff = now - HOUR_MS;
    const detail = entry.timestamps.detail.filter((ts) => Number.isFinite(ts) && ts > dayCutoff);
    const list = entry.timestamps.list.filter((ts) => Number.isFinite(ts) && ts > dayCutoff);
    entry.timestamps.detail = detail;
    entry.timestamps.list = list;
    const log = entry.event_log.filter((ev) => ev && Number.isFinite(ev.ts) && ev.ts > dayCutoff);
    entry.event_log = log.slice(Math.max(log.length - MAX_EVENT_LOG, 0));

    const pending = entry.pending_leases && typeof entry.pending_leases === "object" ? entry.pending_leases : {};
    for (const leaseId of Object.keys(pending)) {
      const lease = pending[leaseId];
      if (!lease || !Number.isFinite(lease.expires_at) || lease.expires_at <= now) {
        delete pending[leaseId];
      }
    }
    entry.pending_leases = pending;

    const historyCutoff = now - COOLDOWN_HISTORY_MS;
    entry.cooldown_history = (Array.isArray(entry.cooldown_history) ? entry.cooldown_history : []).filter(
      (rec) => {
        if (!rec || !Number.isFinite(rec.from)) {
          return false;
        }
        const end = Number.isFinite(rec.to) ? rec.to : rec.from;
        return Math.max(rec.from, end) > historyCutoff;
      },
    );

    const pendingList = Object.values(pending);
    const pendingDetailHour = pendingList.filter(
      (lease) => lease.action !== "list" && Number.isFinite(lease.ts) && lease.ts > hourCutoff,
    ).length;
    const pendingDetailDay = pendingList.filter(
      (lease) => lease.action !== "list" && Number.isFinite(lease.ts) && lease.ts > dayCutoff,
    ).length;
    const pendingListHour = pendingList.filter(
      (lease) => lease.action === "list" && Number.isFinite(lease.ts) && lease.ts > hourCutoff,
    ).length;
    const pendingListDay = pendingList.filter(
      (lease) => lease.action === "list" && Number.isFinite(lease.ts) && lease.ts > dayCutoff,
    ).length;

    const windowCounters = (cutoff) => {
      const counters = emptyCounters();
      for (const ev of entry.event_log) {
        if (!Number.isFinite(ev.ts) || ev.ts <= cutoff) {
          continue;
        }
        if (ev.outcome === "cancel" || ev.cancelled === true) {
          continue;
        }
        if (ev.outcome === "success") {
          counters.success += 1;
        }
        if (ev.outcome === "fail") {
          counters.fail += 1;
        }
        if (ev.risk_hit) {
          counters.risk_hit += 1;
        }
        if (ev.action === "list") {
          counters.list_reads += 1;
        } else {
          counters.detail_reads += 1;
        }
      }
      return counters;
    };

    entry.counters = {
      window_1h: windowCounters(hourCutoff),
      window_24h: windowCounters(dayCutoff),
    };
    return {
      detailHour: detail.filter((ts) => ts > hourCutoff).length + pendingDetailHour,
      detailDay: detail.length + pendingDetailDay,
      listHour: list.filter((ts) => ts > hourCutoff).length + pendingListHour,
      listDay: list.length + pendingListDay,
    };
  }

  function computeCircuitState(state) {
    if (state.global_guard.kill_switch) {
      return "KILL_SWITCH";
    }
    const entries = Object.values(state.egress_ledger);
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (entry.health_status === "FAIL_CLOSED") {
        return "FAIL_CLOSED";
      }
      if (
        entry.requires_ip_isolation !== false &&
        entry.isolation_ok !== true &&
        entry.health_status !== "UNKNOWN"
      ) {
        return "FAIL_CLOSED";
      }
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (entry.health_status === "COOLDOWN" || entry.health_status === "OPEN_MANUAL") {
        return "COOLDOWN";
      }
    }
    return "CLOSED";
  }

  function recomputeGlobalState(state) {
    state.global_guard.circuit_state = computeCircuitState(state);
    return state.global_guard;
  }

  function pushRecentEvent(state, now, event) {
    const record = { ts: now, ...event };
    state.recent_events.push(record);
    if (state.recent_events.length > MAX_RECENT_EVENTS) {
      state.recent_events = state.recent_events.slice(
        state.recent_events.length - MAX_RECENT_EVENTS,
      );
    }
  }

  function sanitizeEgress(entry) {
    const burst = entry.burst && typeof entry.burst === "object" ? entry.burst : emptyBurstState();
    return {
      egress_id: entry.egress_id,
      health_status: entry.health_status,
      isolation_ok: entry.isolation_ok,
      requires_ip_isolation: entry.requires_ip_isolation,
      requires_manual_ack: entry.requires_manual_ack,
      cooldown_until: entry.cooldown_until,
      burst_cooldown_until: burst.cooldown_until ?? null,
      burst_count: burst.burst_count ?? 0,
      last_task_at: burst.last_task_at ?? null,
      burst: {
        burst_count: burst.burst_count ?? 0,
        list_burst_count: burst.list_burst_count ?? 0,
        detail_burst_count: burst.detail_burst_count ?? 0,
        list_limit: burst.list_limit ?? null,
        detail_limit: burst.detail_limit ?? null,
        cooldown_until: burst.cooldown_until ?? null,
        last_task_at: burst.last_task_at ?? null,
      },
      post_cooldown_ok_streak: entry.post_cooldown_ok_streak,
      public_ip_masked: entry.public_ip_masked,
      public_ip_hash: entry.public_ip_hash,
      backoff: {
        level: entry.backoff?.level ?? 0,
        last_risk_at: entry.backoff?.last_risk_at ?? null,
        last_cooldown_until: entry.backoff?.last_cooldown_until ?? null,
      },
      counters: entry.counters,
      pending_leases_count: Object.keys(entry.pending_leases || {}).length,
      meta: entry.meta,
      updated_at: entry.updated_at,
    };
  }

  function buildPermitDelay() {
    return sampleHumanDelayMs({ pacing: pacingPolicy, randomImpl });
  }

  function resetExpiredBurst(entry, now) {
    if (!entry.burst || typeof entry.burst !== "object") {
      entry.burst = emptyBurstState();
      return;
    }
    if (typeof entry.burst.cooldown_until === "number" && entry.burst.cooldown_until <= now) {
      entry.burst.burst_count = 0;
      entry.burst.list_burst_count = 0;
      entry.burst.detail_burst_count = 0;
      entry.burst.list_limit = null;
      entry.burst.detail_limit = null;
      entry.burst.cooldown_until = null;
    }
  }

  async function getOverview() {
    const raw = await store.readState(STATE_NAMESPACE, initialState());
    const state = structuredClone(normalizeState(raw));
    const now = nowMs();
    for (const entry of Object.values(state.egress_ledger)) {
      if (entry && typeof entry === "object") {
        trimEgressWindows(entry, now);
      }
    }
    recomputeGlobalState(state);
    const ledger = {};
    for (const [id, entry] of Object.entries(state.egress_ledger || {})) {
      if (entry && typeof entry === "object") {
        ledger[id] = sanitizeEgress(entry);
      }
    }
    return {
      schema_version: state.schema_version ?? 1,
      updated_at: state.updated_at ?? null,
      policy: { ...state.policy },
      global_guard: {
        kill_switch: Boolean(state.global_guard.kill_switch),
        kill_reason: state.global_guard.kill_reason ?? null,
        kill_triggered_at: state.global_guard.kill_triggered_at ?? null,
        circuit_state: state.global_guard.circuit_state,
        protected_never_restart: [...PROTECTED_NEVER_RESTART],
      },
      host_network: { ...state.host_network },
      egress_ledger: ledger,
      paused_scopes: computePausedScopes(state),
      recent_events: Array.isArray(state.recent_events)
        ? state.recent_events.slice(Math.max(state.recent_events.length - MAX_RECENT_EVENTS, 0))
        : [],
    };
  }

  async function updateHostProbe({ publicIp, ok = true } = {}) {
    const state = await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        const salt = ensureSalt(next);
        const now = nowMs();
        const hasIp = normalizeIp(publicIp) !== "";
        const probeOk = Boolean(ok) && normalizeIp(publicIp) !== "";
        const newHostHash = hasIp ? hashIp(publicIp, salt) : null;
        next.host_network = {
          direct_public_ip_masked: hasIp ? maskIp(publicIp) : "unknown",
          direct_public_ip_hash: newHostHash,
          last_probed_at: new Date(now).toISOString(),
          probe_ok: probeOk,
        };
        pushRecentEvent(next, now, {
          type: "HOST_PROBE",
          ok: probeOk,
          direct_public_ip_masked: next.host_network.direct_public_ip_masked,
        });

        for (const [id, rawEntry] of Object.entries(next.egress_ledger)) {
          if (!rawEntry || typeof rawEntry !== "object") {
            continue;
          }
          const entry = ensureEgress(next, id);
          if (entry.requires_ip_isolation === false) {
            continue;
          }
          if (!probeOk || !newHostHash) {
            const prevIsolation = entry.isolation_ok;
            const prevStatus = entry.health_status;
            entry.isolation_ok = false;
            if (entry.health_status !== "OPEN_MANUAL" && entry.health_status !== "COOLDOWN") {
              entry.health_status = "FAIL_CLOSED";
            }
            if (prevIsolation !== entry.isolation_ok || prevStatus !== entry.health_status) {
              entry.updated_at = new Date(now).toISOString();
              pushRecentEvent(next, now, {
                type: "HOST_PROBE_REQUIRED",
                egress_id: id,
              });
            }
          } else if (entry.public_ip_hash && entry.public_ip_hash === newHostHash) {
            const prevIsolation = entry.isolation_ok;
            const prevStatus = entry.health_status;
            entry.isolation_ok = false;
            if (entry.health_status !== "OPEN_MANUAL" && entry.health_status !== "COOLDOWN") {
              entry.health_status = "FAIL_CLOSED";
            }
            if (prevIsolation !== entry.isolation_ok || prevStatus !== entry.health_status) {
              entry.updated_at = new Date(now).toISOString();
              pushRecentEvent(next, now, {
                type: "IP_ISOLATION_VIOLATION",
                egress_id: id,
                public_ip_masked: entry.public_ip_masked,
              });
            }
          }
        }

        recomputeGlobalState(next);
        next.updated_at = new Date(now).toISOString();
        return next;
      },
      initialState(),
    );
    return { ...state.host_network };
  }

  async function updateEgressProbe({ egressId, ok, publicIp, meta = {} } = {}) {
    requireEgressId(egressId);
    const state = await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        const salt = ensureSalt(next);
        const now = nowMs();
        const entry = ensureEgress(next, egressId);
        const hasValidIp = normalizeIp(publicIp) !== "";
        const probeOk = Boolean(ok) && normalizeIp(publicIp) !== "";
        const ipHash = hasValidIp ? hashIp(publicIp, salt) : null;
        const hostProbeOk = next.host_network.probe_ok === true;
        const hostHash = next.host_network.direct_public_ip_hash;
        const requiresIsolation = entry.requires_ip_isolation !== false;
        const overlapsHost = Boolean(ipHash && hostHash && ipHash === hostHash);

        entry.public_ip_masked = hasValidIp ? maskIp(publicIp) : "unknown";
        entry.public_ip_hash = ipHash;
        entry.last_probed_at = new Date(now).toISOString();
        let safeMeta = {};
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          let serialized = null;
          try {
            serialized = JSON.stringify(meta);
          } catch (error) {
            serialized = null;
          }
          if (typeof serialized === "string" && serialized.length <= 4096) {
            safeMeta = { ...meta };
          } else {
            safeMeta = { truncated: true };
          }
        }
        entry.meta = safeMeta;
        entry.updated_at = new Date(now).toISOString();

        const markFailClosed = () => {
          entry.isolation_ok = false;
          if (entry.health_status !== "OPEN_MANUAL" && entry.health_status !== "COOLDOWN") {
            entry.health_status = "FAIL_CLOSED";
          }
        };

        if (!probeOk) {
          markFailClosed();
        } else if (requiresIsolation && (!hostProbeOk || !hostHash)) {
          markFailClosed();
          pushRecentEvent(next, now, {
            type: "HOST_PROBE_REQUIRED",
            egress_id: egressId,
          });
        } else if (overlapsHost && requiresIsolation) {
          markFailClosed();
          pushRecentEvent(next, now, {
            type: "IP_ISOLATION_VIOLATION",
            egress_id: egressId,
            public_ip_masked: entry.public_ip_masked,
          });
        } else {
          entry.isolation_ok = true;
          const holdsState =
            entry.health_status === "OPEN_MANUAL" ||
            entry.health_status === "COOLDOWN" ||
            entry.requires_manual_ack === true ||
            (typeof entry.cooldown_until === "number" && entry.cooldown_until > now);
          if (!holdsState) {
            entry.health_status = "HEALTHY";
          }
        }

        pushRecentEvent(next, now, {
          type: "EGRESS_PROBE",
          egress_id: egressId,
          ok: probeOk,
          isolation_ok: entry.isolation_ok,
          health_status: entry.health_status,
        });
        recomputeGlobalState(next);
        next.updated_at = new Date(now).toISOString();
        return next;
      },
      initialState(),
    );
    return sanitizeEgress(state.egress_ledger[egressId]);
  }

  function isProbeFresh(state, entry, now) {
    if (entry.requires_ip_isolation === false) {
      return true;
    }
    const host = state.host_network || {};
    if (host.probe_ok !== true) {
      return false;
    }
    if (typeof host.last_probed_at !== "string" || typeof entry.last_probed_at !== "string") {
      return false;
    }
    const hostTs = Date.parse(host.last_probed_at);
    const egressTs = Date.parse(entry.last_probed_at);
    if (!Number.isFinite(hostTs) || !Number.isFinite(egressTs)) {
      return false;
    }
    const ttlMs = (toFiniteNumber(state.policy.probe_ttl_sec) || 300) * 1000;
    const hostAge = now - hostTs;
    const egressAge = now - egressTs;
    return hostAge >= -5000 && hostAge <= ttlMs && egressAge >= -5000 && egressAge <= ttlMs;
  }

  function evaluatePermit(state, egressId, entry, normalizedAction, now) {
    if (state.global_guard.kill_switch) {
      return { allowed: false, reason: "GLOBAL_KILL_SWITCH", retry_after_sec: 3600 };
    }
    if (
      !entry ||
      entry.health_status === "FAIL_CLOSED" ||
      (entry.requires_ip_isolation !== false && !entry.isolation_ok)
    ) {
      return {
        allowed: false,
        reason: "EGRESS_FAIL_CLOSED_OR_UNISOLATED",
        retry_after_sec: 600,
      };
    }
    if (!isProbeFresh(state, entry, now)) {
      return { allowed: false, reason: "PROBE_STALE_OR_MISSING", retry_after_sec: 60 };
    }
    if (entry.health_status === "OPEN_MANUAL" || entry.requires_manual_ack === true) {
      return { allowed: false, reason: "OPEN_MANUAL_ACK_REQUIRED", retry_after_sec: 86400 };
    }
    if (typeof entry.cooldown_until === "number" && entry.cooldown_until > now) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.cooldown_until - now) / 1000));
      return { allowed: false, reason: "COOLDOWN_ACTIVE", retry_after_sec: retryAfterSec };
    }

    const counts = trimEgressWindows(entry, now);
    const policyNow = state.policy;
    let reason = null;
    if (normalizedAction === "list") {
      if (counts.listHour >= policyNow.list_per_hour) {
        reason = "LIST_HOURLY_QUOTA_EXCEEDED";
      } else if (counts.listDay >= policyNow.list_per_day) {
        reason = "LIST_DAILY_QUOTA_EXCEEDED";
      }
    } else {
      if (counts.detailHour >= policyNow.detail_per_hour) {
        reason = "DETAIL_HOURLY_QUOTA_EXCEEDED";
      } else if (counts.detailDay >= policyNow.detail_per_day) {
        reason = "DETAIL_DAILY_QUOTA_EXCEEDED";
      }
    }
    if (reason) {
      return { allowed: false, reason, retry_after_sec: 600 };
    }
    if (burstPolicy.enabled && entry.burst && typeof entry.burst.cooldown_until === "number" && entry.burst.cooldown_until > now) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.burst.cooldown_until - now) / 1000));
      return {
        allowed: false,
        reason: "BURST_COOLDOWN_ACTIVE",
        retry_after_sec: retryAfterSec,
        cooldown_until: entry.burst.cooldown_until,
      };
    }
    if (quietPolicy.enforceInGuard === true) {
      const qw = evaluateQuietWindow(now, quietPolicy);
      if (!qw.allowed) {
        return { allowed: false, reason: qw.reason || "QUIET_HOURS_PAUSED", retry_after_sec: 3600 };
      }
    }
    return {
      allowed: true,
      counts,
      remainingDetailToday: Math.max(0, policyNow.detail_per_day - counts.detailDay),
    };
  }

  async function checkPermit({ egressId, exitId, action = "detail", reserve = false } = {}) {
    const resolvedEgressId = egressId !== undefined ? egressId : exitId;
    requireEgressId(resolvedEgressId);
    const normalizedAction = action === "list" ? "list" : "detail";
    const doReserve = reserve === true;

    if (!doReserve) {
      const raw = await store.readState(STATE_NAMESPACE, initialState());
      const state = structuredClone(normalizeState(raw));
      const now = nowMs();
      for (const entry of Object.values(state.egress_ledger)) {
        if (entry && typeof entry === "object") {
          trimEgressWindows(entry, now);
        }
      }
      recomputeGlobalState(state);
      const entry =
        !FORBIDDEN_EGRESS_KEYS.has(resolvedEgressId) && hasOwn(state.egress_ledger, resolvedEgressId)
          ? state.egress_ledger[resolvedEgressId]
          : null;
      const verdict = evaluatePermit(state, resolvedEgressId, entry, normalizedAction, now);
      if (!verdict.allowed) {
        return verdict;
      }
      return {
        allowed: true,
        suggested_delay_ms: buildPermitDelay(),
        remaining_detail_today: verdict.remainingDetailToday,
      };
    }

    let result = null;
    await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        ensureSalt(next);
        const now = nowMs();
        for (const item of Object.values(next.egress_ledger)) {
          if (item && typeof item === "object") {
            trimEgressWindows(item, now);
          }
        }
        recomputeGlobalState(next);
        const entry =
          !FORBIDDEN_EGRESS_KEYS.has(resolvedEgressId) && hasOwn(next.egress_ledger, resolvedEgressId)
            ? ensureEgress(next, resolvedEgressId)
            : null;
        if (entry) {
          resetExpiredBurst(entry, now);
        }
        const verdict = evaluatePermit(next, resolvedEgressId, entry, normalizedAction, now);
        if (!verdict.allowed) {
          result = verdict;
          return next;
        }
        const leaseId = `lease-${crypto.randomBytes(12).toString("hex")}`;
        const leaseTtlMs = toFiniteNumber(next.policy.lease_ttl_ms) || 600000;
        if (!entry.pending_leases || typeof entry.pending_leases !== "object") {
          entry.pending_leases = {};
        }
        entry.pending_leases[leaseId] = {
          action: normalizedAction,
          ts: now,
          expires_at: now + leaseTtlMs,
        };
        const reservedIncrement = normalizedAction === "detail" ? 1 : 0;
        const remainingAfter = Math.max(
          0,
          next.policy.detail_per_day - (verdict.counts.detailDay + reservedIncrement),
        );
        entry.updated_at = new Date(now).toISOString();
        next.updated_at = new Date(now).toISOString();
        result = {
          allowed: true,
          lease_id: leaseId,
          suggested_delay_ms: buildPermitDelay(),
          remaining_detail_today: remainingAfter,
        };
        return next;
      },
      initialState(),
    );
    return result;
  }

  function closeCooldownHistory(entry, now) {
    if (!Array.isArray(entry.cooldown_history)) {
      entry.cooldown_history = [];
    }
    for (const rec of entry.cooldown_history) {
      if (rec && Number.isFinite(rec.to) && rec.to > now) {
        rec.to = now;
      }
    }
  }

  async function reportOutcome({ egressId, exitId, source = "unknown", action = "detail", outcome = "success", riskCode = null, leaseId = null } = {}) {
    const resolvedEgressId = egressId !== undefined ? egressId : exitId;
    requireEgressId(resolvedEgressId);
    const normalizedAction = action === "list" ? "list" : "detail";
    const normalizedOutcome = typeof outcome === "string" && outcome !== "" ? outcome : "success";
    const state = await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        ensureSalt(next);
        const now = nowMs();
        const entry = ensureEgress(next, resolvedEgressId);
        trimEgressWindows(entry, now);

        const hasHardRiskCode = RISK_CODE_RE.test(String(riskCode || ""));
        if (normalizedOutcome === "cancel" && !hasHardRiskCode) {
          if (isNonEmptyString(leaseId) && hasOwn(entry.pending_leases, leaseId)) {
            delete entry.pending_leases[leaseId];
          }
          entry.event_log.push({
            ts: now,
            action: normalizedAction,
            outcome: "cancel",
            cancelled: true,
            risk_hit: false,
            source: String(source || "unknown").slice(0, 64),
          });
          if (entry.event_log.length > MAX_EVENT_LOG) {
            entry.event_log = entry.event_log.slice(entry.event_log.length - MAX_EVENT_LOG);
          }
          entry.updated_at = new Date(now).toISOString();
          pushRecentEvent(next, now, {
            type: "OUTCOME",
            egress_id: resolvedEgressId,
            source: String(source || "unknown").slice(0, 64),
            action: normalizedAction,
            outcome: "cancel",
            risk_hit: false,
          });
          recomputeGlobalState(next);
          next.updated_at = new Date(now).toISOString();
          return next;
        }

        const isRisk =
          normalizedOutcome === "risk_hit" || RISK_CODE_RE.test(String(riskCode || ""));

        if (isNonEmptyString(leaseId) && hasOwn(entry.pending_leases, leaseId)) {
          delete entry.pending_leases[leaseId];
        }
        const bucket = normalizedAction === "list" ? entry.timestamps.list : entry.timestamps.detail;
        bucket.push(now);
        entry.event_log.push({
          ts: now,
          action: normalizedAction,
          outcome: normalizedOutcome,
          risk_hit: isRisk,
          source: String(source || "unknown").slice(0, 64),
        });
        if (entry.event_log.length > MAX_EVENT_LOG) {
          entry.event_log = entry.event_log.slice(entry.event_log.length - MAX_EVENT_LOG);
        }
        trimEgressWindows(entry, now);

        // 按 exit_id 独立统计连发次数与持久化批次休眠（仅作用于主动采集派发/回执，不计入被动旁路）
        if (burstPolicy.enabled && String(source || "") !== "ext_passive") {
          resetExpiredBurst(entry, now);
          const hasActiveBurstCooldown =
            typeof entry.burst.cooldown_until === "number" && entry.burst.cooldown_until > now;
          if (
            !hasActiveBurstCooldown &&
            entry.burst.last_task_at !== null &&
            now - entry.burst.last_task_at >= burstPolicy.cooldownMinMs
          ) {
            entry.burst = emptyBurstState();
          }
          if (entry.burst.list_limit === null) {
            entry.burst.list_limit = sampleIntRange(burstPolicy.listMin, burstPolicy.listMax, randomImpl);
          }
          if (entry.burst.detail_limit === null) {
            entry.burst.detail_limit = sampleIntRange(burstPolicy.detailMin, burstPolicy.detailMax, randomImpl);
          }
          entry.burst.burst_count += 1;
          if (normalizedAction === "list") {
            entry.burst.list_burst_count += 1;
          } else {
            entry.burst.detail_burst_count += 1;
          }
          entry.burst.last_task_at = now;

          const hitBurstLimit =
            (normalizedAction === "list" && entry.burst.list_burst_count >= entry.burst.list_limit) ||
            (normalizedAction !== "list" && entry.burst.detail_burst_count >= entry.burst.detail_limit);
          if (hitBurstLimit) {
            const restMs = sampleMsRange(burstPolicy.cooldownMinMs, burstPolicy.cooldownMaxMs, randomImpl);
            const until = now + restMs;
            if (entry.burst.cooldown_until === null || until > entry.burst.cooldown_until) {
              entry.burst.cooldown_until = until;
            }
            pushRecentEvent(next, now, {
              type: "BURST_COOLDOWN",
              egress_id: resolvedEgressId,
              action: normalizedAction,
              burst_count: entry.burst.burst_count,
              cooldown_until: entry.burst.cooldown_until,
            });
          }
        }

        if (isRisk) {
          entry.post_cooldown_ok_streak = 0;
          entry.backoff.level = (Number(entry.backoff.level) || 0) + 1;
          entry.backoff.last_risk_at = new Date(now).toISOString();
          const level = entry.backoff.level;
          if (level > 3) {
            entry.requires_manual_ack = true;
            entry.cooldown_until = null;
            entry.health_status = "OPEN_MANUAL";
          } else {
            const hours = BACKOFF_HOURS[level - 1];
            entry.cooldown_until = now + hours * HOUR_MS;
            entry.backoff.last_cooldown_until = entry.cooldown_until;
            entry.health_status = "COOLDOWN";
          }
          closeCooldownHistory(entry, now);
          entry.cooldown_history.push({
            from: now,
            to: entry.cooldown_until ?? now + DAY_MS,
            level: entry.backoff.level,
            risk_code: riskCode ? String(riskCode).slice(0, 64) : null,
          });
          pushRecentEvent(next, now, {
            type: "RISK_HIT",
            egress_id: resolvedEgressId,
            source: String(source || "unknown").slice(0, 64),
            action: normalizedAction,
            risk_code: riskCode ? String(riskCode).slice(0, 64) : null,
            backoff_level: entry.backoff.level,
            health_status: entry.health_status,
          });
        } else if (normalizedOutcome === "success") {
          const cooldownPassed =
            entry.cooldown_until === null ||
            (typeof entry.cooldown_until === "number" && entry.cooldown_until <= now);
          if (
            !entry.requires_manual_ack &&
            cooldownPassed &&
            (entry.health_status === "COOLDOWN" || entry.post_cooldown_ok_streak > 0)
          ) {
            entry.post_cooldown_ok_streak += 1;
            if (entry.post_cooldown_ok_streak >= 3) {
              entry.backoff.level = 0;
              entry.cooldown_until = null;
              entry.post_cooldown_ok_streak = 0;
              entry.burst = emptyBurstState();
              const isolationSatisfied =
                entry.isolation_ok &&
                (entry.requires_ip_isolation === false || entry.isolation_ok === true);
              if (isolationSatisfied) {
                entry.health_status = "HEALTHY";
              }
              closeCooldownHistory(entry, now);
            }
          }
        }

        entry.updated_at = new Date(now).toISOString();
        pushRecentEvent(next, now, {
          type: "OUTCOME",
          egress_id: resolvedEgressId,
          source: String(source || "unknown").slice(0, 64),
          action: normalizedAction,
          outcome: normalizedOutcome,
          risk_hit: isRisk,
        });
        recomputeGlobalState(next);
        next.updated_at = new Date(now).toISOString();
        return next;
      },
      initialState(),
    );
    return sanitizeEgress(state.egress_ledger[resolvedEgressId]);
  }

  async function setKillSwitch(enabled, reason = null) {
    const state = await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        ensureSalt(next);
        const now = nowMs();
        next.global_guard.kill_switch = Boolean(enabled);
        next.global_guard.kill_reason = enabled ? (reason === null ? null : String(reason)) : null;
        next.global_guard.kill_triggered_at = enabled ? new Date(now).toISOString() : null;
        pushRecentEvent(next, now, {
          type: enabled ? "KILL_SWITCH_ON" : "KILL_SWITCH_OFF",
          reason: next.global_guard.kill_reason,
        });
        recomputeGlobalState(next);
        next.updated_at = new Date(now).toISOString();
        return next;
      },
      initialState(),
    );
    return {
      ...state.global_guard,
      protected_never_restart: [...PROTECTED_NEVER_RESTART],
    };
  }

  async function ackManualReset({ egressId, note = "", cookieUpdated = false } = {}) {
    requireEgressId(egressId);
    const normalizedCookieUpdated = Boolean(cookieUpdated);
    const state = await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        ensureSalt(next);
        const now = nowMs();
        const entry = ensureEgress(next, egressId);
        closeCooldownHistory(entry, now);
        entry.backoff = { level: 0, last_risk_at: null, last_cooldown_until: null };
        entry.burst = emptyBurstState();
        entry.requires_manual_ack = false;
        entry.cooldown_until = null;
        entry.post_cooldown_ok_streak = 0;
        entry.health_status = entry.isolation_ok ? "HEALTHY" : "UNKNOWN";
        entry.updated_at = new Date(now).toISOString();
        pushRecentEvent(next, now, {
          type: "ACK_MANUAL_RESET",
          egress_id: egressId,
          note: typeof note === "string" ? note.slice(0, 200) : "",
          cookie_updated: normalizedCookieUpdated,
          health_status: entry.health_status,
        });
        recomputeGlobalState(next);
        next.updated_at = new Date(now).toISOString();
        return next;
      },
      initialState(),
    );
    return sanitizeEgress(state.egress_ledger[egressId]);
  }

  async function recordPassiveSnapshots({
    items = [],
    source = "ext_passive",
    egressId = "egress-ext-passive",
    maxBatch,
  } = {}) {
    if (!Array.isArray(items)) {
      throw httpError("items must be an array", 400);
    }
    const configuredMax = toFiniteNumber(maxBatch) || policy.max_ingest_batch;
    if (items.length > configuredMax) {
      throw httpError(`items exceed maxBatch (${configuredMax})`, 400);
    }
    const now = nowMs();
    const month = new Date(now);
    const year = month.getUTCFullYear();
    const monthPart = String(month.getUTCMonth() + 1).padStart(2, "0");
    const batchSource = typeof source === "string" && source.trim() !== "" ? source : "ext_passive";
    const batchEgress =
      typeof egressId === "string" && egressId.trim() !== "" ? egressId.trim() : "egress-ext-passive";
    requireEgressId(batchEgress);

    const records = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const rawItemId = item.item_id;
      if (typeof rawItemId !== "string") {
        continue;
      }
      const itemId = rawItemId.trim();
      if (itemId === "" || itemId.length > 64) {
        continue;
      }
      const minTs = Date.UTC(2020, 0, 1);
      const maxTs = now + 86400_000;
      const tsValue =
        Number.isFinite(item.ts) && item.ts >= minTs && item.ts <= maxTs ? item.ts : now;
      records.push({
        ts: tsValue,
        source: batchSource,
        egress_id: batchEgress,
        item_id: itemId,
        title: truncateString(typeof item.title === "string" ? item.title : "", 80),
        price: toOptionalFiniteNumber(item.price),
        wantCnt: toOptionalFiniteNumber(item.wantCnt),
        wantRaw: typeof item.wantRaw === "string" ? truncateString(item.wantRaw, 64) : null,
        approx_capped: Boolean(item.approx_capped),
        browseCnt: toOptionalFiniteNumber(item.browseCnt),
        status: truncateString(typeof item.status === "string" ? item.status : "", 32),
        publish_or_polish_ts: toOptionalFiniteNumber(item.publish_or_polish_ts),
      });
    }

    if (
      trendsService &&
      typeof trendsService === "object" &&
      typeof trendsService.ingestSnapshots === "function"
    ) {
      const cooldownWindows = await getCooldownWindows(batchEgress);
      const res = await trendsService.ingestSnapshots({
        egressId: batchEgress,
        source: batchSource,
        action: "list",
        items: records,
        cooldownWindows,
        nowMs: now,
      });
      const written = Number(res && res.written) || 0;
      const deduped = Number(res && res.deduped) || 0;
      return { ingested: written + deduped, written, deduped };
    }

    if (records.length > 0 && resolvedDataDir) {
      const trendsDir = path.join(resolvedDataDir, "trends");
      const filePath = path.join(trendsDir, `snapshots-${year}-${monthPart}.ndjson`);
      await fs.mkdir(trendsDir, { recursive: true });
      const payload = records.map((record) => `${JSON.stringify(record)}\n`).join("");
      await fs.appendFile(filePath, payload, "utf8");
    }

    return { ingested: records.length };
  }

  async function extendLease({ egressId, leaseId, extendMs, nowMs: nowOverride } = {}) {
    requireEgressId(egressId);
    if (!isNonEmptyString(leaseId)) {
      throw httpError("invalid leaseId", 400);
    }
    let result = { ok: true, extended: false, expires_at: null };
    await store.updateState(
      STATE_NAMESPACE,
      (raw) => {
        const next = normalizeState(raw);
        const now = Number.isFinite(nowOverride) ? nowOverride : nowMs();
        if (FORBIDDEN_EGRESS_KEYS.has(egressId) || !hasOwn(next.egress_ledger, egressId)) {
          result = { ok: true, extended: false, expires_at: null };
          return next;
        }
        const entry = ensureEgress(next, egressId);
        const lease =
          entry.pending_leases && hasOwn(entry.pending_leases, leaseId)
            ? entry.pending_leases[leaseId]
            : null;
        if (!lease || typeof lease !== "object") {
          result = { ok: true, extended: false, expires_at: null };
          return next;
        }
        const previousExpires = Number.isFinite(lease.expires_at) ? lease.expires_at : now;
        const clampedExtend = Math.max(0, Math.min(toFiniteNumber(extendMs), 3600_000));
        lease.expires_at = Math.max(previousExpires, now + clampedExtend);
        entry.updated_at = new Date(now).toISOString();
        next.updated_at = new Date(now).toISOString();
        result = { ok: true, extended: true, expires_at: lease.expires_at };
        return next;
      },
      initialState(),
    );
    return result;
  }

  async function getCooldownWindows(egressId) {
    requireEgressId(egressId);
    const raw = await store.readState(STATE_NAMESPACE, initialState());
    const state = structuredClone(normalizeState(raw));
    const now = nowMs();
    const entry =
      !FORBIDDEN_EGRESS_KEYS.has(egressId) && hasOwn(state.egress_ledger, egressId)
        ? state.egress_ledger[egressId]
        : null;
    if (!entry || typeof entry !== "object") {
      return [];
    }
    trimEgressWindows(entry, now);
    return (Array.isArray(entry.cooldown_history) ? entry.cooldown_history : [])
      .filter((rec) => rec && Number.isFinite(rec.from) && Number.isFinite(rec.to))
      .map((rec) => ({ from: rec.from, to: rec.to }));
  }

  async function getExitPacingState(exitId) {
    requireEgressId(exitId);
    const raw = await store.readState(STATE_NAMESPACE, initialState());
    const state = structuredClone(normalizeState(raw));
    const entry =
      !FORBIDDEN_EGRESS_KEYS.has(exitId) && hasOwn(state.egress_ledger, exitId)
        ? state.egress_ledger[exitId]
        : null;
    if (!entry || typeof entry !== "object") {
      return {
        exit_id: exitId,
        ...emptyBurstState(),
        risk_cooldown_until: null,
      };
    }
    const burst = entry.burst && typeof entry.burst === "object" ? entry.burst : emptyBurstState();
    return {
      exit_id: exitId,
      burst_count: burst.burst_count ?? 0,
      list_burst_count: burst.list_burst_count ?? 0,
      detail_burst_count: burst.detail_burst_count ?? 0,
      list_limit: burst.list_limit ?? null,
      detail_limit: burst.detail_limit ?? null,
      cooldown_until: burst.cooldown_until ?? null,
      risk_cooldown_until: entry.cooldown_until ?? null,
      last_task_at: burst.last_task_at ?? null,
    };
  }

  return {
    getOverview,
    updateHostProbe,
    updateEgressProbe,
    checkPermit,
    reportOutcome,
    setKillSwitch,
    ackManualReset,
    recordPassiveSnapshots,
    extendLease,
    getCooldownWindows,
    getExitPacingState,
    _recomputeGlobalState: (state) => recomputeGlobalState(normalizeState(state)),
  };
}
