/**
 * tests/trends-resonance.test.mjs
 * 停用词 Bigram 分词、明星店 48h 弱共振榜正反例与 buildPrice 定价护栏单测
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  cleanTitle,
  extractResonanceTokens,
  jaccardSimilarity,
  buildPrice,
} from "../hub/src/text-utils.mjs";
import { createSellerPoolService } from "../hub/src/seller-pool.mjs";
import { createSnapshotStore } from "../hub/src/snapshot-store.mjs";
import { createTrendsService } from "../hub/src/services/trends.mjs";

const HOUR_MS = 3600 * 1000;
const BASE_TS = Date.UTC(2027, 0, 1, 10, 0, 0);

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xy-resonance-"));
}

test("cleanTitle + extractResonanceTokens：剔除营销停用词与符号，中文 2-gram + 英文数字小写，纯营销词无关商品低 Jaccard", () => {
  const cleaned = cleanTitle("【全新包邮】🔥自用闲置99新 复古地垫 IKEA123 不退不换！");
  assert.equal(cleaned, "复古地垫 ikea123");

  const tokens = extractResonanceTokens("【全新包邮】复古地垫 IKEA123");
  assert.deepEqual(Array.from(tokens).sort(), ["ikea123", "古地", "地垫", "复古"]);

  // 两件完全无关但满屏营销停用词的商品：Jaccard 必须为 0（远低于 0.45）
  const tA = extractResonanceTokens("全新99新包邮自用闲置实拍正品现货顺丰秒发不退不换 实木花架");
  const tB = extractResonanceTokens("全新95新包邮自用闲置实拍正品现货议价仅拆封 机械键盘");
  assert.equal(jaccardSimilarity(tA, tB), 0);

  // 空集合防除零（绝不产生 NaN）
  assert.equal(jaccardSimilarity(new Set(), tA), 0);
  assert.equal(jaccardSimilarity(new Set(), new Set()), 0);
});

test("cleanTitle 壳页标题拦截 + 精准营销停用词扩充且保留品类核心实词", () => {
  // 1. 壳页标题无论原样还是空白/半角变体均直接归空，零特征词产出
  assert.equal(cleanTitle("闲鱼 - 闲不住？上闲鱼！"), "");
  assert.equal(cleanTitle("  闲鱼-闲不住?上闲鱼!  "), "");
  assert.equal(extractResonanceTokens("闲鱼 - 闲不住？上闲鱼！").size, 0);

  // 2. 新增纯营销套话生效剔除
  const promoCleaned = cleanTitle(
    "【限时特惠】自动发货 直充秒到 秒发卡密 标价就是实价 所见即所得 当天拍下 网易云音乐黑胶会员月卡",
  );
  assert.equal(promoCleaned, "网易云音乐黑胶会员月卡");

  // 3. 品类核心词（会员/音乐/月卡/安卓/网盘/账号）绝不得被默认停用词误删
  const coreWords = ["会员", "音乐", "月卡", "安卓", "网盘", "账号"];
  for (const word of coreWords) {
    assert.equal(cleanTitle(word), word, `品类核心词「${word}」严禁被停用词误删`);
    assert.equal(extractResonanceTokens(word).has(word), true);
  }
});

test("48h 弱共振正例聚类 + 全量必测反例（同卖家 / 跨赛道 / 存量建档 / 超价差 / 缺价 / 超48h / sold&off）", () => {
  const dir = mkTmpDir();
  try {
    const pool = createSellerPoolService({ dataDir: dir });
    const snapStore = createSnapshotStore({ dataDir: path.join(dir, "trends") });
    const trends = createTrendsService({
      dataDir: path.join(dir, "trends"),
      snapshotStore: snapStore,
      sellerPool: pool,
    });

    const tSeed = BASE_TS - 72 * HOUR_MS;
    const tNow = BASE_TS;

    // 注册 4 家已封板明星店（3 家 home_decor + 1 家 digital）
    for (const [seller_id, category] of [
      ["star-1", "home_decor"],
      ["star-2", "home_decor"],
      ["star-3", "home_decor"],
      ["star-digital", "digital"],
    ]) {
      pool.addStarSeller({ seller_id, category, nowMs: tSeed - 1000 });
      pool.recordSellerSweepResult({ seller_id, completed: true, sweptAt: tSeed });
    }

    const batch = [
      // === 正例：同赛道 home_decor、48h 内、2 家不同已封板明星店、Jaccard >= 0.45、价差 <= 25% ===
      {
        item_id: "pos-1",
        captured_at: tNow - 10 * HOUR_MS,
        price: 100,
        want_cnt: 18,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "全新包邮 复古法式奶油风客厅地垫防滑耐脏",
        status: "onsale",
        cover_dhash: "a1b2c3d4",
      },
      {
        item_id: "pos-2",
        captured_at: tNow - 6 * HOUR_MS,
        price: 82, // |100-82|/100 = 0.18 <= 0.25
        want_cnt: 24,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-2",
        title: "现货实拍 复古法式奶油风客厅防滑地垫",
        status: "onsale",
      },

      // === 反例 1：同一明星店连发 2 条几乎相同标题（同卖家不共振） ===
      {
        item_id: "same-seller-1",
        captured_at: tNow - 5 * HOUR_MS,
        price: 68,
        want_cnt: 9,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-3",
        title: "极简北欧实木床头台灯护眼暖光",
        status: "onsale",
      },
      {
        item_id: "same-seller-2",
        captured_at: tNow - 4 * HOUR_MS,
        price: 69,
        want_cnt: 11,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-3",
        title: "极简北欧实木床头台灯护眼暖光包邮",
        status: "onsale",
      },

      // === 反例 2：跨不同 category（home_decor vs digital） ===
      {
        item_id: "cross-cat-home",
        captured_at: tNow - 8 * HOUR_MS,
        price: 199,
        want_cnt: 15,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "磁吸无线充电桌面时钟闹钟",
        status: "onsale",
      },
      {
        item_id: "cross-cat-digital",
        captured_at: tNow - 7 * HOUR_MS,
        price: 195,
        want_cnt: 16,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-digital",
        title: "磁吸无线充电桌面时钟闹钟",
        status: "onsale",
      },

      // === 反例 3：建档存量商品（first_seen_at <= baseline_seeded_at） ===
      {
        item_id: "baseline-old-1",
        captured_at: tSeed,
        price: 50,
        want_cnt: 10,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "手绘陶瓷咖啡杯碟套装复古",
        status: "onsale",
      },
      {
        item_id: "baseline-old-2",
        captured_at: tNow - 2 * HOUR_MS,
        price: 52,
        want_cnt: 10,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-2",
        title: "手绘陶瓷咖啡杯碟套装复古",
        status: "onsale",
      },

      // === 反例 4：标价差超过 25% 或任一方 price: null ===
      {
        item_id: "price-gap-1",
        captured_at: tNow - 3 * HOUR_MS,
        price: 100,
        want_cnt: 8,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "不锈钢露营折叠蛋卷桌便携",
        status: "onsale",
      },
      {
        item_id: "price-gap-2",
        captured_at: tNow - 3 * HOUR_MS,
        price: 70, // |100-70|/100 = 0.30 > 0.25
        want_cnt: 8,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-2",
        title: "不锈钢露营折叠蛋卷桌便携",
        status: "onsale",
      },
      {
        item_id: "price-null-3",
        captured_at: tNow - 3 * HOUR_MS,
        price: null,
        want_cnt: 8,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-3",
        title: "不锈钢露营折叠蛋卷桌便携",
        status: "onsale",
      },

      // === 反例 5：超过 48h 窗口 ===
      {
        item_id: "expired-48h-1",
        captured_at: tNow - 55 * HOUR_MS,
        price: 45,
        want_cnt: 12,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "日式原木桌面收纳盒抽屉",
        status: "onsale",
      },
      {
        item_id: "expired-48h-2",
        captured_at: tNow - 2 * HOUR_MS,
        price: 45,
        want_cnt: 12,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-2",
        title: "日式原木桌面收纳盒抽屉",
        status: "onsale",
      },

      // === 反例 6：状态为 sold 或 off ===
      {
        item_id: "sold-res-1",
        captured_at: tNow - 4 * HOUR_MS,
        price: 60,
        want_cnt: 20,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-1",
        title: "法式编织藤条野餐篮手提",
        status: "onsale",
      },
      {
        item_id: "sold-res-2",
        captured_at: tNow - 4 * HOUR_MS,
        price: 60,
        want_cnt: 20,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-2",
        title: "法式编织藤条野餐篮手提",
        status: "sold",
      },
      {
        item_id: "off-res-3",
        captured_at: tNow - 4 * HOUR_MS,
        price: 60,
        want_cnt: 20,
        browse_cnt: null,
        approx_capped: false,
        source_kind: "seller_list",
        source_origin: "self_worker",
        seller_id: "star-3",
        title: "法式编织藤条野餐篮手提",
        status: "off",
      },
    ];

    snapStore.appendBatch(batch);

    const clusters = trends.computeResonanceClusters({ nowMs: tNow });
    assert.equal(clusters.length, 1);

    const c = clusters[0];
    assert.equal(c.label, "疑似同款共振");
    assert.equal(c.needs_manual_review, true);
    assert.equal(c.category, "home_decor");
    assert.equal(c.seller_count, 2);
    assert.equal(c.item_count, 2);
    assert.ok(c.max_jaccard >= 0.45);
    assert.deepEqual(c.price_range, { min: 82, max: 100 });
    assert.deepEqual(
      c.items.map((x) => x.item_id).sort(),
      ["pos-1", "pos-2"],
    );
    assert.equal(c.items.find((x) => x.item_id === "pos-1").cover_dhash, "a1b2c3d4");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPrice 定价护栏：factor / delta / x9 与非法输入返回 null", () => {
  // factor 比例定价
  assert.equal(buildPrice(100, { factor: 0.9 }), 90);
  // delta 固定加减
  assert.equal(buildPrice(100, { delta: -8.5 }), 91.5);
  // x9 尾数凑角：非整数向上取整减 0.1，整数保持整数
  assert.equal(buildPrice(40, { factor: 0.93, x9: true }), 37.9); // 37.2 -> 37.9
  assert.equal(buildPrice(50, { factor: 0.8, x9: true }), 40); // 40.0 整数保持整数
  // 组合 factor + delta + x9
  assert.equal(buildPrice(100, { factor: 0.8, delta: -2.6, x9: true }), 77.9); // 77.4 -> 77.9

  // 非法或非正数输入返回 null
  assert.equal(buildPrice(null, { factor: 0.9 }), null);
  assert.equal(buildPrice(undefined, { factor: 0.9 }), null);
  assert.equal(buildPrice(NaN, { factor: 0.9 }), null);
  assert.equal(buildPrice(0, { factor: 0.9 }), null);
  assert.equal(buildPrice(-10, { factor: 0.9 }), null);
  assert.equal(buildPrice("100", { factor: 0.9 }), null);
  assert.equal(buildPrice(10, { delta: -20 }), null); // 结果 <= 0 返回 null
  assert.equal(buildPrice(100, { factor: 0 }), null);
});
