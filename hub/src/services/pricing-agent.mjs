const RULES_NAMESPACE = "pricing_rules";
const SESSIONS_NAMESPACE = "pricing_sessions";
const DEFAULT_MAX_ROUNDS = 5;
const INTENTS = ["bargain", "tech", "general"];

const BARGAIN_KEYWORDS = [
  "便宜", "少点", "少一点", "优惠", "砍", "刀", "最低", "降价", "议价", "还能少",
  "包邮吗", "多少钱", "什么价", "价格", "价位", "价钱", "discount", "cheaper", "bargain",
];

const TECH_KEYWORDS = [
  "发货", "物流", "快递", "几天", "什么时候发", "配置", "参数", "型号", "规格", "成色",
  "保修", "售后", "正品", "支持", "兼容", "安装", "激活", "资料", "教程", "怎么用", "使用方法",
  "能退", "退换", "发票", "怎么交易", "面交", "自提",
];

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

function readNumber(value) {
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

function readPositiveNumber(value) {
  const parsed = readNumber(value);
  if (parsed === null || parsed <= 0) {
    return null;
  }
  return parsed;
}

function readPositiveInteger(value) {
  const parsed = readNumber(value);
  if (parsed === null || !Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function invalidRule(message) {
  const error = new Error(`INVALID_PRICE_RULE: ${message}`);
  error.code = "INVALID_PRICE_RULE";
  error.statusCode = 400;
  return error;
}

function normalizeMaxRounds(value, fallback) {
  const parsed = readPositiveInteger(value);
  if (parsed === null) {
    return fallback;
  }
  return parsed;
}

function normalizeRule(rawRule, config) {
  if (!isPlainObject(rawRule)) {
    throw invalidRule("rule must be an object");
  }

  const itemId = readText(rawRule.itemId) || readText(rawRule.item_id);
  if (!itemId) {
    throw invalidRule("itemId is required");
  }

  const listPrice = readPositiveNumber(rawRule.listPrice ?? rawRule.list_price);
  if (listPrice === null) {
    throw invalidRule("listPrice must be a positive number");
  }

  const floorPrice = readPositiveNumber(rawRule.floorPrice ?? rawRule.floor_price);
  if (floorPrice === null || floorPrice <= 0) {
    throw invalidRule("floorPrice must be greater than 0");
  }

  if (listPrice < floorPrice) {
    throw invalidRule("listPrice must be greater than or equal to floorPrice");
  }

  const fallbackRounds = normalizeMaxRounds(config?.pricing?.maxRounds, DEFAULT_MAX_ROUNDS);
  const maxRounds = normalizeMaxRounds(rawRule.maxRounds ?? rawRule.max_rounds, fallbackRounds);

  let stepAmount = readNumber(rawRule.stepAmount ?? rawRule.step_amount ?? rawRule.step);
  if (stepAmount === null || stepAmount < 0) {
    stepAmount = Math.max(0, (listPrice - floorPrice) / maxRounds);
  }

  return {
    itemId,
    title: readText(rawRule.title) || null,
    listPrice,
    floorPrice,
    stepAmount,
    maxRounds,
  };
}

function computeStepPrice(rule, round) {
  const maxRounds = normalizeMaxRounds(rule.maxRounds, DEFAULT_MAX_ROUNDS);
  const boundedRound = Math.min(Math.max(round, 1), maxRounds);
  const rawPrice = rule.listPrice - rule.stepAmount * boundedRound;
  const stepPrice = Math.max(rule.floorPrice, rawPrice);
  return {
    round: boundedRound,
    stepPrice: Math.round(stepPrice * 100) / 100,
  };
}

function classifyIntent(message) {
  const text = message.toLowerCase();
  for (const keyword of BARGAIN_KEYWORDS) {
    if (text.includes(keyword)) {
      return "bargain";
    }
  }
  for (const keyword of TECH_KEYWORDS) {
    if (text.includes(keyword)) {
      return "tech";
    }
  }
  return "general";
}

function resolveIntent(payload, message) {
  const declared = readText(payload.intent) || readText(payload.expert);
  if (declared && INTENTS.includes(declared)) {
    return declared;
  }
  return classifyIntent(message);
}

function extractPrices(text) {
  const prices = [];
  const pattern = /(\d+(?:\.\d+)?)/g;
  let match = pattern.exec(text);
  while (match !== null) {
    const token = match[1];
    const start = match.index;
    const end = start + token.length;
    const before = text.slice(Math.max(0, start - 2), start);
    const after = text.slice(end, end + 6).trimStart();
    const isDiscountRatio = after.startsWith("%") || after.startsWith("折");
    const isOrdinal = before.endsWith("第") || /^(轮|个|件|天|小时|分钟|秒|次|号|年|月|周)/.test(after);
    const value = Number(token);
    if (!isDiscountRatio && !isOrdinal && Number.isFinite(value) && value > 0 && value <= 10000000) {
      prices.push(value);
    }
    match = pattern.exec(text);
  }
  return prices;
}

function buildMessageText(payload) {
  const direct = readText(payload.message) || readText(payload.text);
  if (direct) {
    return direct;
  }
  const content = payload.content;
  if (isPlainObject(content)) {
    return readText(content.text) || readText(content.message);
  }
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const last = payload.messages[payload.messages.length - 1];
    if (isPlainObject(last)) {
      return readText(last.content) || readText(last.text);
    }
  }
  return null;
}

function buildSessionKey(sessionId, buyerId) {
  return `${sessionId}::${buyerId}`;
}

function buildFallbackReply(intent, rule, stepPrice, round) {
  if (intent === "bargain") {
    return `亲，这款已经是很实在的价格啦，第 ${round} 轮给您的最低诚意价是 ${stepPrice} 元，包邮到手哦~`;
  }
  if (intent === "tech") {
    return `亲，关于${rule.title || "这件商品"}的发货与使用问题都可以问我，拍下后按平台流程尽快为您安排，有疑问随时留言~`;
  }
  return "亲，您好，看到您的消息啦，有任何问题都可以直接告诉我，我会尽快回复您~";
}

function buildPrompt(intent, rule, message, stepPrice, round, maxRounds) {
  const systemPrompt = [
    "你是闲鱼店铺的客服助手，只输出一段自然、简短、礼貌的中文回复。",
    "严禁编造商品参数，严禁承诺平台外交易。",
    `当前专家角色：${intent}。`,
    "议价时建议成交价绝对不得低于给定的本轮底价。",
  ].join("");
  const userPrompt = [
    `商品：${rule.title || rule.itemId}`,
    `标价：${rule.listPrice} 元，硬底价：${rule.floorPrice} 元`,
    `本轮（第 ${round}/${maxRounds} 轮）可报价下限：${stepPrice} 元`,
    `买家消息：${message}`,
  ].join("\n");
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      error.code = "LLM_TIMEOUT";
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

export function createPricingAgentService(options = {}) {
  const source = isPlainObject(options) ? options : {};
  const config = isPlainObject(source.config) ? source.config : {};
  const pricingConfig = isPlainObject(config.pricing) ? config.pricing : {};
  const llmConfig = isPlainObject(config.llm) ? config.llm : {};
  const store = source.store;
  const llmClient = source.llmClient;

  if (!store || typeof store.readState !== "function" || typeof store.writeState !== "function") {
    throw new TypeError("createPricingAgentService requires a store with readState/writeState");
  }

  const sessionLocks = new Map();

  function runWithSessionLock(sessionKey, task) {
    const previous = sessionLocks.get(sessionKey) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    sessionLocks.set(sessionKey, tail);
    return run.finally(() => {
      if (sessionLocks.get(sessionKey) === tail) {
        sessionLocks.delete(sessionKey);
      }
    });
  }

  async function readRules() {
    const existing = await store.readState(RULES_NAMESPACE, {});
    return isPlainObject(existing) ? existing : {};
  }

  async function readSessions() {
    const existing = await store.readState(SESSIONS_NAMESPACE, {});
    return isPlainObject(existing) ? existing : {};
  }

  async function writeSession(sessionKey, patch) {
    if (typeof store.updateState === "function") {
      return store.updateState(
        SESSIONS_NAMESPACE,
        (current) => {
          const sessions = isPlainObject(current) ? current : {};
          const previous = Object.prototype.hasOwnProperty.call(sessions, sessionKey) && isPlainObject(sessions[sessionKey]) ? sessions[sessionKey] : {};
          sessions[sessionKey] = { ...previous, ...patch, sessionKey };
          return sessions;
        },
        {},
      );
    }
    const sessions = await readSessions();
    const previous = Object.prototype.hasOwnProperty.call(sessions, sessionKey) && isPlainObject(sessions[sessionKey]) ? sessions[sessionKey] : {};
    sessions[sessionKey] = { ...previous, ...patch, sessionKey };
    await store.writeState(SESSIONS_NAMESPACE, sessions);
    return sessions;
  }

  function upsertItemRule(rawRule) {
    const rule = normalizeRule(rawRule, config);
    if (rule.itemId === "__proto__" || rule.itemId === "constructor" || rule.itemId === "prototype") {
      const error = new Error("invalid itemId");
      error.statusCode = 400;
      throw error;
    }
    const write = (async () => {
      const rules = await readRules();
      rules[rule.itemId] = rule;
      await store.writeState(RULES_NAMESPACE, rules);
      return rule;
    })();
    return write;
  }

  async function listItemRules() {
    const rules = await readRules();
    return Object.values(rules).filter((rule) => isPlainObject(rule));
  }

  async function getSessionState(sessionKey) {
    const key = readText(sessionKey);
    if (!key) {
      return null;
    }
    const sessions = await readSessions();
    const session = Object.prototype.hasOwnProperty.call(sessions, key) ? sessions[key] : undefined;
    return isPlainObject(session) ? { ...session } : null;
  }

  async function callLlm(intent, rule, message, stepPrice, round, maxRounds) {
    if (!llmClient || typeof llmClient.completeChat !== "function") {
      const error = new Error("LLM client is not available");
      error.code = "LLM_NOT_CONFIGURED";
      throw error;
    }
    if (typeof llmClient.isConfigured === "function" && !llmClient.isConfigured()) {
      const error = new Error("LLM client is not configured");
      error.code = "LLM_NOT_CONFIGURED";
      throw error;
    }
    const timeoutMs = readPositiveInteger(llmConfig.timeoutMs) || 8000;
    const request = llmClient.completeChat({
      messages: buildPrompt(intent, rule, message, stepPrice, round, maxRounds),
      temperature: intent === "bargain" ? 0.3 : 0.5,
    });
    const result = await withTimeout(request, timeoutMs, "LLM request");
    const text = readText(result && result.text);
    if (!text) {
      const error = new Error("LLM response content is empty");
      error.code = "LLM_INVALID_RESPONSE";
      throw error;
    }
    return text;
  }

  function violatesFloor(replyText, stepPrice) {
    const prices = extractPrices(replyText);
    if (prices.length === 0) {
      return false;
    }
    const lowest = Math.min(...prices);
    return lowest < stepPrice;
  }

  async function buildReply({ intent, rule, message, round, stepPrice }) {
    const maxRounds = normalizeMaxRounds(rule.maxRounds, DEFAULT_MAX_ROUNDS);
    let degraded = false;
    let reason = null;
    let replyText = null;

    try {
      replyText = await callLlm(intent, rule, message, stepPrice, round, maxRounds);
      if (violatesFloor(replyText, stepPrice)) {
        const error = new Error("LLM reply breached floor price guardrail");
        error.code = "LLM_FLOOR_VIOLATION";
        throw error;
      }
    } catch (error) {
      const floorViolation = Boolean(error && error.code === "LLM_FLOOR_VIOLATION");
      if (pricingConfig.llmFallbackToRule === false) {
        return { handled: false, reason: floorViolation ? "llm_floor_violation" : "llm_unavailable_passthrough" };
      }
      replyText = buildFallbackReply(intent, rule, stepPrice, round);
      degraded = true;
      reason = floorViolation ? "llm_floor_violation_fallback_rule" : "llm_fallback_rule";
    }

    return {
      handled: true,
      replyText,
      intent,
      round,
      floorPrice: rule.floorPrice,
      offeredPrice: Math.round(stepPrice * 100) / 100,
      degraded,
      reason: degraded ? reason : "llm_reply_ok",
    };
  }

  async function evaluateReply(callbackPayload) {
    if (pricingConfig.enabled !== true) {
      return { handled: false, reason: "pricing_disabled" };
    }

    const payload = isPlainObject(callbackPayload) ? callbackPayload : {};
    const sessionId = readText(payload.sessionId) || readText(payload.session_id);
    const buyerId = readText(payload.buyerId) || readText(payload.buyer_id);
    const message = buildMessageText(payload);
    if (!sessionId || !buyerId || !message) {
      return { handled: false, reason: "invalid_payload" };
    }

    const itemId = readText(payload.itemId) || readText(payload.item_id);
    const rules = await readRules();
    const rule = itemId && Object.prototype.hasOwnProperty.call(rules, itemId) && isPlainObject(rules[itemId]) ? rules[itemId] : null;
    if (rule === null) {
      return { handled: false, reason: "no_item_rule" };
    }

    const intent = resolveIntent(payload, message);
    const sessionKey = buildSessionKey(sessionId, buyerId);
    const maxRounds = normalizeMaxRounds(rule.maxRounds, DEFAULT_MAX_ROUNDS);

    return runWithSessionLock(sessionKey, async () => {
      const sessions = await readSessions();
      const current = Object.prototype.hasOwnProperty.call(sessions, sessionKey) && isPlainObject(sessions[sessionKey]) ? sessions[sessionKey] : {};
      const previousRound = readPositiveInteger(current.round) || 0;
      const round = intent === "bargain" ? previousRound + 1 : previousRound;
      const { stepPrice } = computeStepPrice(rule, round);

      const effectiveStepPrice = intent !== "bargain" ? rule.floorPrice : stepPrice;
      const reply = await buildReply({ intent, rule, message, round, stepPrice: effectiveStepPrice });
      if (!reply.handled) {
        return reply;
      }

      await writeSession(sessionKey, {
        buyerId,
        itemId,
        intent,
        round,
        floorPrice: rule.floorPrice,
        offeredPrice: Math.round(effectiveStepPrice * 100) / 100,
        updatedAt: new Date().toISOString(),
      });

      return reply;
    });
  }

  return {
    upsertItemRule,
    listItemRules,
    getSessionState,
    evaluateReply,
  };
}
