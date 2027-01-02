// ============================================================================
// Synced from D:\projects\kits\log-kit\src\logger.mjs
// 请勿在下游项目直接修改此文件；通用能力改进请回流 log-kit 后重新同步。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_NOTIFY_LEVELS = new Set(['error', 'fatal']);
const DEFAULT_MAX_INCIDENTS = 200;
const DEFAULT_RETENTION_DAYS = 30;
const MAX_REDACT_DEPTH = 6;
const MAX_JSONL_LINE_BYTES = 4096;
const MAX_KEY_NORMALIZE_LEN = 256;
const WARN_THROTTLE_MS = 30_000;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const APPEND_RETRY_DELAYS_MS = [15, 40, 80];
const JSONL_DATE_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const FILE_WRITE_CHAINS_SYMBOL = Symbol.for('log-kit.fileWriteChains');

const BENIGN_KEY_RE = /^(?:(?:input|output|prompt|completion|cache[_-]?read|cache[_-]?creation|cached|total|max)[_-]?tokens?|tokens?[_-]?(?:count|usage|used|limit|budget)|author|keywords?)$/i;
const SENSITIVE_KEY_RE = /(?:^|[_-])(?:password|passwd|pwd|passphrase|secret|cookies?|webhook|credentials?|authorization|proxy[_-]?auth(?:orization)?|api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|session[_-]?id|x[_-]?auth|(?:auth|access|refresh|id|bearer|csrf)[_-]?token)(?:$|[_-])|(?:^|_)token$|(?:^|[_-])webhook(?:url)?$/i;

const SENSITIVE_KV_KEY_PATTERN = '(?:(?:proxy[_-]?)?authorization|set[_-]?cookie|cookies?|webhook(?:[_-]?url)?|password|passwd|passphrase|secret(?:[_-]?key)?|credentials?|api[_-]?key|apikey|access[_-]?key|private[_-]?key|session[_-]?id|x[_-]?auth(?:[_-]?token)?|(?:auth|access|refresh|id|bearer|csrf|bot|oauth|session)[_-]?token|(?<![a-zA-Z0-9])(?:token|pwd|key))';
const DOUBLE_QUOTED_KV_RE = new RegExp(`(${SENSITIVE_KV_KEY_PATTERN}["']?\\s*[=:]\\s*")([^"\\\\]*(?:\\\\.[^"\\\\]*)*)(")`, 'gi');
const SINGLE_QUOTED_KV_RE = new RegExp(`(${SENSITIVE_KV_KEY_PATTERN}["']?\\s*[=:]\\s*')([^'\\\\]*(?:\\\\.[^'\\\\]*)*)(')`, 'gi');
const DIGEST_PARAM_PATTERN = '[a-zA-Z0-9_-]+[ \\t]*=[ \\t]*(?:"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*(?:"|(?=\\r|\\n|$))|\'(?:\\\\[^\\r\\n]|[^\'\\\\\\r\\n])*(?:\'|(?=\\r|\\n|$))|[^\\s,;\'"`}\\]]+)';
const DIGEST_AUTH_HEADER_RE = new RegExp(`((?:^|[\\s,;({[])(?:proxy[_-]?)?authorization[ \\t]*:[ \\t]*Digest[ \\t]+)${DIGEST_PARAM_PATTERN}(?:[ \\t]*,[ \\t]*${DIGEST_PARAM_PATTERN})*`, 'gi');
const AUTH_HEADER_RE = /((?:^|[\s,;({[])(?:proxy[_-]?)?authorization\s*:\s*(?:(?:Bearer|Basic|Digest|Token)\s+)?)([^\s,;'"`}\]]+)/gi;
const COOKIE_HEADER_RE = /((?:^|[\s,;({[])(?:set[_-]?)?cookie\s*:\s*)([^\r\n'"`}]+)/gi;
const UNQUOTED_KV_RE = new RegExp(`(${SENSITIVE_KV_KEY_PATTERN}\\s*[=:]\\s*)(?!(?:Bearer|Basic|Digest|Token)\\s+\\*\\*\\*(?:$|[\\s&,;'"\`}\\]\\r\\n]))([^\\s&,;'"\`}\\]\\r\\n]+)`, 'gi');
const WEBHOOK_PATH_HINT_RE = /(?:webhooks?|hooks?)\//i;

export function safeSlice(value, maxUnits) {
  const str = typeof value === 'string' ? value : safeToString(value);
  if (!Number.isFinite(maxUnits) || maxUnits <= 0) return '';
  const limit = Math.floor(maxUnits);
  if (str.length <= limit) return str;
  let end = limit;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    end -= 1;
  }
  return str.slice(0, end);
}

function toKeyString(key) {
  if (typeof key === 'string') return key;
  if (key === null || key === undefined) return '';
  try {
    return String(key);
  } catch {
    return '';
  }
}

export function normalizeKeySegments(key) {
  const raw = toKeyString(key).trim();
  if (!raw) return '';
  const str = raw.length > MAX_KEY_NORMALIZE_LEN ? safeSlice(raw, MAX_KEY_NORMALIZE_LEN) : raw;
  let out = '';
  let prevType = 0; // 0: sep/other, 1: lower/digit, 2: upper
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 45 || code === 95) {
      if (out.length > 0 && out.charCodeAt(out.length - 1) !== 95) {
        out += '_';
      }
      prevType = 0;
      continue;
    }
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isUpper) {
      const nextCode = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      const nextIsLower = nextCode >= 97 && nextCode <= 122;
      if (prevType === 1 || (prevType === 2 && nextIsLower)) {
        if (out.length > 0 && out.charCodeAt(out.length - 1) !== 95) {
          out += '_';
        }
      }
      out += String.fromCharCode(code + 32);
      prevType = 2;
    } else {
      out += str[i];
      prevType = (isLower || isDigit) ? 1 : 0;
    }
  }
  if (out.length > 0 && out.charCodeAt(out.length - 1) === 95) {
    out = out.slice(0, -1);
  }
  return out;
}

function isSensitiveKey(rawKey) {
  const normalized = normalizeKeySegments(rawKey);
  if (!normalized) return false;
  if (BENIGN_KEY_RE.test(normalized)) return false;
  return SENSITIVE_KEY_RE.test(normalized);
}

function safeToString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object') {
    try {
      if (value instanceof Error) {
        return typeof value.message === 'string' && value.message ? value.message : (value.name || 'Error');
      }
      const proto = Object.getPrototypeOf(value);
      if (proto && typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
        return String(value);
      }
      return JSON.stringify(redactValue(value));
    } catch {
      try {
        return Object.prototype.toString.call(value);
      } catch {
        return '[Unserializable]';
      }
    }
  }
  try {
    return String(value);
  } catch {
    return '[Unserializable]';
  }
}

function isSchemeChar(code) {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 43
    || code === 45
    || code === 46
  );
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function redactUrlCredentials(str) {
  if (!str.includes('://')) return str;
  let out = '';
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < str.length) {
    const idx = str.indexOf('://', searchFrom);
    if (idx === -1) break;
    let schemeStart = idx;
    const minStart = Math.max(cursor, idx - 20);
    while (schemeStart > minStart && isSchemeChar(str.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < idx && !isAsciiAlpha(str.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    const authStart = idx + 3;
    if (schemeStart < idx) {
      let p = authStart;
      let atPos = -1;
      while (p < str.length) {
        const ch = str.charCodeAt(p);
        if (ch === 64) {
          atPos = p;
          break;
        }
        if (ch === 47 || ch <= 32 || ch === 0xA0) {
          break;
        }
        p += 1;
      }
      if (atPos > authStart) {
        out += `${str.slice(cursor, authStart)}***:***@`;
        cursor = atPos + 1;
        searchFrom = cursor;
        continue;
      }
    }
    searchFrom = authStart;
  }
  if (cursor === 0) return str;
  return out + str.slice(cursor);
}

export function redactString(value) {
  let text = safeToString(value);
  if (text.includes('://')) {
    text = redactUrlCredentials(text);
    if (WEBHOOK_PATH_HINT_RE.test(text)) {
      text = text.replace(
        /(https?:\/\/[^\s'"`]*\/(?:webhooks?|hooks?)\/)(?!(?:send|notify)(?:[?#\s'"`]|$))([^\s?&#'"`]+)/gi,
        '$1***'
      );
    }
  }
  return text
    .replace(DOUBLE_QUOTED_KV_RE, '$1***$3')
    .replace(SINGLE_QUOTED_KV_RE, '$1***$3')
    .replace(DIGEST_AUTH_HEADER_RE, '$1***')
    .replace(AUTH_HEADER_RE, '$1***')
    .replace(COOKIE_HEADER_RE, '$1***')
    .replace(/\b((?:Bearer|Basic)\s+)[^\s,;'"`]+/gi, '$1***')
    .replace(UNQUOTED_KV_RE, '$1***');
}

function redactValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (value instanceof RegExp) {
      return redactString(value.toString());
    }
    if (value instanceof Error) {
      const errOut = {
        name: redactString(value.name || 'Error'),
        message: redactString(value.message || '')
      };
      try {
        if (value.code !== undefined && value.code !== null) {
          errOut.code = redactValue(value.code, seen, depth + 1);
        }
      } catch {
        errOut.code = '[UNREADABLE]';
      }
      try {
        if (typeof value.stack === 'string' && value.stack) {
          errOut.stack = redactString(value.stack);
        }
      } catch {}
      try {
        if (value.cause !== undefined) {
          errOut.cause = redactValue(value.cause, seen, depth + 1);
        }
      } catch {}
      for (const k of Object.keys(value)) {
        if (k === 'name' || k === 'message' || k === 'code' || k === 'stack' || k === 'cause') continue;
        try {
          errOut[k] = isSensitiveKey(k) ? '[REDACTED]' : redactValue(value[k], seen, depth + 1);
        } catch {
          errOut[k] = '[UNREADABLE]';
        }
      }
      return errOut;
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen, depth + 1));
    }
    const out = {};
    for (const k of Object.keys(value)) {
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        try {
          out[k] = redactValue(value[k], seen, depth + 1);
        } catch {
          out[k] = '[UNREADABLE]';
        }
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const fileWriteChains = globalThis[FILE_WRITE_CHAINS_SYMBOL] instanceof Map
  ? globalThis[FILE_WRITE_CHAINS_SYMBOL]
  : (globalThis[FILE_WRITE_CHAINS_SYMBOL] = new Map());

function normalizeFileKey(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function enqueueFileWrite(filePath, task) {
  const key = normalizeFileKey(filePath);
  const prev = fileWriteChains.get(key) || Promise.resolve();
  const next = prev.then(() => task());
  const tail = next.catch(() => {}).finally(() => {
    if (fileWriteChains.get(key) === tail) {
      fileWriteChains.delete(key);
    }
  });
  fileWriteChains.set(key, tail);
  return next;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let syncSleepArray = null;
function sleepSync(ms) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) return;
  try {
    if (!syncSleepArray && typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object' && typeof Atomics.wait === 'function') {
      syncSleepArray = new Int32Array(new SharedArrayBuffer(4));
    }
    if (syncSleepArray) {
      Atomics.wait(syncSleepArray, 0, 0, delay);
      return;
    }
  } catch {}
  const until = Date.now() + delay;
  while (Date.now() < until) {
    // fallback spin if Atomics.wait is unavailable
  }
}

function appendFileSyncWithRetry(filePath, line, options = null) {
  const dir = path.dirname(filePath);
  const deadlineMs = options && Number.isFinite(options.deadlineMs) ? options.deadlineMs : Infinity;
  let lastError = null;
  for (let attempt = 0; attempt <= APPEND_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(filePath, line, 'utf8');
      return;
    } catch (err) {
      lastError = err;
      const code = err && err.code;
      if (!RETRYABLE_FS_CODES.has(code) || attempt === APPEND_RETRY_DELAYS_MS.length) {
        throw err;
      }
      let delay = APPEND_RETRY_DELAYS_MS[attempt];
      if (Number.isFinite(deadlineMs)) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          throw err;
        }
        delay = Math.min(delay, remainingMs);
      }
      sleepSync(delay);
    }
  }
  throw lastError;
}

async function appendFileWithRetry(filePath, line, hooks = null) {
  const dir = path.dirname(filePath);
  let lastError = null;
  for (let attempt = 0; attempt <= APPEND_RETRY_DELAYS_MS.length; attempt += 1) {
    if (hooks && hooks.isCancelled && hooks.isCancelled()) {
      return;
    }
    if (hooks && hooks.onAttemptStart) {
      hooks.onAttemptStart();
    }
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      if (hooks && hooks.isCancelled && hooks.isCancelled()) {
        return;
      }
      await fs.promises.appendFile(filePath, line, 'utf8');
      if (hooks && hooks.onWritten) {
        hooks.onWritten();
      }
      return;
    } catch (err) {
      lastError = err;
      if (hooks && hooks.isCancelled && hooks.isCancelled()) {
        return;
      }
      const code = err && err.code;
      if (!RETRYABLE_FS_CODES.has(code) || attempt === APPEND_RETRY_DELAYS_MS.length) {
        throw err;
      }
      if (hooks && hooks.onBackoffStart) {
        hooks.onBackoffStart();
      }
      await sleep(APPEND_RETRY_DELAYS_MS[attempt]);
      if (hooks && hooks.isCancelled && hooks.isCancelled()) {
        return;
      }
    }
  }
  throw lastError;
}

function truncateStringsDeep(value, maxStrLen) {
  if (typeof value === 'string') {
    return value.length > maxStrLen ? `${safeSlice(value, maxStrLen)}...` : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 16).map((item) => truncateStringsDeep(item, maxStrLen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = truncateStringsDeep(v, maxStrLen);
  }
  return out;
}

function trimObjectKeys(obj, keepCount) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const entries = Object.entries(obj);
  if (entries.length <= keepCount) return obj;
  const out = {};
  for (let i = 0; i < keepCount; i += 1) {
    const [k, v] = entries[i];
    out[k] = v;
  }
  return out;
}

function serializeBoundedJsonlLine(record, maxBytes = MAX_JSONL_LINE_BYTES) {
  let line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;

  const trimmed = { ...record, _truncated: true };

  for (const strLimit of [256, 128, 64, 24]) {
    if (trimmed.meta !== undefined) trimmed.meta = truncateStringsDeep(trimmed.meta, strLimit);
    if (trimmed.fields !== undefined) trimmed.fields = truncateStringsDeep(trimmed.fields, strLimit);
    if (trimmed.timings !== undefined) trimmed.timings = truncateStringsDeep(trimmed.timings, strLimit);
    line = `${JSON.stringify(trimmed)}\n`;
    if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;
  }

  for (const keyLimit of [16, 8, 4, 2, 0]) {
    if (trimmed.meta !== undefined) {
      if (keyLimit === 0) delete trimmed.meta;
      else trimmed.meta = trimObjectKeys(trimmed.meta, keyLimit);
    }
    line = `${JSON.stringify(trimmed)}\n`;
    if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;
  }

  for (const keyLimit of [8, 4, 0]) {
    if (trimmed.fields !== undefined) {
      if (keyLimit === 0) delete trimmed.fields;
      else trimmed.fields = trimObjectKeys(trimmed.fields, keyLimit);
    }
    if (trimmed.timings !== undefined) {
      if (keyLimit === 0) delete trimmed.timings;
      else trimmed.timings = trimObjectKeys(trimmed.timings, keyLimit);
    }
    line = `${JSON.stringify(trimmed)}\n`;
    if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;
  }

  for (const field of ['errorMessage', 'message', 'action', 'op', 'module', 'code', 'traceId', 'itemId', 'errorCode', 'errorType']) {
    if (typeof trimmed[field] === 'string' && trimmed[field].length > 64) {
      trimmed[field] = `${safeSlice(trimmed[field], 64)}...`;
    }
  }
  line = `${JSON.stringify(trimmed)}\n`;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;

  const minimal = {
    v: trimmed.v ?? 1,
    at: trimmed.at,
    project: safeSlice(String(trimmed.project || 'app'), 64),
    ...(trimmed.level !== undefined ? { level: safeSlice(String(trimmed.level), 32) } : {}),
    ...(trimmed.module !== undefined ? { module: safeSlice(String(trimmed.module), 64) } : {}),
    ...(trimmed.code !== undefined ? { code: safeSlice(String(trimmed.code), 64) } : {}),
    ...(trimmed.message !== undefined ? { message: safeSlice(String(trimmed.message), 64) } : {}),
    ...(trimmed.op !== undefined ? { op: safeSlice(String(trimmed.op), 64) } : {}),
    ...(trimmed.ok !== undefined ? { ok: Boolean(trimmed.ok) } : {}),
    ...(trimmed.action !== undefined ? { action: safeSlice(String(trimmed.action), 64) } : {}),
    _truncated: true
  };
  return `${JSON.stringify(minimal)}\n`;
}

const incidentLocks = new Set();

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  fs.writeFileSync(tmpPath, content, 'utf8');
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastError = err;
      if (!err || (err.code !== 'EPERM' && err.code !== 'EBUSY')) break;
      if (attempt < 4) {
        sleepSync(20 * (attempt + 1));
      }
    }
  }
  try { fs.unlinkSync(tmpPath); } catch {}
  throw lastError;
}

function parseIncidentBlocks(content) {
  const headingIndex = content.indexOf('\n### ');
  if (headingIndex === -1) {
    const startsWithHeading = content.startsWith('### ');
    if (!startsWithHeading) {
      return { preamble: content.trimEnd(), blocks: [] };
    }
    const rawBlocks = content.split(/\n(?=### )/).map((b) => b.trim()).filter(Boolean);
    return { preamble: '', blocks: rawBlocks };
  }
  const preamble = content.slice(0, headingIndex).trimEnd();
  const body = content.slice(headingIndex + 1);
  const blocks = body.split(/\n(?=### )/).map((b) => b.trim()).filter(Boolean);
  return { preamble, blocks };
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function localMonthKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function resolveChannelFilePath(option, logDir, prefix, monthKey) {
  if (option === false) return '';
  if (option === undefined || option === null || option === '') {
    return logDir ? path.join(logDir, `${prefix}-${monthKey}.jsonl`) : '';
  }
  const raw = String(option).replace(/\{YYYY-MM\}/g, monthKey);
  return path.resolve(raw);
}

function getByPath(target, fieldPath) {
  if (typeof fieldPath !== 'string' || fieldPath === '') return undefined;
  let cur = target;
  for (const seg of fieldPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function evaluateRequiredFields(target, requiredFields) {
  const paths = [];
  for (const item of Array.isArray(requiredFields) ? requiredFields : []) {
    if (typeof item === 'string' && item !== '' && !paths.includes(item)) {
      paths.push(item);
    }
  }
  const checked = paths.length;
  let hit = 0;
  const missing = [];
  for (const fieldPath of paths) {
    const val = getByPath(target, fieldPath);
    if (val !== undefined && val !== null && val !== '') {
      hit += 1;
    } else {
      missing.push(fieldPath);
    }
  }
  const hitRate = checked === 0 ? 0 : Number((hit / checked).toFixed(4));
  return { checked, hit, missing, hitRate };
}

function redactErrorInfo(err) {
  const source = err && typeof err === 'object' ? err : null;
  let rawType = typeof err;
  let rawCode = '';
  let rawMessage = err;
  if (source) {
    try {
      const proto = Object.getPrototypeOf(source);
      const ctorName = proto && source.constructor && typeof source.constructor.name === 'string'
        ? source.constructor.name
        : '';
      rawType = source.name || ctorName || 'Error';
    } catch {
      rawType = 'Error';
    }
    try {
      rawCode = source.code !== undefined && source.code !== null ? source.code : '';
    } catch {
      rawCode = '';
    }
    try {
      rawMessage = source.message !== undefined ? source.message : source;
    } catch {
      rawMessage = '';
    }
  }
  return {
    errorType: normalizeInline(redactString(rawType), 300),
    errorCode: normalizeInline(redactString(rawCode), 300),
    errorMessage: normalizeInline(redactString(rawMessage ?? ''), 300)
  };
}

function normalizeInline(value, maxLen = 200) {
  const text = safeToString(value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${safeSlice(text, maxLen)}...` : text;
}

function buildFingerprint(moduleName, code, message) {
  const normalized = safeToString(message)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4,}\b/g, '<num>');
  const normMsg = normalized.length > 80 ? `${safeSlice(normalized, 80)}...` : normalized;
  return `${safeToString(moduleName || 'app').trim()}|${safeToString(code || 'ERROR').trim()}|${normMsg}`
    .replace(/-->/g, '--');
}

function formatIncidentBlock({ fingerprint, moduleName, code, message, count, firstAt, lastAt, timings, meta }) {
  const metaText = meta && typeof meta === 'object' && Object.keys(meta).length > 0
    ? JSON.stringify(meta)
    : '';
  const timingText = timings && typeof timings === 'object' && Object.keys(timings).length > 0
    ? JSON.stringify(timings)
    : '';
  const lines = [
    `### [${code}] ${moduleName}（次数：${count}）`,
    `<!-- fp:${fingerprint} -->`,
    `- **最近发生**：${lastAt}`,
    `- **首次发生**：${firstAt}`,
    `- **错误摘要**：${message || '-'}`
  ];
  if (timingText) lines.push(`- **耗时数据**：\`${timingText}\``);
  if (metaText) lines.push(`- **上下文**：\`${normalizeInline(metaText, 240)}\``);
  return lines.join('\n');
}

function upsertIncidentMarkdown(filePath, entry, { maxIncidents = DEFAULT_MAX_INCIDENTS } = {}) {
  const lockKey = path.resolve(filePath);
  if (incidentLocks.has(lockKey)) {
    throw new Error(`incident markdown busy: ${lockKey}`);
  }
  incidentLocks.add(lockKey);
  try {
    const header = '# 运行故障溯源记录\n\n> 由 `log-kit` 自动去重维护，便于 AI 快速定位高频异常。\n';
    let content = '';
    try {
      if (fs.existsSync(filePath)) {
        content = fs.readFileSync(filePath, 'utf8');
      }
    } catch {
      content = '';
    }
    if (!content.trim()) {
      content = header;
    }

    const parsed = parseIncidentBlocks(content);
    const preamble = parsed.preamble || header.trimEnd();
    const marker = `<!-- fp:${entry.fingerprint} -->`;
    const existingIdx = parsed.blocks.findIndex((block) => block.includes(marker));
    const limit = Number.isInteger(maxIncidents) && maxIncidents > 0 ? maxIncidents : 0;

    let updated = false;
    let count = 1;
    let nextBlocks;

    if (existingIdx !== -1) {
      const oldBlock = parsed.blocks[existingIdx];
      const countMatch = oldBlock.match(/（次数：(\d+)）/);
      const firstMatch = oldBlock.match(/- \*\*首次发生\*\*：([^\r\n]+)/);
      const prevCount = countMatch ? Number(countMatch[1]) : 1;
      const firstAt = firstMatch ? firstMatch[1].trim() : entry.at;
      count = prevCount + 1;
      updated = true;
      const rebuilt = formatIncidentBlock({
        ...entry,
        count,
        firstAt,
        lastAt: entry.at
      });
      nextBlocks = [rebuilt, ...parsed.blocks.filter((_, idx) => idx !== existingIdx)];
    } else {
      const newBlock = formatIncidentBlock({
        ...entry,
        count: 1,
        firstAt: entry.at,
        lastAt: entry.at
      });
      nextBlocks = [newBlock, ...parsed.blocks];
    }

    if (limit > 0 && nextBlocks.length > limit) {
      nextBlocks = nextBlocks.slice(0, limit);
    }

    const nextContent = nextBlocks.length > 0
      ? `${preamble}\n\n${nextBlocks.join('\n\n')}\n`
      : `${preamble}\n`;
    writeFileAtomic(filePath, nextContent);
    return { updated, count };
  } finally {
    incidentLocks.delete(lockKey);
  }
}

function cleanupExpiredJsonlLogs(logDir, retentionDays, nowDate) {
  if (!logDir || !Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  let entries;
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return 0;
  }
  const cutoff = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  cutoff.setDate(cutoff.getDate() - Math.floor(retentionDays));
  let removed = 0;
  for (const name of entries) {
    const m = JSONL_DATE_FILE_RE.exec(name);
    if (!m) continue;
    const fileDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (fileDate < cutoff) {
      try {
        fs.unlinkSync(path.join(logDir, name));
        removed += 1;
      } catch {}
    }
  }
  return removed;
}

export function createOpsLogger(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const project = redactString(safeToString(opts.project || 'app')).trim() || 'app';
  const logDir = opts.logDir ? path.resolve(safeToString(opts.logDir)) : '';
  const incidentsFile = opts.incidentsFile
    ? path.resolve(safeToString(opts.incidentsFile))
    : (logDir ? path.join(logDir, 'incidents.md') : '');
  const notifier = opts.notifier || null;
  const notifyLevels = new Set(
    Array.isArray(opts.notifyLevels) && opts.notifyLevels.length > 0
      ? opts.notifyLevels.map((item) => safeToString(item).toLowerCase())
      : [...DEFAULT_NOTIFY_LEVELS]
  );

  const maxIncidents = opts.maxIncidents !== undefined
    ? Number(opts.maxIncidents)
    : DEFAULT_MAX_INCIDENTS;
  const retentionDays = opts.retentionDays !== undefined
    ? Number(opts.retentionDays)
    : DEFAULT_RETENTION_DAYS;
  let lastCleanupDateKey = '';

  function writeJsonl(record, dateObj) {
    if (!logDir) return false;
    try {
      const dateKey = localDateKey(dateObj);
      const filePath = path.join(logDir, `${dateKey}.jsonl`);
      const line = serializeBoundedJsonlLine(record);
      appendFileSyncWithRetry(filePath, line);
      if (retentionDays > 0 && dateKey !== lastCleanupDateKey) {
        cleanupExpiredJsonlLogs(logDir, retentionDays, dateObj);
        lastCleanupDateKey = dateKey;
      }
      return true;
    } catch {
      return false;
    }
  }

  const maxQueueSize = opts.maxQueueSize !== undefined
    ? Number(opts.maxQueueSize)
    : 1000;
  const telemetryFileOption = opts.telemetryFile;
  const feedbackFileOption = opts.feedbackFile;

  function createChannelQueue(channelName, queueLimit) {
    const queue = [];
    const waiters = new Set();
    let inFlightItem = null;
    let nextSeq = 0;
    let droppedCount = 0;
    let writeErrorCount = 0;
    let flushPromise = null;
    let lastDropWarnAt = 0;
    let lastWriteErrorWarnAt = 0;

    function ensureItemLine(item) {
      if (item.line === null) {
        item.line = serializeBoundedJsonlLine(item.record);
      }
      return item.line;
    }

    function activeInFlightCount() {
      return inFlightItem && inFlightItem.status !== 'done' ? 1 : 0;
    }

    function warnThrottled(kind, detail) {
      const now = Date.now();
      if (kind === 'drop') {
        if (droppedCount === 1 || now - lastDropWarnAt >= WARN_THROTTLE_MS) {
          lastDropWarnAt = now;
          try {
            console.warn(`[log-kit:${project}:${channelName}] queue full, dropped=${droppedCount} limit=${queueLimit}`);
          } catch {}
        }
        return;
      }
      if (writeErrorCount === 1 || now - lastWriteErrorWarnAt >= WARN_THROTTLE_MS) {
        lastWriteErrorWarnAt = now;
        try {
          const msg = normalizeInline(redactString(detail instanceof Error ? detail.message : detail), 200);
          console.warn(`[log-kit:${project}:${channelName}] write failed (count=${writeErrorCount}): ${msg || 'unknown error'}`);
        } catch {}
      }
    }

    function countPendingUpTo(targetSeq) {
      let count = 0;
      if (inFlightItem && inFlightItem.status !== 'done' && inFlightItem.seq <= targetSeq) {
        count += 1;
      }
      for (const item of queue) {
        if (item.status !== 'done' && item.seq <= targetSeq) count += 1;
      }
      return count;
    }

    function notifyWaiters() {
      for (const waiter of [...waiters]) {
        if (countPendingUpTo(waiter.targetSeq) === 0) {
          waiters.delete(waiter);
          waiter.resolve();
        }
      }
    }

    function recordWriteError(item, err) {
      writeErrorCount += 1;
      if (item) {
        for (const waiter of waiters) {
          if (item.seq <= waiter.targetSeq) {
            waiter.failed += 1;
          }
        }
      }
      warnThrottled('writeError', err);
    }

    async function drain() {
      try {
        await Promise.resolve();
        while (queue.length > 0) {
          const item = queue.shift();
          if (item.status === 'done') continue;
          inFlightItem = item;
          try {
            const line = ensureItemLine(item);
            await enqueueFileWrite(item.filePath, () => appendFileWithRetry(item.filePath, line, {
              isCancelled: () => item.status === 'done',
              onAttemptStart: () => {
                if (item.status !== 'done') item.status = 'writing';
              },
              onBackoffStart: () => {
                if (item.status !== 'done') item.status = 'backoff';
              },
              onWritten: () => {
                item.status = 'done';
              }
            }));
          } catch (err) {
            if (item.status !== 'done') {
              recordWriteError(item, err);
            }
          } finally {
            if (inFlightItem === item) inFlightItem = null;
            notifyWaiters();
          }
        }
      } finally {
        flushPromise = null;
        notifyWaiters();
      }
    }

    function enqueue(record, filePath) {
      if (!filePath) return false;
      if (!Number.isFinite(queueLimit) || queueLimit <= 0) {
        droppedCount += 1;
        warnThrottled('drop');
        return false;
      }
      const limit = Math.floor(queueLimit);
      if (activeInFlightCount() + queue.length >= limit) {
        droppedCount += 1;
        warnThrottled('drop');
        return false;
      }
      nextSeq += 1;
      queue.push({ filePath, line: null, record, seq: nextSeq, status: 'pending' });
      if (!flushPromise) flushPromise = drain();
      return true;
    }

    function flush(timeoutMs = 3000) {
      const targetSeq = nextSeq;
      const initialRemaining = countPendingUpTo(targetSeq);
      if (initialRemaining === 0) {
        return Promise.resolve({ flushed: true, timedOut: false, remaining: 0, failed: 0 });
      }
      if (!flushPromise && queue.length > 0) {
        flushPromise = drain();
      }
      const effectiveTimeout = Number(timeoutMs);
      if (Number.isFinite(effectiveTimeout) && effectiveTimeout <= 0) {
        const rem = countPendingUpTo(targetSeq);
        return Promise.resolve({ flushed: rem === 0, timedOut: rem > 0, remaining: rem, failed: 0 });
      }
      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (timedOut) => {
          if (settled) return;
          settled = true;
          waiters.delete(waiter);
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          const remaining = countPendingUpTo(targetSeq);
          const isTimedOut = timedOut && remaining > 0;
          const failed = waiter.failed;
          resolve({
            flushed: !isTimedOut && remaining === 0 && failed === 0,
            timedOut: isTimedOut,
            remaining,
            failed
          });
        };
        const waiter = {
          targetSeq,
          failed: 0,
          resolve: () => finish(false)
        };
        waiters.add(waiter);
        if (countPendingUpTo(targetSeq) === 0) {
          finish(false);
          return;
        }
        if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
          timer = setTimeout(() => finish(true), effectiveTimeout);
          if (typeof timer.unref === 'function') timer.unref();
        }
      });
    }

    /**
     * 同步刷盘通道残余记录。
     * - includeWriting=true（默认，应急退出/强杀兜底模式）：采用 at-least-once 语义同步兜底写入
     *   writing 态记录并标 done（返回值 inFlightWritten 会递增）；仅用于进程即将退出兜底，
     *   若进程未退出底层已派发的 fs.promises.appendFile 仍会落盘。
     * - includeWriting=false（非退出保序模式）：若 inFlightItem 处于 writing 态，不重复写该项
     *   且不让后续队列项越序抢跑，保留 FIFO 交给异步完成并返回 deferredForWriting: true；
     *   backoff 态仍正常同步刷出并标 done，保序且零双写。
     */
    function flushSync(options = {}) {
      const syncOpts = options && typeof options === 'object' ? options : {};
      const includeWriting = syncOpts.includeWriting !== undefined ? Boolean(syncOpts.includeWriting) : true;
      const maxDurationMs = syncOpts.maxDurationMs !== undefined ? Number(syncOpts.maxDurationMs) : 1000;
      const effectiveMaxDuration = Number.isFinite(maxDurationMs) ? Math.max(0, maxDurationMs) : 1000;
      const deadlineMs = Number.isFinite(syncOpts.deadlineMs)
        ? syncOpts.deadlineMs
        : (Date.now() + effectiveMaxDuration);
      const maxConsecutiveErrorsRaw = syncOpts.maxConsecutiveErrors !== undefined
        ? Number(syncOpts.maxConsecutiveErrors)
        : 3;
      const maxConsecutiveErrors = Number.isFinite(maxConsecutiveErrorsRaw) && maxConsecutiveErrorsRaw > 0
        ? Math.floor(maxConsecutiveErrorsRaw)
        : 3;

      let written = 0;
      let failed = 0;
      let consecutiveErrors = 0;
      let timedOut = false;
      let deferredForWriting = false;
      let inFlightWritten = 0;

      if (inFlightItem && inFlightItem.status !== 'done') {
        const item = inFlightItem;
        if (item.status === 'writing' && !includeWriting) {
          deferredForWriting = true;
          return {
            written,
            failed,
            remaining: queue.length + activeInFlightCount(),
            timedOut,
            deferredForWriting,
            inFlightWritten
          };
        }
        if (Date.now() >= deadlineMs) {
          timedOut = true;
          return {
            written,
            failed,
            remaining: queue.length + activeInFlightCount(),
            timedOut,
            deferredForWriting,
            inFlightWritten
          };
        }
        const wasWriting = item.status === 'writing';
        try {
          const line = ensureItemLine(item);
          appendFileSyncWithRetry(item.filePath, line, { deadlineMs });
          item.status = 'done';
          written += 1;
          consecutiveErrors = 0;
          if (wasWriting) {
            inFlightWritten += 1;
          }
        } catch (err) {
          failed += 1;
          consecutiveErrors += 1;
          recordWriteError(item, err);
          if (consecutiveErrors >= maxConsecutiveErrors || Date.now() >= deadlineMs) {
            timedOut = true;
            notifyWaiters();
            return {
              written,
              failed,
              remaining: queue.length + activeInFlightCount(),
              timedOut,
              deferredForWriting,
              inFlightWritten
            };
          }
        }
      }

      while (queue.length > 0) {
        if (Date.now() >= deadlineMs || consecutiveErrors >= maxConsecutiveErrors) {
          timedOut = true;
          break;
        }
        const item = queue.shift();
        if (item.status === 'done') continue;
        try {
          const line = ensureItemLine(item);
          appendFileSyncWithRetry(item.filePath, line, { deadlineMs });
          item.status = 'done';
          written += 1;
          consecutiveErrors = 0;
        } catch (err) {
          failed += 1;
          consecutiveErrors += 1;
          recordWriteError(item, err);
          if (consecutiveErrors >= maxConsecutiveErrors || Date.now() >= deadlineMs) {
            timedOut = true;
            break;
          }
        }
      }
      notifyWaiters();
      return {
        written,
        failed,
        remaining: queue.length + activeInFlightCount(),
        timedOut,
        deferredForWriting,
        inFlightWritten
      };
    }

    function getStats() {
      return {
        queued: queue.length,
        inFlight: activeInFlightCount(),
        droppedCount,
        writeErrorCount
      };
    }

    function isIdle() {
      return queue.length === 0 && !flushPromise;
    }

    return { enqueue, flush, flushSync, getStats, isIdle };
  }

  const telemetryQueue = createChannelQueue('telemetry', maxQueueSize);
  const feedbackQueue = createChannelQueue('feedback', maxQueueSize);

  function resolveRecordDate(rawAt) {
    const candidate = rawAt ? new Date(rawAt) : new Date();
    return Number.isNaN(candidate.getTime()) ? new Date() : candidate;
  }

  function hasMeaningfulObject(value) {
    return Boolean(
      value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
    );
  }

  function normalizeStringField(value) {
    if (value === undefined || value === null) return null;
    const text = safeToString(value).trim();
    if (!text) return null;
    return redactString(text);
  }

  function emitTelemetry(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    try {
      const validNow = resolveRecordDate(data.at);
      const at = validNow.toISOString();
      const monthKey = localMonthKey(validNow);
      const durationRaw = Number(data.durationMs);
      const durationMs = Number.isFinite(durationRaw) && durationRaw >= 0 ? durationRaw : 0;

      const record = {
        v: 1,
        at,
        project,
        module: redactString(safeToString(data.module || 'core')).trim() || 'core',
        op: redactString(safeToString(data.op || '')).trim(),
        ok: Boolean(data.ok),
        durationMs,
        traceId: normalizeStringField(data.traceId),
        errorType: normalizeStringField(data.errorType),
        errorCode: normalizeStringField(data.errorCode)
      };
      if (data.errorMessage !== undefined && data.errorMessage !== null) {
        const msg = normalizeInline(redactString(data.errorMessage), 300);
        if (msg) record.errorMessage = msg;
      }
      if (data.fields && typeof data.fields === 'object') {
        record.fields = redactValue(data.fields);
      }
      if (hasMeaningfulObject(data.meta)) {
        record.meta = redactValue(data.meta);
      }

      const filePath = resolveChannelFilePath(telemetryFileOption, logDir, 'telemetry', monthKey);
      const queued = telemetryQueue.enqueue(record, filePath);
      return { record, queued };
    } catch {
      return { record: null, queued: false };
    }
  }

  function emitFeedback(traceId, action, extra = {}) {
    const extraData = extra && typeof extra === 'object' ? extra : {};
    try {
      const actionText = safeToString(action).trim();
      if (!actionText) return { record: null, queued: false };
      const validNow = resolveRecordDate(extraData.at);
      const at = validNow.toISOString();
      const monthKey = localMonthKey(validNow);

      const record = {
        v: 1,
        at,
        project,
        traceId: normalizeStringField(traceId),
        action: redactString(actionText)
      };
      const moduleName = normalizeStringField(extraData.module);
      if (moduleName) record.module = moduleName;
      const itemId = normalizeStringField(extraData.itemId);
      if (itemId) record.itemId = itemId;
      if (hasMeaningfulObject(extraData.meta)) {
        record.meta = redactValue(extraData.meta);
      }

      const filePath = resolveChannelFilePath(feedbackFileOption, logDir, 'feedback', monthKey);
      const queued = feedbackQueue.enqueue(record, filePath);
      return { record, queued };
    } catch {
      return { record: null, queued: false };
    }
  }

  function track(moduleName, op, fn, options = {}) {
    const trackOpts = options && typeof options === 'object' ? options : {};
    const start = performance.now();

    function buildBase() {
      const base = {
        module: moduleName,
        op
      };
      if (trackOpts.traceId !== undefined) base.traceId = trackOpts.traceId;
      if (trackOpts.at !== undefined) base.at = trackOpts.at;
      if (trackOpts.meta !== undefined) base.meta = trackOpts.meta;
      return base;
    }

    function emitSuccess(result) {
      try {
        const payload = {
          ...buildBase(),
          ok: true,
          durationMs: Math.max(0, Math.round(performance.now() - start))
        };
        if (Array.isArray(trackOpts.requiredFields) && trackOpts.requiredFields.length > 0) {
          try {
            const target = typeof trackOpts.extract === 'function'
              ? trackOpts.extract(result)
              : result;
            payload.fields = evaluateRequiredFields(target, trackOpts.requiredFields);
          } catch {}
        }
        emitTelemetry(payload);
      } catch {}
    }

    function emitFailure(err) {
      try {
        const info = redactErrorInfo(err);
        emitTelemetry({
          ...buildBase(),
          ok: false,
          durationMs: Math.max(0, Math.round(performance.now() - start)),
          errorType: info.errorType,
          errorCode: info.errorCode,
          errorMessage: info.errorMessage
        });
      } catch {}
    }

    let result;
    try {
      result = fn();
    } catch (err) {
      emitFailure(err);
      throw err;
    }

    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        (value) => {
          emitSuccess(value);
          return value;
        },
        (err) => {
          emitFailure(err);
          throw err;
        }
      );
    }

    emitSuccess(result);
    return result;
  }

  async function flush(options = {}) {
    const flushOpts = options && typeof options === 'object' ? options : {};
    const timeoutMs = flushOpts.timeoutMs !== undefined ? Number(flushOpts.timeoutMs) : 3000;
    try {
      const [tRes, fRes] = await Promise.all([
        telemetryQueue.flush(timeoutMs),
        feedbackQueue.flush(timeoutMs)
      ]);
      const remaining = tRes.remaining + fRes.remaining;
      const failed = (tRes.failed || 0) + (fRes.failed || 0);
      const timedOut = Boolean(tRes.timedOut || fRes.timedOut);
      return {
        flushed: !timedOut && tRes.flushed && fRes.flushed && remaining === 0 && failed === 0,
        timedOut,
        remaining,
        failed
      };
    } catch {
      const stats = getStats();
      const remaining = stats.queued + stats.inFlight;
      return { flushed: false, timedOut: false, remaining, failed: 1 };
    }
  }

  function flushSync(options = {}) {
    const syncOpts = options && typeof options === 'object' ? options : {};
    const maxDurationMs = syncOpts.maxDurationMs !== undefined ? Number(syncOpts.maxDurationMs) : 1000;
    const effectiveMaxDuration = Number.isFinite(maxDurationMs) ? Math.max(0, maxDurationMs) : 1000;
    const maxConsecutiveErrorsRaw = syncOpts.maxConsecutiveErrors !== undefined
      ? Number(syncOpts.maxConsecutiveErrors)
      : 3;
    const maxConsecutiveErrors = Number.isFinite(maxConsecutiveErrorsRaw) && maxConsecutiveErrorsRaw > 0
      ? Math.floor(maxConsecutiveErrorsRaw)
      : 3;
    const includeWriting = syncOpts.includeWriting !== undefined ? Boolean(syncOpts.includeWriting) : true;
    const deadlineMs = Date.now() + effectiveMaxDuration;
    const sharedOpts = {
      deadlineMs,
      maxDurationMs: effectiveMaxDuration,
      maxConsecutiveErrors,
      includeWriting
    };

    const tRes = telemetryQueue.flushSync(sharedOpts);
    const fRes = feedbackQueue.flushSync(sharedOpts);
    return {
      written: tRes.written + fRes.written,
      failed: tRes.failed + fRes.failed,
      remaining: tRes.remaining + fRes.remaining,
      timedOut: Boolean(tRes.timedOut || fRes.timedOut),
      deferredForWriting: Boolean(tRes.deferredForWriting || fRes.deferredForWriting),
      inFlightWritten: tRes.inFlightWritten + fRes.inFlightWritten
    };
  }

  function getStats() {
    const t = telemetryQueue.getStats();
    const f = feedbackQueue.getStats();
    return {
      queued: t.queued + f.queued,
      inFlight: t.inFlight + f.inFlight,
      droppedCount: t.droppedCount + f.droppedCount,
      writeErrorCount: t.writeErrorCount + f.writeErrorCount,
      telemetry: t,
      feedback: f
    };
  }

  function recordEvent(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const now = data.at ? new Date(data.at) : new Date();
    const validNow = Number.isNaN(now.getTime()) ? new Date() : now;
    const at = validNow.toISOString();
    const level = safeToString(data.level || 'info').trim().toLowerCase() || 'info';
    const safeProject = redactString(safeToString(project)).trim() || 'app';
    const moduleName = redactString(safeToString(data.module || 'core')).trim() || 'core';
    const defaultCode = level === 'info' ? 'OK' : 'EVENT';
    const code = redactString(safeToString(data.code || defaultCode)).trim() || defaultCode;
    const rawError = data.error instanceof Error ? (data.error.stack || data.error.message) : data.error;
    const message = normalizeInline(redactString(data.message || rawError || ''), 300);

    const record = {
      at,
      project: safeProject,
      level,
      module: moduleName,
      code,
      message
    };
    if (data.timings && typeof data.timings === 'object' && Object.keys(data.timings).length > 0) {
      record.timings = redactValue(data.timings);
    }
    if (data.meta && typeof data.meta === 'object' && Object.keys(data.meta).length > 0) {
      record.meta = redactValue(data.meta);
    }

    const jsonlOk = writeJsonl(record, validNow);

    let incidentResult = null;
    const shouldWriteIncident = Boolean(
      incidentsFile && (data.recordIncident === true || level === 'error' || level === 'fatal')
    );
    if (shouldWriteIncident) {
      try {
        const fingerprint = buildFingerprint(moduleName, code, message);
        incidentResult = upsertIncidentMarkdown(incidentsFile, {
          fingerprint,
          moduleName,
          code,
          message,
          at,
          timings: record.timings,
          meta: record.meta
        }, { maxIncidents });
      } catch {
        incidentResult = null;
      }
    }

    let notifyPromise = null;
    const shouldNotify = Boolean(
      notifier
      && typeof notifier.notifyAlert === 'function'
      && data.notify !== false
      && notifyLevels.has(level)
    );
    if (shouldNotify) {
      const safeFields = data.fields
        ? redactValue(data.fields)
        : { 模块: moduleName, 错误码: code, ...(record.meta || {}) };
      const rawDedupeKey = data.dedupeKey ? redactString(safeToString(data.dedupeKey)).trim() : '';
      notifyPromise = Promise.resolve().then(() => notifier.notifyAlert({
        project: safeProject,
        level,
        title: redactString(safeToString(data.title || `[${code}] ${moduleName}`)),
        summary: message,
        fields: safeFields,
        dedupeKey: rawDedupeKey || `${moduleName}:${code}`,
        at
      })).catch(() => ({ ok: false, skipped: false }));
    }

    return { record, jsonlOk, incidentResult, notifyPromise };
  }

  return {
    recordEvent,
    info(moduleName, code, message, extra = {}) {
      return recordEvent({ ...extra, level: 'info', module: moduleName, code, message });
    },
    warn(moduleName, code, message, extra = {}) {
      return recordEvent({ ...extra, level: 'warn', module: moduleName, code, message });
    },
    error(moduleName, code, message, extra = {}) {
      return recordEvent({ ...extra, level: 'error', module: moduleName, code, message });
    },
    fatal(moduleName, code, message, extra = {}) {
      return recordEvent({ ...extra, level: 'fatal', module: moduleName, code, message });
    },
    emitTelemetry,
    track,
    emitFeedback,
    flush,
    flushSync,
    getStats
  };
}
