import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { validateIngestBatch, createBatchIdCache } from "./ingest-contract.mjs";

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
  trendsService = null,
  taskQueue = null,
  snapshotStore = null,
  sellerPool = null,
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
      "getCooldownWindows",
      "extendLease",
    ]);
  }
  if (trendsService !== null) {
    requireDependency("trendsService", trendsService, [
      "getRanking",
      "getItemDetail",
      "recordMarkAction",
      "rebuildIndex",
      "ingestSnapshots",
      "isItemStopped",
    ]);
  }
  if (taskQueue !== null) {
    requireDependency("taskQueue", taskQueue, [
      "recordHello",
      "verifyWorkerToken",
      "leaseNextTask",
      "completeTask",
      "recordVerifyState",
      "getWorkersOverview",
      "resetWorkerState",
    ]);
  }
  const activeSnapshotStore =
    snapshotStore !== null
      ? snapshotStore
      : trendsService && typeof trendsService === "object" && trendsService.snapshotStore
        ? trendsService.snapshotStore
        : null;
  if (activeSnapshotStore !== null) {
    requireDependency("snapshotStore", activeSnapshotStore, [
      "appendBatch",
      "getDedupeState",
      "getItemSeries",
      "getSellerItems",
      "pruneBefore",
    ]);
  }
  const activeSellerPool =
    sellerPool !== null
      ? sellerPool
      : trendsService && typeof trendsService === "object" && trendsService.sellerPool
        ? trendsService.sellerPool
        : null;
  if (activeSellerPool !== null) {
    requireDependency("sellerPool", activeSellerPool, [
      "addStarSeller",
      "listStarSellers",
      "getRisingCandidates",
      "dismissCandidate",
      "isRadarEnabled",
      "setRadarEnabled",
    ]);
  }
  const batchIdCache = createBatchIdCache({
    maxEntries: config?.guard?.batchIdCacheMax ?? 2000,
    ttlMs: config?.guard?.batchIdCacheTtlMs ?? 600000,
  });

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
    const hasAgentToken = typeof config?.agentToken === "string" && config.agentToken.trim() !== "";
    const hasHubToken = typeof config?.guard?.hubToken === "string" && config.guard.hubToken.trim() !== "";
    if (!hasAgentToken && hasHubToken) {
      requireHubToken(req);
      return;
    }
    if (!sellerAdapter.verifyBearer(req.headers.authorization)) {
      throw httpError(401, "unauthorized");
    }
  }

  function verifyHostHeader(req) {
    const raw = req.headers.host;
    if (typeof raw !== "string" || raw.trim() === "") {
      throw httpError(403, "forbidden_host");
    }
    const match = /^([^:\s/\\]+):(\d+)$/.exec(raw.trim());
    if (!match) {
      throw httpError(403, "forbidden_host");
    }
    const hostname = match[1].toLowerCase();
    if (hostname !== "127.0.0.1" && hostname !== "localhost") {
      throw httpError(403, "forbidden_host");
    }
    if (match[2] !== String(currentPort())) {
      throw httpError(403, "forbidden_host");
    }
  }

  function safeTokenEqual(expected, actual) {
    const expectedBuf = Buffer.from(String(expected), "utf8");
    const actualBuf = Buffer.from(String(actual), "utf8");
    return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  function headerToken(req, name) {
    const value = req.headers[name];
    return typeof value === "string" ? value : "";
  }

  function configuredHubToken() {
    const hubToken = config?.guard?.hubToken || config?.agentToken || "";
    return typeof hubToken === "string" ? hubToken : "";
  }

  function configuredIngestToken() {
    const token = config?.guard?.ingestToken || "";
    return typeof token === "string" ? token : "";
  }

  function requireHubToken(req) {
    const expected = configuredHubToken();
    if (expected === "") {
      throw httpError(503, "hub_token_not_configured");
    }
    let provided = headerToken(req, "x-hub-token");
    if (provided === "") {
      const authorization = headerToken(req, "authorization");
      if (authorization.toLowerCase().startsWith("bearer ")) {
        provided = authorization.slice(7).trim();
      }
    }
    if (provided === "" || !safeTokenEqual(expected, provided)) {
      throw httpError(401, "unauthorized");
    }
  }

  function requirePassiveToken(req) {
    const hubExpected = configuredHubToken();
    const ingestExpected = configuredIngestToken();
    if (hubExpected === "" && ingestExpected === "") {
      throw httpError(503, "ingest_token_not_configured");
    }
    const hubProvided = headerToken(req, "x-hub-token");
    const ingestProvided = headerToken(req, "x-hub-ingest-token");
    const hubOk = hubExpected !== "" && hubProvided !== "" && safeTokenEqual(hubExpected, hubProvided);
    const ingestOk =
      ingestExpected !== "" && ingestProvided !== "" && safeTokenEqual(ingestExpected, ingestProvided);
    if (!hubOk && !ingestOk) {
      throw httpError(401, "invalid_ingest_token");
    }
  }

  function requireWorkerAuth(req, workerId) {
    requireService("task_queue", taskQueue);
    const token = headerToken(req, "x-worker-token");
    if (!workerId || token === "" || !taskQueue.verifyWorkerToken(workerId, token)) {
      throw httpError(401, "invalid_worker_token");
    }
  }

  function requireBatchIngestAuth(req) {
    const hubExpected = configuredHubToken();
    const ingestExpected = configuredIngestToken();
    const hasWorkers = Boolean(
      taskQueue && typeof taskQueue.getWorkersOverview === "function" && taskQueue.getWorkersOverview().length > 0,
    );
    if (hubExpected === "" && ingestExpected === "" && !hasWorkers) {
      throw httpError(503, "ingest_token_not_configured");
    }

    let hubProvided = headerToken(req, "x-hub-token");
    if (hubProvided === "") {
      const authorization = headerToken(req, "authorization");
      if (authorization.toLowerCase().startsWith("bearer ")) {
        hubProvided = authorization.slice(7).trim();
      }
    }
    if (hubExpected !== "" && hubProvided !== "" && safeTokenEqual(hubExpected, hubProvided)) {
      return;
    }

    const ingestProvided = headerToken(req, "x-hub-ingest-token");
    if (ingestExpected !== "" && ingestProvided !== "" && safeTokenEqual(ingestExpected, ingestProvided)) {
      return;
    }

    const workerToken = headerToken(req, "x-worker-token");
    const workerId = headerToken(req, "x-worker-id").trim();
    if (workerToken !== "" && workerId !== "" && taskQueue && taskQueue.verifyWorkerToken(workerId, workerToken)) {
      return;
    }

    throw httpError(401, "unauthorized");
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

  function pickField(source, snake, camel) {
    if (!source || typeof source !== "object") {
      return undefined;
    }
    return source[snake] !== undefined ? source[snake] : source[camel];
  }

  async function handleGuardOverview(res) {
    const service = requireService("risk_guard", riskGuard);
    const guard = await service.getOverview();
    const workers = taskQueue ? taskQueue.getWorkersOverview() : [];
    sendJson(res, 200, { ok: true, guard, workers });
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
      leaseId: pickField(source, "lease_id", "leaseId") ?? null,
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

  async function handleWorkerHello(req, res) {
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const workerId = typeof source.worker_id === "string" ? source.worker_id.trim() : "";
    requireWorkerAuth(req, workerId);
    const result = await taskQueue.recordHello({ worker_id: workerId, version: source.version ?? "" });
    sendJson(res, 200, result);
  }

  async function handleWorkerTask(req, res, url) {
    const guardService = requireService("risk_guard", riskGuard);
    const workerId = url.searchParams.get("worker_id") ?? "";
    requireWorkerAuth(req, workerId);
    const task = await taskQueue.leaseNextTask({
      worker_id: workerId,
      guard: guardService,
      snapshotStore: activeSnapshotStore,
      sellerPool: activeSellerPool,
      isItemStopped: (id) => (trendsService ? trendsService.isItemStopped(id) : false),
    });
    if (task === null || task === undefined) {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    sendJson(res, 200, task);
  }

  async function handleWorkerResult(req, res) {
    const guardService = requireService("risk_guard", riskGuard);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    requireWorkerAuth(req, source.worker_id);
    const result = await taskQueue.completeTask({
      worker_id: source.worker_id,
      task_id: source.task_id,
      lease_id: source.lease_id ?? null,
      ok: Boolean(source.ok),
      error: source.error ?? null,
      risk: source.risk ?? null,
      items: Array.isArray(source.items) ? source.items : [],
      sweep_complete: typeof source.sweep_complete === "boolean" ? source.sweep_complete : null,
      empty_page: Boolean(source.empty_page),
      guard: guardService,
      trends: trendsService,
      sellerPool: activeSellerPool,
    });
    if (result?.error === "LEASE_MISMATCH_OR_EXPIRED") {
      return sendJson(res, 409, result);
    }
    if (result?.error === "TASK_OR_WORKER_NOT_FOUND") {
      return sendJson(res, 404, result);
    }
    return sendJson(res, 200, result);
  }

  async function handleWorkerVerify(req, res) {
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    requireWorkerAuth(req, source.worker_id);
    const guardService = requireService("risk_guard", riskGuard);
    const result = await taskQueue.recordVerifyState({
      worker_id: source.worker_id,
      task_id: source.task_id,
      state: source.state,
      guard: guardService,
    });
    if (result?.error === "UNKNOWN_WORKER") {
      return sendJson(res, 404, result);
    }
    if (result?.error === "LEASE_MISMATCH_OR_EXPIRED") {
      return sendJson(res, 409, result);
    }
    if (result?.error === "GUARD_LEASE_EXTEND_FAILED") {
      return sendJson(res, 503, result);
    }
    return sendJson(res, 200, result);
  }

  async function handleWorkerReset(req, res) {
    requireHubToken(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const workerId = typeof source.worker_id === "string" ? source.worker_id.trim() : "";
    if (workerId === "") {
      throw httpError(400, "worker_id_required");
    }
    const result = await taskQueue.resetWorkerState(workerId);
    if (!result?.ok) {
      const status = result?.error === "WORKER_NOT_EXPIRED" ? 409 : 404;
      return sendJson(res, status, result);
    }
    return sendJson(res, 200, result);
  }

  async function handleIngestPassive(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requirePassiveToken(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const headerEgress = headerToken(req, "x-egress-id").trim();
    const rawBodyEgress = pickField(source, "egress_id", "egressId");
    const bodyEgress = typeof rawBodyEgress === "string" ? rawBodyEgress.trim() : "";
    // 优先锁定请求头出口，忽略 body 伪造覆盖；仅当请求头未传时才回退 body 或默认被动出口
    const egressId = headerEgress || bodyEgress || "egress-ext-passive";
    const riskSignal = source.risk_signal;
    const hasRiskCode =
      riskSignal &&
      typeof riskSignal === "object" &&
      !Array.isArray(riskSignal) &&
      typeof riskSignal.code === "string" &&
      riskSignal.code.trim() !== "";
    const items = Array.isArray(source.items) ? source.items : [];
    const maxBatch = Number(config?.guard?.maxIngestBatch) || 200;
    if (items.length > maxBatch) {
      throw httpError(400, `items exceed maxBatch (${maxBatch})`);
    }
    const validItems = items.filter((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return false;
      }
      if (typeof item.item_id !== "string") {
        return false;
      }
      const trimmed = item.item_id.trim();
      return trimmed !== "" && trimmed.length <= 64;
    });
    if (!hasRiskCode && validItems.length === 0) {
      return sendJson(res, 200, { ok: true, ingested: 0 });
    }
    if (hasRiskCode) {
      await service.reportOutcome({
        egressId,
        source: "ext_passive",
        action: riskSignal.action === "detail" ? "detail" : "list",
        outcome: "risk_hit",
        riskCode: riskSignal.code,
      });
    }
    // 配额解耦铁律：被动逛店正常快照绝不调用 riskGuard.reportOutcome(success)，避免污染主动采集出口配额与节拍账本
    let ingested = 0;
    if (validItems.length > 0) {
      const action = source.action === "detail" ? "detail" : "list";
      if (trendsService === null) {
        const result = await service.recordPassiveSnapshots({
          items: validItems,
          source: "ext_passive",
          egressId,
        });
        ingested = result?.ingested ?? 0;
      } else {
        const cooldownWindows = await service.getCooldownWindows(egressId);
        const result = await trendsService.ingestSnapshots({
          egressId,
          source: "ext_passive",
          action,
          items: validItems,
          cooldownWindows,
        });
        ingested = result?.ingested ?? (result?.written ?? 0) + (result?.deduped ?? 0);
      }
      if (activeSellerPool && typeof activeSellerPool.observeSnapshots === "function") {
        activeSellerPool.observeSnapshots(
          validItems.map((it) => ({
            ...it,
            source_origin: "self_passive",
            source_kind: "passive_browse",
          })),
        );
      }
    }
    sendJson(res, 200, { ok: true, ingested });
  }

  async function handleIngestBatch(req, res) {
    requireBatchIngestAuth(req);
    const storeService = requireService("snapshot_store", activeSnapshotStore);
    const payload = await readJsonBody(req);
    const nowMs = Date.now();
    const validation = validateIngestBatch(payload, {
      nowMs,
      maxBatchSize: Number(config?.guard?.maxIngestBatch) || 200,
      maxFutureDriftMs: Number(config?.guard?.maxFutureDriftMs) || 300000,
    });
    if (!validation.ok) {
      throw httpError(validation.statusCode, validation.error);
    }

    if (validation.batch_id !== null) {
      const cached = batchIdCache.get(validation.batch_id, nowMs);
      if (cached !== null) {
        return sendJson(res, 200, cached);
      }
    }

    // 配额解耦铁律：本路由与 source_origin 绝不调用或扣减 risk-guard.mjs 出口额度与 burst_count
    const dedupeWindowMs = (Number(config?.guard?.dedupeWindowMinutes) || 30) * 60 * 1000;
    const storeResult = storeService.appendBatch(validation.validItems, { dedupeWindowMs });

    if (activeSellerPool && typeof activeSellerPool.observeSnapshots === "function" && validation.validItems.length > 0) {
      activeSellerPool.observeSnapshots(validation.validItems, { nowMs });
    }

    if (
      trendsService !== null &&
      typeof trendsService.applyNormalizedSnapshots === "function" &&
      Array.isArray(storeResult.acceptedRecords) &&
      storeResult.acceptedRecords.length > 0
    ) {
      trendsService.applyNormalizedSnapshots(storeResult.acceptedRecords, { nowMs });
    }

    const responseBody = {
      ok: true,
      ...(validation.batch_id !== null ? { batch_id: validation.batch_id } : {}),
      accepted: storeResult.accepted,
      deduped: storeResult.deduped,
      rejected: validation.rejected,
    };

    if (validation.batch_id !== null) {
      batchIdCache.set(validation.batch_id, responseBody, nowMs);
    }

    return sendJson(res, 200, responseBody);
  }

  async function handleGuardHostProbeV31(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireHubToken(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const host_network = await service.updateHostProbe({
      publicIp: pickField(source, "public_ip", "publicIp"),
      ok: source.ok === undefined ? true : source.ok,
    });
    sendJson(res, 200, { ok: true, host_network });
  }

  async function handleGuardEgressProbeV31(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireHubToken(req);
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

  async function handleGuardOverviewV31(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireHubToken(req);
    const guard = await service.getOverview();
    const workers = taskQueue ? taskQueue.getWorkersOverview() : [];
    sendJson(res, 200, { ok: true, guard, workers });
  }

  async function handleGuardKillSwitchV31(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireHubToken(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    if (typeof source.enabled !== "boolean") {
      throw httpError(400, "enabled_boolean_required");
    }
    const global_guard = await service.setKillSwitch(source.enabled, source.reason ?? null);
    sendJson(res, 200, { ok: true, global_guard });
  }

  async function handleGuardAckResetV31(req, res) {
    const service = requireService("risk_guard", riskGuard);
    requireHubToken(req);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const egressId = pickField(source, "egress_id", "egressId");
    const egress = await service.ackManualReset({
      egressId,
      note: source.note ?? "",
      cookieUpdated: Boolean(source.cookie_updated ?? source.cookieUpdated),
    });
    sendJson(res, 200, { ok: true, egress });
  }

  function parseOptionalNumberParam(url, name) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw.trim() === "") {
      return null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async function handleTrendsRanking(req, res, url) {
    requireHubToken(req);
    const service = requireService("trends", trendsService);
    const minPrice = parseOptionalNumberParam(url, "minPrice");
    const maxPrice = parseOptionalNumberParam(url, "maxPrice");
    const minScore = parseOptionalNumberParam(url, "minScore");
    const view = url.searchParams.get("view") || null;
    const category = url.searchParams.get("category") || null;
    const items = service.getRanking({
      tab: url.searchParams.get("tab") || "rising",
      view,
      category,
      minPrice,
      maxPrice,
      minScore,
      limit: parseLimit(url),
      q: url.searchParams.get("q") ?? "",
    });
    const store_breakouts =
      typeof service.computeStoreMedianBreakouts === "function"
        ? service.computeStoreMedianBreakouts({ category })
        : [];
    const resonance_clusters =
      typeof service.computeResonanceClusters === "function"
        ? service.computeResonanceClusters({ category })
        : [];
    sendJson(res, 200, { ok: true, items, store_breakouts, resonance_clusters });
  }

  async function handleListStarSellers(req, res, url) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const category = url.searchParams.get("category") || null;
    const enabledOnly = url.searchParams.get("enabled") === "true";
    const sellers = pool.listStarSellers({ enabledOnly, category });
    sendJson(res, 200, { ok: true, sellers });
  }

  async function handleAddStarSeller(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const seller = pool.addStarSeller({
      seller_id: pickField(source, "seller_id", "sellerId"),
      category: source.category,
      enabled: source.enabled === undefined ? true : Boolean(source.enabled),
      note: typeof source.note === "string" ? source.note : "",
    });
    sendJson(res, 200, { ok: true, seller });
  }

  async function handleListSellerCandidates(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const storeService = requireService("snapshot_store", activeSnapshotStore);
    const candidates = pool.getRisingCandidates({ snapshotStore: storeService });
    sendJson(res, 200, { ok: true, candidates });
  }

  async function handleDismissSellerCandidate(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const dismissed = pool.dismissCandidate({
      seller_id: pickField(source, "seller_id", "sellerId"),
      reason: typeof source.reason === "string" ? source.reason : "",
    });
    sendJson(res, 200, { ok: true, dismissed });
  }

  async function handleListWatchKeywords(req, res, url) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const category = url.searchParams.get("category") || null;
    const enabledOnly = url.searchParams.get("enabled") === "true";
    const keywords = pool.listWatchKeywords({ enabledOnly, category });
    sendJson(res, 200, { ok: true, radar_enabled: pool.isRadarEnabled(), keywords });
  }

  async function handleUpsertWatchKeyword(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const keyword = pool.upsertWatchKeyword({
      keyword: source.keyword,
      category: source.category,
      enabled: source.enabled === undefined ? true : Boolean(source.enabled),
      max_pages: pickField(source, "max_pages", "maxPages"),
    });
    sendJson(res, 200, { ok: true, keyword });
  }

  async function handleGetRadarConfig(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    sendJson(res, 200, { ok: true, radar_enabled: pool.isRadarEnabled() });
  }

  async function handleSetRadarConfig(req, res) {
    requireHubToken(req);
    const pool = requireService("seller_pool", activeSellerPool);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    const enabled = pickField(source, "radar_enabled", "radarEnabled");
    const result = pool.setRadarEnabled(enabled);
    sendJson(res, 200, { ok: true, ...result });
  }

  async function handleTrendsItemDetail(req, res, rawItemId) {
    requireHubToken(req);
    const service = requireService("trends", trendsService);
    let itemId;
    try {
      itemId = decodeURIComponent(rawItemId);
    } catch (error) {
      void error;
      throw httpError(400, "item id is not valid URI encoding");
    }
    const item = service.getItemDetail(itemId);
    if (!item) {
      throw httpError(404, "trend_item_not_found");
    }
    sendJson(res, 200, { ok: true, item });
  }

  async function handleTrendsMarks(req, res) {
    requireHubToken(req);
    const service = requireService("trends", trendsService);
    const payload = await readJsonBody(req);
    const source = payload && typeof payload === "object" ? payload : {};
    let result;
    try {
      result = service.recordMarkAction({
        item_id: source.item_id,
        action: source.action,
        reason: source.reason ?? null,
        rank: source.rank ?? null,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_MARK_ACTION") {
        throw httpError(400, "invalid_mark_action");
      }
      throw error;
    }
    sendJson(res, 200, result);
  }

  async function handleTrendsRebuild(req, res) {
    requireHubToken(req);
    const service = requireService("trends", trendsService);
    const cooldownWindowsByEgress = {};
    if (riskGuard !== null && typeof riskGuard.getOverview === "function") {
      const overview = await riskGuard.getOverview();
      const egressIds = Object.keys(overview?.egress_ledger ?? {});
      for (const egressId of egressIds) {
        cooldownWindowsByEgress[egressId] =
          typeof riskGuard.getCooldownWindows === "function"
            ? await riskGuard.getCooldownWindows(egressId)
            : [];
      }
    }
    const result = await service.rebuildIndex({ cooldownWindowsByEgress });
    sendJson(res, 200, { ok: true, ...result });
  }

  async function route(req, res) {
    verifyHostHeader(req);
    const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}:${port}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
      const allowExtensionOrigin =
        pathname === "/api/ingest/passive" ||
        pathname === "/api/ingest/batch" ||
        pathname.startsWith("/api/worker/");
      verifyLoopbackOrigin(req, { allowExtensionOrigin });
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

    if (pathname === "/api/worker/hello") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleWorkerHello(req, res);
    }

    if (pathname === "/api/worker/task") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleWorkerTask(req, res, url);
    }

    if (pathname === "/api/worker/result") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleWorkerResult(req, res);
    }

    if (pathname === "/api/worker/verify") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleWorkerVerify(req, res);
    }

    if (pathname === "/api/worker/reset") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleWorkerReset(req, res);
    }

    if (pathname === "/api/ingest/passive") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleIngestPassive(req, res);
    }

    if (pathname === "/api/ingest/batch") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleIngestBatch(req, res);
    }

    if (pathname === "/api/guard/probe/host") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardHostProbeV31(req, res);
    }

    if (pathname === "/api/guard/probe/egress") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardEgressProbeV31(req, res);
    }

    if (pathname === "/api/guard/overview") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardOverviewV31(req, res);
    }

    if (pathname === "/api/guard/kill-switch") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardKillSwitchV31(req, res);
    }

    if (pathname === "/api/guard/ack-reset") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleGuardAckResetV31(req, res);
    }

    if (pathname === "/api/v1/trends/ranking") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleTrendsRanking(req, res, url);
    }

    const trendItemMatch = /^\/api\/v1\/trends\/items\/([^/]+)$/.exec(pathname);
    if (trendItemMatch !== null) {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleTrendsItemDetail(req, res, trendItemMatch[1]);
    }

    if (pathname === "/api/v1/trends/marks") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleTrendsMarks(req, res);
    }

    if (pathname === "/api/v1/trends/rebuild") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleTrendsRebuild(req, res);
    }

    if (pathname === "/api/v1/sellers/star") {
      if (method === "GET") {
        return handleListStarSellers(req, res, url);
      }
      if (method === "POST") {
        return handleAddStarSeller(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    if (pathname === "/api/v1/sellers/promote") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleAddStarSeller(req, res);
    }

    if (pathname === "/api/v1/sellers/candidates") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleListSellerCandidates(req, res);
    }

    if (pathname === "/api/v1/sellers/candidates/dismiss") {
      if (method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return handleDismissSellerCandidate(req, res);
    }

    if (pathname === "/api/v1/radar/keywords") {
      if (method === "GET") {
        return handleListWatchKeywords(req, res, url);
      }
      if (method === "POST") {
        return handleUpsertWatchKeyword(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    if (pathname === "/api/v1/radar/config") {
      if (method === "GET") {
        return handleGetRadarConfig(req, res);
      }
      if (method === "POST") {
        return handleSetRadarConfig(req, res);
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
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

  let startPromise = null;

  function start() {
    if (server.listening) {
      const address = server.address();
      const boundPort = address && typeof address === "object" ? address.port : port;
      activePort = boundPort;
      return Promise.resolve({ host: LOOPBACK_HOST, port: boundPort });
    }
    if (startPromise !== null) {
      return startPromise;
    }
    startPromise = new Promise((resolve, reject) => {
      function onError(error) {
        server.removeListener("listening", onListening);
        startPromise = null;
        reject(error);
      }

      function onListening() {
        server.removeListener("error", onError);
        startedAt = Date.now();
        const address = server.address();
        const boundPort = address && typeof address === "object" ? address.port : port;
        activePort = boundPort;
        startPromise = null;
        resolve({ host: LOOPBACK_HOST, port: boundPort });
      }

      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen(port, LOOPBACK_HOST);
      } catch (error) {
        server.removeListener("error", onError);
        server.removeListener("listening", onListening);
        startPromise = null;
        reject(error);
      }
    });
    return startPromise;
  }

  function flushTrendsSafely() {
    if (trendsService && typeof trendsService.flushIndexSync === "function") {
      try {
        trendsService.flushIndexSync();
      } catch {
        // 停服收尾兜底刷新趋势索引
      }
    }
  }

  function closeSnapshotStoreSafely() {
    if (activeSnapshotStore && typeof activeSnapshotStore.close === "function") {
      try {
        activeSnapshotStore.close();
      } catch {
        // 停服收尾兜底释放文件句柄，避免 Windows 下残留锁
      }
    }
  }

  function cleanupOnCloseSafely() {
    flushTrendsSafely();
    closeSnapshotStoreSafely();
  }

  server.on("close", cleanupOnCloseSafely);

  function stop() {
    return new Promise((resolve, reject) => {
      if (!server.listening) {
        startedAt = null;
        activePort = null;
        cleanupOnCloseSafely();
        resolve();
        return;
      }
      server.close((error) => {
        startedAt = null;
        activePort = null;
        cleanupOnCloseSafely();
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
