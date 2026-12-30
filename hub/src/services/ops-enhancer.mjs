const LEDGER_NAMESPACE = "ops_followup_ledger";
const ALERT_STATE_NAMESPACE = "ops_alerts_state";
const AUDIT_CHANNEL = "ops_followup_audit";
const ALERTS_CHANNEL = "alerts";
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_POLISH_FAILURE_THRESHOLD = 3;
const DEFAULT_ALERT_DEDUP_SEC = 300;
const DEFAULT_FOLLOWUP_MESSAGE = "亲，感谢您的评价与信任～后续使用中如有任何问题，随时联系我，老客户回购还有专属优惠哦！";
const DEFAULT_EGRESS_ID = "egress-seller-default";
const EGRESS_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const DEFAULT_EVENT_NAMES = {
  rate_followup: ["order.rated", "order.rate_followup", "order.rated_followup"],
  polish_failed: ["polish.failed", "polish_failed", "daily_polish.failed", "polish.fail"],
  polish_success: ["polish.success", "polish_success", "polish_ok", "daily_polish.success"],
  risk_triggered: ["risk.triggered", "risk_triggered", "account.risk_triggered", "account.risk"],
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function readPositiveInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function readNonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function normalizeLimit(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function lower(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function toIso(nowMs) {
  return new Date(nowMs).toISOString();
}

function readPayload(event) {
  if (isPlainObject(event.payload)) {
    return event.payload;
  }
  if (isPlainObject(event.data)) {
    return event.data;
  }
  return {};
}

function readField(event, payload, keys) {
  for (const key of keys) {
    const fromPayload = readText(payload[key]);
    if (fromPayload !== null) {
      return fromPayload;
    }
    const fromEvent = readText(event[key]);
    if (fromEvent !== null) {
      return fromEvent;
    }
  }
  return null;
}

function readEventType(event, payload) {
  const candidates = [
    payload.type,
    payload.eventType,
    payload.event_type,
    payload.event,
    event.type,
    event.eventType,
    event.event_type,
    event.event,
    event.name,
  ];
  for (const candidate of candidates) {
    const text = readText(candidate);
    if (text !== null) {
      return text.toLowerCase();
    }
  }
  return null;
}

function normalizeEventNames(overrides) {
  const result = {};
  const aliasKeys = {
    rate_followup: ["rate_followup", "rateFollowup", "rate_followed"],
    polish_failed: ["polish_failed", "polishFailed"],
    polish_success: ["polish_success", "polishSuccess"],
    risk_triggered: ["risk_triggered", "riskTriggered", "risk"],
  };
  for (const canonical of Object.keys(DEFAULT_EVENT_NAMES)) {
    const configured = [];
    for (const alias of aliasKeys[canonical]) {
      const value = overrides[alias];
      if (typeof value === "string" && value.trim() !== "") {
        configured.push(value.trim().toLowerCase());
      } else if (Array.isArray(value)) {
        for (const item of value) {
          const text = readText(item);
          if (text !== null) {
            configured.push(text.toLowerCase());
          }
        }
      }
    }
    result[canonical] = configured.length > 0 ? configured : DEFAULT_EVENT_NAMES[canonical];
  }
  return result;
}

function matches(eventType, names) {
  return eventType !== null && names.includes(eventType);
}

function resolveSendFn(ydisksClient) {
  if (!ydisksClient || typeof ydisksClient !== "object") {
    return null;
  }
  const candidates = ["sendChatMessage", "sendChat", "chatSend", "sendMessage"];
  for (const name of candidates) {
    if (typeof ydisksClient[name] === "function") {
      return ydisksClient[name].bind(ydisksClient);
    }
  }
  return null;
}

export function createOpsEnhancer(options = {}) {
  const source = isPlainObject(options) ? options : {};
  const config = isPlainObject(source.config) ? source.config : {};
  const opsConfig = isPlainObject(config.ops) ? config.ops : {};
  const store = source.store;
  const ydisksClient = source.ydisksClient;
  const notifyFn = typeof source.notifyFn === "function" ? source.notifyFn : null;
  const clock = typeof source.now === "function" ? source.now : () => Date.now();
  const riskGuard =
    isPlainObject(source.riskGuard) && typeof source.riskGuard.reportOutcome === "function"
      ? source.riskGuard
      : null;
  const defaultEgressId =
    typeof source.defaultEgressId === "string" && EGRESS_ID_RE.test(source.defaultEgressId)
      ? source.defaultEgressId
      : DEFAULT_EGRESS_ID;

  if (!store || typeof store.readState !== "function" || typeof store.writeState !== "function") {
    throw new TypeError("createOpsEnhancer requires a store with readState/writeState");
  }

  const eventNames = normalizeEventNames(
    isPlainObject(opsConfig.eventNames) ? opsConfig.eventNames : isPlainObject(opsConfig.events) ? opsConfig.events : {},
  );
  const cooldownMs = readNonNegativeInteger(opsConfig.rateFollowupCooldownSec, 0) * 1000;
  const polishFailureThreshold = readPositiveInteger(
    opsConfig.polishFailureThreshold,
    DEFAULT_POLISH_FAILURE_THRESHOLD,
  );
  const alertDedupMs = readNonNegativeInteger(opsConfig.alertDedupSec, DEFAULT_ALERT_DEDUP_SEC) * 1000;
  const followupMessage = readText(opsConfig.rateFollowupTemplate) || readText(opsConfig.followupMessage) || DEFAULT_FOLLOWUP_MESSAGE;

  const accountLocks = new Map();

  function runWithAccountLock(accountKey, task) {
    const previous = accountLocks.get(accountKey) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    accountLocks.set(accountKey, tail);
    return run.finally(() => {
      if (accountLocks.get(accountKey) === tail) {
        accountLocks.delete(accountKey);
      }
    });
  }

  async function appendAudit(record) {
    if (typeof store.appendEvent === "function") {
      await store.appendEvent(AUDIT_CHANNEL, record);
    }
  }

  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  let ledgerFallbackQueue = Promise.resolve();
  let alertFallbackQueue = Promise.resolve();

  function runSerial(getQueue, setQueue, task) {
    const run = getQueue().then(task, task);
    setQueue(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async function appendAlert(record) {
    if (typeof store.appendEvent === "function") {
      await store.appendEvent(ALERTS_CHANNEL, record);
      return;
    }
    await patchAlertState((state) => {
      const buffer = Array.isArray(state.alertsBuffer) ? state.alertsBuffer : [];
      buffer.push(record);
      state.alertsBuffer = buffer.slice(-200);
    });
  }

  async function readLedger() {
    const existing = await store.readState(LEDGER_NAMESPACE, {});
    const ledger = isPlainObject(existing) ? existing : {};
    if (!isPlainObject(ledger.orders)) {
      ledger.orders = {};
    }
    if (!isPlainObject(ledger.accounts)) {
      ledger.accounts = {};
    }
    return ledger;
  }

  async function patchLedger(patchFn) {
    if (typeof store.updateState === "function") {
      return store.updateState(
        LEDGER_NAMESPACE,
        (current) => {
          const ledger = isPlainObject(current) ? current : {};
          if (!isPlainObject(ledger.orders)) {
            ledger.orders = {};
          }
          if (!isPlainObject(ledger.accounts)) {
            ledger.accounts = {};
          }
          patchFn(ledger);
          return ledger;
        },
        {},
      );
    }
    return runSerial(
      () => ledgerFallbackQueue,
      (next) => {
        ledgerFallbackQueue = next;
      },
      async () => {
        const ledger = await readLedger();
        patchFn(ledger);
        await store.writeState(LEDGER_NAMESPACE, ledger);
        return ledger;
      },
    );
  }

  async function readAlertState() {
    const existing = await store.readState(ALERT_STATE_NAMESPACE, {});
    const state = isPlainObject(existing) ? existing : {};
    if (!isPlainObject(state.polishFailures)) {
      state.polishFailures = {};
    }
    if (!isPlainObject(state.notified)) {
      state.notified = {};
    }
    return state;
  }

  async function patchAlertState(patchFn) {
    if (typeof store.updateState === "function") {
      return store.updateState(
        ALERT_STATE_NAMESPACE,
        (current) => {
          const state = isPlainObject(current) ? current : {};
          if (!isPlainObject(state.polishFailures)) {
            state.polishFailures = {};
          }
          if (!isPlainObject(state.notified)) {
            state.notified = {};
          }
          patchFn(state);
          return state;
        },
        {},
      );
    }
    return runSerial(
      () => alertFallbackQueue,
      (next) => {
        alertFallbackQueue = next;
      },
      async () => {
        const state = await readAlertState();
        patchFn(state);
        await store.writeState(ALERT_STATE_NAMESPACE, state);
        return state;
      },
    );
  }

  function buildAlertRecord(type, reason, accountId, event, payload, extra) {
    const nowMs = clock();
    return {
      type,
      reason,
      accountId,
      orderId: readField(event, payload, ["orderId", "order_id", "orderNo"]),
      message: readField(event, payload, ["message", "text", "detail", "remark"]) || reason,
      detail: isPlainObject(extra) ? extra : {},
      createdAt: toIso(nowMs),
      source: "ops_enhancer",
    };
  }

  async function dispatchAlert(alert) {
    const persisted = await appendAlert(alert);
    void persisted;
    if (!notifyFn) {
      return;
    }
    const dedupKey = `${alert.type}:${alert.accountId || "global"}`;
    const nowMs = clock();
    let shouldNotify = true;
    try {
      await patchAlertState((state) => {
        const last = hasOwn(state.notified, dedupKey) ? Number(state.notified[dedupKey]) : NaN;
        if (Number.isFinite(last) && nowMs - last < alertDedupMs) {
          shouldNotify = false;
          return;
        }
        if (!FORBIDDEN_KEYS.has(dedupKey)) {
          state.notified[dedupKey] = nowMs;
        }
      });
    } catch {
      shouldNotify = true;
    }
    if (!shouldNotify) {
      return;
    }
    Promise.resolve()
      .then(() => notifyFn(alert))
      .catch(() => undefined);
  }

  async function processRateFollowup(event, payload) {
    if (opsConfig.rateFollowupEnabled !== true) {
      return { action: "rate_followup_skipped", reason: "disabled" };
    }

    const orderId = readField(event, payload, ["orderId", "order_id", "orderNo", "order_no"]);
    if (!orderId || FORBIDDEN_KEYS.has(orderId)) {
      return { action: "rate_followup_skipped", reason: "missing_order_id" };
    }
    const accountId =
      readField(event, payload, ["accountId", "account_id", "sellerId", "seller_id", "shopId"]) || "unknown_account";
    if (FORBIDDEN_KEYS.has(accountId)) {
      return { action: "rate_followup_skipped", reason: "invalid_account_id" };
    }
    const buyerId = readField(event, payload, ["buyerId", "buyer_id", "buyerNick", "buyer_nick"]);

    return runWithAccountLock(accountId, async () => {
      const ledger = await readLedger();
      if (hasOwn(ledger.orders, orderId) && isPlainObject(ledger.orders[orderId])) {
        return { action: "rate_followup_skipped", reason: "already_followed_up", orderId };
      }

      const nowMs = clock();
      if (cooldownMs > 0) {
        const accountEntry = hasOwn(ledger.accounts, accountId) ? ledger.accounts[accountId] : null;
        const lastAt = isPlainObject(accountEntry) ? Number(accountEntry.lastTriggeredAt) : NaN;
        if (Number.isFinite(lastAt) && nowMs - lastAt < cooldownMs) {
          return { action: "rate_followup_skipped", reason: "cooldown_active", orderId };
        }
      }

      const auditBase = {
        orderId,
        accountId,
        buyerId,
        message: followupMessage,
        createdAt: toIso(nowMs),
        source: "ops_enhancer",
      };

      if (opsConfig.rateFollowupDryRun === true) {
        await patchLedger((state) => {
          state.orders[orderId] = {
            orderId,
            accountId,
            buyerId,
            status: "dry_run",
            message: followupMessage,
            triggeredAt: nowMs,
          };
          state.accounts[accountId] = { lastTriggeredAt: nowMs, orderId };
        });
        await appendAudit({ ...auditBase, status: "dry_run" });
        return { action: "rate_followup_dry_run", reason: "dry_run", orderId };
      }

      const sendFn = resolveSendFn(ydisksClient);
      if (!sendFn) {
        return { action: "rate_followup_skipped", reason: "ydisks_client_unavailable", orderId };
      }

      const prevAccountEntry = hasOwn(ledger.accounts, accountId) && isPlainObject(ledger.accounts[accountId])
        ? { ...ledger.accounts[accountId] }
        : null;

      await patchLedger((state) => {
        state.orders[orderId] = {
          orderId,
          accountId,
          buyerId,
          status: "pending",
          message: followupMessage,
          triggeredAt: nowMs,
        };
        state.accounts[accountId] = { lastTriggeredAt: nowMs, orderId };
      });

      let sendResult;
      try {
        sendResult = await sendFn({
          accountId,
          orderId,
          buyerId,
          text: followupMessage,
          message: followupMessage,
          api: "chat:send",
        });
      } catch {
        await patchLedger((state) => {
          if (hasOwn(state.orders, orderId) && isPlainObject(state.orders[orderId])) {
            state.orders[orderId].status = "pending_uncertain";
          }
        });
        await appendAudit({ ...auditBase, status: "pending_uncertain" });
        return { action: "rate_followup_skipped", reason: "pending_uncertain", orderId };
      }

      if (isPlainObject(sendResult) && sendResult.ok === false) {
        const code = readText(sendResult.code) || "send_rejected";
        await patchLedger((state) => {
          if (hasOwn(state.orders, orderId) && state.orders[orderId]?.status === "pending") {
            delete state.orders[orderId];
          }
          if (hasOwn(state.accounts, accountId) && state.accounts[accountId]?.orderId === orderId) {
            if (prevAccountEntry) {
              state.accounts[accountId] = prevAccountEntry;
            } else {
              delete state.accounts[accountId];
            }
          }
        });
        await appendAudit({
          ...auditBase,
          status: "send_failed",
          code,
        });
        return { action: "rate_followup_skipped", reason: "send_failed", orderId };
      }

      await patchLedger((state) => {
        state.orders[orderId] = {
          orderId,
          accountId,
          buyerId,
          status: "sent",
          message: followupMessage,
          triggeredAt: nowMs,
        };
        state.accounts[accountId] = { lastTriggeredAt: nowMs, orderId };
      });
      await appendAudit({ ...auditBase, status: "sent" });
      return { action: "rate_followup_sent", reason: "sent", orderId };
    });
  }

  async function processPolishFailed(event, payload) {
    const accountId =
      readField(event, payload, ["accountId", "account_id", "sellerId", "seller_id", "shopId"]) || "unknown_account";
    let count = 0;
    await patchAlertState((state) => {
      if (FORBIDDEN_KEYS.has(accountId)) {
        return;
      }
      const previous = hasOwn(state.polishFailures, accountId) ? Number(state.polishFailures[accountId]) : 0;
      count = (Number.isFinite(previous) ? previous : 0) + 1;
      state.polishFailures[accountId] = count;
    });

    if (count < polishFailureThreshold) {
      return { action: "ignored", reason: "polish_failure_below_threshold" };
    }

    await patchAlertState((state) => {
      state.polishFailures[accountId] = 0;
    });
    const alert = buildAlertRecord("polish_failed", "polish_consecutive_failures", accountId, event, payload, {
      consecutiveFailures: count,
      threshold: polishFailureThreshold,
    });
    await dispatchAlert(alert);
    return { action: "alert_recorded", reason: "polish_consecutive_failures" };
  }

  async function processPolishSuccess(event, payload) {
    const accountId =
      readField(event, payload, ["accountId", "account_id", "sellerId", "seller_id", "shopId"]) || "unknown_account";
    await patchAlertState((state) => {
      state.polishFailures[accountId] = 0;
    });
    return { action: "ignored", reason: "polish_success_reset" };
  }

  function resolveEgressId(event, payload) {
    const explicit = readField(event, payload, ["egressId", "egress_id"]);
    if (explicit !== null && EGRESS_ID_RE.test(explicit)) {
      return explicit;
    }
    return defaultEgressId;
  }

  async function processRiskTriggered(event, payload) {
    const accountId =
      readField(event, payload, ["accountId", "account_id", "sellerId", "seller_id", "shopId"]) || "unknown_account";
    const alert = buildAlertRecord("risk_triggered", "risk_triggered", accountId, event, payload, {});
    let guardReport = null;
    if (riskGuard !== null) {
      const egressId = resolveEgressId(event, payload);
      const riskCode =
        readField(event, payload, ["riskCode", "risk_code", "code"]) || "risk_triggered";
      const action = readField(event, payload, ["action"]) === "list" ? "list" : "detail";
      try {
        await riskGuard.reportOutcome({
          egressId,
          source: "ops_enhancer",
          action,
          outcome: "risk_hit",
          riskCode,
        });
        guardReport = { ok: true, egressId };
      } catch (error) {
        guardReport = { ok: false, egressId, error: "risk_guard_report_failed" };
      }
    }
    await dispatchAlert(alert);
    return {
      action: "alert_recorded",
      reason: "risk_triggered",
      ...(guardReport !== null ? { guardReport } : {}),
    };
  }

  async function processSellerEvent(event) {
    if (!isPlainObject(event)) {
      return { action: "ignored", reason: "invalid_event" };
    }
    const payload = readPayload(event);
    const eventType = readEventType(event, payload);
    if (eventType === null) {
      return { action: "ignored", reason: "missing_event_type" };
    }

    if (matches(eventType, eventNames.rate_followup)) {
      return processRateFollowup(event, payload);
    }
    if (matches(eventType, eventNames.polish_failed)) {
      return processPolishFailed(event, payload);
    }
    if (matches(eventType, eventNames.polish_success)) {
      return processPolishSuccess(event, payload);
    }
    if (matches(eventType, eventNames.risk_triggered)) {
      return processRiskTriggered(event, payload);
    }
    return { action: "ignored", reason: "unsupported_event" };
  }

  async function listAlerts(limit = DEFAULT_LIST_LIMIT) {
    const take = normalizeLimit(limit, DEFAULT_LIST_LIMIT);
    if (typeof store.listEvents === "function") {
      return store.listEvents(ALERTS_CHANNEL, take);
    }
    const state = await readAlertState();
    const buffer = Array.isArray(state.alertsBuffer) ? state.alertsBuffer : [];
    return buffer.slice(Math.max(buffer.length - take, 0)).reverse();
  }

  async function listFollowupLedger(limit = DEFAULT_LIST_LIMIT) {
    const take = normalizeLimit(limit, DEFAULT_LIST_LIMIT);
    const ledger = await readLedger();
    const entries = Object.values(ledger.orders).filter((entry) => isPlainObject(entry));
    entries.sort((left, right) => {
      const leftAt = Number(left.triggeredAt);
      const rightAt = Number(right.triggeredAt);
      return (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
    });
    return entries.slice(0, take).map((entry) => ({ ...entry }));
  }

  return {
    processSellerEvent,
    listAlerts,
    listFollowupLedger,
  };
}
