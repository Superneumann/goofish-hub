/**
 * extension-worker/dhash.mjs
 * 独立于 extension-worker/ 目录内的原生 64 位 dHash 算图模块（零外部依赖 ESM）
 * - 算法与 xianyu_follow_sell/backend/app/core/image.py 的 dhash() 严格对齐：
 *   1) BT.601 灰度：Math.round(0.299 * R + 0.587 * G + 0.114 * B)
 *   2) 缩放尺寸：9x8（宽 9、高 8，row-major）
 *   3) 相邻比较：left > right
 *   4) 位序：LSB-first（bits |= 1n << BigInt(idx)，idx = 0..63），输出 16 位小写 hex
 * - 护栏：仅允许 https://*.alicdn.com/* 匿名拉图（credentials: "omit", redirect: "error"）、
 *   concurrency <= 4、单张 AbortController 超时、整批预算熔断、LRU 缓存与严格 Fail-Open
 */

const DHASH_64_RE = /^[0-9a-f]{16}$/;
const ALICDN_HOST_RE = /^(?:[a-z0-9-]+\.)+alicdn\.com$/i;
const DECODABLE_THUMB_RE =
  /^(.*?\.(?:jpg|jpeg|png|webp|heic))(?:_\d+x\d+[^/]*|_q\d+[^/]*|_\.webp)$/i;
const DECODABLE_EXT_RE = /\.(?:jpg|jpeg|png|webp)$/i;
const ORIGIN_IMAGE_EXT_RE = /\.(?:jpg|jpeg|png|webp|heic)$/i;
const THUMB_SUFFIX_FOR_DHASH = "_220x220q75.jpg";

export const DHASH_WIDTH = 9;
export const DHASH_HEIGHT = 8;

const defaultFetch = (...args) => globalThis.fetch(...args);

/** 校验并归一 16 位小写 64-bit dHash；非法返回 null */
export function normalizeDhash(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return DHASH_64_RE.test(trimmed) ? trimmed : null;
}

/**
 * 纯像素数学层（Node.js 零 DOM 依赖可直接单测）
 * 接收 9x8 RGBA 像素数组（长度 288），按与 Python 侧对齐的规则计算 16 位小写 hex dHash。
 */
export function computeDhashFromRgba(rgbaPixels, width = DHASH_WIDTH, height = DHASH_HEIGHT) {
  if (width !== DHASH_WIDTH || height !== DHASH_HEIGHT) return null;
  if (!rgbaPixels || typeof rgbaPixels.length !== "number") return null;
  const expectedLen = width * height * 4;
  if (rgbaPixels.length !== expectedLen) return null;

  const pixelCount = width * height;
  const gray = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    const r = rgbaPixels[offset];
    const g = rgbaPixels[offset + 1];
    const b = rgbaPixels[offset + 2];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      return null;
    }
    const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    gray[i] = luma < 0 ? 0 : luma > 255 ? 255 : luma;
  }

  let bits = 0n;
  let idx = 0n;
  for (let row = 0; row < height; row += 1) {
    const rowBase = row * width;
    for (let col = 0; col < height; col += 1) {
      if (gray[rowBase + col] > gray[rowBase + col + 1]) {
        bits |= 1n << idx;
      }
      idx += 1n;
    }
  }
  return bits.toString(16).padStart(16, "0");
}

function parseSafeAlicdnUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return null;

  let candidate = trimmed;
  if (candidate.startsWith("//")) {
    candidate = `https:${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.port !== "") {
    return null;
  }
  if (!ALICDN_HOST_RE.test(parsed.hostname)) {
    return null;
  }

  const pathname = parsed.pathname || "";
  if (!pathname || pathname.includes("-tps-") || pathname.includes("mtopupload")) {
    return null;
  }

  return `https://${parsed.hostname.toLowerCase()}${pathname}`;
}

function toThumbFetchUrl(safeUrl, { preferExistingThumb = false } = {}) {
  if (!safeUrl) return null;

  // 若本身已是阿里 CDN 缩略图变体且以 Chrome 可直接解码格式结尾（例如 .heic_220x10000Q90.jpg）
  const thumbMatch = safeUrl.match(DECODABLE_THUMB_RE);
  if (thumbMatch) {
    if (DECODABLE_EXT_RE.test(safeUrl)) {
      return safeUrl;
    }
    // 缩略后缀本身不可直接解码（如非标准尾部）时回退原图基址再拼接安全 JPEG 缩略后缀
    const baseImg = thumbMatch[1];
    if (ORIGIN_IMAGE_EXT_RE.test(baseImg)) {
      return `${baseImg}${THUMB_SUFFIX_FOR_DHASH}`;
    }
    return null;
  }

  if (preferExistingThumb) {
    return null;
  }

  if (ORIGIN_IMAGE_EXT_RE.test(safeUrl)) {
    return `${safeUrl}${THUMB_SUFFIX_FOR_DHASH}`;
  }
  return null;
}

/**
 * 为 dHash 拉图挑选安全、低带宽且 Chrome Windows 可解码的阿里 CDN 缩略图 URL。
 * 绝不修改调用方原商品对象里的规范化图片 URL。
 */
export function selectCoverFetchUrl(rawCoverUrl, normalizedCoverUrl = "") {
  const safeRaw = parseSafeAlicdnUrl(rawCoverUrl);
  // 1. 优先复用原始 URL 中已含可解码缩略后缀的变体（避免 .heic 原图与 2MB 大图）
  if (safeRaw) {
    const existingThumb = toThumbFetchUrl(safeRaw, { preferExistingThumb: true });
    if (existingThumb) return existingThumb;
  }

  // 2. 次选原始 URL 或规范化原图 URL，统一拼接轻量 JPEG 缩略后缀
  if (safeRaw) {
    const derivedFromRaw = toThumbFetchUrl(safeRaw, { preferExistingThumb: false });
    if (derivedFromRaw) return derivedFromRaw;
  }

  const safeNorm = parseSafeAlicdnUrl(normalizedCoverUrl);
  if (safeNorm) {
    return toThumbFetchUrl(safeNorm, { preferExistingThumb: false });
  }

  return null;
}

function extractFirstCoverUrl(entry) {
  if (!entry) return "";
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) {
    for (const u of entry) {
      if (typeof u === "string" && u.trim() !== "") return u.trim();
    }
    return "";
  }
  if (typeof entry !== "object") return "";

  const direct = [entry.ogImage, entry.picUrl, entry.cover_url, entry.coverUrl, entry.pic];
  for (const cand of direct) {
    if (typeof cand === "string" && cand.trim() !== "") return cand.trim();
  }
  if (entry.picInfo && typeof entry.picInfo.picUrl === "string" && entry.picInfo.picUrl.trim() !== "") {
    return entry.picInfo.picUrl.trim();
  }
  if (Array.isArray(entry.images)) {
    for (const u of entry.images) {
      if (typeof u === "string" && u.trim() !== "") return u.trim();
    }
  }
  return "";
}

function lookupRawEntry(rawItemsById, itemId) {
  if (!rawItemsById || !itemId) return null;
  if (rawItemsById instanceof Map) {
    return rawItemsById.get(itemId) ?? null;
  }
  if (typeof rawItemsById === "object" && Object.prototype.hasOwnProperty.call(rawItemsById, itemId)) {
    return rawItemsById[itemId];
  }
  return null;
}

/**
 * MV3 Service Worker 异步算图与防拖垮护栏层
 */
export function createCoverDhasher({
  fetchImpl,
  createImageBitmapImpl,
  OffscreenCanvasImpl,
  maxCacheSize = 500,
  concurrency = 4,
  itemTimeoutMs = 2500,
  batchBudgetMs = 5000,
  nowFn = () => Date.now(),
} = {}) {
  const safeFetch = typeof fetchImpl === "function" ? fetchImpl : defaultFetch;
  const resolveCreateImageBitmap = () => {
    if (typeof createImageBitmapImpl === "function") return createImageBitmapImpl;
    if (typeof globalThis.createImageBitmap === "function") {
      return (...args) => globalThis.createImageBitmap(...args);
    }
    return null;
  };
  const resolveOffscreenCanvas = () => {
    if (typeof OffscreenCanvasImpl === "function") return OffscreenCanvasImpl;
    if (typeof globalThis.OffscreenCanvas === "function") return globalThis.OffscreenCanvas;
    return null;
  };

  const cacheLimit = Number.isInteger(maxCacheSize) && maxCacheSize > 0 ? maxCacheSize : 500;
  const maxConcurrency = Number.isInteger(concurrency) && concurrency > 0 ? Math.min(concurrency, 4) : 4;
  const defaultItemTimeout = Number.isFinite(itemTimeoutMs) && itemTimeoutMs > 0 ? itemTimeoutMs : 2500;
  const defaultBatchBudget = Number.isFinite(batchBudgetMs) && batchBudgetMs > 0 ? batchBudgetMs : 5000;

  const lruCache = new Map();

  function cacheGet(key) {
    if (!lruCache.has(key)) return null;
    const val = lruCache.get(key);
    lruCache.delete(key);
    lruCache.set(key, val);
    return val;
  }

  function cacheSet(key, val) {
    if (lruCache.has(key)) {
      lruCache.delete(key);
    } else if (lruCache.size >= cacheLimit) {
      const oldestKey = lruCache.keys().next().value;
      if (oldestKey !== undefined) lruCache.delete(oldestKey);
    }
    lruCache.set(key, val);
  }

  async function fetchAndHashUrl(fetchUrl, timeoutMs) {
    const safeUrl = parseSafeAlicdnUrl(fetchUrl);
    if (!safeUrl) return null;

    const createBitmap = resolveCreateImageBitmap();
    const CanvasCtor = resolveOffscreenCanvas();
    if (!createBitmap || !CanvasCtor) return null;

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    let timedOut = false;
    const waitMs = Math.max(1, Math.trunc(timeoutMs));

    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          controller?.abort?.();
        } catch {
          // ignore abort errors
        }
        resolve(null);
      }, waitMs);
    });

    const workPromise = (async () => {
      let bitmap = null;
      try {
        const res = await safeFetch(safeUrl, {
          method: "GET",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "error",
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (timedOut || !res || res.status !== 200 || typeof res.blob !== "function") {
          return null;
        }
        const blob = await res.blob();
        if (timedOut || !blob) return null;

        bitmap = await createBitmap(blob);
        if (timedOut || !bitmap) return null;

        const canvas = new CanvasCtor(DHASH_WIDTH, DHASH_HEIGHT);
        const ctx =
          canvas.getContext("2d", { willReadFrequently: true }) || canvas.getContext("2d");
        if (!ctx) return null;

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(bitmap, 0, 0, DHASH_WIDTH, DHASH_HEIGHT);
        const imageData = ctx.getImageData(0, 0, DHASH_WIDTH, DHASH_HEIGHT);
        return computeDhashFromRgba(imageData?.data, DHASH_WIDTH, DHASH_HEIGHT);
      } catch {
        return null;
      } finally {
        try {
          bitmap?.close?.();
        } catch {
          // ignore bitmap release errors
        }
      }
    })();

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * 批量补全 items[].cover_dhash（并发限流 + 总预算 + LRU 缓存 + 严格 Fail-Open）
   */
  async function enrichItemsWithDhash(items, rawItemsById = null, { setNullOnMissing = true } = {}) {
    if (!Array.isArray(items) || items.length === 0) return items;

    const createBitmap = resolveCreateImageBitmap();
    const CanvasCtor = resolveOffscreenCanvas();
    const canDecodeInEnv = Boolean(createBitmap && CanvasCtor);

    const pending = [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;

      const existing = normalizeDhash(item.cover_dhash);
      if (existing !== null) {
        item.cover_dhash = existing;
        continue;
      }

      const itemId = typeof item.item_id === "string" ? item.item_id.trim() : "";
      const rawEntry = lookupRawEntry(rawItemsById, itemId);
      const rawCover = extractFirstCoverUrl(rawEntry);
      const normalizedCover = extractFirstCoverUrl(item);
      const fetchUrl = selectCoverFetchUrl(rawCover, normalizedCover);

      if (!fetchUrl) {
        if (setNullOnMissing) item.cover_dhash = null;
        continue;
      }

      const cacheKey = `${itemId}\0${fetchUrl}`;
      const cached = cacheGet(cacheKey);
      if (cached !== null) {
        item.cover_dhash = cached;
        continue;
      }

      if (!canDecodeInEnv) {
        if (setNullOnMissing) item.cover_dhash = null;
        continue;
      }

      if (setNullOnMissing) {
        item.cover_dhash = null;
      }
      pending.push({ item, fetchUrl, cacheKey });
    }

    if (pending.length === 0) return items;

    const deadline = nowFn() + defaultBatchBudget;
    let cursor = 0;

    async function worker() {
      while (cursor < pending.length) {
        const remaining = deadline - nowFn();
        if (remaining <= 0) break;

        const job = pending[cursor];
        cursor += 1;

        const cachedAgain = cacheGet(job.cacheKey);
        if (cachedAgain !== null) {
          job.item.cover_dhash = cachedAgain;
          continue;
        }

        const timeoutMs = Math.min(defaultItemTimeout, remaining);
        const hash = await fetchAndHashUrl(job.fetchUrl, timeoutMs);
        if (hash !== null) {
          cacheSet(job.cacheKey, hash);
          job.item.cover_dhash = hash;
        } else if (setNullOnMissing) {
          job.item.cover_dhash = null;
        }
      }
    }

    const workerCount = Math.min(maxConcurrency, pending.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return items;
  }

  return {
    enrichItemsWithDhash,
    fetchAndHashUrl,
    getCacheSize: () => lruCache.size,
    clearCache: () => lruCache.clear(),
  };
}
