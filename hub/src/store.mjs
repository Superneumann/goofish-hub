import { promises as fs } from "node:fs";
import path from "node:path";

const CHANNEL_PATTERN = /^[A-Za-z0-9_-]+$/;
const STATE_NAMESPACE_PATTERN = /^[a-z0-9_-]{1,64}$/;
const DEFAULT_MAX_ITEMS = 200;
const DEFAULT_LIST_LIMIT = 50;

function createSerialQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function assertChannel(channel) {
  if (typeof channel !== "string" || !CHANNEL_PATTERN.test(channel)) {
    throw new TypeError("channel must be a non-empty string matching /^[A-Za-z0-9_-]+$/");
  }
}

function assertStateNamespace(namespace) {
  if (typeof namespace !== "string" || !STATE_NAMESPACE_PATTERN.test(namespace)) {
    throw new TypeError("namespace must be a string matching /^[a-z0-9_-]{1,64}$/");
  }
}

function normalizeLimit(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function normalizeMaxItems(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_MAX_ITEMS;
  }
  return parsed;
}

async function readJsonFile(filePath, fallback) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    const wrapped = new Error(`invalid JSON in ${filePath}`);
    wrapped.code = "STORE_JSON_CORRUPT";
    wrapped.statusCode = 500;
    wrapped.cause = error;
    throw wrapped;
  }
}

let tmpCounter = 0;

const ATOMIC_RETRY_DELAYS_MS = [50, 150, 400];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableRenameError(error) {
  return Boolean(error && (error.code === "EPERM" || error.code === "EBUSY"));
}

async function renameWithRetry(tmpPath, filePath) {
  let lastError;
  for (let attempt = 0; attempt <= ATOMIC_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableRenameError(error) || attempt === ATOMIC_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await sleep(ATOMIC_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  tmpCounter += 1;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${tmpCounter}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    const handle = await fs.open(tmpPath, "w");
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmpPath, filePath);
  } catch (error) {
    try {
      await fs.unlink(tmpPath);
    } catch (cleanupError) {
      if (!cleanupError || cleanupError.code !== "ENOENT") {
        void cleanupError;
      }
    }
    throw error;
  }
}

async function readStateJson(filePath, fallbackValue) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return fallbackValue;
    }
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (parseError) {
    const wrapped = new Error(`corrupt state file ${path.basename(filePath)}`);
    wrapped.code = "STORE_STATE_CORRUPT";
    wrapped.statusCode = 500;
    wrapped.path = filePath;
    wrapped.cause = parseError;
    console.error("[store] corrupt state json detected", path.basename(filePath));
    throw wrapped;
  }
}

export function createJsonStore(dataDir) {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new TypeError("createJsonStore requires a non-empty dataDir string");
  }

  const rootDir = path.resolve(dataDir);
  const eventsDir = path.join(rootDir, "events");
  const handoffsFile = path.join(rootDir, "handoffs.json");
  const stateDir = path.join(rootDir, "state");
  const enqueue = createSerialQueue();
  const stateQueues = new Map();

  function eventsFile(channel) {
    return path.join(eventsDir, `${channel}.json`);
  }

  function stateFile(namespace) {
    return path.join(stateDir, `${namespace}.json`);
  }

  function stateEnqueue(namespace) {
    let drain = stateQueues.get(namespace);
    if (!drain) {
      drain = createSerialQueue();
      stateQueues.set(namespace, drain);
    }
    return drain;
  }

  async function readState(namespace, fallbackValue) {
    assertStateNamespace(namespace);
    return readStateJson(stateFile(namespace), fallbackValue);
  }

  async function writeState(namespace, value) {
    assertStateNamespace(namespace);
    if (value === undefined) {
      throw new TypeError("state value must not be undefined");
    }
    const filePath = stateFile(namespace);
    return stateEnqueue(namespace)(async () => {
      await writeJsonAtomic(filePath, value);
      return undefined;
    });
  }

  async function updateState(namespace, updater, fallbackValue) {
    assertStateNamespace(namespace);
    if (typeof updater !== "function") {
      throw new TypeError("updateState requires an updater function");
    }
    const filePath = stateFile(namespace);
    return stateEnqueue(namespace)(async () => {
      const current = await readStateJson(filePath, fallbackValue);
      const next = await updater(current);
      if (next === undefined) {
        throw new TypeError("state value must not be undefined");
      }
      await writeJsonAtomic(filePath, next);
      return next;
    });
  }

  async function appendEvent(channel, event, maxItems = DEFAULT_MAX_ITEMS) {
    assertChannel(channel);
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new TypeError("event must be a non-null object");
    }
    const limit = normalizeMaxItems(maxItems);

    return enqueue(async () => {
      const filePath = eventsFile(channel);
      const existing = await readJsonFile(filePath, []);
      if (!Array.isArray(existing)) {
        const wrapped = new Error(`events file for ${channel} must contain an array`);
        wrapped.code = "STORE_STATE_CORRUPT";
        wrapped.statusCode = 500;
        wrapped.path = filePath;
        throw wrapped;
      }
      const items = existing;
      items.push(event);
      const trimmed = items.length > limit ? items.slice(items.length - limit) : items;
      await writeJsonAtomic(filePath, trimmed);
      return event;
    });
  }

  async function listEvents(channel, limit = DEFAULT_LIST_LIMIT) {
    assertChannel(channel);
    const take = normalizeLimit(limit, DEFAULT_LIST_LIMIT);
    const filePath = eventsFile(channel);
    const existing = await readJsonFile(filePath, []);
    if (!Array.isArray(existing)) {
      const wrapped = new Error(`events file for ${channel} must contain an array`);
      wrapped.code = "STORE_STATE_CORRUPT";
      wrapped.statusCode = 500;
      wrapped.path = filePath;
      throw wrapped;
    }
    return existing.slice(Math.max(existing.length - take, 0)).reverse();
  }

  async function readHandoffs() {
    const existing = await readJsonFile(handoffsFile, []);
    if (!Array.isArray(existing)) {
      const wrapped = new Error("handoffs.json must contain an array");
      wrapped.code = "STORE_STATE_CORRUPT";
      wrapped.statusCode = 500;
      wrapped.path = handoffsFile;
      throw wrapped;
    }
    return existing;
  }

  async function writeHandoffs(records) {
    if (!Array.isArray(records)) {
      throw new TypeError("writeHandoffs requires an array of records");
    }
    const snapshot = records.slice();
    return enqueue(async () => {
      await writeJsonAtomic(handoffsFile, snapshot);
      return snapshot;
    });
  }

  return {
    appendEvent,
    listEvents,
    readHandoffs,
    writeHandoffs,
    readState,
    writeState,
    updateState,
  };
}
