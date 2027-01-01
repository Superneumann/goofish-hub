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
const JSONL_DATE_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const SENSITIVE_KEY_RE = /^(?:password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|authorization|cookie|set-cookie|webhook(?:url)?|private[_-]?key)$/i;

function redactString(value) {
  return String(value ?? '')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***:***@')
    .replace(/\b(Bearer\s+)[^\s,;'"`]+/gi, '$1***')
    .replace(/\b(password|passwd|token|api[_-]?key|apikey|secret|key)(\s*[=:]\s*)([^\s&,;'"`}]+)/gi, '$1$2***');
}

function redactValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, seen, depth + 1);
    }
  }
  return out;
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
      const spinUntil = Date.now() + 20 * (attempt + 1);
      while (Date.now() < spinUntil) {
        // short synchronous backoff before retrying rename on Windows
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
  const rawType = source
    ? (source.name || (source.constructor && source.constructor.name) || 'Error')
    : typeof err;
  const rawCode = source && source.code !== undefined && source.code !== null ? source.code : '';
  const rawMessage = source && source.message !== undefined ? source.message : err;
  return {
    errorType: normalizeInline(redactString(rawType), 300),
    errorCode: normalizeInline(redactString(rawCode), 300),
    errorMessage: normalizeInline(redactString(rawMessage ?? ''), 300)
  };
}

function normalizeInline(value, maxLen = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
}

function buildFingerprint(moduleName, code, message) {
  const normalized = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4,}\b/g, '<num>');
  const normMsg = normalized.length > 80 ? `${normalized.slice(0, 80)}...` : normalized;
  return `${String(moduleName || 'app').trim()}|${String(code || 'ERROR').trim()}|${normMsg}`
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
  const project = String(opts.project || 'app').trim();
  const logDir = opts.logDir ? path.resolve(String(opts.logDir)) : '';
  const incidentsFile = opts.incidentsFile
    ? path.resolve(String(opts.incidentsFile))
    : (logDir ? path.join(logDir, 'incidents.md') : '');
  const notifier = opts.notifier || null;
  const notifyLevels = new Set(
    Array.isArray(opts.notifyLevels) && opts.notifyLevels.length > 0
      ? opts.notifyLevels.map((item) => String(item).toLowerCase())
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
      fs.mkdirSync(logDir, { recursive: true });
      const dateKey = localDateKey(dateObj);
      if (retentionDays > 0 && dateKey !== lastCleanupDateKey) {
        cleanupExpiredJsonlLogs(logDir, retentionDays, dateObj);
        lastCleanupDateKey = dateKey;
      }
      const filePath = path.join(logDir, `${dateKey}.jsonl`);
      fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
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

  function createChannelQueue(queueLimit) {
    const queue = [];
    let inFlightCount = 0;
    let droppedCount = 0;
    let writeErrorCount = 0;
    let flushPromise = null;

    async function drain() {
      try {
        await Promise.resolve();
        while (queue.length > 0) {
          const item = queue.shift();
          inFlightCount += 1;
          try {
            const line = `${JSON.stringify(item.record)}\n`;
            await fs.promises.mkdir(path.dirname(item.filePath), { recursive: true });
            await fs.promises.appendFile(item.filePath, line, 'utf8');
          } catch {
            writeErrorCount += 1;
          } finally {
            inFlightCount -= 1;
          }
        }
      } finally {
        flushPromise = null;
      }
    }

    function enqueue(record, filePath) {
      if (!filePath) return false;
      if (!Number.isFinite(queueLimit) || queueLimit <= 0) {
        droppedCount += 1;
        return false;
      }
      const limit = Math.floor(queueLimit);
      if (inFlightCount + queue.length >= limit) {
        droppedCount += 1;
        return false;
      }
      queue.push({ record, filePath });
      if (!flushPromise) flushPromise = drain();
      return true;
    }

    async function flush() {
      while (queue.length > 0 || flushPromise) {
        if (!flushPromise && queue.length > 0) flushPromise = drain();
        const current = flushPromise;
        if (!current) break;
        try {
          await current;
        } catch {}
      }
    }

    function isIdle() {
      return queue.length === 0 && !flushPromise;
    }

    return { enqueue, flush, isIdle };
  }

  const telemetryQueue = createChannelQueue(maxQueueSize);
  const feedbackQueue = createChannelQueue(maxQueueSize);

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
    const text = String(value).trim();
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
        module: redactString(String(data.module || 'core').trim()),
        op: redactString(String(data.op || '').trim()),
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
      const actionText = String(action ?? '').trim();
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

  async function flush() {
    try {
      while (!telemetryQueue.isIdle() || !feedbackQueue.isIdle()) {
        await Promise.all([telemetryQueue.flush(), feedbackQueue.flush()]);
      }
    } catch {}
  }

  function recordEvent(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const now = data.at ? new Date(data.at) : new Date();
    const validNow = Number.isNaN(now.getTime()) ? new Date() : now;
    const at = validNow.toISOString();
    const level = String(data.level || 'info').toLowerCase();
    const moduleName = String(data.module || 'core').trim();
    const code = String(data.code || (level === 'info' ? 'OK' : 'EVENT')).trim();
    const rawError = data.error instanceof Error ? (data.error.stack || data.error.message) : data.error;
    const message = redactString(normalizeInline(data.message || rawError || '', 300));

    const record = {
      at,
      project,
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
      notifyPromise = Promise.resolve().then(() => notifier.notifyAlert({
        project,
        level,
        title: redactString(data.title || `[${code}] ${moduleName}`),
        summary: message,
        fields: safeFields,
        dedupeKey: data.dedupeKey || `${moduleName}:${code}`,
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
    flush
  };
}
