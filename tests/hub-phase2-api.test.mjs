import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createHubServer } from "../hub/src/server.mjs";
import { createJsonStore } from "../hub/src/store.mjs";
import { createSellerAdapter } from "../hub/src/adapters/seller-adapter.mjs";
import { createPricingAgentService } from "../hub/src/services/pricing-agent.mjs";
import { createOpsEnhancer } from "../hub/src/services/ops-enhancer.mjs";
import { createCaptchaSolverAdapter } from "../hub/src/adapters/captcha-solver-adapter.mjs";
import { createListingAdapter } from "../hub/src/adapters/listing-adapter.mjs";
import { createListingDraftService } from "../hub/src/services/listing-draft-service.mjs";
import { createHandoffService } from "../hub/src/services/handoff-service.mjs";
import { createRuntimeStatusService } from "../hub/src/services/runtime-status.mjs";
import { createOpenAiCompatibleClient } from "../hub/src/services/llm-client.mjs";

const AGENT_TOKEN = "phase2-agent-token";
const WEBHOOK_SECRET = "phase2-webhook-secret";
const LLM_API_KEY = "sk-phase2-llm-secret";
const SOLVER_SECRET = "phase2-solver-secret";
const GOOFISH_BIN = "C:\\Users\\tester\\goofish-cli.exe";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-phase2-api-"));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startUpstream(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        if (!res.writableEnded) {
          res.end();
        }
      });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  let closed = false;

  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function openAiPayload(content) {
  return {
    model: "mock-llm",
    usage: { total_tokens: 12 },
    choices: [{ message: { role: "assistant", content } }],
  };
}

async function startLlmMock(modeRef, capture) {
  return startUpstream(async (req, res) => {
    const raw = await readRequestBody(req);
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    capture.push({ url: req.url, headers: req.headers, body });

    if (modeRef.mode === "slow") {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(openAiPayload("亲，可以聊聊")));
        }
      }, 600);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(openAiPayload("亲，这款给您优惠到 950 元，包邮到手哦~")));
  });
}

async function startSolverMock(capture) {
  return startUpstream(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/captcha/slider-solve") {
      const raw = await readRequestBody(req);
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      capture.push({ headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          status: "solved",
          message: "ok",
          cookies_patch: { _m_h5_tk: "patched" },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
}

function createGoofishRunner(calls) {
  return (file, args, options, done) => {
    calls.push({ file, args: args.slice() });
    const head = args.slice(0, 2).join(" ");
    if (args[0] === "version") {
      done(null, "goofish-cli 0.10.0", "");
      return;
    }
    if (head === "category recommend") {
      done(null, JSON.stringify({ categoryId: "cat-mock-1", cat_id: "cat-mock-1", cat_name: "电子资料", channel_cat_id: "ch-1" }), "");
      return;
    }
    if (head === "item publish") {
      done(null, JSON.stringify({ itemId: "item-mock-published" }), "");
      return;
    }
    done(new Error(`unexpected goofish command: ${head}`), "", "");
  };
}

function createMonitorAdapter() {
  const events = [];
  return {
    async handleWebhook(payload) {
      const event = { id: `monitor-${events.length + 1}`, payload };
      events.push(event);
      return event;
    },
    async listRecent(limit) {
      return events.slice(-limit).reverse();
    },
  };
}

async function startHub(t, options = {}) {
  const dir = createTempDir();
  const llmMode = { mode: options.llmMode || "ok" };
  const llmCalls = [];
  const solverCalls = [];
  const goofishCalls = [];

  const llmUpstream = await startLlmMock(llmMode, llmCalls);
  const solverUpstream = await startSolverMock(solverCalls);

  const config = {
    host: "127.0.0.1",
    port: 0,
    monitorUrl: "",
    ydisksUrl: "",
    pricing: {
      enabled: true,
      maxRounds: 10,
      llmFallbackToRule: options.llmFallbackToRule !== false,
    },
    llm: { timeoutMs: 200 },
    ops: {
      rateFollowupEnabled: true,
      rateFollowupDryRun: true,
      rateFollowupCooldownSec: 0,
    },
    listing: { livePublishEnabled: true, cliTimeoutMs: 1000 },
    solver: { baseUrl: solverUpstream.baseUrl, secret: SOLVER_SECRET, timeoutMs: 1000 },
  };

  const store = createJsonStore(dir);
  const llmClient = createOpenAiCompatibleClient({
    baseUrl: `${llmUpstream.baseUrl}/v1`,
    apiKey: LLM_API_KEY,
    model: "mock-llm",
    timeoutMs: 200,
  });
  const pricingAgent = createPricingAgentService({ config, store, llmClient });
  const opsEnhancer = createOpsEnhancer({ config, store });
  const sellerAdapter = createSellerAdapter({
    store,
    agentToken: AGENT_TOKEN,
    webhookSecret: WEBHOOK_SECRET,
    pricingAgent,
    opsEnhancer,
  });
  const handoffService = createHandoffService({ store });
  const captchaSolverAdapter = createCaptchaSolverAdapter({
    baseUrl: solverUpstream.baseUrl,
    secret: SOLVER_SECRET,
    timeoutMs: 1000,
  });
  const listingAdapter = createListingAdapter({
    goofishBin: GOOFISH_BIN,
    execFileImpl: createGoofishRunner(goofishCalls),
    livePublishEnabled: true,
    cliTimeoutMs: 1000,
  });
  const listingDraftService = createListingDraftService({ store, listingAdapter, handoffService });
  const runtimeStatus = createRuntimeStatusService({ config, captchaSolverAdapter, listingAdapter });

  const hub = createHubServer({
    config,
    store,
    monitorAdapter: createMonitorAdapter(),
    sellerAdapter,
    handoffService,
    runtimeStatus,
    pricingAgent,
    opsEnhancer,
    captchaSolverAdapter,
    listingDraftService,
  });

  const listening = await hub.start();

  t.after(async () => {
    await hub.stop();
    await llmUpstream.close();
    await solverUpstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${listening.port}`,
    dir,
    store,
    config,
    llmMode,
    llmCalls,
    solverCalls,
    goofishCalls,
    llmUpstream,
    solverUpstream,
  };
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  if (text.trim() !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, text };
}

function jsonInit(payload, headers = {}, method = "POST") {
  return {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  };
}

function authHeaders() {
  return { authorization: `Bearer ${AGENT_TOKEN}` };
}

function signBody(raw) {
  return crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw, "utf8").digest("hex");
}

async function postSellerWebhook(baseUrl, payload, signature) {
  const raw = JSON.stringify(payload);
  return requestJson(`${baseUrl}/api/v1/webhooks/seller`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-signature": signature === undefined ? signBody(raw) : signature,
    },
    body: raw,
  });
}

function makeRulePayload(overrides = {}) {
  return {
    itemId: "item-phase2",
    title: "Phase2 测试商品",
    listPrice: 1000,
    floorPrice: 500,
    stepAmount: 50,
    maxRounds: 10,
    ...overrides,
  };
}

function buildPath(baseUrl, pathname) {
  return `${baseUrl}${pathname}`;
}

test("议价规则 CRUD 与会话阶梯议价经 LLM 回环命中", async (t) => {
  const hub = await startHub(t);

  const unauthorized = await requestJson(buildPath(hub.baseUrl, "/api/v1/pricing/rules"));
  assert.equal(unauthorized.status, 401);

  const created = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/pricing/rules"),
    jsonInit(makeRulePayload(), authHeaders()),
  );
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.rule.itemId, "item-phase2");
  assert.equal(created.body.rule.stepAmount, 50);
  assert.equal(created.text.includes(LLM_API_KEY), false);

  const listed = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/pricing/rules"),
    { headers: authHeaders() },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.rules.length, 1);

  const callback = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/agent/ydisks"),
    jsonInit(
      {
        sessionId: "session-phase2",
        buyerId: "buyer-phase2",
        itemId: "item-phase2",
        message: "能便宜点吗",
      },
      authHeaders(),
    ),
  );
  assert.equal(callback.status, 200);
  assert.equal(callback.body.ok, true);
  assert.equal(callback.body.handled, true);
  assert.equal(callback.body.intent, "bargain");
  assert.equal(callback.body.round, 1);
  assert.equal(callback.body.offeredPrice, 950);
  assert.equal(callback.body.degraded, false);
  assert.match(callback.body.replyText, /950/);
  assert.equal(callback.text.includes(LLM_API_KEY), false);

  assert.equal(hub.llmCalls.length, 1);
  assert.equal(hub.llmCalls[0].url, "/v1/chat/completions");
  assert.equal(hub.llmCalls[0].headers.authorization, `Bearer ${LLM_API_KEY}`);
  assert.equal(hub.llmCalls[0].body.model, "mock-llm");

  const dirtyRule = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/pricing/rules"),
    jsonInit(makeRulePayload({ floorPrice: -10 }), authHeaders()),
  );
  assert.equal(dirtyRule.status, 400);
  assert.equal(dirtyRule.body.code, "INVALID_PRICE_RULE");
  assert.equal(dirtyRule.text.includes("C:\\"), false);

  const rulesAfterDirty = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/pricing/rules"),
    { headers: authHeaders() },
  );
  assert.equal(rulesAfterDirty.body.rules.length, 1);

  const badJson = await requestJson(buildPath(hub.baseUrl, "/api/v1/pricing/rules"), {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders() },
    body: "{ not-json",
  });
  assert.equal(badJson.status, 400);

  const dirtyCallback = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/agent/ydisks"),
    jsonInit([], authHeaders()),
  );
  assert.equal(dirtyCallback.status, 400);
});

test("LLM 超时回落为直接透传且不泄露密钥", async (t) => {
  const hub = await startHub(t, { llmMode: "slow", llmFallbackToRule: false });

  const created = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/pricing/rules"),
    jsonInit(makeRulePayload({ itemId: "item-timeout" }), authHeaders()),
  );
  assert.equal(created.status, 200);

  const callback = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/agent/ydisks"),
    jsonInit(
      {
        sessionId: "session-timeout",
        buyerId: "buyer-timeout",
        itemId: "item-timeout",
        message: "能不能再便宜一点",
      },
      authHeaders(),
    ),
  );

  assert.equal(callback.status, 200);
  assert.equal(callback.body.ok, true);
  assert.equal(callback.body.handled, false);
  assert.equal(callback.body.reason, "llm_unavailable_passthrough");
  assert.equal(hub.llmCalls.length, 1);
  assert.equal(callback.text.includes(LLM_API_KEY), false);
  assert.equal(callback.text.includes("timed out"), false);
});

test("卖家 webhook 触发 rate_followup 干跑、并发重投幂等与风控告警", async (t) => {
  const hub = await startHub(t);
  const payload = {
    type: "order.rated",
    orderId: "order-phase2",
    accountId: "acc-phase2",
    buyerId: "buyer-phase2",
  };

  const responses = await Promise.all(
    Array.from({ length: 5 }, () => postSellerWebhook(hub.baseUrl, payload)),
  );
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.event.ops.orderId, "order-phase2");
  }

  const actions = responses.map((response) => response.body.event.ops.action);
  assert.equal(actions.filter((action) => action === "rate_followup_dry_run").length, 1);
  assert.equal(actions.filter((action) => action === "rate_followup_skipped").length, 4);
  for (const response of responses) {
    if (response.body.event.ops.action === "rate_followup_skipped") {
      assert.equal(response.body.event.ops.reason, "already_followed_up");
    }
  }

  const followups = await requestJson(buildPath(hub.baseUrl, "/api/v1/ops/followups"));
  assert.equal(followups.status, 200);
  assert.equal(followups.body.followups.length, 1);
  assert.equal(followups.body.followups[0].orderId, "order-phase2");
  assert.equal(followups.body.followups[0].status, "dry_run");

  const risk = await postSellerWebhook(hub.baseUrl, {
    type: "risk.triggered",
    orderId: "order-risk",
    accountId: "acc-risk",
  });
  assert.equal(risk.status, 200);
  assert.equal(risk.body.event.ops.action, "alert_recorded");

  const alerts = await requestJson(buildPath(hub.baseUrl, "/api/v1/ops/alerts"));
  assert.equal(alerts.status, 200);
  assert.equal(alerts.body.alerts.length, 1);
  assert.equal(alerts.body.alerts[0].type, "risk_triggered");

  const unauthorized = await postSellerWebhook(hub.baseUrl, payload, "bad-signature");
  assert.equal(unauthorized.status, 401);

  const dirty = await postSellerWebhook(hub.baseUrl, { type: "order.rated" });
  assert.equal(dirty.status, 400);
  assert.equal(dirty.body.error.includes("item_id or order_id"), true);
});

test("captcha 求解成功回环、脏入参与不可达降级", async (t) => {
  const hub = await startHub(t);

  const solved = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit({
      url: "https://example.com/captcha",
      accountId: "acc-phase2",
      browserTimeout: 30,
      mode: "auto",
    }, authHeaders()),
  );
  assert.equal(solved.status, 200);
  assert.equal(solved.body.ok, true);
  assert.equal(solved.body.success, true);
  assert.equal(solved.body.status, "solved");
  assert.equal(solved.body.cookies_patch._m_h5_tk, "patched");
  assert.equal(solved.text.includes(SOLVER_SECRET), false);

  assert.equal(hub.solverCalls.length, 1);
  assert.equal(hub.solverCalls[0].headers["x-slider-secret"], SOLVER_SECRET);
  assert.equal(hub.solverCalls[0].body.account_id, "acc-phase2");
  assert.equal(hub.solverCalls[0].body.browser_timeout, 30);

  const badUrl = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit({ url: "ftp://example.com/x", accountId: "acc-phase2" }, authHeaders()),
  );
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.body.error, "captcha_url_invalid");

  const badAccount = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit({ url: "https://example.com/captcha", accountId: "../escape" }, authHeaders()),
  );
  assert.equal(badAccount.status, 400);
  assert.equal(badAccount.body.error, "account_alias_invalid");

  const badPayload = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit([1, 2, 3], authHeaders()),
  );
  assert.equal(badPayload.status, 400);

  await hub.solverUpstream.close();

  const unreachable = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit({ url: "https://example.com/captcha", accountId: "acc-phase2" }, authHeaders()),
  );
  assert.equal(unreachable.status, 503);
  assert.equal(unreachable.body.ok, false);
  assert.equal(unreachable.body.status, "unavailable");
  assert.equal(unreachable.body.message, "solver_unreachable");
  assert.equal(unreachable.text.includes(SOLVER_SECRET), false);
});

test("listing 草稿未确认拒绝、并发确认发布一次与重复发布 409", async (t) => {
  const hub = await startHub(t);

  const created = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/listings/drafts"),
    jsonInit({ title: "Phase2 草稿", price: 88, images: ["a.png"] }, authHeaders()),
  );
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.draft.status, "draft");
  const draftId = created.body.draft.draftId;
  assert.equal(typeof draftId, "string");

  const publishPath = buildPath(
    hub.baseUrl,
    `/api/v1/listings/drafts/${encodeURIComponent(draftId)}/publish`,
  );

  const unconfirmed = await requestJson(publishPath, jsonInit({ confirmed: false }, authHeaders()));
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.body.code, "CONFIRMATION_REQUIRED");

  const prepared = await requestJson(
    buildPath(hub.baseUrl, `/api/v1/listings/drafts/${encodeURIComponent(draftId)}/prepare`),
    { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: "{}" },
  );
  assert.equal(prepared.status, 200);
  assert.equal(prepared.body.draft.status, "prepared");
  assert.equal(prepared.body.draft.categoryRecommendation.categoryId, "cat-mock-1");

  const [first, second] = await Promise.all([
    requestJson(publishPath, jsonInit({ confirmed: true }, authHeaders())),
    requestJson(publishPath, jsonInit({ confirmed: true }, authHeaders())),
  ]);
  const statuses = [first.status, second.status].sort((left, right) => left - right);
  assert.deepEqual(statuses, [200, 409]);

  const published = [first, second].find((response) => response.status === 200);
  assert.equal(published.body.draft.status, "published");
  assert.equal(published.body.draft.publishResult.itemId, "item-mock-published");

  const publishedCalls = hub.goofishCalls.filter((call) => call.args[0] === "item" && call.args[1] === "publish");
  assert.equal(publishedCalls.length, 1);
  assert.equal(publishedCalls[0].file, GOOFISH_BIN);

  const repeated = await requestJson(publishPath, jsonInit({ confirmed: true }, authHeaders()));
  assert.equal(repeated.status, 409);
  assert.equal(repeated.body.code, "DRAFT_ALREADY_PROCESSING_OR_PUBLISHED");

  const listDrafts = await requestJson(buildPath(hub.baseUrl, "/api/v1/listings/drafts?limit=10"));
  assert.equal(listDrafts.body.drafts.length, 1);

  const seeded = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/handoffs"),
    jsonInit({
      handoff_id: "handoff-phase2",
      source_project_id: "images",
      target_project_id: "xianyu",
      revision: 1,
      status: "succeeded",
      payload: { title: "交接草稿", price: 66, images: ["b.png"] },
    }, authHeaders()),
  );
  assert.equal(seeded.status, 200);

  const imported = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/listings/drafts/from-handoff"),
    jsonInit({ handoffId: "handoff-phase2" }, authHeaders()),
  );
  assert.equal(imported.status, 200);
  assert.equal(imported.body.draft.source, "handoff");
  assert.equal(imported.body.draft.handoffId, "handoff-phase2");
  assert.deepEqual(imported.body.draft.images, ["b.png"]);

  const missingHandoff = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/listings/drafts/from-handoff"),
    jsonInit({ handoffId: "handoff-missing" }, authHeaders()),
  );
  assert.equal(missingHandoff.status, 404);
  assert.equal(missingHandoff.body.code, "HANDOFF_NOT_FOUND");
});

test("phase2 写接口未鉴权返回 401 且不泄露 cookie 补丁，跨站 Origin 返回 403", async (t) => {
  const hub = await startHub(t);

  const captchaUnauthorized = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit({ url: "https://example.com/captcha", accountId: "acc-phase2" }),
  );
  assert.equal(captchaUnauthorized.status, 401);
  assert.equal(captchaUnauthorized.text.includes("cookies_patch"), false);

  const draftUnauthorized = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/listings/drafts"),
    jsonInit({ title: "未鉴权草稿", price: 88 }),
  );
  assert.equal(draftUnauthorized.status, 401);

  const publishUnauthorized = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/listings/drafts/draft_unknown/publish"),
    jsonInit({ confirmed: true }),
  );
  assert.equal(publishUnauthorized.status, 401);
  assert.equal(publishUnauthorized.text.includes("cookies_patch"), false);

  const evilOrigin = await requestJson(
    buildPath(hub.baseUrl, "/api/v1/captcha/solve"),
    jsonInit(
      { url: "https://example.com/captcha", accountId: "acc-phase2" },
      { origin: "https://evil.example", ...authHeaders() },
    ),
  );
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.body.error, "forbidden_origin");
  assert.equal(hub.solverCalls.length, 0);
});

test("capabilities 与 status 中性输出且不泄露本机路径与密钥", async (t) => {
  const hub = await startHub(t);

  const posted = await postSellerWebhook(hub.baseUrl, {
    type: "order.rated",
    orderId: "order-status",
    accountId: "acc-status",
  });
  assert.equal(posted.status, 200);

  const capabilities = await requestJson(buildPath(hub.baseUrl, "/api/v1/capabilities"));
  assert.equal(capabilities.status, 200);
  assert.deepEqual(capabilities.body.capabilities, [
    "monitor",
    "seller_ops",
    "handoff",
    "pricing_assist",
    "captcha_assist",
    "listing",
  ]);

  const status = await requestJson(buildPath(hub.baseUrl, "/api/v1/status"));
  assert.equal(status.status, 200);
  assert.equal(status.body.ok, true);
  assert.deepEqual(status.body.counts, { monitor: 0, seller: 1, handoffs: 0 });
  assert.equal(status.body.runtime.captcha_assist.reachable, true);
  assert.equal(status.body.runtime.listing.reachable, true);

  const serialized = `${capabilities.text}${status.text}`;
  const forbidden = [
    hub.dir,
    os.tmpdir(),
    "127.0.0.1",
    "localhost",
    "C:\\",
    "C:/",
    AGENT_TOKEN,
    WEBHOOK_SECRET,
    LLM_API_KEY,
    SOLVER_SECRET,
    GOOFISH_BIN,
    "goofish",
    "solver",
    "secret",
    "Bearer",
  ];
  for (const token of forbidden) {
    assert.equal(serialized.includes(token), false, `response leaked ${token}`);
  }

  const notFound = await requestJson(buildPath(hub.baseUrl, "/api/v1/phase2/unknown"));
  assert.equal(notFound.status, 404);

  const methodNotAllowed = await requestJson(buildPath(hub.baseUrl, "/api/v1/captcha/solve"));
  assert.equal(methodNotAllowed.status, 405);
});

test("listing-draft-service publishing 租约超时后解锁并抛 PUBLISH_STALE_TIMEOUT", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const clockMs = 1_700_000_000_000;
  const publishCalls = [];
  const service = createListingDraftService({
    store,
    listingAdapter: {
      publishItem: async (draft) => {
        publishCalls.push(draft.draftId);
        return { ok: true, data: { itemId: "item-unlocked" } };
      },
    },
    publishingTimeoutMs: 1000,
    now: () => clockMs,
  });

  const draft = await service.createDraft({ title: "租约超时草稿", price: 12 });
  const staleStartedAt = new Date(clockMs - 10_000).toISOString();
  await store.updateState(
    "listing_drafts",
    (current) => {
      const list = Array.isArray(current) ? current.slice() : [];
      const index = list.findIndex((entry) => entry && entry.draftId === draft.draftId);
      list[index] = {
        ...list[index],
        status: "publishing",
        publishingStartedAt: staleStartedAt,
        updatedAt: staleStartedAt,
      };
      return list;
    },
    [],
  );

  await assert.rejects(
    service.confirmAndPublish(draft.draftId, { confirmed: true }),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "PUBLISH_STALE_TIMEOUT");
      return true;
    },
  );
  assert.equal(publishCalls.length, 0);

  const afterStale = await service.getDraft(draft.draftId);
  assert.equal(afterStale.status, "failed");
  assert.equal(afterStale.lastError.code, "PUBLISH_STALE_TIMEOUT");

  const retried = await service.confirmAndPublish(draft.draftId, { confirmed: true });
  assert.equal(retried.status, "published");
  assert.equal(retried.publishResult.itemId, "item-unlocked");
  assert.equal(publishCalls.length, 1);
});

test("listing-draft-service 租约围栏阻止过期 publishing 任务覆盖新重试结果", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  let clockMs = 1_700_000_000_000;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const firstGate = new Promise((resolve) => {
    finishFirst = resolve;
  });
  let callIndex = 0;

  const service = createListingDraftService({
    store,
    listingAdapter: {
      publishItem: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          releaseFirst();
          return firstGate;
        }
        return { ok: true, data: { itemId: "new-retry-ok" } };
      },
    },
    publishingTimeoutMs: 1000,
    now: () => clockMs,
  });

  const draft = await service.createDraft({ title: "围栏草稿", price: 20 });
  const firstPromise = service.confirmAndPublish(draft.draftId, { confirmed: true });
  await firstStarted;

  clockMs += 5000;
  await assert.rejects(
    service.confirmAndPublish(draft.draftId, { confirmed: true }),
    (error) => error.code === "PUBLISH_STALE_TIMEOUT",
  );

  const retried = await service.confirmAndPublish(draft.draftId, { confirmed: true });
  assert.equal(retried.status, "published");
  assert.equal(retried.publishResult.itemId, "new-retry-ok");

  finishFirst({ ok: false, code: "OLD_TASK_LATE_FAIL", message: "late" });
  await firstPromise;

  const finalDraft = await service.getDraft(draft.draftId);
  assert.equal(finalDraft.status, "published");
  assert.equal(finalDraft.publishResult.itemId, "new-retry-ok");
});

test("listing-draft-service checkPermit 冷却拦截抛 429 且草稿保持原状态", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const permitCalls = [];
  const publishCalls = [];
  const service = createListingDraftService({
    store,
    listingAdapter: {
      publishItem: async (draft) => {
        publishCalls.push(draft.draftId);
        return { ok: true, data: { itemId: "should-not-publish" } };
      },
    },
    riskGuard: {
      checkPermit: async (input) => {
        permitCalls.push(input);
        return { allowed: false, reason: "COOLDOWN_ACTIVE", retry_after_sec: 3600 };
      },
    },
  });

  const draft = await service.createDraft({ title: "冷却拦截草稿", price: 15 });
  await assert.rejects(service.confirmAndPublish(draft.draftId, { confirmed: true }), (error) => {
    assert.equal(error.statusCode, 429);
    assert.equal(error.code, "RISK_GUARD_BLOCKED");
    assert.equal(error.reason, "COOLDOWN_ACTIVE");
    assert.equal(error.retryAfterSec, 3600);
    return true;
  });

  assert.equal(permitCalls.length, 1);
  assert.equal(permitCalls[0].egressId, "egress-seller-default");
  assert.equal(permitCalls[0].action, "detail");
  assert.equal(publishCalls.length, 0);
  const after = await service.getDraft(draft.draftId);
  assert.equal(after.status, "draft");
});

test("listing-draft-service checkPermit 抛异常时 fail-closed 抛 503 且不发布", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const publishCalls = [];
  const service = createListingDraftService({
    store,
    listingAdapter: {
      publishItem: async (draft) => {
        publishCalls.push(draft.draftId);
        return { ok: true, data: { itemId: "should-not-publish" } };
      },
    },
    riskGuard: {
      checkPermit: async () => {
        throw new Error("guard unavailable");
      },
    },
  });

  const draft = await service.createDraft({ title: "风控不可用草稿", price: 16 });
  await assert.rejects(service.confirmAndPublish(draft.draftId, { confirmed: true }), (error) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, "RISK_GUARD_UNAVAILABLE");
    return true;
  });

  assert.equal(publishCalls.length, 0);
  const after = await service.getDraft(draft.draftId);
  assert.equal(after.status, "draft");
});

test("listing-draft-service checkPermit 放行时正常完成发布流程", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const permitCalls = [];
  const publishCalls = [];
  const service = createListingDraftService({
    store,
    listingAdapter: {
      publishItem: async (draft) => {
        publishCalls.push(draft.draftId);
        return { ok: true, data: { itemId: "item-guard-allowed" } };
      },
    },
    riskGuard: {
      checkPermit: async (input) => {
        permitCalls.push(input);
        return { allowed: true };
      },
    },
  });

  const draft = await service.createDraft({ title: "风控放行草稿", price: 17 });
  const published = await service.confirmAndPublish(draft.draftId, { confirmed: true });
  assert.equal(published.status, "published");
  assert.equal(published.publishResult.itemId, "item-guard-allowed");
  assert.equal(permitCalls.length, 1);
  assert.equal(permitCalls[0].egressId, "egress-seller-default");
  assert.equal(permitCalls[0].action, "detail");
  assert.equal(publishCalls.length, 1);
});
