/**
 * hub/src/text-utils.mjs
 * 零外部依赖标题清洗、确定性 Bigram 分词、Jaccard 相似度与轻量定价护栏
 *
 * 约束：
 * - 零外部依赖，纯 JS ESM
 * - 营销停用词表为外置可覆盖的初始经验值，待实测校准
 * - 中文按 2-gram（Bigram）切分，严禁单字或纯空格整句切分
 * - 英文/数字词元小写保留（长度 >= 2）
 */

export const SHELL_PAGE_TITLE = "闲鱼 - 闲不住？上闲鱼！";
const CANONICAL_SHELL_PAGE_TITLE = "闲鱼-闲不住?上闲鱼!";

/** 识别闲鱼未加载/拦截壳页标题（支持空白与全半角标点归一） */
export function isShellPageTitle(rawTitle) {
  if (typeof rawTitle !== "string") return false;
  const trimmed = rawTitle.trim();
  if (!trimmed) return false;
  if (trimmed === SHELL_PAGE_TITLE) return true;
  return trimmed.normalize("NFKC").replace(/\s+/g, "") === CANONICAL_SHELL_PAGE_TITLE;
}

// 初始经验值，待实测校准（支持通过外置配置覆盖或扩展；严禁放入品类实词）
export const DEFAULT_STOP_WORDS = [
  "标价就是实价",
  "所见即所得",
  "不退不换",
  "支持验货",
  "无拆无修",
  "包邮到家",
  "限时特惠",
  "自动发货",
  "直充秒到",
  "秒发卡密",
  "当天拍下",
  "仅拆封",
  "未拆封",
  "不议价",
  "99新",
  "98新",
  "95新",
  "9成新",
  "全新",
  "包邮",
  "自用",
  "闲置",
  "实拍",
  "正品",
  "现货",
  "议价",
  "顺丰",
  "秒发",
  "急出",
  "回血",
  "低价",
  "个人",
  "可刀",
  "原装",
  "国行",
];

// 去除 Emoji、扩展象形文字、变体选择符与零宽连接符
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu;
// 装饰符号、中英文标点与括号（统一替换为空格，保留中文字与 ASCII 字母数字）
const DECORATION_PUNCT_RE = /[^\u4e00-\u9fffa-z0-9\s]+/gi;
const CJK_SEQ_RE = /[\u4e00-\u9fff]+/g;
const ALNUM_SEQ_RE = /[a-z0-9]+/g;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeStopWords(stopWords) {
  const list = Array.isArray(stopWords) ? stopWords : DEFAULT_STOP_WORDS;
  const deduped = new Set();
  for (const w of list) {
    if (typeof w !== "string") continue;
    const trimmed = w.trim().toLowerCase();
    if (trimmed !== "") {
      deduped.add(trimmed);
    }
  }
  // 按长度降序剔除，防止短停用词先截断长停用词（如先删「议价」导致「不议价」残留「不」）
  return Array.from(deduped).sort((a, b) => b.length - a.length);
}

/**
 * 清洗闲鱼标题：
 * - 移除 Emoji 与装饰标点符号
 * - ASCII 转小写并规范空白
 * - 剔除外置营销停用词表
 */
export function cleanTitle(rawTitle, stopWords = DEFAULT_STOP_WORDS) {
  if (typeof rawTitle !== "string" || rawTitle.trim() === "" || isShellPageTitle(rawTitle)) {
    return "";
  }

  let text = rawTitle
    .normalize("NFKC")
    .replace(EMOJI_RE, " ")
    .toLowerCase()
    .replace(DECORATION_PUNCT_RE, " ");

  const words = normalizeStopWords(stopWords);
  if (words.length > 0) {
    const pattern = new RegExp(words.map(escapeRegex).join("|"), "gi");
    text = text.replace(pattern, " ");
  }

  return text.replace(/\s+/g, " ").trim();
}

/**
 * 提取弱共振确定性特征词集合：
 * 1. 先走 cleanTitle 去噪与剔除停用词
 * 2. 对连续中文字符段提取 2-gram（Bigram），如 "复古地垫" -> {"复古", "古地", "地垫"}
 * 3. 提取长度 >= 2 的连续 ASCII 英文/数字词元（小写）
 * @returns {Set<string>}
 */
export function extractResonanceTokens(rawTitle, stopWords = DEFAULT_STOP_WORDS) {
  const cleaned = cleanTitle(rawTitle, stopWords);
  const tokens = new Set();
  if (!cleaned) {
    return tokens;
  }

  const cjkMatches = cleaned.match(CJK_SEQ_RE);
  if (cjkMatches) {
    for (const seg of cjkMatches) {
      if (seg.length < 2) continue;
      for (let i = 0; i < seg.length - 1; i += 1) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }

  const alnumMatches = cleaned.match(ALNUM_SEQ_RE);
  if (alnumMatches) {
    for (const token of alnumMatches) {
      if (token.length >= 2) {
        tokens.add(token);
      }
    }
  }

  return tokens;
}

/**
 * 计算两个特征集合的 Jaccard 相似度 |A ∩ B| / |A ∪ B|
 * 任一集合为空时返回 0（防除零产生 NaN）
 */
export function jaccardSimilarity(setA, setB) {
  const a = setA instanceof Set ? setA : new Set(setA || []);
  const b = setB instanceof Set ? setB : new Set(setB || []);
  if (a.size === 0 || b.size === 0) {
    return 0;
  }

  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  if (union <= 0) {
    return 0;
  }
  return intersection / union;
}

/**
 * 轻量定价护栏纯函数（参考 follow-sell rewrite.py build_price）
 * - 支持按比例 factor、固定加减 delta、以及可选 x9 尾数凑 .9（整数保持整数，非整数向上取整减 0.1）
 * - 可选护栏 low / high（> 0 时生效）
 * - 非法或非正数输入返回 null
 */
export function buildPrice(
  basePrice,
  { factor = 1, delta = 0, x9 = false, low = 0, high = 0 } = {},
) {
  if (typeof basePrice !== "number" || !Number.isFinite(basePrice) || basePrice <= 0) {
    return null;
  }
  if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) {
    return null;
  }
  if (typeof delta !== "number" || !Number.isFinite(delta)) {
    return null;
  }

  let price = basePrice * factor + delta;
  if (!Number.isFinite(price) || price <= 0) {
    return null;
  }

  if (x9 === true) {
    const ceilInt = Math.ceil(price);
    const rounded6 = Math.round(price * 1e6) / 1e6;
    if (Math.abs(rounded6 - ceilInt) < 1e-9) {
      price = ceilInt;
    } else {
      price = ceilInt - 0.1;
    }
  }

  if (typeof low === "number" && Number.isFinite(low) && low > 0) {
    price = Math.max(price, low);
  }
  if (typeof high === "number" && Number.isFinite(high) && high > 0) {
    price = Math.min(price, high);
  }

  const finalPrice = Math.round(price * 100) / 100;
  if (!Number.isFinite(finalPrice) || finalPrice <= 0) {
    return null;
  }
  return finalPrice;
}

const DHASH_64_RE = /^[0-9a-f]{16}$/;

/**
 * 归一化 64 位 dHash 十六进制字符串：
 * - 仅字符串可归一（trim + 小写）
 * - 严格匹配 16 位 hex 才返回，否则返回 null
 */
export function normalizeDhash(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return DHASH_64_RE.test(normalized) ? normalized : null;
}

/**
 * 计算两个 64 位 dHash 的汉明距离（popcount of XOR）
 * 任一入参非法返回 null，合法范围 0..64
 */
export function hammingDistance64(hexA, hexB) {
  const a = normalizeDhash(hexA);
  const b = normalizeDhash(hexB);
  if (a === null || b === null) return null;
  let xor = BigInt("0x" + a) ^ BigInt("0x" + b);
  let count = 0;
  while (xor !== 0n) {
    xor &= xor - 1n;
    count += 1;
  }
  return count;
}
