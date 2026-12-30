import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { execFile } from "node:child_process";
import { createCaptchaSolverAdapter } from "../hub/src/adapters/captcha-solver-adapter.mjs";
import { createListingAdapter } from "../hub/src/adapters/listing-adapter.mjs";
import { createListingDraftService } from "../hub/src/services/listing-draft-service.mjs";
import { createRuntimeStatusService } from "../hub/src/services/runtime-status.mjs";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-listing-captcha-"));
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

function makeFetchError(name, message) {
  return async () => {
    const error = new Error(message);
    error.name = name;
    throw error;
  };
}

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function makeCaptchaAdapter(overrides = {}) {
  return createCaptchaSolverAdapter({
    baseUrl: "http://127.0.0.1:18080",
    secret: "test-secret",
    fetchImpl: async () => makeJsonResponse({ success: true, status: "solved" }),
    ...overrides,
  });
}

function makeListingAdapter(execFileImpl, overrides = {}) {
  return createListingAdapter({
    goofishBin: "goofish",
    execFileImpl,
    ...overrides,
  });
}

function callbackExec(stdout, stderr = "") {
  return (file, args, options, done) => {
    void file;
    void args;
    void options;
    done(null, stdout, stderr);
  };
}

function makeDraftService(t, options = {}) {
  const { store } = makeStore(t);
  const service = createListingDraftService({
    store,
    listingAdapter: options.listingAdapter || null,
    handoffService: options.handoffService || null,
  });
  return service;
}

test("captcha-solver-adapter 拒绝非 loopback 与非法协议 baseUrl", () => {
  assert.throws(
    () => createCaptchaSolverAdapter({ baseUrl: "http://example.com", secret: "s" }),
    /loopback/,
  );
  assert.throws(
    () => createCaptchaSolverAdapter({ baseUrl: "http://10.0.0.8:18080", secret: "s" }),
    /loopback/,
  );
  assert.throws(
    () => createCaptchaSolverAdapter({ baseUrl: "file:///tmp/solver", secret: "s" }),
    /http or https/,
  );
  assert.throws(() => createCaptchaSolverAdapter({ baseUrl: "", secret: "s" }), /baseUrl/);
});

test("captcha-solver-adapter 未配置 secret 与非法入参返回确定性失败", async () => {
  const noSecret = createCaptchaSolverAdapter({
    baseUrl: "http://127.0.0.1:18080",
    secret: "",
  });
  const missing = await noSecret.requestSolve({ url: "https://example.com/captcha", accountId: "acc-1" });
  assert.deepEqual(missing, { success: false, status: "unavailable", message: "solver_secret_missing" });

  const adapter = makeCaptchaAdapter();
  assert.equal((await adapter.requestSolve({ url: "", accountId: "acc-1" })).message, "captcha_url_invalid");
  assert.equal(
    (await adapter.requestSolve({ url: "ftp://example.com/x", accountId: "acc-1" })).message,
    "captcha_url_invalid",
  );
  assert.equal(
    (await adapter.requestSolve({ url: "https://example.com/captcha", accountId: "../escape" })).message,
    "account_alias_invalid",
  );
});

test("captcha-solver-adapter 超时返回 timeout，不可达降级为 unavailable", async () => {
  const timeoutAdapter = makeCaptchaAdapter({
    fetchImpl: makeFetchError("TimeoutError", "The operation was aborted due to timeout"),
  });
  assert.deepEqual(await timeoutAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" }), {
    success: false,
    status: "timeout",
    message: "solver_timeout",
  });

  const refusedAdapter = makeCaptchaAdapter({
    fetchImpl: makeFetchError("TypeError", "fetch failed"),
  });
  assert.deepEqual(await refusedAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" }), {
    success: false,
    status: "unavailable",
    message: "solver_unreachable",
  });
});

test("captcha-solver-adapter AbortError 返回 timeout 且 browserTimeout 放大请求超时", async () => {
  const abortAdapter = makeCaptchaAdapter({
    fetchImpl: makeFetchError("AbortError", "The operation was aborted"),
  });
  assert.deepEqual(await abortAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" }), {
    success: false,
    status: "timeout",
    message: "solver_timeout",
  });

  let signalAtRequest = null;
  const wideAdapter = createCaptchaSolverAdapter({
    baseUrl: "http://127.0.0.1:18080",
    secret: "test-secret",
    timeoutMs: 20,
    fetchImpl: async (url, init) => {
      void url;
      signalAtRequest = init.signal;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return makeJsonResponse({ success: true, status: "solved" });
    },
  });
  const result = await wideAdapter.requestSolve({
    url: "https://example.com/c",
    accountId: "acc-1",
    browserTimeout: 1,
  });
  assert.equal(result.success, true);
  assert.equal(result.status, "solved");
  assert.ok(signalAtRequest);
  assert.equal(signalAtRequest.aborted, false);
});

test("captcha-solver-adapter 处理非 2xx、非 JSON 与字段缺失", async () => {
  const httpAdapter = makeCaptchaAdapter({
    fetchImpl: async () => makeJsonResponse({}, 503),
  });
  assert.deepEqual(await httpAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" }), {
    success: false,
    status: "failed",
    message: "solver_http_503",
  });

  const badJsonAdapter = makeCaptchaAdapter({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    }),
  });
  assert.equal(
    (await badJsonAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" })).message,
    "solver_invalid_response",
  );

  const arrayAdapter = makeCaptchaAdapter({
    fetchImpl: async () => makeJsonResponse([1, 2, 3]),
  });
  assert.equal(
    (await arrayAdapter.requestSolve({ url: "https://example.com/c", accountId: "acc-1" })).message,
    "solver_invalid_response",
  );
});

test("captcha-solver-adapter 成功结果规范化并保留脱敏 cookie 补丁", async () => {
  let capturedBody = null;
  const adapter = makeCaptchaAdapter({
    fetchImpl: async (url, init) => {
      capturedBody = JSON.parse(init.body);
      return makeJsonResponse({
        success: true,
        status: "solved",
        message: "ok",
        cookies_patch: { _m_h5_tk: "token" },
      });
    },
  });
  const result = await adapter.requestSolve({
    url: "https://example.com/captcha",
    accountId: "acc-1",
    browserTimeout: 30,
    mode: "auto",
  });
  assert.equal(result.success, true);
  assert.equal(result.status, "solved");
  assert.deepEqual(result.cookies_patch, { _m_h5_tk: "token" });
  assert.equal(capturedBody.account_id, "acc-1");
  assert.equal(capturedBody.browser_timeout, 30);
  assert.equal(capturedBody.mode, "auto");
});

test("captcha-solver-adapter probeHealth 在不可达时返回 unavailable 而不抛异常", async () => {
  const down = await makeCaptchaAdapter({ fetchImpl: makeFetchError("TypeError", "fetch failed") }).probeHealth(100);
  assert.equal(down.available, false);
  assert.equal(down.status, "unavailable");
  assert.equal(typeof down.latencyMs, "number");

  const up = await makeCaptchaAdapter().probeHealth(100);
  assert.equal(up.available, true);
  assert.equal(up.status, "available");
});

test("listing-adapter 缺少 runner 或可执行文件返回结构化错误", async () => {
  const noExec = createListingAdapter({ goofishBin: "goofish" });
  assert.deepEqual(await noExec.probeCli(), { ok: false, code: "GOOFISH_EXEC_MISSING" });

  const noBin = createListingAdapter({ execFileImpl: callbackExec("goofish-cli v0.10.0") });
  assert.deepEqual(await noBin.probeCli(), { ok: false, code: "GOOFISH_BIN_MISSING" });
});

test("listing-adapter 慢返回映射为 GOOFISH_CLI_FAILED 且不泄露宿主路径", async () => {
  const slowExec = (file, args, options, done) => {
    void file;
    void args;
    void done;
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const error = new Error(`Command failed after ${options.timeout}ms at C:\\Users\\16522\\goofish.exe`);
        reject(error);
      }, 20);
    });
  };
  const adapter = makeListingAdapter(slowExec, { goofishBin: "C:\\Users\\16522\\goofish.exe" });
  const result = await adapter.probeCli();
  assert.equal(result.ok, false);
  assert.equal(result.code, "GOOFISH_CLI_FAILED");
  assert.equal(result.message.includes("C:\\Users"), false);
  assert.equal(result.message.includes("goofish.exe"), false);
});

test("listing-adapter 非 JSON CLI 输出统一返回 GOOFISH_INVALID_RESPONSE", async () => {
  const adapter = makeListingAdapter(callbackExec("this is not json", ""));
  const upload = await adapter.uploadMedia(["C:\\media\\a.png"]);
  assert.equal(upload.ok, false);
  assert.equal(upload.code, "GOOFISH_INVALID_RESPONSE");

  const publishAdapter = makeListingAdapter(callbackExec("<html>oops</html>", ""), {
    livePublishEnabled: true,
  });
  const publish = await publishAdapter.publishItem(
    { title: "t", description: "d", price: 9.9, images: ["a.png"] },
    { confirmed: true },
  );
  assert.equal(publish.ok, false);
  assert.equal(publish.code, "GOOFISH_INVALID_RESPONSE");
});

test("listing-adapter 参数校验与发布确认红线", async () => {
  const adapter = makeListingAdapter(callbackExec("{}", ""));
  assert.equal((await adapter.uploadMedia([])).code, "MEDIA_PATH_INVALID");
  assert.equal((await adapter.uploadMedia(["  "])).code, "MEDIA_PATH_INVALID");
  assert.equal((await adapter.recommendCategory({ title: "" })).code, "TITLE_REQUIRED");
  assert.equal((await adapter.publishItem({ title: "t", price: 10 }, {})).code, "PUBLISH_NOT_CONFIRMED");

  const liveAdapter = makeListingAdapter(callbackExec("{}", ""), { livePublishEnabled: true });
  assert.equal((await liveAdapter.publishItem({ title: "t", price: 10 }, {})).code, "PUBLISH_NOT_CONFIRMED");
  assert.equal((await liveAdapter.publishItem(null, { confirmed: true })).code, "DRAFT_INVALID");
  assert.equal((await liveAdapter.publishItem({ title: "t" }, { confirmed: true })).code, "DRAFT_INVALID");
  assert.equal(liveAdapter.exportYdisksDraftRow({ title: "t", price: "" }).price, null);
});

test("listing-adapter CLI 参数注入对抗边界全部拦截且不触发 execFileImpl", async (t) => {
  let execCalls = 0;
  const countingExec = (file, args, options, done) => {
    execCalls += 1;
    done(null, "{}", "");
  };
  const adapter = makeListingAdapter(countingExec, { livePublishEnabled: true });

  assert.equal((await adapter.uploadMedia(["-bad-path.png"])).code, "MEDIA_PATH_INVALID");
  assert.equal((await adapter.uploadMedia(["ok.png", "--dry-run"])).code, "MEDIA_PATH_INVALID");
  assert.equal((await adapter.uploadMedia(["bad\nname.png"])).code, "MEDIA_PATH_INVALID");
  assert.equal((await adapter.uploadMedia(["bad\0name.png"])).code, "MEDIA_PATH_INVALID");

  assert.equal((await adapter.recommendCategory({ title: "--dry-run" })).code, "TITLE_INVALID");
  assert.equal((await adapter.recommendCategory({ title: "bad\ntitle" })).code, "TITLE_INVALID");
  assert.equal((await adapter.recommendCategory({ title: "bad\0title" })).code, "TITLE_INVALID");

  assert.equal(
    (await adapter.publishItem({ title: "--dry-run", price: 10 }, { confirmed: true })).code,
    "DRAFT_INVALID",
  );
  assert.equal(
    (await adapter.publishItem({ title: "bad\ntitle", price: 10 }, { confirmed: true })).code,
    "DRAFT_INVALID",
  );
  assert.equal(
    (await adapter.publishItem({ title: "正常", description: "bad\ndesc", price: 10 }, { confirmed: true })).code,
    "DRAFT_INVALID",
  );
  assert.equal(
    (await adapter.publishItem({ title: "正常", price: 10, images: ["-bad-path.png"] }, { confirmed: true })).code,
    "MEDIA_PATH_INVALID",
  );
  assert.equal(
    (await adapter.publishItem({ title: "正常", price: 10, attrs: ["--dry-run"] }, { confirmed: true })).code,
    "DRAFT_INVALID",
  );
  assert.equal(
    (await adapter.publishItem({ title: "正常", price: 10, attrs: ["attr\0x"] }, { confirmed: true })).code,
    "DRAFT_INVALID",
  );

  const service = makeDraftService(t, { listingAdapter: adapter });
  const draft = await service.createDraft({ title: "--dry-run", price: 10, images: ["-bad-path.png"] });
  const prepared = await service.prepareDraft(draft.draftId);
  assert.equal(prepared.categoryRecommendation, null);
  const published = await service.confirmAndPublish(draft.draftId, { confirmed: true });
  assert.equal(published.status, "failed");
  assert.equal(published.lastError.code, "DRAFT_INVALID");

  assert.equal(execCalls, 0);
});

test("listing-adapter 精准映射 goofish v0.10.0 参数并支持多图上传与干跑预览", async () => {
  const calls = [];
  const fakeExec = (file, args, options, done) => {
    calls.push({ file, args: args.slice() });
    if (args[0] === "version") {
      done(null, "goofish-cli 0.10.0\n", "");
      return;
    }
    if (args[0] === "media" && args[1] === "upload") {
      done(null, JSON.stringify({ url: `https://img.alicdn.com/${path.basename(args[2])}`, width: 800, height: 800 }), "");
      return;
    }
    if (args[0] === "category" && args[1] === "recommend") {
      done(null, JSON.stringify({ cat_id: "1001", cat_name: "电子资料", channel_cat_id: "2001" }), "");
      return;
    }
    if (args[0] === "item" && args[1] === "publish") {
      done(null, JSON.stringify({ dry_run: args.includes("--dry-run"), ok: true }), "");
      return;
    }
    done(new Error(`unexpected args: ${args.join(" ")}`), "", "");
  };

  const adapter = makeListingAdapter(fakeExec);
  const probe = await adapter.probeCli();
  assert.equal(probe.ok, true);
  assert.equal(probe.versionMatched, true);
  assert.deepEqual(calls[0].args, ["version"]);

  const uploaded = await adapter.uploadMedia(["a.png", "b.png"]);
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.receipts.length, 2);
  assert.deepEqual(calls[1].args, ["media", "upload", "a.png", "--format", "json"]);
  assert.deepEqual(calls[2].args, ["media", "upload", "b.png", "--format", "json"]);

  const rec = await adapter.recommendCategory({ title: "测试资料", imageReceipts: uploaded.receipts });
  assert.equal(rec.ok, true);
  assert.equal(rec.data.cat_id, "1001");
  assert.deepEqual(calls[3].args.slice(0, 3), ["category", "recommend", "测试资料"]);
  assert.equal(calls[3].args.includes("--images-json"), true);
  assert.equal(calls[3].args.includes("--format"), true);

  const preview = await adapter.previewPublish({
    title: "测试资料",
    description: "电子版资料",
    price: 19.9,
    images: ["a.png"],
    delivery: "无需邮寄",
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.data.dry_run, true);
  assert.deepEqual(calls[4].args.slice(0, 6), ["item", "publish", "测试资料", "电子版资料", "a.png", "19.9"]);
  assert.equal(calls[4].args.includes("--dry-run"), true);
});

test("listing-adapter 实机校验本地锁定的 goofish.exe v0.10.0（仅离线只读与 dry-run）", async (t) => {
  const localBin = path.resolve("runtime", "native", "goofish-cli", ".venv", "Scripts", "goofish.exe");
  if (!fs.existsSync(localBin)) {
    t.skip("local goofish.exe not installed");
    return;
  }
  const adapter = createListingAdapter({
    goofishBin: localBin,
    execFileImpl: execFile,
    cliTimeoutMs: 25000,
    livePublishEnabled: false,
  });

  const probe = await adapter.probeCli({ forceRefresh: true });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, "goofish-cli 0.10.0");
  assert.equal(probe.versionMatched, true);

  // 二次探测应命中内存缓存（毫秒级返回）
  const t0 = Date.now();
  const cached = await adapter.probeCli();
  assert.equal(cached.ok, true);
  assert.equal(Date.now() - t0 < 200, true);

  const preview = await adapter.previewPublish({
    title: "实机校准测试资料",
    description: "仅 dry-run 离线验证参数与 JSON 输出",
    price: 9.9,
    imageReceipts: [{ url: "https://img.alicdn.com/test.png", width: 800, height: 800 }],
    delivery: "无需邮寄",
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.data.dry_run, true);
  assert.equal(Array.isArray(preview.data.images), true);
  assert.equal(preview.data.images.length, 1);
});

test("listing-adapter stderr 命中即失败且对敏感路径做脱敏", async () => {
  const adapter = makeListingAdapter(callbackExec("{}", "denied at /home/secret/config.json"));
  const result = await adapter.uploadMedia(["C:\\media\\b.png"]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "GOOFISH_CLI_FAILED");
  assert.equal(result.message.includes("/home/secret"), false);
  assert.equal(result.message.includes("[path]"), true);
});

test("listing-draft-service 拒绝空标题与负价并给出状态码", async (t) => {
  const service = makeDraftService(t);
  await assert.rejects(service.createDraft({ title: "   " }), (error) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "DRAFT_TITLE_REQUIRED");
    return true;
  });
  await assert.rejects(service.createDraft({ title: "合法标题", price: -1 }), (error) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "DRAFT_PRICE_INVALID");
    return true;
  });
});

test("listing-draft-service 同一草稿并发双击 confirmAndPublish 仅真正上架一次", async (t) => {
  let publishCalls = 0;
  const listingAdapter = {
    publishItem: async () => {
      publishCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { ok: true, data: { itemId: "item-9" } };
    },
  };
  const service = makeDraftService(t, { listingAdapter });
  const draft = await service.createDraft({ title: "并发草稿", price: 100 });

  const [first, second] = await Promise.allSettled([
    service.confirmAndPublish(draft.draftId, { confirmed: true }),
    service.confirmAndPublish(draft.draftId, { confirmed: true }),
  ]);

  const fulfilled = [first, second].filter((entry) => entry.status === "fulfilled");
  const rejected = [first, second].filter((entry) => entry.status === "rejected");
  assert.equal(publishCalls, 1);
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.statusCode, 409);
  assert.equal(fulfilled[0].value.status, "published");
});

test("listing-draft-service 未携带 confirmed 时拒绝发布且不改状态", async (t) => {
  const listingAdapter = { publishItem: async () => ({ ok: true, data: {} }) };
  const service = makeDraftService(t, { listingAdapter });
  const draft = await service.createDraft({ title: "待确认草稿" });

  await assert.rejects(service.confirmAndPublish(draft.draftId, {}), (error) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "CONFIRMATION_REQUIRED");
    return true;
  });
  const reloaded = await service.getDraft(draft.draftId);
  assert.equal(reloaded.status, "draft");
});

test("listing-draft-service 上架失败落库为 failed 并记录 lastError", async (t) => {
  const listingAdapter = {
    publishItem: async () => ({ ok: false, code: "GOOFISH_CLI_FAILED", message: "cli boom" }),
  };
  const service = makeDraftService(t, { listingAdapter });
  const draft = await service.createDraft({ title: "失败草稿" });
  const result = await service.confirmAndPublish(draft.draftId, { confirmed: true });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.lastError, { code: "GOOFISH_CLI_FAILED", message: "cli boom" });
});

test("listing-draft-service 已发布草稿再次 prepare/上架返回 409", async (t) => {
  const listingAdapter = { publishItem: async () => ({ ok: true, data: {} }) };
  const service = makeDraftService(t, { listingAdapter });
  const draft = await service.createDraft({ title: "已发布草稿" });
  await service.confirmAndPublish(draft.draftId, { confirmed: true });

  await assert.rejects(service.prepareDraft(draft.draftId), (error) => {
    assert.equal(error.statusCode, 409);
    return true;
  });
  await assert.rejects(service.confirmAndPublish(draft.draftId, { confirmed: true }), (error) => {
    assert.equal(error.statusCode, 409);
    return true;
  });
});

test("listing-draft-service handoff 导入按 handoffId 去重且无服务时报错", async (t) => {
  const handoffService = {
    listHandoffs: async () => [
      { handoff_id: "h-1", payload: { title: "来自交接", price: 88, images: ["a.png"] } },
    ],
  };
  const service = makeDraftService(t, { handoffService });
  const first = await service.importFromHandoff("h-1");
  const second = await service.importFromHandoff("h-1");
  assert.equal(first.draftId, second.draftId);
  assert.equal(second.source, "handoff");
  assert.equal(second.handoffId, "h-1");
  assert.deepEqual(second.images, ["a.png"]);

  const missing = makeDraftService(t);
  await assert.rejects(missing.importFromHandoff("h-1"), (error) => {
    assert.equal(error.statusCode, 500);
    return true;
  });
  await assert.rejects(missing.importFromHandoff("  "), (error) => {
    assert.equal(error.statusCode, 400);
    return true;
  });
});

test("listing-draft-service 状态字段非法时返回 DRAFTS_STATE_CORRUPT", async (t) => {
  const { dir, store } = makeStore(t);
  const service = createListingDraftService({ store });
  await store.writeState("listing_drafts", { draftId: "not-an-array" });
  await assert.rejects(service.listDrafts(), (error) => {
    assert.equal(error.statusCode, 500);
    assert.equal(error.code, "DRAFTS_STATE_CORRUPT");
    return true;
  });
  assert.equal(fs.existsSync(path.join(dir, "state", "listing_drafts.json")), true);
});

test("json store 动态临时目录下拒绝越界命名空间且不写出目录外文件", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const outside = path.join(path.dirname(dir), "xianyu-escape-probe.json");

  await assert.rejects(store.readState("../escape", []), /namespace/);
  await assert.rejects(store.writeState("Bad Namespace", {}), /namespace/);
  await assert.rejects(store.updateState("a/../../b", () => [], []), /namespace/);
  assert.equal(fs.existsSync(outside), false);
});

test("json store 损坏状态文件抛 STORE_STATE_CORRUPT 且不抛原始解析错误", async (t) => {
  silenceConsoleError(t);
  const { dir, store } = makeStore(t);
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "listing_drafts.json"), "{not valid json", "utf8");

  await assert.rejects(store.readState("listing_drafts", []), (error) => {
    assert.equal(error.code, "STORE_STATE_CORRUPT");
    assert.equal(error.statusCode, 500);
    return true;
  });
});

test("runtime-status 能力集采用中性语义且不泄露实现细节", async (t) => {
  const service = createRuntimeStatusService({
    config: { monitorUrl: "", ydisksUrl: "", pricing: { enabled: true } },
    captchaSolverAdapter: { probeHealth: async () => ({ available: true }) },
    listingAdapter: { probeCli: async () => ({ ok: true, version: "v0.10.0" }) },
  });
  assert.deepEqual(service.getCapabilities(), [
    "monitor",
    "seller_ops",
    "handoff",
    "pricing_assist",
    "captcha_assist",
    "listing",
  ]);

  const status = await service.getStatus();
  const serialized = JSON.stringify(status);
  assert.equal(status.runtime.captcha_assist.reachable, true);
  assert.equal(status.runtime.listing.reachable, true);
  assert.equal(serialized.includes("127.0.0.1"), false);
  assert.equal(serialized.includes("test-secret"), false);
  assert.equal(serialized.includes("goofish"), false);
  assert.equal(serialized.includes("solver"), false);
});

test("runtime-status 在 solver 未启动与 listing 慢返回时短超时降级为不可达", async (t) => {
  const service = createRuntimeStatusService({
    config: { monitorUrl: "", ydisksUrl: "" },
    captchaSolverAdapter: {
      probeHealth: async () => {
        throw new Error("solver down");
      },
    },
    listingAdapter: {
      probeCli: () => new Promise(() => {}),
    },
  });

  const startedAt = Date.now();
  const status = await service.getStatus();
  const elapsed = Date.now() - startedAt;
  assert.equal(status.runtime.captcha_assist.reachable, false);
  assert.equal(status.runtime.listing.reachable, false);
  assert.equal(elapsed < 3000, true);
  assert.deepEqual(service.getCapabilities(), [
    "monitor",
    "seller_ops",
    "handoff",
    "captcha_assist",
    "listing",
  ]);
});

test("runtime-status 缺失适配器时保持中性不可达且不抛异常", async (t) => {
  const service = createRuntimeStatusService({
    config: { monitorUrl: "", ydisksUrl: "" },
    captchaSolverAdapter: { notAProbe: true },
    listingAdapter: null,
  });
  const status = await service.getStatus();
  assert.equal(status.runtime.captcha_assist.reachable, false);
  assert.equal(status.runtime.listing.reachable, false);
  assert.deepEqual(service.getCapabilities(), ["monitor", "seller_ops", "handoff"]);
});

test("listing-draft-service 拒绝空串与布尔价格，且 runtime-status 捕获适配器同步抛错", async (t) => {
  const service = makeDraftService(t);
  for (const badPrice of ["", "   ", true, false, []]) {
    await assert.rejects(
      service.createDraft({ title: "非法价格", price: badPrice }),
      (error) => {
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, "DRAFT_PRICE_INVALID");
        return true;
      },
    );
  }

  const statusService = createRuntimeStatusService({
    config: { monitorUrl: "", ydisksUrl: "" },
    captchaSolverAdapter: {
      probeHealth: () => {
        throw new Error("sync probe crash");
      },
    },
    listingAdapter: {
      probeCli: () => {
        throw new Error("sync cli crash");
      },
    },
  });
  const status = await statusService.getStatus();
  assert.equal(status.runtime.captcha_assist.reachable, false);
  assert.equal(status.runtime.listing.reachable, false);
});

test("captcha-solver-adapter 在非 2xx 响应下调用 response.body.cancel 释放连接", async () => {
  let cancelled = false;
  const adapter = createCaptchaSolverAdapter({
    baseUrl: "http://127.0.0.1:18781",
    secret: "secret-key",
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
    }),
  });
  const result = await adapter.requestSolve({
    url: "https://example.com/punish",
    accountId: "acc-1",
    browserTimeout: 10,
  });
  assert.equal(result.success, false);
  assert.equal(result.status, "failed");
  assert.equal(result.message, "solver_http_502");
  assert.equal(cancelled, true);
});
