import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  SHELL_PAGE_TITLE,
  ALLOWED_TABLES,
  FORBIDDEN_TABLES,
  computeQuantiles,
  analyzeFollowSellDb,
  formatReport,
} from "./analyze-follow-sell-db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, "analyze-follow-sell-db.mjs");

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildFullMockDb(dbPath, { wal = true } = {}) {
  const db = new DatabaseSync(dbPath);
  if (wal) {
    db.exec("PRAGMA journal_mode = WAL;");
  }

  db.exec(`
    CREATE TABLE hot_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT,
      url TEXT,
      title TEXT,
      price REAL,
      pic TEXT,
      seller_id TEXT,
      seller_nick TEXT,
      browse_cnt INTEGER,
      want_cnt INTEGER,
      created_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE hot_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT,
      price REAL,
      browse_cnt INTEGER,
      want_cnt INTEGER,
      item_status INTEGER,
      captured_at TEXT
    );

    CREATE TABLE new_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT,
      seller_id TEXT,
      seller_nick TEXT,
      title TEXT,
      price REAL,
      pic TEXT,
      images_json TEXT,
      want_cnt INTEGER,
      browse_cnt INTEGER,
      created_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE shade_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT,
      worker_id TEXT,
      task_id INTEGER,
      ref TEXT,
      kind TEXT,
      waited_sec INTEGER,
      items_since_last INTEGER,
      items_today INTEGER,
      rate_10m REAL,
      rate_60m REAL,
      closed INTEGER,
      note TEXT
    );

    CREATE TABLE worker_daily (
      worker_id TEXT,
      day TEXT,
      done INTEGER,
      failed INTEGER,
      shade_hit INTEGER,
      shade_passed INTEGER,
      wait_sec INTEGER,
      first_at TEXT,
      last_at TEXT
    );

    CREATE TABLE risk_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT,
      lane TEXT,
      item_id TEXT,
      message TEXT,
      hold_sec INTEGER,
      hold_until TEXT,
      source TEXT,
      outlet TEXT
    );

    -- 敏感诱饵表（严禁被读取或出现在报告中）
    CREATE TABLE accounts (id INTEGER, cookie TEXT, token TEXT, profile_path TEXT);
    CREATE TABLE workers (id INTEGER, secret_key TEXT);
    CREATE TABLE proxies (id INTEGER, proxy_url TEXT, ip TEXT);
    CREATE TABLE app_config (k TEXT, v TEXT);
  `);

  // 注入敏感诱饵数据
  db.prepare("INSERT INTO accounts VALUES (1, 'SECRET_COOKIE_XYZ_999', 'TOKEN_ABC_888', 'C:/Users/secret/profile')").run();
  db.prepare("INSERT INTO workers VALUES (1, 'WORKER_SECRET_777')").run();
  db.prepare("INSERT INTO proxies VALUES (1, 'http://proxyuser:proxypass@198.51.100.42:8080', '198.51.100.42')").run();
  db.prepare("INSERT INTO app_config VALUES ('api_key', 'APP_SECRET_KEY_666')").run();

  // hot_items: 4 条（含 1 条壳页 + 1 条 -tps- 占位图 + 2 条真实商品）
  const insHot = db.prepare(
    "INSERT INTO hot_items (item_id, title, price, pic, seller_id, browse_cnt, want_cnt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insHot.run(
    "item_shell",
    SHELL_PAGE_TITLE,
    0,
    "https://gw.alicdn.com/imgextra/i1/O1CN01xxxx-2-tps-200-200.png",
    "",
    0,
    0,
    "2026-12-20 10:00:00",
  );
  insHot.run(
    "item_1",
    "【全新】2026考研英语阅读精讲电子版资料包邮",
    19.9,
    "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01aaa.jpg_Q90.jpg",
    "seller_A",
    120,
    15,
    "2026-12-21 11:00:00",
  );
  insHot.run(
    "item_2",
    "【电子资料】2026考研英语阅读精讲电子版全套合集",
    22.0,
    "https://img.alicdn.com/bao/uploaded/i2/10002/O1CN01bbb.heic_220x10000Q90.jpg",
    "seller_B",
    200,
    25,
    "2026-12-22 12:00:00",
  );
  insHot.run(
    "item_same_seller",
    "【全新】2026考研英语阅读精讲电子版资料包邮合集",
    20.0,
    "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01ccc.jpg",
    "seller_A",
    50,
    5,
    "2026-12-23 13:00:00",
  );

  // hot_snapshots: 4 条（含零价、零想要、零浏览、缺 seller_id）
  const insSnap = db.prepare(
    "INSERT INTO hot_snapshots (item_id, price, browse_cnt, want_cnt, item_status, captured_at) VALUES (?, ?, ?, ?, 0, ?)",
  );
  insSnap.run("item_1", 19.9, 120, 15, "2026-12-21 12:00:00");
  insSnap.run("item_2", 0, 0, 0, "2026-12-22 12:30:00");
  insSnap.run("item_shell", 10, 5, 0, "2026-12-22 13:00:00");
  insSnap.run("item_orphan", -1, 0, 3, "2026-12-23 14:00:00");

  // new_items: 含与 hot_items 重叠 item_1、价差超 25% 商品、不同卖家共振商品、损坏 JSON 与复杂图片 URL
  const insNew = db.prepare(
    "INSERT INTO new_items (item_id, seller_id, title, price, pic, images_json, want_cnt, browse_cnt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insNew.run(
    "item_1",
    "seller_A",
    "【全新】2026考研英语阅读精讲电子版资料包邮",
    19.9,
    "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01aaa.jpg",
    JSON.stringify([
      "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01aaa.jpg",
      "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01aaa.jpg_Q90.jpg",
      "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01heic1.heic_220x10000Q90.jpg",
      "https://img.alicdn.com/bao/uploaded/i1/10001/O1CN01heic1.heic_790x10000Q90.jpg",
      "https://gw.alicdn.com/imgextra/i1/O1CN01x-2-tps-100-100.png",
      "https://img.alicdn.com/mtopupload/i1/O1CN01placeholder.jpg",
    ]),
    15,
    120,
    "2026-12-21 11:05:00",
  );
  insNew.run(
    "item_3_far_price",
    "seller_C",
    "【电子资料】2026考研英语阅读精讲电子版全套合集",
    50.0,
    "",
    "{invalid-json",
    2,
    10,
    "2026-12-24 09:00:00",
  );
  insNew.run(
    "item_4_cluster",
    "seller_C",
    "【电子资料】2026考研英语阅读精讲电子版资料",
    21.0,
    "",
    JSON.stringify([
      "https://img.alicdn.com/bao/uploaded/i3/10003/O1CN01ddd.jpg?token=SHOULD_STRIP",
      "https://img.alicdn.com/bao/uploaded/i3/10003/O1CN01ddd.jpg_Q90.jpg",
    ]),
    8,
    40,
    "2026-12-25 16:00:00",
  );

  // shade_log: 5 条 hit + 1 条非 hit（应被排除）
  const insShade = db.prepare(
    "INSERT INTO shade_log (ts, worker_id, kind, waited_sec, items_since_last, items_today, rate_10m, rate_60m) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insShade.run("2026-12-21 10:00:00", "w1", "hit", 10, 10, 20, 2.0, 10.0);
  insShade.run("2026-12-21 12:00:00", "w1", "hit", 20, 20, 40, 4.0, 20.0);
  insShade.run("2026-12-22 14:00:00", "w1", "hit", 30, 30, 60, 6.0, 30.0);
  insShade.run("2026-12-22 16:00:00", "w2", "hit", 40, 40, 80, 8.0, 40.0);
  insShade.run("2026-12-23 18:00:00", "w2", "hit", 50, 50, 100, 10.0, 50.0);
  insShade.run("2026-12-23 19:00:00", "w2", "pass", 999, 999, 999, 99.0, 999.0);

  // worker_daily: 3 天
  const insDaily = db.prepare(
    "INSERT INTO worker_daily (worker_id, day, done, failed, shade_hit, shade_passed) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insDaily.run("w1", "2026-12-21", 30, 1, 0, 0);
  insDaily.run("w2", "2026-12-21", 25, 0, 0, 0);
  insDaily.run("w1", "2026-12-22", 60, 2, 1, 1);
  insDaily.run("w2", "2026-12-22", 45, 0, 0, 0);

  // risk_log: 含 RGV587 / FAIL_SYS_USER_VALIDATE 及严禁输出的敏感 outlet
  const insRisk = db.prepare(
    "INSERT INTO risk_log (ts, lane, item_id, message, hold_sec, source, outlet) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insRisk.run("2026-12-21 09:15:00", "detail", "item_1", "RGV587_ERROR::SM::哎哟喂", 600, "api", "http://198.51.100.99:9090");
  insRisk.run("2026-12-21 09:45:00", "hot", "item_2", "FAIL_SYS_USER_VALIDATE::need slider", 600, "api", "OUTLET_SECRET_IP_1");
  insRisk.run("2026-12-22 21:10:00", "main", "item_1", "RGV587 + FAIL_SYS_USER_VALIDATE", 1200, "web", "OUTLET_SECRET_IP_2");
  insRisk.run("2026-12-22 21:20:00", "probe", "item_1", "normal timeout", 60, "api", "OUTLET_SECRET_IP_3");

  return db;
}

test("computeQuantiles 精确计算分位数并安全处理空数组与非有限值", () => {
  const empty = computeQuantiles([null, undefined, "", NaN, Infinity]);
  assert.deepEqual(empty, {
    count: 0,
    min: null,
    p25: null,
    p50: null,
    p75: null,
    p90: null,
    max: null,
  });

  const q = computeQuantiles([50, 10, 40, 20, 30, null, "not-a-num"]);
  assert.deepEqual(q, {
    count: 5,
    min: 10,
    p25: 20,
    p50: 30,
    p75: 40,
    p90: 46,
    max: 50,
  });
});

test("只读临时拷贝、WAL 协同防锁清理、敏感信息零泄露与模块 A/B/C 精确计算", () => {
  const workDir = createTempDir("fs-audit-test-");
  const dbPath = path.join(workDir, "follow_sell.sqlite3");
  let writerDb = null;

  try {
    // 故意保持原库打开（模拟正在运行的 :8600 写入进程 + WAL 未 checkpoint 场景）
    writerDb = buildFullMockDb(dbPath, { wal: true });
    const beforeStat = fs.statSync(dbPath);
    const beforeBytes = fs.readFileSync(dbPath);

    let capturedTmpDir = "";
    const report = analyzeFollowSellDb(dbPath, {
      onTempDirCreated(dir) {
        capturedTmpDir = dir;
        assert.equal(fs.existsSync(dir), true);
      },
    });

    // 1. 临时目录已彻底清理，原文件字节与修改时间未变动
    assert.ok(capturedTmpDir.length > 0);
    assert.equal(fs.existsSync(capturedTmpDir), false, "临时副本目录必须在 finally 中彻底删除");
    const afterStat = fs.statSync(dbPath);
    const afterBytes = fs.readFileSync(dbPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(Buffer.compare(beforeBytes, afterBytes), 0);

    // 2. 敏感表与 outlet / 查询串 token 零泄露
    const serialized = `${JSON.stringify(report)}\n${formatReport(report)}`;
    const forbiddenSecrets = [
      "SECRET_COOKIE_XYZ_999",
      "TOKEN_ABC_888",
      "WORKER_SECRET_777",
      "198.51.100.42",
      "198.51.100.99",
      "proxypass",
      "APP_SECRET_KEY_666",
      "OUTLET_SECRET_IP_1",
      "OUTLET_SECRET_IP_2",
      "SHOULD_STRIP",
      workDir,
    ];
    for (const secret of forbiddenSecrets) {
      assert.equal(serialized.includes(secret), false, `输出严禁泄露敏感信息: ${secret}`);
    }
    assert.equal(report.meta.dbName, "follow_sell.sqlite3");
    assert.equal(ALLOWED_TABLES.length, 6);
    assert.equal(FORBIDDEN_TABLES.length, 4);

    // 3. 模块 A：脏页与快照缺失率
    assert.equal(report.moduleA.tables.hot_items.totalRows, 4);
    assert.equal(report.moduleA.dirtyAndMissing.hotItemsShellPage.count, 1);
    assert.equal(report.moduleA.dirtyAndMissing.hotItemsShellPage.ratio, 0.25);
    assert.equal(report.moduleA.dirtyAndMissing.hotItemsTpsPic.count, 1);

    const sq = report.moduleA.dirtyAndMissing.hotSnapshotsQuality;
    assert.equal(sq.total, 4);
    assert.equal(sq.priceLeZero.count, 2); // item_2 (0), item_orphan (-1)
    assert.equal(sq.wantZero.count, 2); // item_2, item_shell
    assert.equal(sq.browseZero.count, 2); // item_2, item_orphan
    assert.equal(sq.missingSellerAfterJoin.count, 2); // item_shell (empty seller_id), item_orphan (no match)

    // 4. 模块 A：图片 URL 回测
    const img = report.moduleA.imageRulesBacktest;
    assert.equal(img.invalidImagesJsonCount, 1);
    assert.equal(img.variants.q90Copy.occurrences, 3); // hot_items item_1 + new_items item_1 + new_items item_4
    assert.equal(img.variants.q90Copy.groupsWithOriginal, 2);
    assert.equal(img.variants.q90Copy.dedupedCount, 3);
    assert.equal(img.variants.q90Copy.notDedupedCount, 0);
    assert.equal(img.variants.heicThumb.occurrences, 3); // hot_items item_2 + 2x in new_items item_1
    assert.equal(img.variants.heicThumb.strippedCount, 3);
    assert.equal(img.variants.heicThumb.notStrippedCount, 0);
    assert.equal(img.variants.heicThumb.notDedupedGroups, 0);
    assert.equal(img.variants.placeholder.occurrences, 3); // hot_items -tps- + new_items -tps- + mtopupload
    assert.equal(img.variants.placeholder.filteredCount, 3);
    assert.equal(img.variants.placeholder.leakedCount, 0);
    assert.ok(img.suspiciousSamples.length <= 10);

    // 5. 模块 B：shade_log / worker_daily / risk_log / configCalibration
    assert.equal(report.moduleB.shadeLog.totalRows, 6);
    assert.equal(report.moduleB.shadeLog.hitRows, 5);
    assert.equal(report.moduleB.shadeLog.metrics.items_since_last.p50, 30);
    assert.equal(report.moduleB.shadeLog.metrics.items_since_last.p90, 46);
    assert.equal(report.moduleB.shadeLog.metrics.waited_sec.max, 50);

    assert.equal(report.moduleB.workerDaily.byDay.length, 2);
    assert.equal(report.moduleB.workerDaily.byDay[0].done, 55); // 30 + 25
    assert.equal(report.moduleB.workerDaily.maxZeroShadeDayTotal, 55);
    assert.equal(report.moduleB.workerDaily.maxZeroShadeSingleWorkerDay, 45); // w2 on 2026-12-22

    assert.equal(report.moduleB.riskLog.totalRows, 4);
    assert.equal(report.moduleB.riskLog.rgv587Count, 2);
    assert.equal(report.moduleB.riskLog.userValidateCount, 2);
    assert.equal(report.moduleB.riskLog.eitherCount, 3);
    assert.equal(report.moduleB.riskLog.byLane.detail.rgv587, 1);
    assert.equal(report.moduleB.riskLog.byLane.hot.userValidate, 1);
    assert.equal(report.moduleB.riskLog.byLane.main.either, 1); // 同条含 RGV587 + UV 不重复计数
    assert.equal(report.moduleB.riskLog.byHour["09"].total, 2);
    assert.equal(report.moduleB.riskLog.byHour["21"].total, 2);
    assert.equal(report.moduleB.riskLog.byHour["21"].either, 1);
    assert.ok(report.moduleB.configCalibration.highRiskHours.every((h) => h.hits <= h.total));
    assert.equal(report.moduleB.configCalibration.confidence, "medium");

    // 6. 模块 C：弱共振（排除同卖家、壳页、超 25% 价差）与噪声词挖掘
    const rb = report.moduleC.resonanceBacktest;
    assert.equal(rb.mergedUniqueItems, 6); // 4 hot + 3 new - 1 overlap(item_1)
    assert.equal(rb.excludedEmptyOrShell, 1); // item_shell
    assert.equal(rb.validItemsAfterFilter, 5);
    // item_1(seller_A,19.9) & item_same_seller(seller_A,20.0) 同卖家排除
    // item_3_far_price(seller_C,50.0) 价差 > 25% 排除
    // item_1 <-> item_2, item_1 <-> item_4, item_2 <-> item_4, item_same_seller <-> item_2, item_same_seller <-> item_4 均应命中，形成 1 个聚簇
    assert.ok(rb.hitPairCount >= 3);
    assert.equal(rb.clusterCount, 1);
    assert.ok(rb.topPairs.every((p) => p.jaccard >= 0.45 && p.priceDiffRatio <= 0.25));
    assert.ok(rb.topPairs.every((p) => p.itemIdA !== "item_3_far_price" && p.itemIdB !== "item_3_far_price"));

    const nm = report.moduleC.noiseMining;
    const prefixMap = new Map(nm.topBracketPrefixes.map((x) => [x.prefix, x]));
    assert.equal(prefixMap.get("【全新】")?.coveredByDefaultStopWords, true);
    assert.equal(prefixMap.get("【电子资料】")?.coveredByDefaultStopWords, false);
    assert.equal(prefixMap.get("【电子资料】")?.itemCount, 3);

    const bigramMap = new Map(nm.topCrossSellerBigrams.map((x) => [x.bigram, x]));
    assert.ok(bigramMap.has("考研"));
    assert.equal(bigramMap.get("考研")?.sellerCount, 3);
    assert.equal(bigramMap.get("考研")?.coveredByDefaultStopWords, false);
  } finally {
    if (writerDb) writerDb.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("缺表与空表对抗边界：优雅标注 table_missing 不崩溃且无 NaN", () => {
  const workDir = createTempDir("fs-audit-missing-");
  const dbPath = path.join(workDir, "partial.sqlite3");

  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE hot_items (
        item_id TEXT,
        title TEXT,
        price REAL,
        pic TEXT,
        seller_id TEXT,
        created_at TEXT
      );
      CREATE TABLE shade_log (
        id INTEGER,
        kind TEXT,
        items_since_last INTEGER,
        items_today INTEGER,
        rate_10m REAL,
        rate_60m REAL,
        waited_sec INTEGER
      );
    `);
    db.close();

    const report = analyzeFollowSellDb(dbPath);
    assert.equal(report.meta.tables.hot_items, "ok");
    assert.equal(report.meta.tables.hot_snapshots, "table_missing");
    assert.equal(report.meta.tables.new_items, "table_missing");
    assert.equal(report.meta.tables.shade_log, "ok");
    assert.equal(report.meta.tables.worker_daily, "table_missing");
    assert.equal(report.meta.tables.risk_log, "table_missing");

    assert.equal(report.moduleA.tables.hot_snapshots.status, "table_missing");
    assert.equal(report.moduleA.dirtyAndMissing.hotSnapshotsQuality.status, "table_missing");
    assert.equal(report.moduleB.shadeLog.hitRows, 0);
    assert.equal(report.moduleB.workerDaily.status, "table_missing");
    assert.equal(report.moduleB.riskLog.status, "table_missing");
    assert.equal(report.moduleB.configCalibration.confidence, "low_sample");

    const jsonStr = JSON.stringify(report);
    assert.equal(jsonStr.includes("NaN"), false);
    const text = formatReport(report);
    assert.ok(text.includes("table_missing"));
    assert.equal(text.includes("NaN"), false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("CLI 端到端执行：支持 --db 与 --out，缺少参数时返回非零退出码", () => {
  const workDir = createTempDir("fs-audit-cli-");
  const dbPath = path.join(workDir, "cli_mock.sqlite3");
  const outPath = path.join(workDir, "nested", "out.json");

  try {
    const db = buildFullMockDb(dbPath, { wal: false });
    db.close();

    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, "--db", dbPath, "--out", outPath], {
      encoding: "utf8",
    });
    assert.ok(stdout.includes("follow_sell 离线只读分析报告 (cli_mock.sqlite3)"));
    assert.ok(stdout.includes("【模块 A】"));
    assert.ok(stdout.includes("【模块 B】"));
    assert.ok(stdout.includes("【模块 C】"));

    assert.equal(fs.existsSync(outPath), true);
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.meta.dbName, "cli_mock.sqlite3");
    assert.equal(parsed.moduleB.shadeLog.hitRows, 5);

    // 缺少 --db 必须失败退出
    let failed = false;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = err.status === 1;
    }
    assert.equal(failed, true);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
