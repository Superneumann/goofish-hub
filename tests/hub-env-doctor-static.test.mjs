import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseDotEnv, loadDotEnvFile } from "../hub/src/env.mjs";
import { createJsonStore } from "../hub/src/store.mjs";
import { createMonitorAdapter } from "../hub/src/adapters/monitor-adapter.mjs";
import { createSellerAdapter } from "../hub/src/adapters/seller-adapter.mjs";
import { createHandoffService } from "../hub/src/services/handoff-service.mjs";
import { createRuntimeStatusService } from "../hub/src/services/runtime-status.mjs";
import { createHubServer } from "../hub/src/server.mjs";
import { runDoctor } from "../scripts/doctor.mjs";

test("parseDotEnv 支持注释、export、引号、转义与行尾注释", () => {
  const parsed = parseDotEnv(`
# 注释行
XIANYU_HUB_PORT=18780
export XY_GOOFISH_BIN="./runtime/native/goofish-cli/.venv/Scripts/goofish.exe"
XY_MSG="hello\\nworld"
XY_SINGLE='literal # not comment'
XY_TRAILING=value123 # trailing comment
EMPTY_KEY=
INVALID LINE WITHOUT EQUALS
`);

  assert.equal(parsed.XIANYU_HUB_PORT, "18780");
  assert.equal(parsed.XY_GOOFISH_BIN, "./runtime/native/goofish-cli/.venv/Scripts/goofish.exe");
  assert.equal(parsed.XY_MSG, "hello\nworld");
  assert.equal(parsed.XY_SINGLE, "literal # not comment");
  assert.equal(parsed.XY_TRAILING, "value123");
  assert.equal(parsed.EMPTY_KEY, "");
});

test("loadDotEnvFile 默认不覆盖已有环境变量，文件不存在时静默返回", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xianyu-env-"));
  try {
    const missing = loadDotEnvFile(path.join(dir, ".env"), {});
    assert.equal(missing.loaded, false);
    assert.deepEqual(missing.keys, []);

    const envFile = path.join(dir, ".env");
    await fs.writeFile(envFile, "A=from_file\nB=from_file\n", "utf8");
    const target = { A: "from_process" };
    const loaded = loadDotEnvFile(envFile, target, { override: false });
    assert.equal(loaded.loaded, true);
    assert.deepEqual(loaded.keys, ["B"]);
    assert.equal(target.A, "from_process");
    assert.equal(target.B, "from_file");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("parseDotEnv 对抗边界：引号后行内注释剥离与反斜杠奇偶转义", () => {
  const parsed = parseDotEnv(`
DOUBLE_WITH_COMMENT="value" # trailing comment
SINGLE_WITH_COMMENT='value' # trailing comment
LITERAL_BACKSLASH_N="a\\\\nb"
EVEN_BACKSLASH_QUOTE="a\\\\"
ESCAPED_QUOTE="say \\"hi\\"" # comment
`);

  assert.equal(parsed.DOUBLE_WITH_COMMENT, "value");
  assert.equal(parsed.SINGLE_WITH_COMMENT, "value");
  assert.equal(parsed.LITERAL_BACKSLASH_N, "a\\nb");
  assert.equal(parsed.EVEN_BACKSLASH_QUOTE, "a\\");
  assert.equal(parsed.ESCAPED_QUOTE, 'say "hi"');
});

test("runDoctor 对抗边界：.gitignore 锚定、通配、注释与否定规则判定", async () => {
  const cases = [
    { name: "anchor /.env", content: "# .env rules\n/.env\n", expected: "ok" },
    { name: "glob .env.*", content: ".env.*\n", expected: "ok" },
    { name: "comment only", content: "# .env\n", expected: "error" },
    { name: "negated by !.env", content: ".env\n!.env\n", expected: "error" },
  ];

  for (const testCase of cases) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xianyu-doctor-gitignore-"));
    try {
      await fs.writeFile(path.join(dir, ".gitignore"), testCase.content, "utf8");
      const report = await runDoctor({
        rootDir: dir,
        env: {},
        probePorts: false,
        commandChecker: () => ({ available: true, version: "uv 0.8.0" }),
      });
      const check = report.checks.find((item) => item.id === "gitignore_env");
      assert.equal(check?.status, testCase.expected, testCase.name);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test("runDoctor 检测误填 goofish-cli.exe 并确保输出绝不泄露密钥明文", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xianyu-doctor-"));
  try {
    await fs.writeFile(path.join(dir, ".gitignore"), ".env\n", "utf8");
    const secret = "super-secret-token-should-never-appear-9988";
    await fs.writeFile(
      path.join(dir, ".env"),
      `XY_SLIDER_REMOTE_SECRET=${secret}\nXY_GOOFISH_BIN=./runtime/native/goofish-cli/.venv/Scripts/goofish-cli.exe\n`,
      "utf8",
    );

    const report = await runDoctor({
      rootDir: dir,
      env: {},
      probePorts: false,
      commandChecker: () => ({ available: true, version: "uv 0.8.0" }),
    });

    assert.equal(report.ok, false);
    const binCheck = report.checks.find((item) => item.id === "goofish_bin_mapping");
    assert.equal(binCheck?.status, "error");
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(secret), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Hub 静态控制台托管支持 index.html、SPA 回退、静态资产 MIME 与路径穿越拦截", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xianyu-static-"));
  const dataDir = path.join(dir, "data");
  const webDistDir = path.join(dir, "web-dist");
  await fs.mkdir(path.join(webDistDir, "assets"), { recursive: true });
  await fs.writeFile(path.join(webDistDir, "index.html"), "<!doctype html><div id='root'>ok</div>", "utf8");
  await fs.writeFile(path.join(webDistDir, "assets", "app.js"), "console.log('ok');", "utf8");
  await fs.writeFile(path.join(dir, "secret.txt"), "top-secret", "utf8");

  const store = createJsonStore(dataDir);
  const config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    webDistDir,
    monitorUrl: "http://127.0.0.1:1/health",
    ydisksUrl: "http://127.0.0.1:1/health",
  };
  const hub = createHubServer({
    config,
    store,
    monitorAdapter: createMonitorAdapter({ store }),
    sellerAdapter: createSellerAdapter({ store }),
    handoffService: createHandoffService({ store }),
    runtimeStatus: createRuntimeStatusService({ config }),
  });

  const bound = await hub.start();
  t.after(async () => {
    await hub.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function rawGet(reqPath) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: bound.host, port: bound.port, method: "GET", path: reqPath },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  const rootRes = await rawGet("/");
  assert.equal(rootRes.status, 200);
  assert.match(String(rootRes.headers["content-type"] || ""), /text\/html/);
  assert.match(rootRes.text, /id='root'/);

  const assetRes = await rawGet("/assets/app.js");
  assert.equal(assetRes.status, 200);
  assert.match(String(assetRes.headers["content-type"] || ""), /text\/javascript/);

  const spaRes = await rawGet("/pricing/rules");
  assert.equal(spaRes.status, 200);
  assert.match(String(spaRes.headers["content-type"] || ""), /text\/html/);

  const missingAssetRes = await rawGet("/assets/missing.js");
  assert.equal(missingAssetRes.status, 404);

  const api404Res = await rawGet("/api/v1/unknown");
  assert.equal(api404Res.status, 404);

  const rawTraversalRes = await rawGet("/%2e%2e/secret.txt");
  assert.equal(rawTraversalRes.status, 403);
});
