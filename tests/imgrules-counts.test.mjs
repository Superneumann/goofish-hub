/**
 * tests/imgrules-counts.test.mjs
 * extension-worker/imgrules.mjs 与 extension-worker/counts.mjs 纯函数单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";

import { imgFull, imgGroup, imgOwner, cleanImageUrls, pickMainImages } from "../extension-worker/imgrules.mjs";
import {
  BROWSE_KEYWORDS,
  WANT_KEYWORDS,
  parseCountNear,
  parseBrowseCount,
  parseWantCount,
} from "../extension-worker/counts.mjs";

const ITEM_A = [
  "http://img.alicdn.com/bao/uploaded/i3/2285408051/O1CN01uPP3ML4l8TF2BxNI_!!4611686018427383603-0-xy_item.jpg",
  "http://img.alicdn.com/bao/uploaded/i2/2285408051/O1CN01BUqGWQv8SHL2BxNI_!!4611686018427383603-0-xy_item.jpg",
  "http://img.alicdn.com/bao/uploaded/i1/2285408051/O1CN01HIN9PKft9VE2BxNI_!!4611686018427383603-0-xy_item.jpg",
];

const RECOMMEND_OTHER = [
  "http://img.alicdn.com/bao/uploaded/i4/2220977017978/O1CN01zzzAAA111BBB_!!9999999999999999999-0-xy_item.jpg",
  "http://img.alicdn.com/bao/uploaded/i1/2220977017978/O1CN01yyyCCC222DDD_!!8888888888888888888-0-xy_item.jpg",
];

const DECO_AND_PLACEHOLDER = [
  "https://gw.alicdn.com/imgextra/i4/O1CN01puu0XC1vG0PyKApAV_!!6000000006144-2-tps-242-150.png",
  "https://img.alicdn.com/imgextra/i2/O1CN01RLMY4l1KwTL4pdZ4Z_!!6000000001228-2-tps-360-360.png_360x10000.jpg_.webp",
  "https://img.alicdn.com/tps/i3/TB1LFGeKVXXXXbCaXXX07tlTXXX-200-200.png",
  "https://img.alicdn.com/bao/uploaded/i4/O1CN01s7vt381diFcDjx5vM_!!0-mtopupload.jpg",
  "https://img.alicdn.com/bao/uploaded/i4/O1CN01s7vt381diFcDjx5vM_!!0-mtopupload.jpg_Q75.jpg_.webp",
];

test("imgrules: imgFull 还原阿里 CDN 缩略图、质量后缀、_.webp 与查询串", () => {
  assert.equal(
    imgFull("https://img.alicdn.com/bao/uploaded/i1/123/O1CN01a_!!5-0-xy.jpg_400x400q90.jpg_.webp"),
    "https://img.alicdn.com/bao/uploaded/i1/123/O1CN01a_!!5-0-xy.jpg",
  );
  assert.equal(
    imgFull("https://img.alicdn.com/bao/uploaded/i1/123/O1CN01b_!!5-0-xy.png_.webp"),
    "https://img.alicdn.com/bao/uploaded/i1/123/O1CN01b_!!5-0-xy.png",
  );
  assert.equal(
    imgFull("https://img.alicdn.com/bao/uploaded/i1/123/O1CN01c_!!5-0-xy.jpg_Q75.jpg_.webp"),
    "https://img.alicdn.com/bao/uploaded/i1/123/O1CN01c_!!5-0-xy.jpg",
  );
  assert.equal(
    imgFull("http://img.alicdn.com/bao/uploaded/i1/123/O1CN01d_!!5-0-xy.jpg?x=1#top"),
    "http://img.alicdn.com/bao/uploaded/i1/123/O1CN01d_!!5-0-xy.jpg",
  );
});

test("imgrules: 真实 .heic_220x10000Q90.jpg 缩略图剥离与归一去重回归", () => {
  const realHeic1 =
    "https://img.alicdn.com/bao/uploaded/i3/2220562787144/O1CN010TqPU822e0clu7Hhb_!!4611686018427382600-53-xy_item.heic_220x10000Q90.jpg";
  const realHeic1Full =
    "https://img.alicdn.com/bao/uploaded/i3/2220562787144/O1CN010TqPU822e0clu7Hhb_!!4611686018427382600-53-xy_item.heic";
  const realHeic1Large = `${realHeic1Full}_790x10000Q90.jpg`;

  const realHeic2 =
    "https://img.alicdn.com/bao/uploaded/i2/2833623396/O1CN01sm0WTM1axQ9dM8DnF_!!4611686018427382116-53-xy_item.heic_220x10000Q90.jpg";
  const realHeic2Full =
    "https://img.alicdn.com/bao/uploaded/i2/2833623396/O1CN01sm0WTM1axQ9dM8DnF_!!4611686018427382116-53-xy_item.heic";

  assert.equal(imgFull(realHeic1), realHeic1Full);
  assert.equal(imgFull(realHeic1Large), realHeic1Full);
  assert.equal(imgFull(realHeic2), realHeic2Full);
  assert.equal(imgFull(`${realHeic2Full}_Q90.jpg`), realHeic2Full);
  assert.equal(imgFull(`${realHeic2Full}_.webp`), realHeic2Full);

  // 同图不同尺寸缩略图与原图同组时应归一去重为 1 条 .heic
  assert.deepEqual(cleanImageUrls([realHeic1, realHeic1Large, realHeic1Full, realHeic2]), [
    realHeic1Full,
    realHeic2Full,
  ]);
  assert.deepEqual(pickMainImages([realHeic1, realHeic1Large], realHeic1), [realHeic1Full]);
});

test("imgrules: imgGroup 与 imgOwner 提取组号与卖家 UID", () => {
  assert.equal(imgGroup(ITEM_A[0]), "4611686018427383603");
  assert.equal(imgGroup("http://img.alicdn.com/bao/uploaded/i1/123/plain.jpg"), "");
  assert.equal(imgOwner(ITEM_A[0]), "2285408051");
  assert.equal(imgOwner("https://gw.alicdn.com/imgextra/i1/O1CN01a_!!1-2-tps-1.png"), "");
});

test("imgrules: pickMainImages 剔除 -tps-/mtopupload/图标，按组号聚类剔除推荐图并置顶 og:image", () => {
  const mixed = [
    ...DECO_AND_PLACEHOLDER,
    ...RECOMMEND_OTHER,
    `${ITEM_A[0]}_400x400q90.jpg_.webp`,
    ITEM_A[1],
    ITEM_A[2],
    ITEM_A[0],
  ];

  // 有 og:image 时按组收敛且 og:image 置顶
  const pickedWithOg = pickMainImages(mixed, ITEM_A[2]);
  assert.deepEqual(pickedWithOg, [ITEM_A[2], ITEM_A[0], ITEM_A[1]]);

  // 无 og:image 时按数量最多组收敛
  const pickedNoOg = pickMainImages(mixed, "");
  assert.deepEqual(pickedNoOg, ITEM_A);

  // 全是装饰/占位图时返回空数组
  assert.deepEqual(pickMainImages(DECO_AND_PLACEHOLDER, ""), []);
  assert.deepEqual(cleanImageUrls(DECO_AND_PLACEHOLDER), []);
});

test("imgrules: 组号为 0 (!!0-*) 时不误删，自动退回按卖家 UID 聚类过滤推荐图", () => {
  const zeroGroupSellerA = [
    "http://img.alicdn.com/bao/uploaded/i1/2200111111/O1CN01aa_!!0-item_pic.jpg",
    "http://img.alicdn.com/bao/uploaded/i2/2200111111/O1CN01bb_!!0-item_pic.jpg",
    "http://img.alicdn.com/bao/uploaded/i3/2200111111/O1CN01cc_!!0-item_pic.jpg",
  ];
  const zeroGroupOtherSeller = [
    "http://img.alicdn.com/bao/uploaded/i4/2299999999/O1CN01zz_!!0-item_pic.jpg",
  ];

  const picked = pickMainImages([...zeroGroupOtherSeller, ...zeroGroupSellerA], zeroGroupSellerA[1]);
  assert.deepEqual(picked, [zeroGroupSellerA[1], zeroGroupSellerA[0], zeroGroupSellerA[2]]);

  // 非商品 og:image（老图床图标或非图片 URL）不得被强行置顶
  const iconOg = "https://img.alicdn.com/tps/i3/TB1LFGeKVXXXXbCaXXX07tlTXXX-200-200.png";
  const pickedWithBadOg = pickMainImages(ITEM_A, iconOg);
  assert.deepEqual(pickedWithBadOg, ITEM_A);
  const pickedWithHtmlOg = pickMainImages(ITEM_A, "https://img.alicdn.com/page/index.html");
  assert.deepEqual(pickedWithHtmlOg, ITEM_A);
});

test("counts: 精准解析 999+人看过、1.2万+人浏览、38人想要及后置/千分位格式", () => {
  assert.deepEqual(parseBrowseCount("古风边框 999+人看过 201人想要"), {
    value: 999,
    approx_capped: true,
  });
  assert.deepEqual(parseBrowseCount("素材合集 1.2万+人浏览 318人想要"), {
    value: 12000,
    approx_capped: true,
  });
  assert.deepEqual(parseBrowseCount("素材 12,345人浏览"), {
    value: 12345,
    approx_capped: false,
  });
  assert.deepEqual(parseBrowseCount("浏览：1234 人想要 12"), {
    value: 1234,
    approx_capped: false,
  });
  assert.deepEqual(parseBrowseCount("素材 888 人看过"), {
    value: 888,
    approx_capped: false,
  });
  assert.deepEqual(parseWantCount("古风素材 888人浏览 38人想要"), {
    value: 38,
    approx_capped: false,
  });
  assert.deepEqual(parseWantCount("素材 1.1万人想要"), {
    value: 11000,
    approx_capped: true,
  });
  assert.deepEqual(parseWantCount("想要 25 人 已卖出"), {
    value: 25,
    approx_capped: false,
  });
});

test("counts: 误判防护与解析失败返回 { value: null, approx_capped: false }（严禁返回 0）", () => {
  assert.deepEqual(parseCountNear("请用浏览器打开，人想要 5", BROWSE_KEYWORDS), {
    value: null,
    approx_capped: false,
  });
  assert.deepEqual(parseCountNear("请用浏览器打开，人想要 5", WANT_KEYWORDS), {
    value: 5,
    approx_capped: false,
  });
  assert.deepEqual(parseBrowseCount("页面只有标题和价格"), {
    value: null,
    approx_capped: false,
  });
  assert.deepEqual(parseBrowseCount(""), {
    value: null,
    approx_capped: false,
  });
  assert.deepEqual(parseWantCount(null), {
    value: null,
    approx_capped: false,
  });
});
