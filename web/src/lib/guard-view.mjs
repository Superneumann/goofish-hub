const BACKOFF_LEVEL_LABELS = {
  1: "L1: 1h",
  2: "L2: 6h",
  3: "L3: 24h",
};

const SCOPE_ORDER = [
  "monitor_crawl",
  "ext_auto_refresh",
  "draft_publish",
  "rate_followup",
  "auto_pricing",
];

const SCOPE_META = {
  monitor_crawl: "监控采集",
  ext_auto_refresh: "扩展自动刷新",
  draft_publish: "草稿发布",
  rate_followup: "评后跟进",
  auto_pricing: "自动议价",
};

const LINK_SCOPES = ["monitor_crawl", "ext_auto_refresh", "draft_publish"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toText(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return typeof value === "string" ? value : String(value);
}

function escapeHtml(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return toText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeEgressList(ledger) {
  const rawList = Array.isArray(ledger)
    ? ledger
    : isPlainObject(ledger)
      ? Object.values(ledger)
      : [];
  const result = [];
  for (const item of rawList) {
    if (!isPlainObject(item)) {
      continue;
    }
    const rawId = item.egress_id;
    if (typeof rawId !== "string" || rawId.trim() === "") {
      continue;
    }
    const entry = { ...item };
    entry.egress_id = rawId.trim();
    result.push(entry);
  }
  result.sort((a, b) => {
    if (a.egress_id < b.egress_id) return -1;
    if (a.egress_id > b.egress_id) return 1;
    return 0;
  });
  return result;
}

function getGuardParts(guard) {
  const safeGuard = isPlainObject(guard) ? guard : {};
  const globalGuard = isPlainObject(safeGuard.global_guard)
    ? safeGuard.global_guard
    : {};
  const entries = normalizeEgressList(safeGuard.egress_ledger);
  const events = Array.isArray(safeGuard.recent_events)
    ? safeGuard.recent_events
    : [];
  return { safeGuard, globalGuard, entries, events };
}

function isCriticalEntry(entry) {
  if (entry.health_status === "FAIL_CLOSED") {
    return true;
  }
  return (
    entry.requires_ip_isolation !== false &&
    entry.isolation_ok === false &&
    entry.health_status !== "UNKNOWN"
  );
}

function isManualEntry(entry) {
  return entry.health_status === "OPEN_MANUAL" || entry.requires_manual_ack === true;
}

function isCooldownEntry(entry, nowMs) {
  if (entry.health_status === "COOLDOWN") {
    return true;
  }
  return (
    typeof entry.cooldown_until === "number" &&
    Number.isFinite(entry.cooldown_until) &&
    entry.cooldown_until > nowMs
  );
}

function cooldownWeight(entry) {
  const level = isPlainObject(entry.backoff) && Number.isFinite(entry.backoff.level)
    ? entry.backoff.level
    : 0;
  const until =
    typeof entry.cooldown_until === "number" && Number.isFinite(entry.cooldown_until)
      ? entry.cooldown_until
      : 0;
  return { level, until };
}

function findLastRiskCode(recentEvents, egressId) {
  const events = Array.isArray(recentEvents) ? recentEvents : [];
  const target = typeof egressId === "string" ? egressId.trim() : "";
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!isPlainObject(event)) {
      continue;
    }
    if (target) {
      const eventId = typeof event.egress_id === "string" ? event.egress_id.trim() : "";
      if (eventId !== target) {
        continue;
      }
    }
    const code = typeof event.risk_code === "string" ? event.risk_code.trim() : "";
    if (code) {
      return code;
    }
  }
  return null;
}

function getBannerSeverity(guard, nowMs) {
  const { globalGuard, entries, events } = getGuardParts(guard);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  const base = {
    level: "normal",
    tone: "success",
    title: "风控熔断：运行中",
    detail: "所有受控能力均处于正常运行状态",
    primaryEgressId: null,
    cooldownUntil: null,
    backoffLevel: 0,
    lastRiskCode: null,
    triggeredAt: null,
  };

  if (globalGuard.kill_switch === true) {
    const triggeredAt = globalGuard.kill_triggered_at ?? null;
    return {
      ...base,
      level: "critical",
      tone: "danger",
      title: "全局急停已开启",
      detail: globalGuard.kill_reason
        ? `急停原因：${toText(globalGuard.kill_reason)}`
        : "全部受控能力已暂停，需人工确认后恢复",
      triggeredAt,
    };
  }

  const criticalEntry = entries.find((entry) => isCriticalEntry(entry));
  if (criticalEntry || globalGuard.circuit_state === "FAIL_CLOSED") {
    const entry = criticalEntry ?? entries[0] ?? null;
    const egressId = entry ? entry.egress_id : null;
    return {
      ...base,
      level: "critical",
      tone: "danger",
      title: "风控熔断：FAIL_CLOSED",
      detail: entry
        ? `出口 ${entry.egress_id} 已隔离失败并禁止采集`
        : "存在出口隔离失败，已禁止采集",
      primaryEgressId: egressId,
      lastRiskCode: findLastRiskCode(events, egressId ?? ""),
      triggeredAt: entry?.backoff?.last_risk_at ?? null,
    };
  }

  const manualEntry = entries.find((entry) => isManualEntry(entry));
  if (manualEntry) {
    const egressId = manualEntry.egress_id;
    return {
      ...base,
      level: "manual",
      tone: "danger",
      title: "风控熔断：等待人工解锁",
      detail: `出口 ${egressId} 已进入人工确认状态，需核对并确认后恢复`,
      primaryEgressId: egressId,
      lastRiskCode: findLastRiskCode(events, egressId),
      triggeredAt: manualEntry?.backoff?.last_risk_at ?? null,
    };
  }

  const cooldownEntries = entries.filter((entry) => isCooldownEntry(entry, now));
  if (cooldownEntries.length > 0) {
    let chosen = cooldownEntries[0];
    let chosenWeight = cooldownWeight(chosen);
    for (const entry of cooldownEntries.slice(1)) {
      const weight = cooldownWeight(entry);
      if (
        weight.level > chosenWeight.level ||
        (weight.level === chosenWeight.level && weight.until > chosenWeight.until)
      ) {
        chosen = entry;
        chosenWeight = weight;
      }
    }
    const egressId = chosen.egress_id;
    const level = chosenWeight.level;
    return {
      ...base,
      level: "cooldown",
      tone: "warning",
      title: "风控熔断：冷却中",
      detail: `出口 ${egressId} 处于退避冷却（${BACKOFF_LEVEL_LABELS[level] ?? `L${level}`}）`,
      primaryEgressId: egressId,
      cooldownUntil:
        typeof chosen.cooldown_until === "number" ? chosen.cooldown_until : null,
      backoffLevel: level,
      lastRiskCode: findLastRiskCode(events, egressId),
      triggeredAt: chosen?.backoff?.last_risk_at ?? null,
    };
  }

  return base;
}

function formatCountdown(targetMs, nowMs) {
  const expiredResult = { text: "00:00", remainingMs: 0, expired: true };
  const resolvedNowMs = nowMs === undefined ? Date.now() : nowMs;
  if (
    typeof targetMs !== "number" ||
    !Number.isFinite(targetMs) ||
    typeof resolvedNowMs !== "number" ||
    !Number.isFinite(resolvedNowMs)
  ) {
    return expiredResult;
  }
  const remainingMs = targetMs - resolvedNowMs;
  if (remainingMs <= 0) {
    return expiredResult;
  }
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours < 1) {
    return {
      text: `${pad(minutes)}:${pad(seconds)}`,
      remainingMs,
      expired: false,
    };
  }
  return {
    text: `${hours}h ${pad(minutes)}m`,
    remainingMs,
    expired: false,
  };
}

function calcQuotaUsage(used, limit) {
  const safeUsed =
    typeof used === "number" && Number.isFinite(used) && used > 0 ? used : 0;
  const safeLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : 0;
  if (safeLimit === 0) {
    return {
      used: safeUsed,
      limit: 0,
      percent: 0,
      rawPercent: 0,
      level: "normal",
    };
  }
  const rawPercent = (safeUsed / safeLimit) * 100;
  const percent = Math.max(0, Math.min(100, rawPercent));
  let level = "normal";
  if (rawPercent >= 100) {
    level = "danger";
  } else if (rawPercent >= 80) {
    level = "warning";
  }
  return {
    used: safeUsed,
    limit: safeLimit,
    percent,
    rawPercent,
    level,
  };
}

function normalizePausedScopes(guard) {
  const { safeGuard, globalGuard, entries } = getGuardParts(guard);
  const declared = isPlainObject(safeGuard.paused_scopes)
    ? safeGuard.paused_scopes
    : null;
  const hasDeclared = declared !== null;

  const allPaused =
    globalGuard.kill_switch === true ||
    globalGuard.circuit_state === "FAIL_CLOSED" ||
    entries.some((entry) => isCriticalEntry(entry));
  const linkBlocked = entries.some(
    (entry) => isManualEntry(entry) || isCooldownEntry(entry, Date.now()),
  );

  return SCOPE_ORDER.map((key) => {
    let paused;
    if (hasDeclared && Object.prototype.hasOwnProperty.call(declared, key)) {
      paused = Boolean(declared[key]);
    } else if (LINK_SCOPES.includes(key)) {
      paused = allPaused || linkBlocked;
    } else {
      paused = allPaused;
    }
    return { key, label: SCOPE_META[key], paused };
  });
}

function getIsolationMeta(entry) {
  const neutral = { tone: "neutral", label: "未探活 / 未知" };
  if (!isPlainObject(entry)) {
    return neutral;
  }
  if (entry.isolation_ok === true) {
    return { tone: "success", label: "已与主号隔离" };
  }
  if (entry.isolation_ok === false && entry.health_status !== "UNKNOWN") {
    const probedIp =
      toText(entry.public_ip_masked).trim() ||
      toText(entry.verified_public_ip_masked).trim();
    const hasProbedIp = probedIp !== "" && probedIp !== "unknown";
    if (hasProbedIp) {
      return { tone: "danger", label: "与主号本机 IP 重合 · 已禁止采集" };
    }
    return { tone: "danger", label: "探活失败" };
  }
  return neutral;
}

function formatClockTime(msOrIso) {
  let date = null;
  if (typeof msOrIso === "number" && Number.isFinite(msOrIso)) {
    date = new Date(msOrIso);
  } else if (typeof msOrIso === "string" && msOrIso.trim() !== "") {
    date = new Date(msOrIso);
  }
  if (!date || Number.isNaN(date.getTime())) {
    return "--:--:--";
  }
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isRiskEvent(event) {
  const type = toText(event.type).toUpperCase();
  if (
    type === "RISK_HIT" ||
    type === "IP_ISOLATION_VIOLATION" ||
    type === "KILL_SWITCH_ON" ||
    type === "HOST_PROBE_REQUIRED" ||
    type === "EGRESS_FAIL_CLOSED"
  ) {
    return true;
  }
  if (event.risk_hit === true) {
    return true;
  }
  if (typeof event.risk_code === "string" && event.risk_code.trim() !== "") {
    return true;
  }
  if (
    event.outcome === "risk" ||
    event.outcome === "risk_hit" ||
    event.outcome === "blocked"
  ) {
    return true;
  }
  return false;
}

function buildEventDetail(event) {
  const parts = [];
  if (event.reason) {
    parts.push(`原因：${toText(event.reason)}`);
  }
  if (event.note) {
    parts.push(`备注：${toText(event.note)}`);
  }
  if (event.cookie_updated === true) {
    parts.push("已确认验证 / 更换 Cookie");
  }
  if (event.risk_code) {
    parts.push(`风控码：${toText(event.risk_code)}`);
  }
  if (event.public_ip_masked) {
    parts.push(`IP：${toText(event.public_ip_masked)}`);
  }
  if (event.health_status) {
    parts.push(`状态：${toText(event.health_status)}`);
  }
  if (event.ok === false && parts.length === 0) {
    parts.push("探测失败");
  }
  if (event.ok === true && parts.length === 0) {
    parts.push("探测成功");
  }
  if (parts.length === 0) {
    parts.push(toText(event.type) || "事件");
  }
  return parts.join(" · ");
}

function normalizeRecentEvents(events, limit = 20) {
  const list = Array.isArray(events) ? events : [];
  const safeLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : 20;
  const recent = list.slice(Math.max(list.length - safeLimit, 0)).reverse();
  const result = [];
  recent.forEach((event, index) => {
    if (!isPlainObject(event)) {
      return;
    }
    const rawTs = event.ts;
    const type = toText(event.type);
    const egressId =
      typeof event.egress_id === "string" && event.egress_id.trim() !== ""
        ? event.egress_id.trim()
        : "全局";
    let outcome = "";
    if (event.outcome !== undefined && event.outcome !== null) {
      outcome = toText(event.outcome);
    } else if (event.ok === true) {
      outcome = "ok";
    } else if (event.ok === false) {
      outcome = "fail";
    } else {
      outcome = type;
    }
    result.push({
      key: `${toText(rawTs)}-${index}-${type}-${egressId}`,
      timeText: formatClockTime(rawTs),
      egressId,
      source: toText(event.source) || type || "unknown",
      action: toText(event.action) || type || "unknown",
      outcome,
      detail: buildEventDetail(event),
      isRisk: isRiskEvent(event),
    });
  });
  return result;
}

export {
  BACKOFF_LEVEL_LABELS,
  SCOPE_META,
  escapeHtml,
  normalizeEgressList,
  getBannerSeverity,
  formatCountdown,
  calcQuotaUsage,
  normalizePausedScopes,
  getIsolationMeta,
  findLastRiskCode,
  formatClockTime,
  normalizeRecentEvents,
};
