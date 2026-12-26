const MONITOR_CHANNEL = "monitor";
const DEFAULT_LIST_LIMIT = 50;

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function toOptionalString(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function toOptionalNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveItemId(payload) {
  const candidate = toOptionalString(payload.itemId);
  if (candidate) {
    return candidate;
  }
  const snake = toOptionalString(payload.item_id);
  if (snake) {
    return snake;
  }
  return toOptionalString(payload.id);
}

function normalizePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw badRequest("monitor webhook payload must be a non-empty object");
  }

  const title = toOptionalString(payload.title);
  const itemId = resolveItemId(payload);
  if (!title && !itemId) {
    throw badRequest("monitor webhook payload must include title or item_id/id");
  }

  const id = toOptionalString(payload.id) || itemId || `monitor-${Date.now()}`;
  const receivedAt = toOptionalString(payload.receivedAt) || new Date().toISOString();

  return {
    id,
    itemId,
    title,
    price: toOptionalNumber(payload.price),
    keyword: toOptionalString(payload.keyword),
    score: toOptionalNumber(payload.score),
    reason: toOptionalString(payload.reason),
    url: toOptionalString(payload.url),
    receivedAt,
  };
}

export function createMonitorAdapter({ store } = {}) {
  if (!store || typeof store.appendEvent !== "function" || typeof store.listEvents !== "function") {
    throw new TypeError("createMonitorAdapter requires a store with appendEvent/listEvents");
  }

  async function handleWebhook(payload) {
    const normalized = normalizePayload(payload);
    await store.appendEvent(MONITOR_CHANNEL, normalized);
    return normalized;
  }

  async function listRecent(limit = DEFAULT_LIST_LIMIT) {
    return store.listEvents(MONITOR_CHANNEL, limit);
  }

  return {
    handleWebhook,
    listRecent,
  };
}
