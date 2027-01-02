/**
 * hub/integrations/follow-sell/state-store.mjs
 * 本地运行态文件原子读写工具（临时文件 + fsync + close + rename，兼容 Windows EPERM/EBUSY 重试）
 */

import fs from "node:fs";
import path from "node:path";

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeKey(key) {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  return trimmed !== "" && trimmed.length <= 128 && !FORBIDDEN_KEYS.has(trimmed);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeJsonAtomicSync(targetPath, payload) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const delays = [50, 150, 400];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      if ((err?.code === "EPERM" || err?.code === "EBUSY") && attempt < delays.length) {
        sleepSync(delays[attempt]);
        continue;
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }
}

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export function readJsonStrictSync(filePath, { retryDelays = [50, 150, 400] } = {}) {
  let raw;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      raw = fs.readFileSync(filePath, "utf8");
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { exists: false, data: null };
      }
      if (TRANSIENT_FS_CODES.has(err?.code) && attempt < retryDelays.length) {
        sleepSync(retryDelays[attempt]);
        continue;
      }
      throw err;
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const parseErr = new Error(`INVALID_JSON: ${err?.message || err}`);
    parseErr.code = "INVALID_JSON";
    throw parseErr;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const shapeErr = new Error("INVALID_JSON_OBJECT");
    shapeErr.code = "INVALID_JSON_OBJECT";
    throw shapeErr;
  }

  return { exists: true, data: parsed };
}

export function readJsonSafeSync(filePath, fallbackFactory) {
  if (!fs.existsSync(filePath)) {
    return typeof fallbackFactory === "function" ? fallbackFactory() : fallbackFactory;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return typeof fallbackFactory === "function" ? fallbackFactory() : fallbackFactory;
    }
    return parsed;
  } catch {
    return typeof fallbackFactory === "function" ? fallbackFactory() : fallbackFactory;
  }
}

export function toNullProtoMap(rawObj) {
  const out = Object.create(null);
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return out;
  }
  for (const [k, v] of Object.entries(rawObj)) {
    if (!isSafeKey(k)) continue;
    out[k] = v;
  }
  return out;
}
