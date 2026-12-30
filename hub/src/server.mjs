import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const SERVICE_NAME = "xianyu-hub";
const MAX_BODY_BYTES = 1024 * 1024;
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 500;
const COUNT_SCAN_LIMIT = 1000000;
const LOOPBACK_HOST = "127.0.0.1";
const STATIC_MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, statusCode, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let finished = false;

    function fail(error) {
      if (finished) {
        return;
      }
      finished = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.resume();
      reject(error);
    }

    req.on("data", (chunk) => {
      if (finished) {
        return;
      }
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        fail(httpError(413, "request body exceeds 1MB limit"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (finished) {
        return;
      }
      finished = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (error) => {
      fail(error);
    });
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (raw.trim() === "") {
    return {};
  }
  const contentType = req.headers["content-type"];
  const contentTypeValue = typeof contentType === "string" ? contentType.toLowerCase() : "";
  if (!contentTypeValue.includes("application/json")) {
    throw httpError(415, "content_type_must_be_json");
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    void error;
    throw httpError(400, "request body must be valid JSON");
  }
}

function parseLimit(url) {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw.trim() === "") {
    return LIST_LIMIT_DEFAULT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw httpError(400, "limit must be a positive integer");
  }
  return Math.min(parsed, LIST_LIMIT_MAX);
}

function requireDependency(name, value, methods) {
  if (!value || typeof value !== "object") {
    throw new TypeError(`createHubServer requires "${name}"`);
  }
  for (const method of methods) {
    if (typeof value[method] !== "function") {
      throw new TypeError(`createHubServer requires "${name}.${method}"`);
    }
  }
}

export function createHubServer({
  config,
  store,
  monitorAdapter,
  sellerAdapter,
  handoffService,
  runtimeStatus,
  pricingAgent = null,
  opsEnhancer = null,
  captchaSolverAdapter = null,
  listingDraftService = null,
  riskGuard = null,
} = {}) {
  const settings = config && typeof config === "object" ? config : {};
  requireDependency("store", store, ["appendEvent", "listEvents", "readHandoffs", "writeHandoffs"]);
  requireDependency("monitorAdapter", monitorAdapter, ["handleWebhook", "listRecent"]);
  requireDependency("sellerAdapter", sellerAdapter, [
    "verifyBearer",
    "handleAgentCallback",
    "verifyWebhookSignature",
    "handleSellerEvent",
    "listRecent",
  ]);
  requireDependency("handoffService", handoffService, ["listHandoffs", "upsertHandoff"]);
  requireDependency("runtimeStatus", runtimeStatus, ["getCapabilities", "getStatus"]);
  if (pricingAgent !== null) {
    requireDependency("pricingAgent", pricingAgent, ["listItemRules", "upsertItemRule"]);
  }
  if (opsEnhancer !== null) {
    requireDependency("opsEnhancer", opsEnhancer, ["listAlerts", "listFollowupLedger"]);
  }
  if (captchaSolverAdapter !== null) {
    requireDependency("captchaSolverAdapter", captchaSolverAdapter, ["requestSolve"]);
  }
  if (listingDraftService !== null) {
    requireDependency("listingDraftService", listingDraftService, [
      "listDrafts",
      "createDraft",
      "importFromHandoff",
      "prepareDraft",
      "confirmAndPublish",
    ]);
  }
  if (riskGuard !== null) {
    requireDependency("riskGuard", riskGuard, [
      "getOverview",
      "updateHostProbe",
      "updateEgressProbe",
      "checkPermit",
      "reportOutcome",
      "setKillSwitch",
      "ackManualReset",
      "recordPassiveSnapshots",
    ]);
  }

  function requireService(name, value) {
    if (value === null) {
      throw httpError(503, `${name}_unavailable`);
    }
    return value;
  }

  function resolvePort() {
    const candidate = Number(settings.port);
    if (Number.isInteger(candidate) && candidate >= 0 && candidate <= 65535) {
      return candidate;
    }
    return 18780;
  }

  function enforceLoopback(host) {
    if (typeof host === "string" && host.trim() !== "" && host.trim() !== LOOPBACK_HOST) {
      throw new TypeError("hub server may only bind to 127.0.0.1");
    }
    return LOOPBACK_HOST;
  }

  const port = resolvePort();
  enforceLoopback(settings.host);
  const webDistDir =
    typeof settings.webDistDir === "string" && settings.webDistDir.trim() !== ""
      ? path.resolve(settings.webDistDir.trim())
      : null;

  function resolveStaticFile(pathname, rawPathname = pathname) {
    if (!webDistDir || !fs.existsSync(webDistDir)) {
      return null;
    }
    let decodedRaw;
    let decodedPath;
    try {
      decodedRaw = decodeURIComponent(rawPathname);
      decodedPath = decodeURIComponent(pathname);
    } catch {
      throw httpError(400, "invalid_static_path");
    }
    if (
      decodedRaw.includes("\0") ||
      decodedRaw.includes("\\") ||
      decodedPath.includes("\0") ||
      decodedPath.includes("\\")
    ) {
      throw httpError(400, "invalid_static_path");
    }
    const rawSegments = decodedRaw.split("/").filter(Boolean);
    const segments = decodedPath.split("/").filter(Boolean);
    if (
      rawSegments.some((segment) => segment === "." || segment === "..") ||
      segments.some((segment) => segment === "." || segment === "..")
    ) {
      throw httpError(403, "forbidden_static_path");
    }
    const candidate =
      segments.length === 0 ? path.join(webDistDir, "index.html") : path.join(webDistDir, ...segments);
    const resolved = path.resolve(candidate);
    const relative = path.relative(webDistDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw httpError(403, "forbidden_static_path");
    }

    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile()) {
        return resolved;
      }
    } catch {
      // fall through to SPA fallback check
    }

    if (path.extname(resolved) !== "") {
      return null;
    }

    const fallbackIndex = path.join(webDistDir, "index.html");
    try {
      if (fs.statSync(fallbackIndex).isFile()) {
        return fallbackIndex;
      }
    } catch {
      return null;
    }
    return null;
  }

  async function serveStatic(req, res, pathname) {
    const rawUrl = typeof req.url === "string" ? req.url : pathname;
    const rawPathname = rawUrl.split("?")[0].split("#")[0];
    const filePath = resolveStaticFile(pathname, rawPathname);
    if (!filePath) {
      return false;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = STATIC_MIME_TYPES[ext] || "application/octet-stream";
    const body = await fs.promises.readFile(filePath);
    const cacheControl = ext === ".html" ? "no-store" : "public, max-age=3600";
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": body.length,
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    });
    if ((req.method ?? "GET") === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
    return true;
  }

  let startedAt = null;
  let activePort = null;

  function currentPort() {
    return activePort === null ? port : activePort;
  }

  function uptimeSec() {
    if (startedAt === null) {
      return 0;
    }
    return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  }

  async function handleHealth(res) {
    sendJson(res, 200, {
      ok: true,
      service: SERVICE_NAME,
      port: currentPort(),
      uptimeSec: uptimeSec(),
    });
  }

  function handleCapabilities(res) {
    sendJson(res, 200, { capabilities: runtimeStatus.getCapabilities() });
  }

  async function handleStatus(res) {
    const [status, monitorEvents, sellerEvents, handoffs] = await Promise.all([
      runtimeStatus.getStatus(),
      store.listEvents("monitor", COUNT_SCAN_LIMIT),
      store.listEvents("seller", COUNT_SCAN_LIMIT),
      store.readHandoffs(),
    ]);
    sendJson(res, 200, {
      ok: true,
      runtime: status.runtime,
      counts: {
        monitor: Array.isArray(monitorEvents) ? monitorEvents.length : 0,
        seller: Array.isArray(sellerEvents) ? sellerEvents.length : 0,
        handoffs: Array.isArray(handoffs) ? handoffs.length : 0,
      },
    });
  }

  async function handleMonitorWebhook(req, res) {
    const payload = await readJsonBody(req);
    const event = await monitorAdapter.handleWebhook(payload);
    sendJson(res, 200, { ok: true, event });
  }

  async function handleMonitorEvents(res, url) {
    const events = await monitorAdapter.listRecent(parseLimit(url));
    sendJson(res, 200, { ok: true, events });
  }

  async function handleAgentCallback(req, res) {
    if (!sellerAdapter.verifyBearer(req.headers.authorization)) {
      throw httpError(401, "unauthorized");
    }
    const payload = await readJsonBody(req);
    const result = await sellerAdapter.handleAgentCallback(payload);
    sendJson(res, 200, { ok: true, ...result });
  }

  async function handleSellerWebhook(req, res) {
    const raw = await readBody(req);
    const signature =
      req.headers["x-webhook-signature"] ?? req.headers["x-hub-signature"] ?? req.headers["x-signature"];
    if (!sellerAdapter.verifyWebhookSignature(raw, signature)) {
      throw httpError(401, "unauthorized");
    }
    let payload;
    if (raw.trim() === "") {
      payload = {};
    } else {
      try {
        payload = JSON.parse(raw);
      } catch (error) {
        void error;
        throw httpError(400, "request body must be valid JSON");
      }
    }
    const event = await sellerAdapter.handleSellerEvent(payload);
    sendJson(res, 200, { ok: true, event });
  }

  async function handleSellerEvents(res, url) {
    const events = await sellerAdapter.listRecent(parseLimit(url));
    sendJson(res, 200, { ok: true, events });
  }

  async function handleListHandoffs(res) {
    const handoffs = await handoffService.listHandoffs();
    sendJson(res, 200, { ok: true, handoffs });
  }

  function requireWriteAuth(req) {
    if (!sellerAdapter.verifyBearer(req.headers.authorization)) {
      throw httpError(401, "unauthorized");
    }
  }

  function verifyLoopbackOrigin(req, { allowExtensionOrigin = false } = {}) {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const candidates = [];
    if (typeof origin === "string" && origin.trim() !== "") {
      candidates.push(origin);
    }
    if (typeof referer === "string" && referer.trim() !== "") {
      candidates.push(referer);
    }
    for (const candidate of candidates) {
      let parsed;
      try {
        parsed = new URL(candidate);
      } catch (error) {
        void error;
        throw httpError(403, "forbidden_origin");
      }
      if (allowExtensionOrigin && parsed.protocol === "chrome-extension:") {
        continue;
      }
      const hostname = parsed.hostname;
      if (hostname !== "127.0.0.1" && hostname !== "localhost") {
        throw httpError(403, "forbidden_origin");
      }
    }
  }

  async function handleUpsertHandoff(req, res) {
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const result = await handoffService.upsertHandoff(payload);
    sendJson(res, 200, { ok: true, ...result });
  }

  function requirePricingAuth(req) {
    if (!sellerAdapter.verifyBearer(req.headers.authorization)) {
      throw httpError(401, "unauthorized");
    }
  }

  async function handleListPricingRules(req, res) {
    const service = requireService("pricingAgent", pricingAgent);
    requirePricingAuth(req);
    const rules = await service.listItemRules();
    sendJson(res, 200, { ok: true, rules });
  }

  async function handleUpsertPricingRule(req, res) {
    const service = requireService("pricingAgent", pricingAgent);
    requirePricingAuth(req);
    const payload = await readJsonBody(req);
    const rule = await service.upsertItemRule(payload);
    sendJson(res, 200, { ok: true, rule });
  }

  async function handleOpsAlerts(res, url) {
    const service = requireService("opsEnhancer", opsEnhancer);
    const alerts = await service.listAlerts(parseLimit(url));
    sendJson(res, 200, { ok: true, alerts });
  }

  async function handleOpsFollowups(res, url) {
    const service = requireService("opsEnhancer", opsEnhancer);
    const followups = await service.listFollowupLedger(parseLimit(url));
    sendJson(res, 200, { ok: true, followups });
  }

  function captchaFailureStatus(result) {
    if (result.status === "unavailable") {
      return 503;
    }
    if (result.message === "captcha_url_invalid" || result.message === "account_alias_invalid") {
      return 400;
    }
    return 502;
  }

  async function handleCaptchaSolve(req, res) {
    requireWriteAuth(req);
    const service = requireService("captchaSolverAdapter", captchaSolverAdapter);
    const payload = await readJsonBody(req);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw httpError(400, "captcha request payload must be an object");
    }
    const result = await service.requestSolve(payload);
    if (result && result.success === true) {
      const body = { ok: true, success: true, status: result.status, message: result.message };
      if (result.cookies_patch !== undefined) {
        body.cookies_patch = result.cookies_patch;
      }
      return sendJson(res, 200, body);
    }
    const failure = result && typeof result === "object" ? result : {};
    const statusCode = captchaFailureStatus(failure);
    const message = typeof failure.message === "string" ? failure.message : "captcha_solve_failed";
    return sendJson(res, statusCode, {
      ok: false,
      success: false,
      status: typeof failure.status === "string" ? failure.status : "failed",
      message,
      error: message,
    });
  }

  async function handleListDrafts(res, url) {
    const service = requireService("listingDraftService", listingDraftService);
    const drafts = await service.listDrafts(parseLimit(url));
    sendJson(res, 200, { ok: true, drafts });
  }

  async function handleCreateDraft(req, res) {
    requireWriteAuth(req);
    const service = requireService("listingDraftService", listingDraftService);
    const payload = await readJsonBody(req);
    const draft = await service.createDraft(payload);
    sendJson(res, 200, { ok: true, draft });
  }

  async function handleImportDraft(req, res) {
    requireWriteAuth(req);
    const service = requireService("listingDraftService", listingDraftService);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const handoffId = source.handoffId ?? source.handoff_id;
    const draft = await service.importFromHandoff(handoffId);
    sendJson(res, 200, { ok: true, draft });
  }

  async function handlePrepareDraft(req, res, draftId) {
    requireWriteAuth(req);
    const service = requireService("listingDraftService", listingDraftService);
    const draft = await service.prepareDraft(draftId);
    sendJson(res, 200, { ok: true, draft });
  }

  async function handlePublishDraft(req, res, draftId) {
    requireWriteAuth(req);
    const service = requireService("listingDraftService", listingDraftService);
    const payload = await readJsonBody(req);
    const draft = await service.confirmAndPublish(draftId, payload);
    sendJson(res, 200, { ok: true, draft });
  }

  function requireIngestAuth(req) {
    const configured = config?.guard?.ingestToken;
    if (typeof configured !== "string" || configured.trim() === "") {
      throw httpError(503, "ingest_token_not_configured");
    }
    const provided = req.headers["x-hub-ingest-token"];
    const providedValue = typeof provided === "string" ? provided : "";
    const expected = Buffer.from(configured, "utf8");
    const actual = Buffer.from(providedValue, "utf8");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      throw httpError(401, "invalid_ingest_token");
    }
  }

  function pickField(source, snake, camel) {
    if (!source || typeof source !== "object") {
      return undefined;
    }
    return source[snake] !== undefined ? source[snake] : source[camel];
  }

  async function handleGuardOverview(res) {
    const service = requireService("risk_guard", riskGuard);
    const guard = await service.getOverview();
    sendJson(res, 200, { ok: true, guard });
  }

  async function handleGuardPermit(req, res, url) {
    verifyLoopbackOrigin(req);
    const service = requireService("risk_guard", riskGuard);
    const egressId = url.searchParams.get("egress_id") ?? "";
    const actionParam = url.searchParams.get("action");
    const action = actionParam === null || actionParam.trim() === "" ? "detail" : actionParam;
    const result = await service.checkPermit({ egressId, action });
    const statusCode = result?.allowed === true ? 200 : 429;
    sendJson(res, statusCode, { ...result, ok: statusCode === 200 });
  }

  async function handleGuardHostProbe(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const host_network = await service.updateHostProbe({
      publicIp: pickField(source, "public_ip", "publicIp"),
      ok: source.ok === undefined ? true : source.ok,
    });
    sendJson(res, 200, { ok: true, host_network });
  }

  async function handleGuardEgressProbe(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const egress = await service.updateEgressProbe({
      egressId: pickField(source, "egress_id", "egressId"),
      ok: source.ok,
      publicIp: pickField(source, "public_ip", "publicIp"),
      meta: source.meta && typeof source.meta === "object" ? source.meta : {},
    });
    sendJson(res, 200, { ok: true, egress });
  }

  async function handleGuardReport(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const egress = await service.reportOutcome({
      egressId: pickField(source, "egress_id", "egressId"),
      source: source.source ?? "unknown",
      action: source.action ?? "detail",
      outcome: source.outcome ?? "success",
      riskCode: pickField(source, "risk_code", "riskCode") ?? null,
    });
    sendJson(res, 200, { ok: true, egress });
  }

  async function handleGuardKillSwitch(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    if (typeof source.enabled !== "boolean") {
      throw httpError(400, "enabled_boolean_required");
    }
    const global_guard = await service.setKillSwitch(source.enabled, source.reason ?? null);
    sendJson(res, 200, { ok: true, global_guard });
  }

  async function handleGuardAckReset(req, res, egressId) {
    const service = requireService("risk_guard", riskGuard);
    requireWriteAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const egress = await service.ackManualReset({
      egressId,
      note: source.note ?? "",
      cookieUpdated: Boolean(source.cookie_updated ?? source.cookieUpdated),
    });
    sendJson(res, 200, { ok: true, egress });
  }

  async function handleIngestPassive(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireIngestAuth(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const egressId = pickField(source, "egress_id", "egressId") || "egress-ext-passive";
    const riskSignal = source.risk_signal;
    if (
      riskSignal &&
      typeof riskSignal === "object" &&
      !Array.isArray(riskSignal) &&
      typeof riskSignal.code === "string" &&
      riskSignal.code.trim() !== ""
    ) {
      await service.reportOutcome({
        egressId,
        source: "ext_passive",
        action: typeof riskSignal.action === "string" && riskSignal.action !== "" ? riskSignal.action : "list",
        outcome: "risk_hit",
        riskCode: riskSignal.code,
      });
    }
    let ingested = 0;
    if (Array.isArray(source.items)) {
      const result = await service.recordPassiveSnapshots({
        items: source.items,
        source: "ext_passive",
        egressId,
      });
      ingested = result?.ingested ?? 0;
    }
    sendJson(res, 200, { ok: true, ingested });
  }

  async function route(req, res) {
    const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}:${port}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
      verifyLoopbackOrigin(req, { allowExtensionOrigin: pathname === "/api/v1/ingest/passive" });
    }

    if (pathname === "/api/v1/health") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleHealth(res);
    }

    if (pathname === "/api/v1/capabilities") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleCapabilities(res);
    }

    if (pathname === "/api/v1/status") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleStatus(res);
    }

    if (pathname === "/api/v1/webhooks/monitor") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleMonitorWebhook(req, res);
    }

    if (pathname === "/api/v1/monitor/events") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleMonitorEvents(res, url);
    }

    if (pathname === "/api/v1/agent/ydisks") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleAgentCallback(req, res);
    }

    if (pathname === "/api/v1/webhooks/seller") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleSellerWebhook(req, res);
    }

    if (pathname === "/api/v1/seller/events") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleSellerEvents(res, url);
    }

    if (pathname === "/api/v1/handoffs") {
      if (method === "GET") {
        return handleListHandoffs(res);
      }
      if (method === "POST") {
        return handleUpsertHandoff(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    if (pathname === "/api/v1/pricing/rules") {
      if (method === "GET") {
        return handleListPricingRules(req, res);
      }
      if (method === "POST") {
        return handleUpsertPricingRule(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    if (pathname === "/api/v1/ops/alerts") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleOpsAlerts(res, url);
    }

    if (pathname === "/api/v1/ops/followups") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleOpsFollowups(res, url);
    }

    if (pathname === "/api/v1/captcha/solve") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleCaptchaSolve(req, res);
    }

    if (pathname === "/api/v1/listings/drafts") {
      if (method === "GET") {
        return handleListDrafts(res, url);
      }
      if (method === "POST") {
        return handleCreateDraft(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    if (pathname === "/api/v1/listings/drafts/from-handoff") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleImportDraft(req, res);
    }

    const draftAction = /^\/api\/v1\/listings\/drafts\/([^/]+)\/(prepare|publish)$/.exec(pathname);
    if (draftAction !== null) {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      let draftId;
      try {
        draftId = decodeURIComponent(draftAction[1]);
      } catch (error) {
        void error;
        throw httpError(400, "draft id is not valid URI encoding");
      }
      if (draftAction[2] === "prepare") {
        return handlePrepareDraft(req, res, draftId);
      }
      return handlePublishDraft(req, res, draftId);
    }

    if (pathname === "/api/v1/guard/overview") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardOverview(res);
    }

    if (pathname === "/api/v1/guard/permit") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardPermit(req, res, url);
    }

    if (pathname === "/api/v1/guard/host/probe") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardHostProbe(req, res);
    }

    if (pathname === "/api/v1/guard/egress/probe") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardEgressProbe(req, res);
    }

    if (pathname === "/api/v1/guard/report") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardReport(req, res);
    }

    if (pathname === "/api/v1/guard/kill-switch") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardKillSwitch(req, res);
    }

    const guardAckReset = /^\/api\/v1\/guard\/egress\/([^/]+)\/ack-reset$/.exec(pathname);
    if (guardAckReset !== null) {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      let egressId;
      try {
        egressId = decodeURIComponent(guardAckReset[1]);
      } catch (error) {
        void error;
        throw httpError(400, "egress id is not valid URI encoding");
      }
      return handleGuardAckReset(req, res, egressId);
    }

    if (pathname === "/api/v1/ingest/passive") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleIngestPassive(req, res);
    }

    if (!pathname.startsWith("/api/") && (method === "GET" || method === "HEAD")) {
      const served = await serveStatic(req, res, pathname);
      if (served) {
        return;
      }
    }

    return sendJson(res, 404, { ok: false, error: "not_found" });
  }

  const server = http.createServer((req, res) => {
    req.on("error", () => undefined);
    res.on("error", () => undefined);

    Promise.resolve()
      .then(() => route(req, res))
      .catch((error) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const message = statusCode >= 500 ? "internal_server_error" : String(error?.message ?? "error");
        if (statusCode >= 500) {
          void error;
        }
        const body = { ok: false, error: message };
        if (statusCode < 500 && typeof error?.code === "string") {
          body.code = error.code;
        }
        sendJson(res, statusCode, body);
      });
  });

  server.on("clientError", (error, socket) => {
    void error;
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      function onError(error) {
        server.removeListener("listening", onListening);
        reject(error);
      }

      function onListening() {
        server.removeListener("error", onError);
        startedAt = Date.now();
        const address = server.address();
        const boundPort = address && typeof address === "object" ? address.port : port;
        activePort = boundPort;
        resolve({ host: LOOPBACK_HOST, port: boundPort });
      }

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, LOOPBACK_HOST);
    });
  }

  function stop() {
    return new Promise((resolve, reject) => {
      if (!server.listening) {
        startedAt = null;
        activePort = null;
        resolve();
        return;
      }
      server.close((error) => {
        startedAt = null;
        activePort = null;
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  return { server, start, stop };
}

export { SERVICE_NAME, MAX_BODY_BYTES };
