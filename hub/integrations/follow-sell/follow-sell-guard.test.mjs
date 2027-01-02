import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertLoopbackHttpUrl,
  createFollowSellGuard,
  normalizeAndValidateRoute,
  RouteNotAllowedError,
  safeFollowSellFetch,
  SecurityGuardError,
} from "./guard.mjs";
import { createFollowSellBridge } from "./index.mjs";
import { analyzeListeningBindings } from "./check-local-binding.mjs";

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

test("回环强校验：放行 http://127.0.0.1 与 http://localhost，拒绝非回环/非法协议/凭据/混淆IP", async () => {
  assert.equal(assertLoopbackHttpUrl("http://127.0.0.1:8600"), "http://127.0.0.1:8600");
  assert.equal(assertLoopbackHttpUrl("http://localhost:8600"), "http://localhost:8600");
  assert.equal(assertLoopbackHttpUrl("http://LOCALHOST:8600/"), "http://localhost:8600");

  const rejectedUrls = [
    "http://0.0.0.0:8600",
    "http://192.168.1.10:8600",
    "http://10.0.0.5:8600",
    "http://127.0.0.2:8600",
    "https://example.com",
    "https://127.0.0.1:8600",
    "http://example.com:8600",
    "http://127.0.0.1.evil.com:8600",
    "http://user:pass@127.0.0.1:8600",
    "http://user@localhost:8600",
    "http://@127.0.0.1:8600",
    "http://2130706433:8600",
    "http://0177.0.0.1:8600",
    "http://[::1]:8600",
    "http://127.0.0.1:8600/api",
    "not-a-url",
    "",
  ];

  for (const badUrl of rejectedUrls) {
    assert.throws(
      () => assertLoopbackHttpUrl(badUrl),
      (err) => err instanceof SecurityGuardError,
      `预期拒绝非法地址: ${badUrl}`,
    );
    assert.throws(
      () => createFollowSellGuard({ follow_sell: { enabled: false, base_url: badUrl } }),
      (err) => err instanceof SecurityGuardError,
      `启动期护栏应拒绝非法地址: ${badUrl}`,
    );
  }
});

test("重定向阻断：302/307 跳转至外部或局域网地址被 redirect:error 拦截并抛出 SecurityGuardError", async () => {
  const mock = await startMockServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(302, { Location: "http://example.com/steal" });
      res.end();
      return;
    }
    if (req.url === "/api/hot/stats") {
      res.writeHead(307, { Location: "http://192.168.1.10:8600/api/hot/stats" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    await assert.rejects(
      () => safeFollowSellFetch("GET", "/api/health", undefined, { baseUrl: mock.baseUrl }),
      (err) => err instanceof SecurityGuardError && err.code === "REDIRECT_BLOCKED",
    );

    await assert.rejects(
      () => safeFollowSellFetch("GET", "/api/hot/stats", undefined, { baseUrl: mock.baseUrl }),
      (err) => err instanceof SecurityGuardError && err.code === "REDIRECT_BLOCKED",
    );
  } finally {
    await mock.close();
  }
});

test("接口白名单与防路径穿越：仅放行核实白名单，拦截 shutdown/accounts/发布/穿越与非法方法", async () => {
  let hitCount = 0;
  const mock = await startMockServer((req, res) => {
    hitCount += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });

  try {
    // 白名单正常放行
    const okRoutes = [
      ["GET", "/api/health"],
      ["GET", "/api/hot/stats"],
      ["GET", "/api/sellers"],
      ["POST", "/api/hot/batch", { text: "https://www.goofish.com/item?id=800000000001", tag: "test" }],
      ["POST", "/api/sellers", { seller_url: "https://www.goofish.com/personal?userId=2200123456" }],
    ];
    for (const [m, p, body] of okRoutes) {
      const r = await safeFollowSellFetch(m, p, body, { baseUrl: mock.baseUrl });
      assert.equal(r.ok, true);
      assert.equal(r.status, 200);
    }
    assert.equal(hitCount, okRoutes.length);

    // 显式危险路径、路径穿越、编码绕过与非白名单方法全部拒绝且零发包
    const blockedCalls = [
      ["POST", "/api/system/shutdown"],
      ["GET", "/api/system/shutdown"],
      ["POST", "/api/system/pause"],
      ["GET", "/api/accounts"],
      ["POST", "/api/accounts"],
      ["DELETE", "/api/accounts/1"],
      ["POST", "/api/queue/1/confirm"],
      ["POST", "/api/hot/1/follow"],
      ["POST", "/api/hot/bulk"],
      ["POST", "/api/hot/../system/shutdown"],
      ["POST", "/api/hot/%2e%2e/system/shutdown"],
      ["GET", "/api/health/../../etc/passwd"],
      ["GET", "//example.com/api/health"],
      ["GET", "http://example.com/api/health"],
      ["DELETE", "/api/sellers"],
      ["PUT", "/api/hot/batch"],
      ["PATCH", "/api/sellers"],
      ["GET", "/api/hot/snapshots"],
    ];

    for (const [m, p] of blockedCalls) {
      assert.throws(
        () => normalizeAndValidateRoute(m, p),
        (err) => err instanceof RouteNotAllowedError && err.code === "ROUTE_NOT_ALLOWED",
        `应拦截路由: ${m} ${p}`,
      );
      await assert.rejects(
        () => safeFollowSellFetch(m, p, {}, { baseUrl: mock.baseUrl }),
        (err) => err instanceof RouteNotAllowedError && err.code === "ROUTE_NOT_ALLOWED",
        `safeFollowSellFetch 应拦截路由: ${m} ${p}`,
      );
    }

    // 拦截期间绝不能有任何请求到达 mock :8600
    assert.equal(hitCount, okRoutes.length);
  } finally {
    await mock.close();
  }
});

test("一键切回纯自研总开关：enabled=false 时零发包且返回 integration_disabled，热切换立即停轮询", async () => {
  let hubHits = 0;
  let followSellHits = 0;
  const mockHub = await startMockServer((req, res) => {
    hubHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, items: [], sellers: [] }));
  });
  const mockFs = await startMockServer((req, res) => {
    followSellHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xy-fs-guard-"));
  try {
    const bridge = createFollowSellBridge(
      {
        hub: { base_url: mockHub.baseUrl, token: "test-local-token" },
        follow_sell: {
          enabled: false,
          base_url: mockFs.baseUrl,
        },
      },
      { stateDir: tmpDir, env: {} },
    );

    const directFetch = await bridge.guard.safeFollowSellFetch("GET", "/api/health");
    assert.equal(directFetch.skipped, true);
    assert.equal(directFetch.reason, "integration_disabled");

    const dRes = await bridge.downstream.syncOnce();
    assert.equal(dRes.skipped, true);
    assert.equal(dRes.reason, "integration_disabled");

    const sRes = await bridge.sellerSync.syncOnce();
    assert.equal(sRes.skipped, true);
    assert.equal(sRes.reason, "integration_disabled");

    const uRes = await bridge.upstream.pullOnce();
    assert.equal(uRes.skipped, true);
    assert.equal(uRes.reason, "integration_disabled");

    const runRes = await bridge.runOnce();
    assert.equal(runRes.skipped, true);
    assert.equal(runRes.reason, "integration_disabled");

    const startRes = bridge.start();
    assert.equal(startRes.started, false);
    assert.equal(startRes.skipped, true);
    assert.equal(startRes.reason, "integration_disabled");

    assert.equal(hubHits, 0);
    assert.equal(followSellHits, 0);

    // 启用后启动轮询，再一键切回纯自研：所有定时器立即停止且后续调用零发包
    bridge.setEnabled(true);
    const started = bridge.start();
    assert.equal(started.started, true);
    assert.equal(bridge.downstream.getStateSnapshot().running, true);
    assert.equal(bridge.sellerSync.getStateSnapshot().running, true);

    bridge.setEnabled(false);
    assert.equal(bridge.downstream.getStateSnapshot().running, false);
    assert.equal(bridge.sellerSync.getStateSnapshot().running, false);

    const afterDisable = await bridge.runOnce();
    assert.equal(afterDisable.skipped, true);
    assert.equal(afterDisable.reason, "integration_disabled");
    assert.equal(hubHits, 0);
    assert.equal(followSellHits, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mockHub.close();
    await mockFs.close();
  }
});

test("本机端口监听绑定核查：准确区分仅回环监听与 0.0.0.0 / 局域网暴露", () => {
  const safeSample = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:8600         0.0.0.0:0              LISTENING       1024",
    "  TCP    127.0.0.1:18780        0.0.0.0:0              LISTENING       2048",
  ].join("\r\n");

  const safeRes = analyzeListeningBindings(safeSample, 8600);
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.status, "loopback_only");
  assert.equal(safeRes.bindings.length, 1);
  assert.equal(safeRes.exposedBindings.length, 0);

  const exposedSample = [
    "  TCP    0.0.0.0:8600           0.0.0.0:0              LISTENING       3099",
    "  TCP    [::]:8600              [::]:0                 LISTENING       3099",
  ].join("\r\n");

  const exposedRes = analyzeListeningBindings(exposedSample, 8600);
  assert.equal(exposedRes.ok, false);
  assert.equal(exposedRes.status, "exposed_non_loopback");
  assert.equal(exposedRes.exposedBindings.length, 2);

  const noneRes = analyzeListeningBindings(safeSample, 9999);
  assert.equal(noneRes.ok, true);
  assert.equal(noneRes.status, "not_listening");
  assert.equal(noneRes.bindings.length, 0);
});
