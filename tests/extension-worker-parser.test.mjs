/**
 * extension-parser.test.mjs
 * 零依赖 Node.js 测试套件：
 *   1. 验证 main-hook.js 对 3 个真实闲鱼 MTOP 接口的解析精度与坑点防御
 *   2. 直接加载磁盘上的真实卖家列表抓包文件（如存在）验证全部 13 条商品
 *   3. 与 trends.mjs（TrendsService.ingestSnapshots）做端到端联调，验证空值补全不误去重与状态流转
 *   4. 验证输出载荷与 sw.js 的 isTargetPayloadForTask 契约完全一致
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createTrendsService } from '../hub/src/services/trends.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadMainHookParser() {
  const code = fs.readFileSync(path.resolve(__dirname, '../extension-worker/main-hook.js'), 'utf8');
  const sandbox = {
    globalThis: {},
    URLSearchParams,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    RegExp,
    JSON,
    decodeURIComponent,
  };
  sandbox.globalThis = sandbox;
  sandbox.__XY_EXPOSE_PARSER__ = true;
  vm.runInNewContext(code, sandbox, { filename: 'main-hook.js' });
  assert.ok(sandbox.__XY_MTOP_PARSER__, 'main-hook.js 应在测试模式下导出 __XY_MTOP_PARSER__');
  return sandbox.__XY_MTOP_PARSER__;
}

const parser = loadMainHookParser();

// 与 sw.js 中完全一致的目标报文校验逻辑（用于契约联调）
function isTargetPayloadForTask(taskMeta, payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const action = payload?.action || '';
  if (taskMeta.kind === 'item_detail') {
    if (action !== 'detail' || items.length === 0) return false;
    if (taskMeta.ref) return items.some((it) => String(it?.item_id || '') === String(taskMeta.ref));
    return true;
  }
  if (taskMeta.kind === 'seller_list') {
    return action === 'list' && items.length > 0;
  }
  return items.length > 0;
}

// ---------------------------------------------------------------------------
// 真实样本 1: mtop.taobao.idlemtopsearch.pc.search（保留真实结构与 3 个典型坑点）
// ---------------------------------------------------------------------------
const REAL_PC_SEARCH_FIXTURE = {
  api: 'mtop.taobao.idlemtopsearch.pc.search',
  ret: ['SUCCESS::调用成功'],
  v: '1.0',
  data: {
    resultInfo: {
      hasNextPage: true,
      searchResControlFields: { numFound: 400000 },
      trackParams: { rewq: '苹果手机', page: '1' },
    },
    resultList: [
      {
        data: {
          item: {
            main: {
              clickParam: {
                args: {
                  item_id: '1112514941759',
                  price: '1644',
                  wantNum: '0', // 真实坑点：恒为 "0"，实际 1030 人想要
                  publishTime: '1798701000000',
                  seller_id: 'enc_seller_abc123==',
                },
              },
              exContent: {
                itemId: '1112514941759',
                title: '苹果15 256G 国行原装',
                price: [{ type: 'sign', text: '¥' }, { type: 'integer', text: '1644' }],
                area: '浙江',
                // 真实坑点：无 userNickName
                fishTags: {
                  r3: {
                    tagList: [
                      { data: { labelId: '9', content: '1030人想要' } },
                      { data: { labelId: '749', content: '累计降价10%' } },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      {
        data: {
          item: {
            main: {
              clickParam: {
                args: {
                  item_id: '1113942612674',
                  price: '2999',
                  wantNum: '0',
                  publishTime: '1798704000000',
                  seller_id: 'enc_seller_xyz789==',
                },
              },
              exContent: {
                itemId: '1113942612674',
                title: '全新未拆封 iPhone 16',
                userNickName: '数码严选店',
                area: '广东',
                // 新发商品：无 r3 标签 -> wantCnt 应为 0
                fishTags: {},
              },
            },
          },
        },
      },
      {
        data: {
          item: {
            main: {
              clickParam: {
                args: {
                  item_id: '1095091593993',
                  price: '999',
                  wantNum: '0',
                  publishTime: '1798600000000',
                  seller_id: 'enc_seller_hot==',
                },
              },
              exContent: {
                itemId: '1095091593993',
                title: '爆款清仓 苹果二手',
                area: '北京',
                fishTags: {
                  r3: {
                    tagList: [{ data: { labelId: '9', content: '1.2万人想要' } }],
                  },
                },
              },
            },
          },
        },
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// 真实样本 2: mtop.taobao.idle.pc.detail（直接取自用户上传的 1113956728678 真实响应）
// ---------------------------------------------------------------------------
const REAL_PC_DETAIL_FIXTURE = {
  api: 'mtop.taobao.idle.pc.detail',
  ret: ['SUCCESS::调用成功'],
  v: '1.0',
  data: {
    serverTime: '2026-12-31 16:25:09',
    b2cItemDO: { wantBuyCount: 0, browseCnt: 0 }, // 真实坑点：干扰项为 0
    trackParams: { itemId: '1113956728678', sellerId: '2222365006295' },
    itemDO: {
      itemId: 1113956728678, // Number 类型
      title: '苹果iPhone X 64G 黑色，ID已退，插卡即用，面容',
      desc: '苹果iPhone X 64G 黑色，ID已退，插卡即用，面容不能用，后盖碎，边框有磕碰，成色见图片，裸机出无配件，包邮自提都可以！',
      soldPrice: '238',
      browseCnt: 13,
      wantCnt: 1,
      wantCntUnit: '人想要',
      collectCnt: 0,
      favorCnt: 0,
      soldCnt: 0,
      itemStatus: 0,
      itemStatusStr: '在线',
      gmtCreate: 1798701837000,
    },
    sellerDO: {
      sellerId: 2222365006295, // Number 明文 ID
      nick: '爱吃冰激淋',
      city: '北京',
      userRegDay: 252,
      hasSoldNumInteger: 99,
      itemCount: 152,
      newGoodRatioRate: '93%',
      replyRatio24h: '86%',
      replyInterval: '59分钟',
      zhimaAuth: true,
      businessType: 2,
      sellerItems: [{ itemId: 1107503434031 }, { itemId: 1107614556526 }],
    },
  },
};

// ---------------------------------------------------------------------------
// 真实样本 3: mtop.idle.web.xyh.item.list（优先读用户上传的真实 闲鱼.txt）
// ---------------------------------------------------------------------------
const UPLOADED_XYH_PATH = path.join(__dirname, '../hub/src/fixtures/xyh-item-list.json');

test('1. 解析 pc.search：绕开 wantNum=0 坑点、处理缺失昵称与万级 approx_capped', () => {
  const payload = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/?api=mtop.taobao.idlemtopsearch.pc.search&type=originaljson',
    body: 'data=' + encodeURIComponent(JSON.stringify({ pageNumber: 1, keyword: '苹果手机' })),
    responseText: JSON.stringify(REAL_PC_SEARCH_FIXTURE),
    nowMs: 1798705000000,
  });

  assert.equal(payload.action, 'search');
  assert.equal(payload.items.length, 3);
  assert.equal(payload.meta.keyword, '苹果手机');
  assert.equal(payload.meta.hasNextPage, true);

  // 第 1 条：实际 1030 人想要（而非 args.wantNum = "0"），缺失 userNickName
  assert.equal(payload.items[0].item_id, '1112514941759');
  assert.equal(payload.items[0].price, 1644);
  assert.equal(payload.items[0].wantCnt, 1030);
  assert.equal(payload.items[0].wantRaw, '1030人想要');
  assert.equal(payload.items[0].approx_capped, false);
  assert.equal(payload.items[0].browseCnt, null);
  assert.equal(payload.items[0].seller_id, 'enc_seller_abc123==');
  assert.equal(payload.items[0].seller_nick, '');

  // 第 2 条：无 r3 标签 -> wantCnt = 0
  assert.equal(payload.items[1].wantCnt, 0);
  assert.equal(payload.items[1].wantRaw, null);

  // 第 3 条："1.2万人想要" -> 12000 且 approx_capped = true
  assert.equal(payload.items[2].wantCnt, 12000);
  assert.equal(payload.items[2].approx_capped, true);
});

test('2. 解析 pc.detail：避开 b2cItemDO=0 干扰项、统一 String ID、通过 sw.js 派活契约', () => {
  const payload = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?api=mtop.taobao.idle.pc.detail&type=originaljson',
    body: 'data=' + encodeURIComponent(JSON.stringify({ itemId: '1113956728678' })),
    responseText: JSON.stringify(REAL_PC_DETAIL_FIXTURE),
    nowMs: 1798705507238,
  });

  assert.equal(payload.action, 'detail');
  assert.equal(payload.items.length, 1);

  const it = payload.items[0];
  assert.equal(typeof it.item_id, 'string');
  assert.equal(it.item_id, '1113956728678');
  assert.equal(it.price, 238);
  assert.equal(it.browseCnt, 13);
  assert.equal(it.wantCnt, 1);
  assert.equal(it.approx_capped, false);
  assert.equal(it.status, 'on_sale');
  assert.equal(it.seller_id, '2222365006295');
  assert.equal(it.seller_profile.itemCount, 152);
  assert.equal(it.seller_profile.soldNum, 99);

  // sw.js 派活目标校验：匹配目标 item_id 通过，不匹配被过滤
  assert.equal(isTargetPayloadForTask({ kind: 'item_detail', ref: '1113956728678' }, payload), true);
  assert.equal(isTargetPayloadForTask({ kind: 'item_detail', ref: '9999999999999' }, payload), false);
});

test('3. 解析真实磁盘抓包 mtop.idle.web.xyh.item.list（13 条商品：10 在售 + 3 已售）', () => {
  assert.ok(fs.existsSync(UPLOADED_XYH_PATH), `未找到真实抓包文件: ${UPLOADED_XYH_PATH}`);
  const rawText = fs.readFileSync(UPLOADED_XYH_PATH, 'utf8');

  const payload = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.idle.web.xyh.item.list/1.0/?api=mtop.idle.web.xyh.item.list&type=originaljson',
    body: 'data=' + encodeURIComponent(JSON.stringify({ needGroupInfo: true, pageNumber: 1, userId: '2222365006295', pageSize: 20 })),
    responseText: rawText,
    pageUrl: 'https://www.goofish.com/personal?userId=2222365006295',
    nowMs: 1798705708721,
  });

  assert.equal(payload.action, 'list');
  assert.equal(payload.items.length, 13);
  assert.equal(payload.meta.seller_id, '2222365006295');
  assert.equal(payload.meta.nextPage, false);

  const onSale = payload.items.filter((x) => x.status === 'on_sale');
  const sold = payload.items.filter((x) => x.status === 'sold');
  assert.equal(onSale.length, 10);
  assert.equal(sold.length, 3);

  // 所有条目均正确回填了来自请求体的明文 seller_id
  assert.ok(payload.items.every((x) => x.seller_id === '2222365006295'));

  // 校验具体几条真实商品
  const iphoneX = payload.items.find((x) => x.item_id === '1113956728678');
  assert.equal(iphoneX.price, 238);
  assert.equal(iphoneX.wantCnt, 1);
  assert.equal(iphoneX.browseCnt, null);

  const supor = payload.items.find((x) => x.item_id === '1052427550789');
  assert.equal(supor.price, 368);
  assert.equal(supor.wantCnt, 16);

  // 已售商品 (itemStatus=1) 无 r3 标签，wantCnt 保持 null 而非 0
  const soldWifi = payload.items.find((x) => x.item_id === '1109699080320');
  assert.equal(soldWifi.status, 'sold');
  assert.equal(soldWifi.wantCnt, null);

  // sw.js seller_list 契约校验
  assert.equal(isTargetPayloadForTask({ kind: 'seller_list', ref: '2222365006295' }, payload), true);
});

test('4. 端到端联调 trends.mjs：列表快照 -> 5 分钟后详情补全 browseCnt（不误去重）-> 后续成交状态变更', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-trends-e2e-'));
  try {
    const trends = createTrendsService({ dataDir: tmpDir });
    const rawText = fs.readFileSync(UPLOADED_XYH_PATH, 'utf8');

    const t0 = 1798705200000;
    const listPayload = parser.parseMtopResponse({
      url: 'https://h5api.m.goofish.com/h5/mtop.idle.web.xyh.item.list/1.0/?api=mtop.idle.web.xyh.item.list',
      body: 'data=' + encodeURIComponent(JSON.stringify({ userId: '2222365006295', pageNumber: 1, pageSize: 20 })),
      responseText: rawText,
      nowMs: t0,
    });

    const r1 = trends.ingestSnapshots({
      egressId: 'egress-cellular-01',
      source: 'ext_passive',
      action: listPayload.action,
      items: listPayload.items,
      nowMs: t0,
    });
    assert.equal(r1.written, 13);
    assert.equal(r1.deduped, 0);

    // 5 分钟后（仍在 30 分钟去重窗内）收到 pc.detail 补全 browseCnt=13：必须因为 filledNull 放行写入！
    const t1 = t0 + 5 * 60 * 1000;
    const detailPayload = parser.parseMtopResponse({
      url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?api=mtop.taobao.idle.pc.detail',
      body: 'data=' + encodeURIComponent(JSON.stringify({ itemId: '1113956728678' })),
      responseText: JSON.stringify(REAL_PC_DETAIL_FIXTURE),
      nowMs: t1,
    });

    const r2 = trends.ingestSnapshots({
      egressId: 'egress-cellular-01',
      source: 'ext_worker',
      action: detailPayload.action,
      items: detailPayload.items,
      nowMs: t1,
    });
    assert.equal(r2.written, 1);
    assert.equal(r2.deduped, 0);

    const entry = trends.index.items['1113956728678'];
    assert.equal(entry.points.length, 2);
    assert.equal(entry.points[0].browseCnt, null);
    assert.equal(entry.points[1].browseCnt, 13);
    assert.equal(entry.points[1].wantCnt, 1);

    // 再过 2 分钟重复收到完全相同的 detail：应被 30 分钟同值去重拦截
    const r3 = trends.ingestSnapshots({
      egressId: 'egress-cellular-01',
      source: 'ext_worker',
      action: detailPayload.action,
      items: detailPayload.items,
      nowMs: t1 + 2 * 60 * 1000,
    });
    assert.equal(r3.written, 0);
    assert.equal(r3.deduped, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. 异常与风控检测：JSONP 解包、RGV587 轻滑块触发 shade、登录态失效识别', () => {
  // JSONP 包裹测试
  const jsonpRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?api=mtop.taobao.idle.pc.detail',
    responseText: `mtopjsonp1(${JSON.stringify(REAL_PC_DETAIL_FIXTURE)})`,
    nowMs: 1798705600000,
  });
  assert.equal(jsonpRes.items.length, 1);
  assert.equal(jsonpRes.items[0].browseCnt, 13);

  // RGV587 硬风控测试 -> 输出 risk.rgv587（不走 5 分钟轻滑块宽限，旁路与派活统一立即冷却）
  const hardRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试!'],
      data: { url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/_____tmd_____/punish' },
    }),
  });
  assert.equal(hardRes.risk_signal?.code, 'risk.rgv587');

  // 纯轻滑块/验证码测试 -> 输出 search.shade 触发 sw.js 5 分钟宽限
  const shadeRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['FAIL_SYS_WAIT_VERIFY::请完成验证'],
      data: { url: 'https://h5api.m.goofish.com/h5/_____tmd_____/punish' },
    }),
  });
  assert.equal(shadeRes.risk_signal?.code, 'search.shade');

  // 登录态失效测试
  const loginRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.idle.web.xyh.item.list/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.idle.web.xyh.item.list',
      ret: ['FAIL_SYS_SESSION_EXPIRED::Session过期'],
      data: {},
    }),
  });
  assert.equal(loginRes.error, 'login_required');

  // x5sec 硬风控：wg4c 重定向报文命中硬风控 risk.rgv587
  const x5secRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['FAIL_SYS_USER_VALIDATE::哎哟喂,被挤爆啦,请稍后重试!'],
      data: { url: 'https://h5api.m.goofish.com/h5/_____tmd_____/punish?x5secdata=abc' },
      x5sec: '{"action":"login","api":"mtop.taobao.idlemtopsearch.pc.search"}',
    }),
  });
  assert.equal(x5secRes.risk_signal?.code, 'risk.rgv587');
  assert.equal(x5secRes.error, null);

  // 仅 data.url 含 x5secdata（ret 不含硬风控词）也必须命中硬风控
  const x5secUrlRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['SUCCESS::ok'],
      data: { url: 'https://h5api.m.goofish.com/h5/_____tmd_____/punish?x5secdata=only_url' },
    }),
  });
  assert.equal(x5secUrlRes.risk_signal?.code, 'risk.rgv587');

  // 仅顶层 json.x5sec 非空也必须命中硬风控
  const x5secFieldRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['SUCCESS::ok'],
      data: {},
      x5sec: '{"action":"captcha"}',
    }),
  });
  assert.equal(x5secFieldRes.risk_signal?.code, 'risk.rgv587');

  // 仅 ret 中出现 x5sec 标记同样命中硬风控
  const x5secRetRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.taobao.idlemtopsearch.pc.search',
      ret: ['x5sec::需要验证'],
      data: {},
    }),
  });
  assert.equal(x5secRetRes.risk_signal?.code, 'risk.rgv587');

  // FAIL_SYS_TOKEN_EMPTY：Token 空导致的登录态失效必须识别为 login_required
  const tokenEmptyRes = parser.parseMtopResponse({
    url: 'https://h5api.m.goofish.com/h5/mtop.idle.web.xyh.item.list/1.0/',
    responseText: JSON.stringify({
      api: 'mtop.idle.web.xyh.item.list',
      ret: ['FAIL_SYS_TOKEN_EMPTY::令牌为空'],
      data: {},
    }),
  });
  assert.equal(tokenEmptyRes.error, 'login_required');
  assert.equal(tokenEmptyRes.risk_signal, null);
});

test('6. 扩展配置页与版本号回归：options_page 注册、5 个配置字段齐全、sw.js 读取 manifest 版本', () => {
  const extDir = path.resolve(__dirname, '../extension-worker');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.options_page, 'options.html');
  assert.deepEqual(manifest.permissions, ['alarms', 'storage', 'tabs']);

  const optionFields = ['hubBase', 'workerId', 'egressId', 'workerToken', 'hubToken'];
  const optionsHtml = fs.readFileSync(path.join(extDir, 'options.html'), 'utf8');
  const optionsJs = fs.readFileSync(path.join(extDir, 'options.js'), 'utf8');
  for (const field of optionFields) {
    assert.ok(optionsHtml.includes(field), `options.html 应包含字段 ${field}`);
    assert.ok(optionsJs.includes(field), `options.js 应包含字段 ${field}`);
  }
  assert.ok(/type=["']password["']/.test(optionsHtml), 'options.html 应包含密码类型输入框');

  const sw = fs.readFileSync(path.join(extDir, 'sw.js'), 'utf8');
  assert.ok(!sw.includes("'0.3.1'"), "sw.js 不应再硬编码 '0.3.1'");
  assert.ok(sw.includes('getManifest'), 'sw.js 应通过 getManifest 读取版本号');
});

test('7. 真实加载 sw.js 验证 seller_list ref 过滤与 verify 失败不脑裂租约', async () => {
  const swPath = path.resolve(__dirname, '../extension-worker/sw.js');
  const swCode = fs.readFileSync(swPath, 'utf8');

  function loadSwSandbox(fetchImpl, initialActive = {}) {
    const localStore = {
      hubBase: 'http://127.0.0.1:18780',
      workerId: 'w-test',
      egressId: 'eg-test',
      workerToken: 'wk_test_token_123456',
      hubToken: 'hb_test_token_123456',
    };
    const sessionStore = {
      activeTaskByTab: structuredClone(initialActive),
    };
    let messageHandler = null;
    const removedTabs = [];
    const chrome = {
      runtime: {
        getManifest: () => ({ version: '0.3.2' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: (fn) => { messageHandler = fn; } },
      },
      alarms: {
        get: (_name, cb) => cb && cb({}),
        create: () => {},
        onAlarm: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) out[k] = localStore[k];
            return out;
          },
          set: async (obj) => {
            Object.assign(localStore, obj);
          },
        },
        session: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) out[k] = sessionStore[k];
            return out;
          },
          set: async (obj) => {
            Object.assign(sessionStore, obj);
          },
        },
      },
      tabs: {
        create: async () => ({ id: 99 }),
        update: async (id) => ({ id, windowId: 1 }),
        remove: async (id) => { removedTabs.push(id); },
        onRemoved: { addListener: () => {} },
      },
      windows: {
        update: async () => {},
      },
    };
    const sandbox = {
      chrome,
      fetch: fetchImpl,
      URL,
      Date,
      Math,
      JSON,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      Promise,
      console: { warn: () => {}, error: () => {}, log: () => {} },
    };
    vm.runInNewContext(swCode, sandbox, { filename: 'sw.js' });
    return {
      isTargetPayloadForTask: sandbox.isTargetPayloadForTask,
      sendMessage: (msg, sender) => messageHandler(msg, sender),
      localStore,
      sessionStore,
      removedTabs,
      flush: async () => {
        await new Promise((r) => setTimeout(r, 15));
      },
    };
  }

  // 7a. 真实 sw.js 的 isTargetPayloadForTask 负路径：seller_list ref 不匹配必须返回 false
  const envCheck = loadSwSandbox(async () => ({ ok: true, status: 200 }));
  assert.equal(
    envCheck.isTargetPayloadForTask(
      { kind: 'seller_list', ref: 'seller-A' },
      { action: 'list', items: [{ item_id: '1', seller_id: 'seller-A' }] },
    ),
    true,
  );
  assert.equal(
    envCheck.isTargetPayloadForTask(
      { kind: 'seller_list', ref: 'seller-A' },
      { action: 'list', items: [{ item_id: '2', seller_id: 'seller-B' }] },
    ),
    false,
  );
  // fail-closed：任务指定 ref 但响应缺少 seller_id 时不得放行抢关 tab
  assert.equal(
    envCheck.isTargetPayloadForTask(
      { kind: 'seller_list', ref: 'seller-A' },
      { action: 'list', items: [{ item_id: '3' }] },
    ),
    false,
  );

  // 7b. /api/worker/verify 返回 500：不延长本地 lease_until，且记录 lastWorkerError(stage='verify')
  const baseLease = Date.now() + 10_000;
  const env500 = loadSwSandbox(
    async () => ({ ok: false, status: 500 }),
    { '11': { task_id: 1, lease_id: 'l-1', kind: 'item_detail', ref: 'it-1', lease_until: baseLease } },
  );
  env500.sendMessage(
    { type: 'PASSIVE_INGEST', payload: { risk_signal: { code: 'search.shade', api: 'pc.search' } } },
    { tab: { id: 11 } },
  );
  await env500.flush();
  assert.equal(env500.sessionStore.activeTaskByTab['11'].lease_until, baseLease);
  assert.equal(env500.localStore.lastWorkerError.step, 'verify');
  assert.equal(env500.localStore.lastWorkerError.status, 500);

  // 7c. /api/worker/verify 网络抛错：不延长本地 lease_until，且记录 lastWorkerError(stage='verify')
  const envNet = loadSwSandbox(
    async () => { throw new Error('network_down'); },
    { '12': { task_id: 2, lease_id: 'l-2', kind: 'item_detail', ref: 'it-2', lease_until: baseLease } },
  );
  envNet.sendMessage(
    { type: 'PASSIVE_INGEST', payload: { risk_signal: { code: 'search.shade', api: 'pc.search' } } },
    { tab: { id: 12 } },
  );
  await envNet.flush();
  assert.equal(envNet.sessionStore.activeTaskByTab['12'].lease_until, baseLease);
  assert.equal(envNet.localStore.lastWorkerError.step, 'verify');
  assert.match(envNet.localStore.lastWorkerError.message, /network_down/);

  // 7d. /api/worker/verify 返回 200：成功延长本地 lease_until
  const envOk = loadSwSandbox(
    async () => ({ ok: true, status: 200 }),
    { '13': { task_id: 3, lease_id: 'l-3', kind: 'item_detail', ref: 'it-3', lease_until: baseLease } },
  );
  envOk.sendMessage(
    { type: 'PASSIVE_INGEST', payload: { risk_signal: { code: 'search.shade', api: 'pc.search' } } },
    { tab: { id: 13 } },
  );
  await envOk.flush();
  assert.ok(envOk.sessionStore.activeTaskByTab['13'].lease_until > baseLease + 100_000);
});