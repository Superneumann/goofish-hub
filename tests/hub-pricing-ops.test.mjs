import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { createOpenAiCompatibleClient } from "../hub/src/services/llm-client.mjs";
import { createPricingAgentService } from "../hub/src/services/pricing-agent.mjs";
import { createOpsEnhancer } from "../hub/src/services/ops-enhancer.mjs";
import { createSellerAdapter } from "../hub/src/adapters/seller-adapter.mjs";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-pricing-ops-"));
}

function makeStore(t) {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store: createJsonStore(dir) };
}

function silenceConsoleError(t) {
  const original = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = original;
  });
}

function makePricingConfig(overrides = {}) {
  return {
    pricing: {
      enabled: true,
      maxRounds: 10,
      llmFallbackToRule: true,
      ...overrides,
    },
    llm: { timeoutMs: 500 },
  };
}

function makeRule(overrides = {}) {
  return {
    itemId: "item-1",
    title: "测试商品",
    listPrice: 1000,
    floorPrice: 500,
    stepAmount: 50,
    maxRounds: 10,
    ...overrides,
  };
}

function makeLlm(text, options = {}) {
  const delayMs = options.delayMs || 0;
  return {
    isConfigured: () => true,
    completeChat: async () => {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return { text, model: "mock" };
    },
  };
}

function makeFetchError(name, message) {
  return async () => {
    const error = new Error(message);
    error.name = name;
    throw error;
  };
}

test("llm-client 未配置时抛 LLM_NOT_CONFIGURED 且零外网调用", async () => {
  let called = false;
  const client = createOpenAiCompatibleClient({
    baseUrl: "",
    apiKey: "",
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });

  assert.equal(client.isConfigured(), false);
  await assert.rejects(
    () => client.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_NOT_CONFIGURED");
      return true;
    },
  );
  assert.equal(called, false);
});

test("llm-client 超时抛 LLM_TIMEOUT", async () => {
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-secret",
    timeoutMs: 5000,
    fetchImpl: makeFetchError("TimeoutError", "The operation was aborted"),
  });

  await assert.rejects(
    () => client.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_TIMEOUT");
      return true;
    },
  );
});

test("llm-client 网络错误脱敏不泄露 apiKey", async () => {
  const secret = "sk-very-secret-key";
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: secret,
    fetchImpl: makeFetchError("TypeError", `connect failed for Bearer ${secret}`),
  });

  await assert.rejects(
    () => client.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_HTTP_ERROR");
      assert.equal(String(error.message).includes(secret), false);
      assert.equal(String(error.message).includes("[redacted]"), true);
      return true;
    },
  );
});

test("llm-client 非 2xx 抛 LLM_HTTP_ERROR 带状态码", async () => {
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-secret",
    fetchImpl: async () => ({ ok: false, status: 502, text: async () => "gateway down" }),
  });

  await assert.rejects(
    () => client.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_HTTP_ERROR");
      assert.equal(error.status, 502);
      return true;
    },
  );
});

test("llm-client 非法 JSON 与空内容抛 LLM_INVALID_RESPONSE", async () => {
  const invalidJson = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-secret",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "not-json" }),
  });
  await assert.rejects(
    () => invalidJson.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_INVALID_RESPONSE");
      return true;
    },
  );

  const empty = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-secret",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "   " } }] }),
    }),
  });
  await assert.rejects(
    () => empty.completeChat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "LLM_INVALID_RESPONSE");
      return true;
    },
  );
});

test("llm-client 成功返回 text/model/usage", async () => {
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-secret",
    model: "fallback-model",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: "remote-model",
          usage: { total_tokens: 7 },
          choices: [{ message: { content: "你好，有什么可以帮您" } }],
        }),
    }),
  });

  const result = await client.completeChat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.text, "你好，有什么可以帮您");
  assert.equal(result.model, "remote-model");
  assert.deepEqual(result.usage, { total_tokens: 7 });
});

test("pricing-agent 关闭开关时提前透传", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig({ enabled: false }),
    store,
  });

  const result = await agent.evaluateReply({
    sessionId: "s1",
    buyerId: "b1",
    itemId: "item-1",
    message: "能便宜点吗",
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "pricing_disabled");
});

test("pricing-agent 空消息返回 invalid_payload", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({ config: makePricingConfig(), store });

  const result = await agent.evaluateReply({
    sessionId: "s1",
    buyerId: "b1",
    itemId: "item-1",
    message: "   ",
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "invalid_payload");
});

test("pricing-agent 负数底价抛 INVALID_PRICE_RULE 400", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({ config: makePricingConfig(), store });

  assert.throws(
    () => agent.upsertItemRule(makeRule({ floorPrice: -10 })),
    (error) => {
      assert.equal(error.code, "INVALID_PRICE_RULE");
      assert.equal(error.statusCode, 400);
      return true;
    },
  );

  assert.throws(
    () => agent.upsertItemRule(makeRule({ listPrice: 100, floorPrice: 500 })),
    (error) => {
      assert.equal(error.code, "INVALID_PRICE_RULE");
      assert.equal(error.statusCode, 400);
      return true;
    },
  );

  assert.deepEqual(await agent.listItemRules(), []);
});

test("pricing-agent 同会话并发议价消息串行递增轮次", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig(),
    store,
    llmClient: makeLlm("好的，这个价格可以聊聊看", { delayMs: 5 }),
  });
  await agent.upsertItemRule(makeRule());

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      agent.evaluateReply({
        sessionId: "session-concurrent",
        buyerId: "buyer-1",
        itemId: "item-1",
        message: `能便宜点吗让我再想想 ${index}`,
      }),
    ),
  );

  assert.equal(results.length, 5);
  for (const result of results) {
    assert.equal(result.handled, true);
    assert.equal(result.intent, "bargain");
  }
  const rounds = results.map((item) => item.round).sort((a, b) => a - b);
  assert.deepEqual(rounds, [1, 2, 3, 4, 5]);

  const session = await agent.getSessionState("session-concurrent::buyer-1");
  assert.equal(session.round, 5);
});

test("pricing-agent LLM 越过底价红线被拦截并降级", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig(),
    store,
    llmClient: makeLlm("这个我直接给您 300 元成交吧"),
  });
  await agent.upsertItemRule(makeRule());

  const result = await agent.evaluateReply({
    sessionId: "s-floor",
    buyerId: "b-floor",
    itemId: "item-1",
    message: "能便宜点吗",
  });

  assert.equal(result.handled, true);
  assert.equal(result.degraded, true);
  assert.equal(result.reason, "llm_floor_violation_fallback_rule");
  assert.equal(result.offeredPrice, 950);
  assert.equal(result.replyText.includes("300"), false);
  assert.equal(result.replyText.includes("950"), true);
});

test("pricing-agent LLM 未配置时按 llmFallbackToRule 降级", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig(),
    store,
    llmClient: {
      isConfigured: () => false,
      completeChat: async () => {
        throw new Error("should not be called");
      },
    },
  });
  await agent.upsertItemRule(makeRule());

  const result = await agent.evaluateReply({
    sessionId: "s-offline",
    buyerId: "b-offline",
    itemId: "item-1",
    message: "便宜一点可以吗",
  });
  assert.equal(result.handled, true);
  assert.equal(result.degraded, true);
  assert.equal(result.reason, "llm_fallback_rule");
});

test("pricing-agent llmFallbackToRule=false 时回退透传", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig({ llmFallbackToRule: false }),
    store,
    llmClient: {
      isConfigured: () => true,
      completeChat: async () => {
        const error = new Error("timed out");
        error.code = "LLM_TIMEOUT";
        throw error;
      },
    },
  });
  await agent.upsertItemRule(makeRule());

  const result = await agent.evaluateReply({
    sessionId: "s-passthrough",
    buyerId: "b-passthrough",
    itemId: "item-1",
    message: "能不能便宜一点",
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "llm_unavailable_passthrough");
});

test("pricing-agent LLM 越过底价且禁止规则回退时返回 llm_floor_violation", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig({ llmFallbackToRule: false }),
    store,
    llmClient: makeLlm("这个我直接给您 300 元成交吧"),
  });
  await agent.upsertItemRule(makeRule());

  const result = await agent.evaluateReply({
    sessionId: "s-floor-passthrough",
    buyerId: "b-floor-passthrough",
    itemId: "item-1",
    message: "能便宜点吗",
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "llm_floor_violation");
  assert.equal(await agent.getSessionState("s-floor-passthrough::b-floor-passthrough"), null);
});

test("pricing-agent 先 tech 后 bargain 时首个 bargain 轮次为 1", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig(),
    store,
    llmClient: makeLlm("好的，48 小时内安排发货"),
  });
  await agent.upsertItemRule(makeRule());

  const tech = await agent.evaluateReply({
    sessionId: "s-mixed-intent",
    buyerId: "b-mixed-intent",
    itemId: "item-1",
    message: "怎么发货，几天能到",
  });
  assert.equal(tech.handled, true);
  assert.equal(tech.intent, "tech");

  const bargain = await agent.evaluateReply({
    sessionId: "s-mixed-intent",
    buyerId: "b-mixed-intent",
    itemId: "item-1",
    message: "能便宜点吗",
  });
  assert.equal(bargain.handled, true);
  assert.equal(bargain.intent, "bargain");
  assert.equal(bargain.round, 1);
  assert.equal(bargain.offeredPrice, 950);

  const session = await agent.getSessionState("s-mixed-intent::b-mixed-intent");
  assert.equal(session.round, 1);
});

test("store 损坏 JSON 状态文件抛 STORE_STATE_CORRUPT 且不静默覆盖", async (t) => {
  const { dir, store } = makeStore(t);
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const corruptPath = path.join(stateDir, "pricing_rules.json");
  fs.writeFileSync(corruptPath, "{ this is not json", "utf8");

  await assert.rejects(
    () => store.readState("pricing_rules", {}),
    (error) => {
      assert.equal(error.code, "STORE_STATE_CORRUPT");
      assert.equal(error.statusCode, 500);
      return true;
    },
  );
  assert.equal(fs.readFileSync(corruptPath, "utf8"), "{ this is not json");
});

test("pricing-agent 遇损坏规则文件不静默吞掉错误", async (t) => {
  silenceConsoleError(t);
  const { dir, store } = makeStore(t);
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "pricing_rules.json"), "{broken", "utf8");

  const agent = createPricingAgentService({ config: makePricingConfig(), store });
  await assert.rejects(
    () =>
      agent.evaluateReply({
        sessionId: "s1",
        buyerId: "b1",
        itemId: "item-1",
        message: "便宜点",
      }),
    (error) => {
      assert.equal(error.code, "STORE_STATE_CORRUPT");
      return true;
    },
  );
});

test("ops-enhancer 关闭开关时跳过评价跟进", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({
    config: { ops: { rateFollowupEnabled: false, rateFollowupDryRun: true } },
    store,
  });

  const result = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "o-1", accountId: "acc-1" },
  });
  assert.equal(result.action, "rate_followup_skipped");
  assert.equal(result.reason, "disabled");
});

test("ops-enhancer 同 orderId 并发重投只触发一次 dry_run", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({
    config: {
      ops: { rateFollowupEnabled: true, rateFollowupDryRun: true, rateFollowupCooldownSec: 0 },
    },
    store,
  });

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      enhancer.processSellerEvent({
        type: "order.rated",
        payload: { orderId: "order-dup", accountId: "acc-1", buyerId: "buyer-1" },
      }),
    ),
  );

  const dryRuns = results.filter((item) => item.action === "rate_followup_dry_run");
  const skipped = results.filter((item) => item.action === "rate_followup_skipped");
  assert.equal(dryRuns.length, 1);
  assert.equal(skipped.length, 4);
  for (const item of skipped) {
    assert.equal(item.reason, "already_followed_up");
  }

  const ledger = await enhancer.listFollowupLedger();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].orderId, "order-dup");
  assert.equal(ledger[0].status, "dry_run");

  const audit = await store.listEvents("ops_followup_audit", 50);
  assert.equal(audit.length, 1);
});

test("ops-enhancer 账号级冷却窗口拦截第二单", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({
    config: {
      ops: { rateFollowupEnabled: true, rateFollowupDryRun: true, rateFollowupCooldownSec: 3600 },
    },
    store,
  });

  const first = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-a", accountId: "acc-same" },
  });
  assert.equal(first.action, "rate_followup_dry_run");

  const second = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-b", accountId: "acc-same" },
  });
  assert.equal(second.action, "rate_followup_skipped");
  assert.equal(second.reason, "cooldown_active");
});

test("ops-enhancer 同账号不同订单并发受账号冷却锁限制", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({
    config: {
      ops: { rateFollowupEnabled: true, rateFollowupDryRun: true, rateFollowupCooldownSec: 3600 },
    },
    store,
  });

  const results = await Promise.all([
    enhancer.processSellerEvent({
      type: "order.rated",
      payload: { orderId: "order-concurrent-a", accountId: "acc-concurrent", buyerId: "buyer-a" },
    }),
    enhancer.processSellerEvent({
      type: "order.rated",
      payload: { orderId: "order-concurrent-b", accountId: "acc-concurrent", buyerId: "buyer-b" },
    }),
  ]);

  const dryRuns = results.filter((item) => item.action === "rate_followup_dry_run");
  const skipped = results.filter((item) => item.action === "rate_followup_skipped");
  assert.equal(dryRuns.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "cooldown_active");

  const ledger = await enhancer.listFollowupLedger();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].accountId, "acc-concurrent");
});

test("ops-enhancer 实发走注入的聊天客户端只发一次", async (t) => {
  const { store } = makeStore(t);
  const sent = [];
  const enhancer = createOpsEnhancer({
    config: {
      ops: { rateFollowupEnabled: true, rateFollowupDryRun: false, rateFollowupCooldownSec: 0 },
    },
    store,
    ydisksClient: {
      sendChatMessage: async (message) => {
        sent.push(message);
        return { ok: true };
      },
    },
  });

  const result = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-send", accountId: "acc-send", buyerId: "buyer-send" },
  });
  assert.equal(result.action, "rate_followup_sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].api, "chat:send");

  const replay = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-send", accountId: "acc-send", buyerId: "buyer-send" },
  });
  assert.equal(replay.action, "rate_followup_skipped");
  assert.equal(replay.reason, "already_followed_up");
  assert.equal(sent.length, 1);
});

test("ops-enhancer 外发抛错保留 pending_uncertain 并防重复发送", async (t) => {
  const { store } = makeStore(t);
  let sends = 0;
  const enhancer = createOpsEnhancer({
    config: {
      ops: { rateFollowupEnabled: true, rateFollowupDryRun: false, rateFollowupCooldownSec: 0 },
    },
    store,
    ydisksClient: {
      sendChatMessage: async () => {
        sends += 1;
        throw new Error("network reset");
      },
    },
  });

  const first = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-uncertain", accountId: "acc-uncertain", buyerId: "buyer-u" },
  });
  assert.equal(first.action, "rate_followup_skipped");
  assert.equal(first.reason, "pending_uncertain");

  const ledger = await enhancer.listFollowupLedger();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "pending_uncertain");

  const audit = await store.listEvents("ops_followup_audit", 10);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].status, "pending_uncertain");

  const replay = await enhancer.processSellerEvent({
    type: "order.rated",
    payload: { orderId: "order-uncertain", accountId: "acc-uncertain", buyerId: "buyer-u" },
  });
  assert.equal(replay.action, "rate_followup_skipped");
  assert.equal(replay.reason, "already_followed_up");
  assert.equal(sends, 1);
});

test("ops-enhancer 擦亮连续失败达阈值归集告警", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({
    config: { ops: { polishFailureThreshold: 2 } },
    store,
  });

  const first = await enhancer.processSellerEvent({
    type: "polish.failed",
    payload: { accountId: "acc-polish" },
  });
  assert.equal(first.action, "ignored");

  const second = await enhancer.processSellerEvent({
    type: "polish.failed",
    payload: { accountId: "acc-polish" },
  });
  assert.equal(second.action, "alert_recorded");

  const alerts = await enhancer.listAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, "polish_failed");
});

test("ops-enhancer 风控事件写入告警频道", async (t) => {
  const { store } = makeStore(t);
  const enhancer = createOpsEnhancer({ config: { ops: {} }, store });

  const result = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-risk", detail: "captcha storm" },
  });
  assert.equal(result.action, "alert_recorded");

  const alerts = await enhancer.listAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, "risk_triggered");
  assert.equal(alerts[0].accountId, "acc-risk");
});

test("ops-enhancer 无 updateState 的 store 触发告警不抛 TypeError", async () => {
  const state = new Map();
  const minimalStore = {
    readState: async (namespace, fallback) => {
      if (!state.has(namespace)) {
        return fallback;
      }
      return JSON.parse(JSON.stringify(state.get(namespace)));
    },
    writeState: async (namespace, value) => {
      state.set(namespace, JSON.parse(JSON.stringify(value)));
    },
  };
  const enhancer = createOpsEnhancer({ config: { ops: {} }, store: minimalStore });

  const result = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-no-update", detail: "captcha storm" },
  });
  assert.equal(result.action, "alert_recorded");

  const alerts = await enhancer.listAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, "risk_triggered");
  assert.equal(alerts[0].accountId, "acc-no-update");
});

test("ops-enhancer 注入 riskGuard 时自动上报风控结果并校验 egressId", async (t) => {
  const { store } = makeStore(t);
  const reports = [];
  const enhancer = createOpsEnhancer({
    config: { ops: {} },
    store,
    riskGuard: {
      reportOutcome: async (input) => {
        reports.push(input);
      },
    },
  });

  const first = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-guard-default", detail: "captcha storm", riskCode: "captcha_required" },
  });
  assert.equal(first.action, "alert_recorded");
  assert.deepEqual(first.guardReport, { ok: true, egressId: "egress-seller-default" });

  const second = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-guard-explicit", egressId: "egress-seller-2", action: "list" },
  });
  assert.deepEqual(second.guardReport, { ok: true, egressId: "egress-seller-2" });

  const third = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-guard-invalid", egressId: "../escape" },
  });
  assert.deepEqual(third.guardReport, { ok: true, egressId: "egress-seller-default" });

  assert.equal(reports.length, 3);
  for (const report of reports) {
    assert.equal(report.source, "ops_enhancer");
    assert.equal(report.outcome, "risk_hit");
  }
  assert.equal(reports[0].egressId, "egress-seller-default");
  assert.equal(reports[0].action, "detail");
  assert.equal(reports[0].riskCode, "captcha_required");
  assert.equal(reports[1].egressId, "egress-seller-2");
  assert.equal(reports[1].action, "list");
  assert.equal(reports[2].egressId, "egress-seller-default");
});

test("ops-enhancer riskGuard 上报异常仍写入告警并通知，guardReport.ok 为 false", async (t) => {
  const { store } = makeStore(t);
  let notified = null;
  let resolveNotify;
  const notifyDone = new Promise((resolve) => {
    resolveNotify = resolve;
  });
  const enhancer = createOpsEnhancer({
    config: { ops: {} },
    store,
    notifyFn: (alert) => {
      notified = alert;
      resolveNotify();
    },
    riskGuard: {
      reportOutcome: async () => {
        throw new Error("guard down");
      },
    },
  });

  const result = await enhancer.processSellerEvent({
    type: "risk.triggered",
    payload: { accountId: "acc-guard-fail", detail: "captcha storm" },
  });
  assert.equal(result.action, "alert_recorded");
  assert.equal(result.guardReport.ok, false);
  assert.equal(result.guardReport.error, "risk_guard_report_failed");

  const alerts = await enhancer.listAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, "risk_triggered");
  assert.equal(alerts[0].accountId, "acc-guard-fail");

  await notifyDone;
  assert.equal(notified.type, "risk_triggered");
  assert.equal(notified.accountId, "acc-guard-fail");
});

test("seller-adapter 无 pricingAgent 时透传内置 AI", async (t) => {
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({ store });

  const result = await adapter.handleAgentCallback({
    sessionId: "s1",
    buyerId: "b1",
    itemId: "item-1",
    message: "便宜点",
  });
  assert.deepEqual(result, { handled: false, reason: "passthrough_to_builtin_ai" });
});

test("seller-adapter pricingAgent 抛异常时降级透传不阻断", async (t) => {
  silenceConsoleError(t);
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({
    store,
    pricingAgent: {
      evaluateReply: async () => {
        throw new Error("boom");
      },
    },
  });

  const result = await adapter.handleAgentCallback({
    sessionId: "s1",
    buyerId: "b1",
    itemId: "item-1",
    message: "便宜点",
  });
  assert.deepEqual(result, { handled: false, reason: "passthrough_to_builtin_ai" });
});

test("seller-adapter pricing_disabled 时透传内置 AI", async (t) => {
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({
    store,
    pricingAgent: {
      evaluateReply: async () => ({ handled: false, reason: "pricing_disabled" }),
    },
  });

  const result = await adapter.handleAgentCallback({
    sessionId: "s1",
    buyerId: "b1",
    itemId: "item-1",
    message: "便宜点",
  });
  assert.deepEqual(result, { handled: false, reason: "passthrough_to_builtin_ai" });
});

test("seller-adapter 脏回调抛 400", async (t) => {
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({ store });

  await assert.rejects(
    () => adapter.handleAgentCallback(null),
    (error) => {
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
});

test("seller-adapter 卖家事件接 opsEnhancer 并保留落盘", async (t) => {
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({
    store,
    opsEnhancer: {
      processSellerEvent: async () => ({
        action: "rate_followup_dry_run",
        reason: "dry_run",
        orderId: "order-1",
      }),
    },
  });

  const record = await adapter.handleSellerEvent({
    type: "order.rated",
    orderId: "order-1",
    itemId: "item-1",
  });
  assert.equal(record.orderId, "order-1");
  assert.equal(record.ops.action, "rate_followup_dry_run");

  const events = await adapter.listRecent(10);
  assert.equal(events.length, 1);
  assert.equal(events[0].orderId, "order-1");
});

test("seller-adapter opsEnhancer 异常时仍保留原始事件", async (t) => {
  silenceConsoleError(t);
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({
    store,
    opsEnhancer: {
      processSellerEvent: async () => {
        throw new Error("ops boom");
      },
    },
  });

  const record = await adapter.handleSellerEvent({
    type: "order.rated",
    orderId: "order-2",
    itemId: "item-2",
  });
  assert.equal(record.orderId, "order-2");
  assert.equal(record.ops, undefined);

  const events = await adapter.listRecent(10);
  assert.equal(events.length, 1);
  assert.equal(events[0].orderId, "order-2");
});

test("seller-adapter 缺 item/order 的卖家事件抛 400", async (t) => {
  const { store } = makeStore(t);
  const adapter = createSellerAdapter({ store });

  await assert.rejects(
    () => adapter.handleSellerEvent({ type: "order.rated" }),
    (error) => {
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
});

test("pricing-agent 非货币单位数字不误判底价越界且透传不消耗轮次", async (t) => {
  const { store } = makeStore(t);
  const agent = createPricingAgentService({
    config: makePricingConfig({ llmFallbackToRule: true }),
    store,
    llmClient: {
      isConfigured: () => true,
      completeChat: async () => ({
        text: "48 小时内发货，2 件包邮，第 3 轮优惠价 960 元",
        model: "mock-llm",
      }),
    },
  });
  await agent.upsertItemRule(makeRule({ listPrice: 1000, floorPrice: 800, stepAmount: 50 }));

  const reply = await agent.evaluateReply({
    sessionId: "s-unit",
    buyerId: "b-unit",
    itemId: "item-1",
    message: "能便宜点吗",
  });
  assert.equal(reply.handled, true);
  assert.equal(reply.degraded, false);
  assert.equal(reply.reason, "llm_reply_ok");

  const passthroughAgent = createPricingAgentService({
    config: makePricingConfig({ llmFallbackToRule: false }),
    store,
    llmClient: {
      isConfigured: () => true,
      completeChat: async () => {
        const err = new Error("timeout");
        err.code = "LLM_TIMEOUT";
        throw err;
      },
    },
  });
  const missed = await passthroughAgent.evaluateReply({
    sessionId: "s-miss",
    buyerId: "b-miss",
    itemId: "item-1",
    message: "再便宜点",
  });
  assert.equal(missed.handled, false);
  assert.equal(await passthroughAgent.getSessionState("s-miss::b-miss"), null);
});

test("ops-enhancer send_failed 回滚占位与冷却允许重试，且 pricing-agent 拒绝空白 stepAmount 与原型键", async (t) => {
  const { store } = makeStore(t);
  let calls = 0;
  const enhancer = createOpsEnhancer({
    config: {
      ops: {
        rateFollowupEnabled: true,
        rateFollowupDryRun: false,
        rateFollowupCooldownSec: 3600,
      },
    },
    store,
    ydisksClient: {
      sendChat: async () => {
        calls += 1;
        return calls === 1 ? { ok: false, code: "TEMP_REJECT" } : { ok: true };
      },
    },
    now: () => 1_700_000_000_000,
  });

  const first = await enhancer.processSellerEvent({
    type: "order.rated",
    orderId: "ord-retry-1",
    accountId: "acc-retry-1",
  });
  assert.equal(first.reason, "send_failed");

  const second = await enhancer.processSellerEvent({
    type: "order.rated",
    orderId: "ord-retry-1",
    accountId: "acc-retry-1",
  });
  assert.equal(second.reason, "sent");
  assert.equal(calls, 2);

  const agent = createPricingAgentService({ config: makePricingConfig(), store });
  const rule = await agent.upsertItemRule(makeRule({ itemId: "item-blank-step", stepAmount: "   " }));
  assert.ok(rule.stepAmount > 0);
  assert.throws(() => agent.upsertItemRule(makeRule({ itemId: "__proto__" })), (error) => {
    assert.equal(error.statusCode, 400);
    return true;
  });
});
