import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createPassiveRuntime } from "../extension-passive/sw.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "extension-passive");
const ORIGIN = "https://www.goofish.com";
const MTOP_URL = "https://h5api.m.goofish.com/h5/mtop.idle.web.item.list/1.0/";
const CHANNEL = "__XY_PASSIVE_INGEST_V1__";

function readExtensionFile(name) {
  return fs.readFileSync(path.join(EXT_DIR, name), "utf8");
}

function createSentinelForbiddenGlobals(accessed) {
  return {
    document: {
      get cookie() {
        accessed.push("document.cookie");
        throw new Error("forbidden cookie access");
      },
    },
    localStorage: {
      getItem() {
        accessed.push("localStorage.getItem");
        throw new Error("forbidden localStorage access");
      },
      setItem() {
        accessed.push("localStorage.setItem");
        throw new Error("forbidden localStorage access");
      },
    },
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await flushMicrotasks();
  }
}

function loadMainHook({ fetchImpl } = {}) {
  const emitted = [];
  const accessed = [];
  const forbidden = createSentinelForbiddenGlobals(accessed);

  class MockXMLHttpRequest {
    constructor() {
      this.responseType = "";
      this.responseText = "";
      this.response = undefined;
      this.listeners = {};
      this.openedWith = null;
      this.sent = false;
    }
    open(method, url) {
      this.openedWith = { method, url };
    }
    send() {
      this.sent = true;
    }
    addEventListener(type, listener) {
      if (!this.listeners[type]) {
        this.listeners[type] = [];
      }
      this.listeners[type].push(listener);
    }
    removeEventListener(type, listener) {
      const existing = this.listeners[type] || [];
      this.listeners[type] = existing.filter((entry) => entry !== listener);
    }
    dispatchLoad() {
      for (const listener of this.listeners.load || []) {
        listener.call(this, { type: "load" });
      }
    }
  }

  const win = {
    location: { origin: ORIGIN },
    fetch:
      fetchImpl ||
      function originalFetch() {
        return Promise.resolve({
          clone() {
            return { text: () => Promise.resolve("{}") };
          },
        });
      },
    postMessage(message, targetOrigin) {
      emitted.push({ message, targetOrigin });
    },
  };

  const sandbox = {
    window: win,
    XMLHttpRequest: MockXMLHttpRequest,
    document: forbidden.document,
    localStorage: forbidden.localStorage,
    console,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(readExtensionFile("main-hook.js"), sandbox, { filename: "main-hook.js" });
  return { win, sandbox, emitted, accessed, MockXMLHttpRequest };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function jsonpWrap(payload, name = "mtopjsonp1") {
  return `${name}(${JSON.stringify(payload)});`;
}

test("manifest keeps MV3 minimal permissions and dual-world scripts", () => {
  const manifest = JSON.parse(readExtensionFile("manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://*.goofish.com/*",
    "http://127.0.0.1:18780/*",
    "https://*.alicdn.com/*",
  ]);
  assert.equal(manifest.background.service_worker, "sw.js");
  assert.equal(manifest.background.type, "module");
  const mainScript = manifest.content_scripts.find((entry) => entry.js.includes("main-hook.js"));
  const bridgeScript = manifest.content_scripts.find((entry) => entry.js.includes("isolated-bridge.js"));
  assert.equal(mainScript.world, "MAIN");
  assert.equal(mainScript.run_at, "document_start");
  assert.equal(bridgeScript.world, "ISOLATED");
  assert.equal(bridgeScript.run_at, "document_start");
  const json = JSON.stringify(manifest);
  assert.ok(!json.includes("cookies"));
  assert.ok(!json.includes("webRequest"));
  assert.ok(!json.includes("<all_urls>"));
});

test("main-hook extracts whitelisted items from JSONP fetch and posts to window origin", async () => {
  const jsonp = jsonpWrap({
    data: {
      resultList: [
        {
          itemId: "987654321",
          title: "虚拟资料合集",
          price: "¥12.50",
          wantCnt: "7",
          browseCnt: 88,
          cookie: "session=should-not-leak",
          rawHeader: "secret",
        },
      ],
    },
  });
  const { win, emitted, accessed } = loadMainHook({
    fetchImpl: () =>
      Promise.resolve({
        clone() {
          return { text: () => Promise.resolve(jsonp) };
        },
      }),
  });

  await win.fetch(MTOP_URL);
  await settle();

  assert.equal(emitted.length, 1);
  const { message, targetOrigin } = emitted[0];
  assert.equal(targetOrigin, ORIGIN);
  assert.notEqual(targetOrigin, "*");
  assert.equal(message.channel, CHANNEL);
  assert.deepEqual(plain(message.items), [
    {
      item_id: "987654321",
      title: "虚拟资料合集",
      price: 12.5,
      wantCnt: 7,
      browseCnt: 88,
      status: "unknown",
    },
  ]);
  assert.equal(message.risk_signal, undefined);
  assert.ok(!JSON.stringify(message).includes("session=should-not-leak"));
  assert.deepEqual(accessed, []);
});

test("main-hook ignores non-target urls", async () => {
  let cloneCalls = 0;
  const { win, emitted } = loadMainHook({
    fetchImpl: () =>
      Promise.resolve({
        clone() {
          cloneCalls += 1;
          return { text: () => Promise.resolve(jsonpWrap({ data: { items: [{ itemId: "1" }] } })) };
        },
      }),
  });

  await win.fetch("https://www.goofish.com/api/other");
  await settle();

  assert.equal(cloneCalls, 0);
  assert.equal(emitted.length, 0);
});

for (const riskCode of ["RGV587", "FAIL_SYS_USER_VALIDATE"]) {
  test(`main-hook emits risk_signal for ${riskCode}`, async () => {
    const jsonp = jsonpWrap({
      ret: `${riskCode}::触达风控`,
      data: { items: [{ itemId: "ignored" }] },
    });
    const { win, emitted, accessed } = loadMainHook({
      fetchImpl: () =>
        Promise.resolve({
          clone() {
            return { text: () => Promise.resolve(jsonp) };
          },
        }),
    });

    await win.fetch(MTOP_URL);
    await settle();

    assert.equal(emitted.length, 1);
    const { message, targetOrigin } = emitted[0];
    assert.equal(targetOrigin, ORIGIN);
    assert.deepEqual(plain(message.risk_signal), {
      code: riskCode,
      action: "list",
      url: MTOP_URL.slice(0, 120),
    });
    assert.deepEqual(plain(message.items), []);
    assert.deepEqual(accessed, []);
  });
}

test("main-hook XHR responseType json parses without reading responseText", async () => {
  const { MockXMLHttpRequest, emitted, accessed } = loadMainHook();

  const xhr = new MockXMLHttpRequest();
  xhr.open("GET", MTOP_URL);
  xhr.send();
  assert.equal(xhr.sent, true);
  assert.equal(xhr.openedWith.url, MTOP_URL);

  xhr.responseType = "json";
  xhr.response = {
    data: {
      items: [{ itemId: "555", title: "json item", price: "9.9", wantCnt: 2, browseCnt: 10 }],
    },
  };
  Object.defineProperty(xhr, "responseText", {
    get() {
      throw new Error("InvalidStateError");
    },
  });

  assert.doesNotThrow(() => xhr.dispatchLoad());
  await settle();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message.items.length, 1);
  assert.equal(emitted[0].message.items[0].item_id, "555");
  assert.equal(emitted[0].targetOrigin, ORIGIN);
  assert.deepEqual(accessed, []);
});

test("main-hook XHR responseType arraybuffer skips silently without reading body", async () => {
  const { MockXMLHttpRequest, emitted, accessed } = loadMainHook();

  const xhr = new MockXMLHttpRequest();
  xhr.open("GET", MTOP_URL);
  xhr.send();
  xhr.responseType = "arraybuffer";
  xhr.response = new ArrayBuffer(8);
  Object.defineProperty(xhr, "responseText", {
    get() {
      throw new Error("InvalidStateError");
    },
  });

  assert.doesNotThrow(() => xhr.dispatchLoad());
  await settle();

  assert.equal(emitted.length, 0);
  assert.deepEqual(accessed, []);
});

test("main-hook XHR text response extracts items", async () => {
  const { MockXMLHttpRequest, emitted } = loadMainHook();
  const xhr = new MockXMLHttpRequest();
  xhr.open("GET", MTOP_URL);
  xhr.send();
  xhr.responseType = "text";
  xhr.responseText = JSON.stringify({
    data: { items: [{ itemId: "888", title: "text item", price: 3, wantCnt: 1, browseCnt: 2 }] },
  });

  assert.doesNotThrow(() => xhr.dispatchLoad());
  await settle();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message.items[0].item_id, "888");
});

function loadBridge() {
  const sent = [];
  const accessed = [];
  const forbidden = createSentinelForbiddenGlobals(accessed);
  const listeners = [];

  const win = {
    location: { origin: ORIGIN },
    addEventListener(type, listener) {
      if (type === "message") {
        listeners.push(listener);
      }
    },
  };
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage(payload, callback) {
        sent.push(payload);
        if (typeof callback === "function") {
          callback();
        }
      },
    },
  };
  const sandbox = {
    window: win,
    chrome,
    document: forbidden.document,
    localStorage: forbidden.localStorage,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(readExtensionFile("isolated-bridge.js"), sandbox, { filename: "isolated-bridge.js" });
  return { win, sent, accessed, listeners };
}

function rawEvent(win, overrides = {}) {
  return {
    source: win,
    origin: ORIGIN,
    data: {
      channel: CHANNEL,
      items: [{ item_id: "1", title: "ok", price: 1, wantCnt: 2, browseCnt: 3, status: "on_sale" }],
    },
    ...overrides,
  };
}

test("isolated-bridge forwards valid same-origin window messages", () => {
  const { win, sent, listeners, accessed } = loadBridge();
  assert.equal(listeners.length, 1);
  listeners[0](rawEvent(win));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "passive_batch");
  assert.deepEqual(plain(sent[0].items), [
    { item_id: "1", title: "ok", price: 1, wantCnt: 2, browseCnt: 3, status: "on_sale" },
  ]);
  assert.deepEqual(accessed, []);
});

test("isolated-bridge drops cross-origin, wrong-source and wrong-channel messages", () => {
  const { win, sent, listeners } = loadBridge();
  const handler = listeners[0];
  handler(rawEvent(win, { origin: "https://evil.example" }));
  handler(rawEvent(win, { origin: "" }));
  handler(rawEvent(win, { source: {} }));
  handler(rawEvent(win, { source: null }));
  handler(rawEvent(win, { data: { channel: "other", items: [{ item_id: "1" }] } }));
  assert.equal(sent.length, 0);
});

test("isolated-bridge strips dirty fields and drops invalid items/risk", () => {
  const { win, sent, listeners } = loadBridge();
  const handler = listeners[0];
  handler(
    rawEvent(win, {
      data: {
        channel: CHANNEL,
        risk_signal: { code: "RGV587", action: "list", url: "https://h5api.m.goofish.com/", cookie: "leak" },
        items: [
          { item_id: "ok-1", title: "t", price: 5, wantCnt: 1, browseCnt: 2, status: "on_sale", cookie: "leak" },
          { item_id: "", title: "bad id" },
          { title: "missing id" },
          { item_id: "x".repeat(65) },
          null,
        ],
      },
    }),
  );
  assert.equal(sent.length, 1);
  const payload = sent[0];
  assert.deepEqual(plain(Object.keys(payload.risk_signal)).sort(), ["action", "code", "url"]);
  assert.equal(payload.risk_signal.cookie, undefined);
  assert.equal(payload.items.length, 1);
  assert.deepEqual(plain(Object.keys(payload.items[0])).sort(), [
    "browseCnt",
    "item_id",
    "price",
    "status",
    "title",
    "wantCnt",
  ]);
  assert.equal(payload.items[0].cookie, undefined);
});

test("isolated-bridge truncates oversized items to 200 and ignores empty batches", () => {
  const { win, sent, listeners } = loadBridge();
  const handler = listeners[0];
  const many = [];
  for (let i = 0; i < 250; i += 1) {
    many.push({ item_id: `id-${i}`, title: "x", price: i, wantCnt: 1, browseCnt: 1, status: "on_sale" });
  }
  handler(rawEvent(win, { data: { channel: CHANNEL, items: many } }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].items.length, 200);
  handler(rawEvent(win, { data: { channel: CHANNEL, items: [] } }));
  assert.equal(sent.length, 1);
});

function loadServiceWorker({ fetchImpl, storageData = {}, getImpl, now } = {}) {
  const store = { ...storageData };
  const storageSets = [];
  const messageListeners = [];
  const changeListeners = [];
  const timers = [];
  let nextTimerId = 1;

  const chrome = {
    storage: {
      local: {
        get(keys, callback) {
          if (getImpl) {
            return getImpl(keys, callback);
          }
          callback({ ...store });
          return Promise.resolve({ ...store });
        },
        set(value, callback) {
          storageSets.push(value);
          Object.assign(store, value);
          if (typeof callback === "function") {
            callback();
          }
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener(listener) {
          changeListeners.push(listener);
        },
      },
    },
    runtime: {
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        },
      },
    },
  };

  const runtime = createPassiveRuntime({
    chromeApi: chrome,
    fetchImpl: fetchImpl || (() => Promise.resolve({ status: 200, ok: true })),
    setTimeoutImpl(fn, delay) {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.push({ id, fn, delay, ran: false });
      return id;
    },
    clearTimeoutImpl(id) {
      const target = timers.find((timer) => timer.id === id);
      if (target) {
        target.cleared = true;
      }
    },
    nowFn: now || (() => Date.now()),
  });

  return {
    chrome,
    runtime,
    store,
    storageSets,
    messageListeners,
    changeListeners,
    timers,
    runTimers() {
      const pending = timers.filter((timer) => !timer.ran && !timer.cleared);
      for (const timer of pending) {
        timer.ran = true;
        timer.fn();
      }
    },
  };
}

function passiveBatch(items, riskSignal) {
  const message = { type: "passive_batch", items };
  if (riskSignal) {
    message.risk_signal = riskSignal;
  }
  return message;
}

test("sw.js coalesces rapid messages into a single throttled request", async () => {
  const requests = [];
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1", clientId: "client-1", egressId: "eg-1" },
    fetchImpl: (url, init) => {
      requests.push({ url, init });
      return Promise.resolve({ status: 200, ok: true });
    },
  });
  assert.equal(env.messageListeners.length, 1);
  const listener = env.messageListeners[0];

  listener(passiveBatch([{ item_id: "a", title: "A", price: 1, wantCnt: 1, browseCnt: 1, status: "on_sale" }]), {}, () => {});
  listener(
    passiveBatch([{ item_id: "b", title: "B", price: 2, wantCnt: 2, browseCnt: 2, status: "on_sale" }]),
    {},
    () => {},
  );
  listener(passiveBatch([{ item_id: "c", title: "C", price: 3, wantCnt: 3, browseCnt: 3, status: "on_sale" }]), {}, () => {});

  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].delay, 500);
  env.runTimers();
  await settle();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:18780/api/ingest/passive");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["x-hub-ingest-token"], "tok-1");
  const body = JSON.parse(requests[0].init.body);
  assert.deepEqual(body.items.map((item) => item.item_id), ["a", "b", "c"]);
  assert.equal(body.egress_id, "eg-1");
  assert.equal(body.client_id, "client-1");
  assert.ok(env.storageSets.some((entry) => entry.lastSyncStatus && entry.lastSyncStatus.status === 200));
});

test("sw.js does not send when ingestToken is missing", async () => {
  const requests = [];
  const env = loadServiceWorker({
    storageData: {},
    fetchImpl: (url, init) => {
      requests.push({ url, init });
      return Promise.resolve({ status: 200, ok: true });
    },
  });
  env.messageListeners[0](passiveBatch([{ item_id: "a" }]), {}, () => {});
  assert.equal(env.timers.length, 1);
  env.runTimers();
  await settle();
  assert.equal(requests.length, 0);
});

for (const status of [401, 429, 503]) {
  test(`sw.js records lastSyncStatus for ${status} and pauses without retry loop`, async () => {
    let calls = 0;
    const env = loadServiceWorker({
      storageData: { ingestToken: "tok-1", clientId: "client-1", egressId: "eg-1" },
      fetchImpl: () => {
        calls += 1;
        return Promise.resolve({ status, ok: false });
      },
    });
    const listener = env.messageListeners[0];

    listener(passiveBatch([{ item_id: "a" }]), {}, () => {});
    env.runTimers();
    await settle();

    assert.equal(calls, 1);
    const statusEntry = env.storageSets.find((entry) => entry.lastSyncStatus && entry.lastSyncStatus.status === status);
    assert.ok(statusEntry, `expected lastSyncStatus for ${status}`);
    assert.equal(statusEntry.lastSyncStatus.reason, "ingest_rejected");
    assert.ok(typeof statusEntry.lastSyncStatus.ts === "number");
    assert.ok(statusEntry.lastSyncStatus.pausedUntil > Date.now());

    const timersBefore = env.timers.length;
    listener(passiveBatch([{ item_id: "b" }]), {}, () => {});
    assert.equal(env.timers.length, timersBefore);
    env.runTimers();
    await settle();
    assert.equal(calls, 1);
  });
}

test("sw.js resumes after 403 pause is cleared by storage config refresh", async () => {
  let calls = 0;
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    fetchImpl: () => {
      calls += 1;
      return Promise.resolve({ status: calls === 1 ? 403 : 200, ok: calls !== 1 });
    },
  });
  const listener = env.messageListeners[0];
  listener(passiveBatch([{ item_id: "a" }]), {}, () => {});
  env.runTimers();
  await settle();
  assert.equal(calls, 1);
  assert.ok(env.storageSets.some((entry) => entry.lastSyncStatus && entry.lastSyncStatus.status === 403));

  assert.equal(env.changeListeners.length, 1);
  env.changeListeners[0]({ ingestToken: { newValue: "tok-2" } }, "local");
  assert.equal(env.timers.filter((timer) => !timer.ran && !timer.cleared).length, 1);
  env.runTimers();
  await settle();
  assert.equal(calls, 2);
});

test("main-hook emits risk_signal when MTOP ret is an array", async () => {
  const jsonp = jsonpWrap({
    ret: ["FAIL_SYS_USER_VALIDATE::哎呦喂,被挤爆啦,请稍后再试"],
    data: { items: [{ itemId: "ignored" }] },
  });
  const { win, emitted } = loadMainHook({
    fetchImpl: () =>
      Promise.resolve({
        clone() {
          return { text: () => Promise.resolve(jsonp) };
        },
      }),
  });
  await win.fetch(MTOP_URL);
  await settle();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message.risk_signal.code, "FAIL_SYS_USER_VALIDATE");
  assert.deepEqual(plain(emitted[0].message.items), []);
});

test("sw.js drops poisoned 400 payload and continues flushing next batch", async () => {
  let calls = 0;
  const bodies = [];
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    fetchImpl: (url, init) => {
      calls += 1;
      bodies.push(JSON.parse(init.body));
      return Promise.resolve({ status: calls === 1 ? 400 : 200, ok: calls !== 1 });
    },
  });
  const listener = env.messageListeners[0];
  listener(passiveBatch([{ item_id: "bad-1" }]), {}, () => {});
  env.runTimers();
  await settle();
  assert.equal(calls, 1);
  assert.ok(env.storageSets.some((entry) => entry.lastSyncStatus && entry.lastSyncStatus.reason === "bad_payload_dropped"));

  listener(passiveBatch([{ item_id: "good-2" }]), {}, () => {});
  env.runTimers();
  await settle();
  assert.equal(calls, 2);
  assert.deepEqual(plain(bodies[1].items), [{ item_id: "good-2" }]);
});

test("P1-2：sw.js 在途 fetch 返回时保留后到达的新 risk_signal", async () => {
  const sentBodies = [];
  let resolveFirst;
  const firstResponse = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    fetchImpl: (url, init) => {
      sentBodies.push(JSON.parse(init.body));
      if (sentBodies.length === 1) {
        return firstResponse;
      }
      return Promise.resolve({ status: 200, ok: true });
    },
  });
  const listener = env.messageListeners[0];
  listener({ type: "passive_batch", risk_signal: { code: "RGV587", action: "list" }, items: [] }, {}, () => {});
  env.runTimers();
  await settle();
  assert.equal(sentBodies.length, 1);

  listener(
    { type: "passive_batch", risk_signal: { code: "FAIL_SYS_USER_VALIDATE", action: "detail" }, items: [] },
    {},
    () => {},
  );
  resolveFirst({ status: 200, ok: true });
  await settle();
  env.runTimers();
  await settle();
  assert.equal(sentBodies.length, 2);
  assert.equal(sentBodies[1].risk_signal.code, "FAIL_SYS_USER_VALIDATE");
  assert.equal(sentBodies[1].risk_signal.action, "detail");
});

test("P1-3：main-hook 不被卡片壳 id 吞掉真实商品，可采单品对象并按 detail URL 推断 action", async () => {
  const cardPayload = jsonpWrap({
    data: {
      cardList: [{ id: "card-shell-1", item: { itemId: "999001", title: "真实商品", price: "29.9", wantCnt: 12 } }],
    },
  });
  const detailPayload = jsonpWrap({
    data: {
      itemDO: { itemId: "888002", title: "单品详情", price: "99", browseCnt: 120 },
    },
  });
  const detailRiskUrl = "https://h5api.m.goofish.com/h5/mtop.taobao.idle.awesome.detail/1.0/";
  const detailRiskPayload = jsonpWrap({ ret: ["RGV587_ERROR:SM::限流"] });

  const { win, emitted } = loadMainHook({
    fetchImpl: (input) => {
      const targetUrl = typeof input === "string" ? input : input && input.href ? input.href : input.url;
      let text = cardPayload;
      if (targetUrl.includes("awesome.detail")) {
        text = detailRiskPayload;
      } else if (targetUrl.includes("item.do")) {
        text = detailPayload;
      }
      return Promise.resolve({
        clone() {
          return { text: () => Promise.resolve(text) };
        },
      });
    },
  });

  await win.fetch(MTOP_URL);
  await win.fetch(new URL("https://h5api.m.goofish.com/h5/mtop.idle.item.do/1.0/"));
  await win.fetch(detailRiskUrl);
  await settle();

  assert.equal(emitted.length, 3);
  assert.deepEqual(plain(emitted[0].message.items.map((x) => x.item_id)), ["999001"]);
  assert.deepEqual(plain(emitted[1].message.items.map((x) => x.item_id)), ["888002"]);
  assert.equal(emitted[2].message.risk_signal.action, "detail");
});

test("P2-3：isolated-bridge 收窄非法 action，sw.js 记录 HTTP 500 与网络异常状态", async () => {
  const { win, sent, listeners } = loadBridge();
  listeners[0](
    rawEvent(win, {
      data: {
        channel: CHANNEL,
        risk_signal: { code: "RGV587", action: "arbitrary_evil", url: "https://h5api.m.goofish.com/" },
        items: [],
      },
    }),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].risk_signal.action, "list");

  const env500 = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    fetchImpl: () => Promise.resolve({ status: 500, ok: false }),
  });
  env500.messageListeners[0](passiveBatch([{ item_id: "x1" }]), {}, () => {});
  env500.runTimers();
  await settle();
  assert.ok(env500.storageSets.some((entry) => entry.lastSyncStatus && entry.lastSyncStatus.status === 500 && entry.lastSyncStatus.reason === "http_error"));

  const envNet = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    fetchImpl: () => Promise.reject(new Error("offline")),
  });
  envNet.messageListeners[0](passiveBatch([{ item_id: "x2" }]), {}, () => {});
  envNet.runTimers();
  await settle();
  assert.ok(envNet.storageSets.some((entry) => entry.lastSyncStatus && entry.lastSyncStatus.status === 0 && entry.lastSyncStatus.reason === "network_error"));
});

test("sw.js 在 storage.local.get 延迟 resolve 下并发触发仅 POST 一次", async () => {
  const requests = [];
  const pendingGets = [];
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1", clientId: "client-1", egressId: "eg-1" },
    getImpl(keys, callback) {
      pendingGets.push(() => callback({ ...env.store }));
    },
    fetchImpl: (url, init) => {
      requests.push({ url, init });
      return Promise.resolve({ status: 200, ok: true });
    },
  });
  const listener = env.messageListeners[0];
  listener(passiveBatch([{ item_id: "a" }]), {}, () => {});
  env.runTimers();
  await settle(2);
  assert.equal(pendingGets.length, 1);

  listener(passiveBatch([{ item_id: "b" }]), {}, () => {});
  env.runTimers();
  await settle(2);
  assert.equal(pendingGets.length, 1);
  assert.equal(requests.length, 0);

  for (const resolveGet of pendingGets) {
    resolveGet();
  }
  await settle();
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].init.body);
  assert.deepEqual(plain(body.items.map((item) => item.item_id)), ["a", "b"]);
});

for (const [status, pauseMs] of [
  [401, 300000],
  [429, 60000],
]) {
  test(`sw.js ${status} 暂停后按 ${pauseMs}ms 定时自动恢复重试`, async () => {
    let current = 1700000000000;
    let calls = 0;
    const env = loadServiceWorker({
      storageData: { ingestToken: "tok-1" },
      now: () => current,
      fetchImpl: () => {
        calls += 1;
        return Promise.resolve({ status: calls === 1 ? status : 200, ok: calls !== 1 });
      },
    });
    env.messageListeners[0](passiveBatch([{ item_id: "a" }]), {}, () => {});
    env.runTimers();
    await settle();
    assert.equal(calls, 1);
    const pauseTimer = env.timers.find((timer) => !timer.ran && timer.delay === pauseMs);
    assert.ok(pauseTimer, `expected ${pauseMs}ms resume timer for ${status}`);

    current += pauseMs + 1;
    pauseTimer.ran = true;
    pauseTimer.fn();
    await settle();
    assert.equal(calls, 2);
  });
}

for (const mode of ["http500", "network"]) {
  test(`sw.js ${mode} 失败分支退避重调度并重试`, async () => {
    let current = 1700000000000;
    let calls = 0;
    const env = loadServiceWorker({
      storageData: { ingestToken: "tok-1" },
      now: () => current,
      fetchImpl: () => {
        calls += 1;
        if (calls > 1) {
          return Promise.resolve({ status: 200, ok: true });
        }
        if (mode === "http500") {
          return Promise.resolve({ status: 500, ok: false });
        }
        return Promise.reject(new Error("offline"));
      },
    });
    env.messageListeners[0](passiveBatch([{ item_id: "a" }]), {}, () => {});
    env.runTimers();
    await settle();
    assert.equal(calls, 1);
    const retryTimer = env.timers.find((timer) => !timer.ran && timer.delay === 60000);
    assert.ok(retryTimer, `expected backoff retry timer for ${mode}`);

    current += 60001;
    retryTimer.ran = true;
    retryTimer.fn();
    await settle();
    assert.equal(calls, 2);
  });
}

test("main-hook 识别小写 rgv587 与 x5sec 风控标记", async () => {
  for (const code of ["rgv587", "x5sec"]) {
    const jsonp = jsonpWrap({ ret: `${code}::触达风控` });
    const { win, emitted } = loadMainHook({
      fetchImpl: () =>
        Promise.resolve({
          clone() {
            return { text: () => Promise.resolve(jsonp) };
          },
        }),
    });
    await win.fetch(MTOP_URL);
    await settle();
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].message.risk_signal.code, code);
    assert.deepEqual(plain(emitted[0].message.items), []);
  }
});

test("main-hook 复用同一 XHR 实例两次发送仅按最新 URL 上报一次", async () => {
  const { MockXMLHttpRequest, emitted } = loadMainHook();
  const secondUrl = "https://h5api.m.goofish.com/h5/mtop.taobao.idle.awesome.detail/1.0/";
  const xhr = new MockXMLHttpRequest();
  xhr.open("GET", MTOP_URL);
  xhr.send();
  xhr.open("GET", secondUrl);
  xhr.send();
  xhr.responseType = "text";
  xhr.responseText = jsonpWrap({ ret: ["RGV587::限流"] });

  assert.doesNotThrow(() => xhr.dispatchLoad());
  await settle();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message.risk_signal.action, "detail");
  assert.equal(emitted[0].message.risk_signal.url, secondUrl.slice(0, 120));
});

test("main-hook 保留 constructor/__proto__ 原型键 item_id 并过滤非有限数字 rawId", async () => {
  const payloadText =
    'mtopjsonp1({"data":{"items":[{"item_id":"constructor","title":"构造键商品"},{"item_id":"__proto__","title":"原型键商品"},{"itemId":1e400,"title":"无穷大"},{"itemId":-1e400,"title":"负无穷大"}]}});';
  const { win, emitted } = loadMainHook({
    fetchImpl: () =>
      Promise.resolve({
        clone() {
          return { text: () => Promise.resolve(payloadText) };
        },
      }),
  });
  await win.fetch(MTOP_URL);
  await settle();

  assert.equal(emitted.length, 1);
  assert.deepEqual(
    plain(emitted[0].message.items.map((item) => item.item_id)),
    ["constructor", "__proto__"],
  );
});

test("sw.js 飞行期间入队的 500ms 定时器被 429 暂停定时器替换并在到期后恢复", async () => {
  let calls = 0;
  let fakeNow = 1_000_000;
  const env = loadServiceWorker({
    storageData: { ingestToken: "tok-1" },
    now: () => fakeNow,
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({ status: 429, ok: false });
      }
      return Promise.resolve({ status: 200, ok: true });
    },
  });
  const listener = env.messageListeners[0];
  listener(passiveBatch([{ item_id: "t1" }]), {}, () => {});
  const firstTimer = env.timers[0];
  firstTimer.ran = true;
  firstTimer.fn();
  // 在 fetch 尚未 settle 前再入队一条，挂上 500ms 定时器
  listener(passiveBatch([{ item_id: "t2" }]), {}, () => {});
  await settle();
  assert.equal(calls, 1);

  const activeTimers = env.timers.filter((t) => !t.ran && !t.cleared);
  assert.equal(activeTimers.length, 1);
  assert.equal(activeTimers[0].delay, 60000);

  // 推进时间超过 pausedUntil 并触发恢复
  fakeNow += 60001;
  activeTimers[0].ran = true;
  activeTimers[0].fn();
  await settle();
  assert.equal(calls, 2);
});

test("P2-6 回归：main-hook 与 isolated-bridge 缺状态字段默认传 unknown，显式 itemStatus 准确映射", async () => {
  const { win, emitted } = loadMainHook({
    fetchImpl: () =>
      Promise.resolve({
        clone() {
          return {
            text: () =>
              Promise.resolve(
                jsonpWrap({
                  data: {
                    items: [
                      { itemId: "st-none", title: "无状态字段", price: 10 },
                      { itemId: "st-sold", title: "已售商品", price: 20, itemStatus: 1 },
                      { itemId: "st-off", title: "下架商品", price: 30, itemStatusStr: "已下架" },
                      { itemId: "st-on", title: "在售商品", price: 40, itemStatus: 0 },
                    ],
                  },
                }),
              ),
          };
        },
      }),
  });
  await win.fetch(MTOP_URL);
  await settle();
  assert.equal(emitted.length, 1);
  const byId = Object.fromEntries(plain(emitted[0].message.items).map((x) => [x.item_id, x.status]));
  assert.equal(byId["st-none"], "unknown");
  assert.equal(byId["st-sold"], "sold");
  assert.equal(byId["st-off"], "off");
  assert.equal(byId["st-on"], "onsale");

  const bridge = loadBridge();
  bridge.listeners[0](
    rawEvent(bridge.win, {
      data: {
        channel: CHANNEL,
        items: [{ item_id: "br-none", title: "无状态", price: 15 }],
      },
    }),
  );
  assert.equal(bridge.sent.length, 1);
  assert.equal(bridge.sent[0].items[0].status, "unknown");
});

