import crypto from "node:crypto";

const SELLER_CHANNEL = "seller";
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

export function createSellerAdapter({
  store,
  agentToken,
  webhookSecret,
  pricingAgent = null,
  opsEnhancer = null,
} = {}) {
  if (!store || typeof store.appendEvent !== "function" || typeof store.listEvents !== "function") {
    throw new TypeError("createSellerAdapter requires a store with appendEvent/listEvents");
  }

  const PASSTHROUGH_RESULT = { handled: false, reason: "passthrough_to_builtin_ai" };
  const activePricingAgent =
    pricingAgent && typeof pricingAgent.evaluateReply === "function" ? pricingAgent : null;
  const activeOpsEnhancer =
    opsEnhancer && typeof opsEnhancer.processSellerEvent === "function" ? opsEnhancer : null;

  const expectedToken = isNonEmptyString(agentToken) ? agentToken.trim() : "";
  const secret = isNonEmptyString(webhookSecret) ? webhookSecret.trim() : "";

  function safeEqual(a, b) {
    const left = Buffer.from(a, "utf8");
    const right = Buffer.from(b, "utf8");
    if (left.length !== right.length) {
      return false;
    }
    return crypto.timingSafeEqual(left, right);
  }

  function verifyBearer(authHeader) {
    if (!expectedToken) {
      return true;
    }
    if (typeof authHeader !== "string") {
      return false;
    }
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) {
      return false;
    }
    return safeEqual(match[1].trim(), expectedToken);
  }

  function verifyWebhookSignature(rawBody, signatureHeader) {
    if (!secret) {
      return true;
    }
    if (typeof signatureHeader !== "string" || signatureHeader.trim() === "") {
      return false;
    }
    const body = typeof rawBody === "string" ? rawBody : Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : "";
    const expected = crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
    const provided = signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
    return safeEqual(provided, expected);
  }

  async function handleAgentCallback(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw badRequest("agent callback payload must be a non-empty object");
    }
    if (activePricingAgent === null) {
      return { ...PASSTHROUGH_RESULT };
    }
    try {
      const result = await activePricingAgent.evaluateReply(payload);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        return { ...PASSTHROUGH_RESULT };
      }
      if (result.reason === "pricing_disabled") {
        return { ...PASSTHROUGH_RESULT };
      }
      return result;
    } catch (error) {
      console.error("[seller-adapter] pricing agent failed, passthrough to builtin ai", error);
      return { ...PASSTHROUGH_RESULT };
    }
  }

  async function handleSellerEvent(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw badRequest("seller webhook payload must be a non-empty object");
    }

    const itemId = toOptionalString(payload.itemId) || toOptionalString(payload.item_id);
    const orderId = toOptionalString(payload.orderId) || toOptionalString(payload.order_id);
    if (!itemId && !orderId) {
      throw badRequest("seller webhook payload must include item_id or order_id");
    }

    const receivedAt = toOptionalString(payload.receivedAt) || new Date().toISOString();
    const record = {
      id: toOptionalString(payload.id) || `seller-${Date.now()}`,
      type: toOptionalString(payload.type) || toOptionalString(payload.event) || "unknown",
      orderId,
      itemId,
      status: toOptionalString(payload.status),
      receivedAt,
    };

    await store.appendEvent(SELLER_CHANNEL, record);
    if (activeOpsEnhancer === null) {
      return record;
    }
    try {
      const ops = await activeOpsEnhancer.processSellerEvent(payload);
      return { ...record, ops };
    } catch (error) {
      console.error("[seller-adapter] ops enhancer failed, keeping stored event", error);
      return record;
    }
  }

  async function listRecent(limit = DEFAULT_LIST_LIMIT) {
    return store.listEvents(SELLER_CHANNEL, limit);
  }

  return {
    verifyBearer,
    handleAgentCallback,
    verifyWebhookSignature,
    handleSellerEvent,
    listRecent,
  };
}
