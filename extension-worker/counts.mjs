/**
 * extension-worker/counts.mjs
 * 闲鱼页面浏览/想要计数纯函数解析（零外部依赖 ESM）
 * - 解析「999+人看过」「1.2万+人浏览」「38人想要」「浏览：1234」等写法
 * - 返回结构化 { value: number | null, approx_capped: boolean }
 * - 红线：解析失败或空文本必须返回 { value: null, approx_capped: false }，严禁返回 0
 */

export const BROWSE_KEYWORDS = ["人浏览", "人看过", "人围观", "次浏览", "浏览"];
export const WANT_KEYWORDS = ["人想要", "想要"];

const HEAD_NUM_RE = /([\d,]+(?:\.\d+)?)\s*(万)?\s*([+＋])?\s*$/;
const TAIL_NUM_RE = /^\s*[：:\s]*([\d,]+(?:\.\d+)?)\s*(万)?\s*([+＋])?/;

function parseMatch(match) {
  if (!match) return null;
  const numeric = Number.parseFloat(String(match[1]).replace(/,/g, ""));
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  const hasWan = Boolean(match[2]);
  const hasPlus = Boolean(match[3]);
  const value = hasWan ? Math.round(numeric * 10000) : Math.round(numeric);
  return {
    value,
    approx_capped: hasWan || hasPlus,
  };
}

/**
 * 在文本中按关键词优先级提取紧邻数字（支持前置「999+人看过」与后置「浏览：1234」）
 * @returns {{ value: number | null, approx_capped: boolean }}
 */
export function parseCountNear(text, words) {
  const s = typeof text === "string" ? text : "";
  if (!s.trim() || !Array.isArray(words) || words.length === 0) {
    return { value: null, approx_capped: false };
  }

  for (const w of words) {
    if (typeof w !== "string" || w === "") continue;
    let from = 0;
    for (;;) {
      const idx = s.indexOf(w, from);
      if (idx < 0) break;
      from = idx + w.length;

      // 1. 数字在关键词前面（如 999+人看过 / 1.2万+人浏览 / 12,345人浏览）
      const head = s.slice(Math.max(0, idx - 24), idx).replace(/[ \t]+$/, "");
      const mHead = head.match(HEAD_NUM_RE);
      const parsedHead = parseMatch(mHead);
      if (parsedHead !== null) return parsedHead;

      // 2. 数字在关键词后面（如 浏览：1234 / 想要 25 人）
      const tail = s.slice(idx + w.length, idx + w.length + 24);
      const mTail = tail.match(TAIL_NUM_RE);
      const parsedTail = parseMatch(mTail);
      if (parsedTail !== null) return parsedTail;
    }
  }

  return { value: null, approx_capped: false };
}

export function parseBrowseCount(text) {
  return parseCountNear(text, BROWSE_KEYWORDS);
}

export function parseWantCount(text) {
  return parseCountNear(text, WANT_KEYWORDS);
}

export const cntNear = parseCountNear;
