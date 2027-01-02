/**
 * extension-worker/imgrules.mjs
 * 闲鱼商品主图清洗与聚类纯函数（零外部依赖 ESM）
 * - 剔除 -tps- 站点装饰图、mtopupload 上传占位图与老图床图标
 * - 还原阿里 CDN 缩略图为原图 URL
 * - 按 !!<组号>-（忽略 0 组号占位）与 /uploaded/iX/<卖家UID>/ 聚类主图，过滤「猜你喜欢」推荐图
 * - og:image 封面置顶去重
 */

/** 去除查询串/锚点与阿里 CDN 缩略/质量/WebP 后缀，还原原图 URL */
export function imgFull(url) {
  const s = String(url || "").trim().split(/[?#]/)[0];
  if (!s) return "";
  let m = s.match(/^(.*?\.(?:jpg|jpeg|png|webp|heic))_\d+x\d+.*$/i);
  if (m) return m[1];
  m = s.match(/^(.*?\.(?:jpg|jpeg|png|webp|heic))_q\d+.*$/i);
  if (m) return m[1];
  m = s.match(/^(.*?\.(?:jpg|jpeg|png|webp|heic))_\.webp$/i);
  if (m) return m[1];
  return s;
}

/** 提取 URL 中 !!<组号>- 的数字组号 */
export function imgGroup(url) {
  const m = String(url || "").match(/!!(\d+)-/);
  return m ? m[1] : "";
}

/** 提取 /uploaded/iX/<卖家uid>/ 中的卖家 UID */
export function imgOwner(url) {
  const m = String(url || "").match(/\/uploaded\/i\d+\/(\d+)\//i);
  return m ? m[1] : "";
}

/** 校验单条 URL 是否为有效商品图并返回还原后的原图 URL；无效返回空串 */
function normalizeValidProductImageUrl(raw) {
  const src = String(raw || "").trim();
  if (!src) return "";
  if (src.includes("-tps-")) return "";
  if (src.includes("mtopupload")) return "";

  const full = imgFull(src);
  if (!/\.(?:jpg|jpeg|png|webp|heic)$/i.test(full)) return "";
  if (/TB\d[^/]*-\d+-\d+\.(?:png|jpg)$/i.test(full)) return "";

  const g = imgGroup(full);
  const looksLikeProductImg =
    /O1CN/i.test(full) || Boolean(imgOwner(full)) || (g !== "" && g !== "0");
  return looksLikeProductImg ? full : "";
}

/** 过滤站点装饰/占位图并还原原图、保序去重 */
export function cleanImageUrls(imgs) {
  const out = [];
  const seen = new Set();
  for (const raw of imgs || []) {
    const full = normalizeValidProductImageUrl(raw);
    if (!full) continue;
    if (!seen.has(full)) {
      seen.add(full);
      out.push(full);
    }
  }
  return out;
}

function mostFrequentKey(list, keyFn) {
  const counts = new Map();
  const firstIdx = new Map();
  list.forEach((u, idx) => {
    const key = keyFn(u);
    if (!key) return;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!firstIdx.has(key)) firstIdx.set(key, idx);
  });

  let bestKey = "";
  let bestCount = 0;
  for (const [key, count] of counts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount && bestKey !== "" && firstIdx.get(key) < firstIdx.get(bestKey))
    ) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey;
}

/**
 * 从候选图片列表中收敛出本商品主图：
 * 1. 先按非 0 的 !!<组号>- 聚类（优先 og:image 组号，次选出现最多的组）
 * 2. 若组聚类不足 2 张，降级按 /uploaded/iX/<卖家UID>/ 聚类，再不足则保留全部合法候选防误删
 * 3. 合法 og:image 永远排在首位
 */
export function pickMainImages(imgs, ogImage = "") {
  const candidates = cleanImageUrls(imgs);

  const ogRaw = String(ogImage || "").trim();
  const ogFull = ogRaw && ogRaw.includes("alicdn") ? normalizeValidProductImageUrl(ogRaw) : "";

  let anchorGroup = ogFull ? imgGroup(ogFull) : "";
  if (anchorGroup === "0") anchorGroup = "";
  if (!anchorGroup) {
    anchorGroup = mostFrequentKey(candidates, (u) => {
      const g = imgGroup(u);
      return g === "0" ? "" : g;
    });
  }

  let picked = anchorGroup ? candidates.filter((u) => imgGroup(u) === anchorGroup) : [];

  if (picked.length < 2) {
    let owner = ogFull ? imgOwner(ogFull) : "";
    if (!owner) owner = mostFrequentKey(candidates, imgOwner);
    const byOwner = owner ? candidates.filter((u) => imgOwner(u) === owner) : [];
    if (byOwner.length >= 2) {
      picked = byOwner;
    } else if (candidates.length > 0) {
      picked = candidates;
    } else {
      picked = [];
    }
  }

  if (ogFull) {
    picked = [ogFull, ...picked.filter((u) => u !== ogFull)];
  }
  return picked;
}
