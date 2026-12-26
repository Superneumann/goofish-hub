import fs from "node:fs";
import path from "node:path";

const LINE_KEY_PATTERN = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && raw[i - 1] !== "\\") {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return stripInlineComment(trimmed);
}

export function parseDotEnv(content) {
  const entries = {};
  if (typeof content !== "string" || content.trim() === "") {
    return entries;
  }
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const match = LINE_KEY_PATTERN.exec(trimmed);
    if (!match) {
      continue;
    }
    const key = match[1];
    const value = unquoteValue(match[2]);
    entries[key] = value;
  }
  return entries;
}

export function loadDotEnvFile(filePath, targetEnv = process.env, { override = false } = {}) {
  const resolved = path.resolve(filePath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { loaded: false, path: resolved, keys: [] };
    }
    throw error;
  }

  const parsed = parseDotEnv(raw);
  const appliedKeys = [];
  for (const [key, value] of Object.entries(parsed)) {
    const existing = targetEnv[key];
    const hasExisting = typeof existing === "string" && existing.trim() !== "";
    if (!override && hasExisting) {
      continue;
    }
    targetEnv[key] = value;
    appliedKeys.push(key);
  }
  return { loaded: true, path: resolved, keys: appliedKeys };
}
