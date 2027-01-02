/**
 * tests/extension-dhash.test.mjs
 * 双 Chrome 扩展（extension-worker & extension-passive）原生 OffscreenCanvas dHash 全套回归测试：
 * 1. 纯像素数学层与 Python 侧 xianyu_follow_sell/backend/app/core/image.py 算法严格对齐（9x8、BT.601、left > right、LSB-first）
 * 2. 双扩展独立 dhash.mjs 结果 100% 一致
 * 3. selectCoverFetchUrl 安全域名校验、SSRF/凭据拦截、.heic 缩略图安全保留与原图缩略后缀拼接
 * 4. createCoverDhasher 护栏：credentials:"omit"、redirect:"error"、默认 fetch 绑定 globalThis 不抛 Illegal invocation、
 *    LRU 缓存命中与淘汰、concurrency<=4、bitmap.close() 必调用（含异常路径）、单图超时/解码失败/整批预算超限 Fail-Open
 * 5. 双扩展 sw.js 集成与 Hub /api/ingest/passive 透传 cover_dhash 闭环
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as workerDhash from "../extension-worker/dhash.mjs";
import * as passiveDhash from "../extension-passive/dhash.mjs";
import { createWorkerRuntime } from "../extension-worker/sw.js";
import { createPassiveRuntime } from "../extension-passive/sw.js";
import { buildHub } from "../hub/src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeGrayRgba(grayGrid9x8) {
  assert.equal(grayGrid9x8.length, 72);
  const rgba = new Uint8ClampedArray(72 * 4);
  for (let i = 0; i < 72; i += 1) {
    const v = grayGrid9x8[i];
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function makeMockCanvasClass(rgbaByBitmap, { throwOnDraw = false, throwOnGetImageData = false } = {}) {
  return class MockOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.drawnBitmap = null;
      this.smoothingEnabled = null;
      this.smoothingQuality = null;
    }
    getContext(type) {
      if (type !== "2d") return null;
      const self = this;
      return {
        set imageSmoothingEnabled(v) {
          self.smoothingEnabled = v;
        },
        set imageSmoothingQuality(v) {
          self.smoothingQuality = v;
        },
        drawImage(bitmap) {
          if (throwOnDraw) throw new Error("gpu_draw_failed");
          self.drawnBitmap = bitmap;
        },
        getImageData(x, y, w, h) {
          if (throwOnGetImageData) throw new Error("readback_failed");
          assert.equal(x, 0);
          assert.equal(y, 0);
          assert.equal(w, 9);
          assert.equal(h, 8);
          return { data: rgbaByBitmap.get(self.drawnBitmap) };
        },
      };
    }
  };
}

function rawHttp(port, { method = "GET", path: reqPath, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: { connection: "close", ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text.trim() ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("1. 算法对齐 Python 侧 (9x8 / BT.601 / left > right / LSB-first) 且双扩展 dhash.mjs 输出 100% 一致", () => {
  // 向量 1：全常数 -> 全 0
  const flat = makeGrayRgba(Array(72).fill(128));
  assert.equal(workerDhash.computeDhashFromRgba(flat, 9, 8), "0000000000000000");
  assert.equal(passiveDhash.computeDhashFromRgba(flat, 9, 8), "0000000000000000");

  // 向量 2：每行严格从左到右递减 -> 全 1
  const descending = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) {
      descending.push(255 - c * 25);
    }
  }
  const descRgba = makeGrayRgba(descending);
  assert.equal(workerDhash.computeDhashFromRgba(descRgba, 9, 8), "ffffffffffffffff");
  assert.equal(passiveDhash.computeDhashFromRgba(descRgba, 9, 8), "ffffffffffffffff");

  // 向量 3：仅 (row=0, col=0) 满足 left > right -> LSB bit 0 = 1 -> 0000000000000001
  const bit0Grid = Array(72).fill(100);
  bit0Grid[0] = 200;
  const bit0Rgba = makeGrayRgba(bit0Grid);
  assert.equal(workerDhash.computeDhashFromRgba(bit0Rgba, 9, 8), "0000000000000001");
  assert.equal(passiveDhash.computeDhashFromRgba(bit0Rgba, 9, 8), "0000000000000001");

  // 向量 4：仅 (row=7, col=7) 满足 left > right -> bit 63 = 1 -> 8000000000000000
  const bit63Grid = Array(72).fill(100);
  bit63Grid[7 * 9 + 7] = 200;
  bit63Grid[7 * 9 + 8] = 50;
  // 防止 (row=7, col=6) 误触发：令 col 0..7 均为 200，仅 col 8 为 50
  for (let c = 0; c <= 7; c += 1) bit63Grid[7 * 9 + c] = 200;
  const bit63Rgba = makeGrayRgba(bit63Grid);
  assert.equal(workerDhash.computeDhashFromRgba(bit63Rgba, 9, 8), "8000000000000000");
  assert.equal(passiveDhash.computeDhashFromRgba(bit63Rgba, 9, 8), "8000000000000000");

  // 向量 5：偶数列高亮、奇数列低亮 -> 每行 bit 0,2,4,6 = 1 -> 0x55 重复 8 次
  const stripe = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) {
      stripe.push(c % 2 === 0 ? 200 : 50);
    }
  }
  const stripeRgba = makeGrayRgba(stripe);
  assert.equal(workerDhash.computeDhashFromRgba(stripeRgba, 9, 8), "5555555555555555");
  assert.equal(passiveDhash.computeDhashFromRgba(stripeRgba, 9, 8), "5555555555555555");

  // 向量 6：彩色 BT.601 权重校验（绿=150 > 红=76 > 蓝=29）
  // row 0: [绿, 红, 蓝, 蓝, 绿, 红, 绿, 蓝, 红] -> bits: 1,1,0,0,1,0,1,0 (LSB->MSB) = 0b01010011 = 0x53
  const colorRgba = new Uint8ClampedArray(72 * 4);
  for (let i = 0; i < 72; i += 1) {
    colorRgba[i * 4] = 100;
    colorRgba[i * 4 + 1] = 100;
    colorRgba[i * 4 + 2] = 100;
    colorRgba[i * 4 + 3] = 255;
  }
  const G = [0, 255, 0];
  const R = [255, 0, 0];
  const B = [0, 0, 255];
  const row0Colors = [G, R, B, B, G, R, G, B, R];
  row0Colors.forEach(([r, g, b], col) => {
    colorRgba[col * 4] = r;
    colorRgba[col * 4 + 1] = g;
    colorRgba[col * 4 + 2] = b;
  });
  assert.equal(workerDhash.computeDhashFromRgba(colorRgba, 9, 8), "0000000000000053");
  assert.equal(passiveDhash.computeDhashFromRgba(colorRgba, 9, 8), "0000000000000053");

  // 非法输入边界返回 null
  for (const mod of [workerDhash, passiveDhash]) {
    assert.strictEqual(mod.computeDhashFromRgba(null, 9, 8), null);
    assert.strictEqual(mod.computeDhashFromRgba(new Uint8ClampedArray(10), 9, 8), null);
    assert.strictEqual(mod.computeDhashFromRgba(flat, 8, 9), null);
    const badArr = Array(288).fill(100);
    badArr[12] = Number.NaN;
    assert.strictEqual(mod.computeDhashFromRgba(badArr, 9, 8), null);
  }
});

test("2. selectCoverFetchUrl 严格域名/SSRF 拦截、保留 .heic JPEG 缩略图与原图缩略变体拼接", () => {
  for (const mod of [workerDhash, passiveDhash]) {
    // 2a. 保留原始 .heic_220x10000Q90.jpg 缩略图供 Chrome 解码（不退回不可解码的 .heic 原图）
    assert.equal(
      mod.selectCoverFetchUrl(
        "http://img.alicdn.com/bao/uploaded/i1/22001/O1CN01abc_!!22001-0-fleamarket.heic_220x10000Q90.jpg?spm=1",
        "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01abc_!!22001-0-fleamarket.heic",
      ),
      "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01abc_!!22001-0-fleamarket.heic_220x10000Q90.jpg",
    );

    // 2b. 原图 URL 自动升级 https 并拼接轻量 JPEG 缩略后缀
    assert.equal(
      mod.selectCoverFetchUrl(
        "http://img.alicdn.com/bao/uploaded/i1/22001/O1CN01abc_!!22001-0-xy_item.jpg",
      ),
      "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01abc_!!22001-0-xy_item.jpg_220x220q75.jpg",
    );
    assert.equal(
      mod.selectCoverFetchUrl(
        "",
        "https://img.alicdn.com/bao/uploaded/i2/O1CN01heic_!!22001-0-fleamarket.heic",
      ),
      "https://img.alicdn.com/bao/uploaded/i2/O1CN01heic_!!22001-0-fleamarket.heic_220x220q75.jpg",
    );
    assert.equal(
      mod.selectCoverFetchUrl("//gw.alicdn.com/imgextra/i3/O1CN01proto_!!123-0-xy.png"),
      "https://gw.alicdn.com/imgextra/i3/O1CN01proto_!!123-0-xy.png_220x220q75.jpg",
    );

    // 2c. 严格拒绝非 alicdn、内网 IP、凭据、端口、危险协议与装饰图
    const rejectedUrls = [
      "https://example.com/a.jpg",
      "https://img.alicdn.com.evil.com/a.jpg",
      "https://alicdn.com/a.jpg",
      "http://127.0.0.1/a.jpg",
      "http://10.0.0.1/a.jpg",
      "http://192.168.1.10/a.jpg",
      "http://[::1]/a.jpg",
      "https://user:pass@img.alicdn.com/a.jpg",
      "https://img.alicdn.com:8443/a.jpg",
      "data:image/png;base64,AAAA",
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
      "https://gw.alicdn.com/imgextra/i1/O1CN01xxxx-2-tps-200-200.png",
      "https://img.alicdn.com/mtopupload/foo.jpg",
    ];
    for (const bad of rejectedUrls) {
      assert.strictEqual(mod.selectCoverFetchUrl(bad, bad), null, `应拒绝非法 URL: ${bad}`);
    }
  }
});

test("3. createCoverDhasher：强制匿名无重定向、默认 fetch 绑定 globalThis、LRU 缓存、并发<=4、bitmap.close() 必调用与 Fail-Open", async () => {
  const descGrid = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) descGrid.push(255 - c * 25);
  }
  const descRgba = makeGrayRgba(descGrid);

  // 3a. 默认 fetch 严格校验 this === globalThis（不抛 Illegal invocation）+ credentials:"omit" + redirect:"error"
  const originalFetch = globalThis.fetch;
  const fetchLogs = [];
  let closedBitmaps = 0;
  const rgbaByBitmap = new WeakMap();
  const MockCanvas = makeMockCanvasClass(rgbaByBitmap);

  globalThis.fetch = function strictFetch(url, init) {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'WorkerGlobalScope': Illegal invocation");
    }
    fetchLogs.push({ url: String(url), init });
    return Promise.resolve({
      status: 200,
      ok: true,
      blob: async () => ({ id: String(url) }),
    });
  };

  try {
    for (const mod of [workerDhash, passiveDhash]) {
      fetchLogs.length = 0;
      const dhasher = mod.createCoverDhasher({
        createImageBitmapImpl: async (blob) => {
          const bmp = {
            src: blob.id,
            close() {
              closedBitmaps += 1;
            },
          };
          rgbaByBitmap.set(bmp, descRgba);
          return bmp;
        },
        OffscreenCanvasImpl: MockCanvas,
        maxCacheSize: 2,
      });

      const items = [
        { item_id: "i-1", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01a_!!1-0-xy.jpg"] },
      ];
      await dhasher.enrichItemsWithDhash(items);
      assert.equal(items[0].cover_dhash, "ffffffffffffffff");
      assert.equal(fetchLogs.length, 1);
      assert.equal(fetchLogs[0].init.method, "GET");
      assert.equal(fetchLogs[0].init.credentials, "omit");
      assert.equal(fetchLogs[0].init.referrerPolicy, "no-referrer");
      assert.equal(fetchLogs[0].init.redirect, "error");
      // 规范化 images 原字段不被篡改
      assert.deepEqual(items[0].images, ["https://img.alicdn.com/bao/uploaded/i1/O1CN01a_!!1-0-xy.jpg"]);

      // LRU 缓存命中不重复发请求
      const itemsAgain = [
        { item_id: "i-1", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01a_!!1-0-xy.jpg"] },
      ];
      await dhasher.enrichItemsWithDhash(itemsAgain);
      assert.equal(itemsAgain[0].cover_dhash, "ffffffffffffffff");
      assert.equal(fetchLogs.length, 1);

      // LRU 超限（maxCacheSize=2）淘汰最旧项
      await dhasher.enrichItemsWithDhash([
        { item_id: "i-2", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01b_!!2-0-xy.jpg"] },
        { item_id: "i-3", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01c_!!3-0-xy.jpg"] },
      ]);
      assert.equal(dhasher.getCacheSize(), 2);
      assert.equal(fetchLogs.length, 3);
      // i-1 已被淘汰，再查需重拉
      await dhasher.enrichItemsWithDhash([
        { item_id: "i-1", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01a_!!1-0-xy.jpg"] },
      ]);
      assert.equal(fetchLogs.length, 4);
    }
    assert.equal(closedBitmaps, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3b. 并发上限严格 <= 4
  let inFlight = 0;
  let peakInFlight = 0;
  const concDhasher = workerDhash.createCoverDhasher({
    concurrency: 4,
    fetchImpl: async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { status: 200, ok: true, blob: async () => ({}) };
    },
    createImageBitmapImpl: async () => {
      const bmp = { close() {} };
      rgbaByBitmap.set(bmp, descRgba);
      return bmp;
    },
    OffscreenCanvasImpl: MockCanvas,
  });
  const manyItems = Array.from({ length: 10 }, (_, idx) => ({
    item_id: `c-${idx}`,
    images: [`https://img.alicdn.com/bao/uploaded/i1/O1CN01c${idx}_!!${idx + 1}-0-xy.jpg`],
  }));
  await concDhasher.enrichItemsWithDhash(manyItems);
  assert.ok(peakInFlight <= 4 && peakInFlight >= 2, `并发峰值应在 2..4，实际 ${peakInFlight}`);
  assert.ok(manyItems.every((it) => it.cover_dhash === "ffffffffffffffff"));

  // 3c. drawImage 抛错时 bitmap.close() 仍必被调用，且 Fail-Open 回退 null
  let errorCloseCount = 0;
  const ThrowingCanvas = makeMockCanvasClass(rgbaByBitmap, { throwOnDraw: true });
  const errDhasher = workerDhash.createCoverDhasher({
    fetchImpl: async () => ({ status: 200, ok: true, blob: async () => ({}) }),
    createImageBitmapImpl: async () => ({
      close() {
        errorCloseCount += 1;
      },
    }),
    OffscreenCanvasImpl: ThrowingCanvas,
  });
  const errItems = [
    { item_id: "err-1", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01err_!!1-0-xy.jpg"] },
  ];
  await errDhasher.enrichItemsWithDhash(errItems);
  assert.strictEqual(errItems[0].cover_dhash, null);
  assert.equal(errorCloseCount, 1);

  // 3d. 单图超时（触发 AbortController）、HTTP 404 与整批超时预算截断均 Fail-Open 不阻塞
  let abortedSignals = 0;
  let fakeNow = 1_000_000;
  const guardDhasher = passiveDhash.createCoverDhasher({
    concurrency: 1,
    itemTimeoutMs: 25,
    batchBudgetMs: 60,
    nowFn: () => fakeNow,
    fetchImpl: async (url, init) => {
      if (url.includes("slow")) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            abortedSignals += 1;
            reject(new Error("aborted"));
          });
        });
      }
      if (url.includes("notfound")) {
        fakeNow += 70; // 耗尽整批预算
        return { status: 404, ok: false, blob: async () => ({}) };
      }
      return { status: 200, ok: true, blob: async () => ({}) };
    },
    createImageBitmapImpl: async () => {
      const bmp = { close() {} };
      rgbaByBitmap.set(bmp, descRgba);
      return bmp;
    },
    OffscreenCanvasImpl: MockCanvas,
  });
  const mixedItems = [
    { item_id: "m-slow", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01slow_!!1-0-xy.jpg"] },
    { item_id: "m-404", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01notfound_!!2-0-xy.jpg"] },
    { item_id: "m-budget", images: ["https://img.alicdn.com/bao/uploaded/i1/O1CN01budget_!!3-0-xy.jpg"] },
  ];
  await guardDhasher.enrichItemsWithDhash(mixedItems);
  assert.equal(abortedSignals, 1);
  assert.strictEqual(mixedItems[0].cover_dhash, null);
  assert.strictEqual(mixedItems[1].cover_dhash, null);
  assert.strictEqual(mixedItems[2].cover_dhash, null);
});

test("4. MV3 严格模式与双扩展 SW 集成：零 importScripts、原始 .heic 缩略图算 dHash 且不改写规范化 images", async () => {
  // 静态核验零 importScripts 残留与 manifest 权限
  for (const rel of [
    "extension-worker/sw.js",
    "extension-worker/dhash.mjs",
    "extension-passive/sw.js",
    "extension-passive/dhash.mjs",
  ]) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/\bimportScripts\s*\(/.test(content), false, `${rel} 不得包含 importScripts`);
  }
  const workerManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension-worker/manifest.json"), "utf8"));
  assert.equal(workerManifest.background.type, "module");
  assert.ok(workerManifest.host_permissions.includes("https://*.alicdn.com/*"));

  const passiveManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension-passive/manifest.json"), "utf8"));
  assert.equal(passiveManifest.background.type, "module");
  assert.ok(passiveManifest.host_permissions.includes("https://*.alicdn.com/*"));

  const stripe = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) stripe.push(c % 2 === 0 ? 200 : 50);
  }
  const stripeRgba = makeGrayRgba(stripe);
  const rgbaByBitmap = new WeakMap();
  const MockCanvas = makeMockCanvasClass(rgbaByBitmap);

  // 4a. extension-worker/sw.js：拉取原始 .heic_220x10000Q90.jpg 算 dHash，同时保持 payload.items[0].images 为规范化原图
  const workerFetchedImgUrls = [];
  const workerPostedBodies = [];
  const workerRuntime = createWorkerRuntime({
    chromeApi: {
      runtime: {
        getManifest: () => ({ version: "0.3.2" }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      alarms: { get: (_n, cb) => cb && cb({}), create: () => {}, onAlarm: { addListener: () => {} } },
      storage: {
        local: {
          get: async () => ({
            hubBase: "http://127.0.0.1:18780",
            workerId: "w-dhash",
            workerToken: "wk_dhash_0123456789",
            enableCoverDhash: true,
          }),
          set: async () => {},
        },
        session: {
          get: async () => ({ activeTaskByTab: {} }),
          set: async () => {},
        },
      },
      tabs: { remove: async () => {}, sendMessage: async () => {}, onRemoved: { addListener: () => {} } },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes("alicdn.com")) {
        workerFetchedImgUrls.push(String(url));
        return { status: 200, ok: true, blob: async () => ({}) };
      }
      workerPostedBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, deduped: 0 }) };
    },
    createImageBitmapImpl: async () => {
      const bmp = { close() {} };
      rgbaByBitmap.set(bmp, stripeRgba);
      return bmp;
    },
    OffscreenCanvasImpl: MockCanvas,
  });

  await workerRuntime.postWorkerBatchIngest(
    {
      hubBase: "http://127.0.0.1:18780",
      workerId: "w-dhash",
      workerToken: "wk_dhash_0123456789",
      enableCoverDhash: true,
    },
    { task_id: 101, kind: "seller_list", ref: "seller-dh-1", seller_id: "seller-dh-1" },
    [
      {
        item_id: "wk-heic-1",
        seller_id: "seller-dh-1",
        title: "HEIC 封面测试商品",
        price: 58,
        wantCnt: 12,
        status: "on_sale",
        images: [
          "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01heic_!!22001-0-fleamarket.heic_220x10000Q90.jpg",
        ],
      },
    ],
  );
  assert.deepEqual(workerFetchedImgUrls, [
    "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01heic_!!22001-0-fleamarket.heic_220x10000Q90.jpg",
  ]);
  assert.equal(workerPostedBodies.length, 1);
  assert.equal(workerPostedBodies[0].items[0].cover_dhash, "5555555555555555");
  assert.deepEqual(workerPostedBodies[0].items[0].images, [
    "https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01heic_!!22001-0-fleamarket.heic",
  ]);

  // 4b. extension-passive/sw.js：enableCoverDhash 默认开启时为 batch 与 passive 路径补算 cover_dhash，关闭时跳过
  const passiveImgFetches = [];
  const passiveHubPosts = [];
  const passiveTimers = [];
  const passiveRuntime = createPassiveRuntime({
    chromeApi: {
      storage: {
        local: {
          get: (_k, cb) => cb({ ingestToken: "tok-passive", hubBase: "http://127.0.0.1:18780" }),
          set: (_v, cb) => cb && cb(),
        },
        onChanged: { addListener: () => {} },
      },
      runtime: { onMessage: { addListener: () => {} } },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes("alicdn.com")) {
        passiveImgFetches.push(String(url));
        return { status: 200, ok: true, blob: async () => ({}) };
      }
      passiveHubPosts.push({ url: String(url), body: JSON.parse(init.body) });
      return { status: 200, ok: true };
    },
    setTimeoutImpl: (fn) => {
      passiveTimers.push(fn);
      return passiveTimers.length;
    },
    clearTimeoutImpl: () => {},
    createImageBitmapImpl: async () => {
      const bmp = { close() {} };
      rgbaByBitmap.set(bmp, stripeRgba);
      return bmp;
    },
    OffscreenCanvasImpl: MockCanvas,
  });

  // batch 路径（带 seller_id）
  passiveRuntime.enqueue({
    items: [
      {
        item_id: "ps-1",
        seller_id: "sel-ps-1",
        title: "被动批入库带图",
        price: 39,
        wantCnt: 6,
        status: "on_sale",
        picUrl: "http://img.alicdn.com/bao/uploaded/i1/O1CN01ps1_!!100-0-xy.jpg",
      },
    ],
  });
  await passiveRuntime.flushOnce();
  assert.equal(passiveImgFetches.length, 1);
  assert.equal(
    passiveImgFetches[0],
    "https://img.alicdn.com/bao/uploaded/i1/O1CN01ps1_!!100-0-xy.jpg_220x220q75.jpg",
  );
  assert.equal(passiveHubPosts.length, 1);
  assert.equal(passiveHubPosts[0].url, "http://127.0.0.1:18780/api/ingest/batch");
  assert.equal(passiveHubPosts[0].body.items[0].cover_dhash, "5555555555555555");

  // passive 路径（缺 seller_id）
  passiveRuntime.enqueue({
    items: [
      {
        item_id: "ps-2",
        title: "被动散点带图",
        price: 49,
        wantCnt: 3,
        status: "on_sale",
        picUrl: "https://img.alicdn.com/bao/uploaded/i1/O1CN01ps2_!!101-0-xy.heic_220x10000Q90.jpg",
      },
    ],
  });
  await passiveRuntime.flushOnce();
  assert.equal(passiveHubPosts.length, 2);
  assert.equal(passiveHubPosts[1].url, "http://127.0.0.1:18780/api/ingest/passive");
  assert.equal(passiveHubPosts[1].body.items[0].cover_dhash, "5555555555555555");

  // 4c. enableCoverDhash: false 时双扩展均跳过拉图，不发 alicdn 请求
  const workerImgCallsBefore = workerFetchedImgUrls.length;
  await workerRuntime.postWorkerBatchIngest(
    {
      hubBase: "http://127.0.0.1:18780",
      workerId: "w-dhash",
      workerToken: "wk_dhash_0123456789",
      enableCoverDhash: false,
    },
    { task_id: 102, kind: "seller_list", ref: "seller-dh-1", seller_id: "seller-dh-1" },
    [
      {
        item_id: "wk-skip-1",
        seller_id: "seller-dh-1",
        title: "关闭算图开关",
        price: 19,
        wantCnt: 1,
        status: "on_sale",
        images: ["https://img.alicdn.com/bao/uploaded/i1/22001/O1CN01skip_!!22001-0-xy.jpg"],
      },
    ],
  );
  assert.equal(workerFetchedImgUrls.length, workerImgCallsBefore);

  // 4d. extension-passive/sw.js 不传 fetchImpl 时，默认 fetch 包装严格校验 this === globalThis 不抛 Illegal invocation
  const origFetch = globalThis.fetch;
  const strictUrls = [];
  globalThis.fetch = function strictPassiveFetch(url) {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'WorkerGlobalScope': Illegal invocation");
    }
    strictUrls.push(String(url));
    if (String(url).includes("alicdn.com")) {
      return Promise.resolve({ status: 200, ok: true, blob: async () => ({}) });
    }
    return Promise.resolve({ status: 200, ok: true });
  };
  try {
    const defaultFetchPassive = createPassiveRuntime({
      chromeApi: {
        storage: {
          local: {
            get: (_k, cb) => cb({ ingestToken: "tok-strict", hubBase: "http://127.0.0.1:18780" }),
            set: (_v, cb) => cb && cb(),
          },
          onChanged: { addListener: () => {} },
        },
        runtime: { onMessage: { addListener: () => {} } },
      },
      setTimeoutImpl: () => 1,
      clearTimeoutImpl: () => {},
      createImageBitmapImpl: async () => {
        const bmp = { close() {} };
        rgbaByBitmap.set(bmp, stripeRgba);
        return bmp;
      },
      OffscreenCanvasImpl: MockCanvas,
    });
    defaultFetchPassive.enqueue({
      items: [
        {
          item_id: "ps-strict-1",
          seller_id: "sel-strict",
          title: "默认 fetch receiver 校验",
          price: 29,
          wantCnt: 2,
          status: "on_sale",
          picUrl: "https://img.alicdn.com/bao/uploaded/i1/O1CN01strict_!!102-0-xy.jpg",
        },
      ],
    });
    await defaultFetchPassive.flushOnce();
    assert.ok(strictUrls.some((u) => u.includes("alicdn.com")));
    assert.ok(strictUrls.some((u) => u.endsWith("/api/ingest/batch")));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("5. Hub /api/ingest/passive 透传 cover_dhash：合法归一入库、非法归一 null 不拒收、后续 null 不覆盖旧值", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-passive-dhash-"));
  const HUB_TOKEN = "passive-dhash-hub-token-01234567";
  const INGEST_TOKEN = "passive-dhash-ingest-token-01234";
  const built = buildHub({
    XIANYU_HUB_DATA_DIR: dataDir,
    XIANYU_HUB_PORT: "0",
    XY_HUB_TOKEN: HUB_TOKEN,
    XY_INGEST_TOKEN: INGEST_TOKEN,
    XY_GUARD_QUIET_MODE: "off",
  });
  const bound = await built.hub.start();
  t.after(async () => {
    try {
      await built.hub.stop();
    } finally {
      try {
        built.trendsService.flushIndexSync();
      } catch {}
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const now = Date.now();
  // 第 1 批：1 条合法大写 dHash + 1 条非法 dHash（不得拒收）
  const r1 = await rawHttp(bound.port, {
    method: "POST",
    path: "/api/ingest/passive",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": INGEST_TOKEN,
    },
    body: JSON.stringify({
      egress_id: "egress-ext-passive",
      items: [
        {
          item_id: "p-dh-1",
          seller_id: "s-pdh-1",
          title: "被动合法图哈希",
          price: 45,
          wantCnt: 8,
          status: "onsale",
          ts: now - 60_000,
          cover_dhash: "  5555AAAA0000FFFF  ",
        },
        {
          item_id: "p-dh-bad",
          seller_id: "s-pdh-1",
          title: "被动非法图哈希不拒收",
          price: 35,
          wantCnt: 4,
          status: "onsale",
          ts: now - 60_000,
          cover_dhash: "not-a-valid-dhash",
        },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.ingested, 2);

  // 第 2 批：p-dh-1 后续传入 null cover_dhash 且价格变化穿透去重 -> 不得覆盖已有合法 cover_dhash
  const r2 = await rawHttp(bound.port, {
    method: "POST",
    path: "/api/ingest/passive",
    headers: {
      "content-type": "application/json",
      "x-hub-ingest-token": INGEST_TOKEN,
    },
    body: JSON.stringify({
      egress_id: "egress-ext-passive",
      items: [
        {
          item_id: "p-dh-1",
          seller_id: "s-pdh-1",
          title: "被动合法图哈希",
          price: 42,
          wantCnt: 9,
          status: "onsale",
          ts: now,
          cover_dhash: null,
        },
      ],
    }),
  });
  assert.equal(r2.status, 200);

  const sellerItems = built.snapshotStore.getSellerItems("s-pdh-1", { sinceMs: now - 3600_000 });
  const byId = Object.fromEntries(sellerItems.map((it) => [it.item_id, it]));
  assert.equal(byId["p-dh-1"].cover_dhash, "5555aaaa0000ffff");
  assert.strictEqual(byId["p-dh-bad"].cover_dhash, null);
});
