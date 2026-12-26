const VALID_STATUSES = ["not_started", "running", "succeeded", "failed", "unknown"];
const INVALID_STATUS = "invalid";
const REQUIRED_FIELDS = [
  "handoff_id",
  "source_project_id",
  "target_project_id",
];

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const sortedKeys = Object.keys(value).sort();
    const result = {};
    for (const key of sortedKeys) {
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  return value;
}

function contentSignature(record) {
  const comparable = {};
  for (const key of Object.keys(record)) {
    if (key === "revision" || key === "conflict") {
      continue;
    }
    comparable[key] = record[key];
  }
  return JSON.stringify(canonicalize(comparable));
}

function normalizeStatus(status) {
  if (typeof status === "string" && VALID_STATUSES.includes(status.trim())) {
    return status.trim();
  }
  return INVALID_STATUS;
}

function normalizeRevision(revision) {
  const parsed = Number(revision);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw badRequest("handoff record revision must be a non-negative integer");
  }
  return parsed;
}

function normalizeRecord(record) {
  if (!isPlainObject(record)) {
    throw badRequest("handoff record must be a non-null object");
  }

  for (const field of REQUIRED_FIELDS) {
    if (!isNonEmptyString(record[field])) {
      throw badRequest(`handoff record requires non-empty string field "${field}"`);
    }
  }

  const normalized = {};
  for (const key of Object.keys(record)) {
    if (key === "conflict") {
      continue;
    }
    normalized[key] = record[key];
  }

  normalized.handoff_id = record.handoff_id.trim();
  normalized.source_project_id = record.source_project_id.trim();
  normalized.target_project_id = record.target_project_id.trim();
  normalized.status = normalizeStatus(record.status);
  normalized.revision = normalizeRevision(record.revision);

  return normalized;
}

function cloneRecord(record) {
  return JSON.parse(JSON.stringify(record));
}

export function createHandoffService({ store } = {}) {
  if (
    !store ||
    typeof store.readHandoffs !== "function" ||
    typeof store.writeHandoffs !== "function"
  ) {
    throw new TypeError("createHandoffService requires a store with readHandoffs/writeHandoffs");
  }

  let writeQueue = Promise.resolve();

  async function listHandoffs() {
    return store.readHandoffs();
  }

  function upsertHandoff(record) {
    const task = writeQueue.then(async () => {
      const incoming = normalizeRecord(record);
      const records = await store.readHandoffs();

      let index = -1;
      for (let i = 0; i < records.length; i += 1) {
        const current = records[i];
        if (isPlainObject(current) && current.handoff_id === incoming.handoff_id) {
          index = i;
          break;
        }
      }

      if (index === -1) {
        records.push(incoming);
        await store.writeHandoffs(records);
        return { action: "created", record: cloneRecord(incoming) };
      }

      const current = records[index];
      const currentRevision = normalizeRevision(current.revision);

      if (incoming.revision < currentRevision) {
        return { action: "ignored_stale", record: cloneRecord(current) };
      }

      if (incoming.revision === currentRevision) {
        if (contentSignature(current) === contentSignature(incoming)) {
          return { action: "idempotent", record: cloneRecord(current) };
        }
        const conflicting = cloneRecord(current);
        conflicting.conflict = true;
        records[index] = conflicting;
        await store.writeHandoffs(records);
        return { action: "conflict", record: cloneRecord(conflicting) };
      }

      records[index] = incoming;
      await store.writeHandoffs(records);
      return { action: "updated", record: cloneRecord(incoming) };
    });

    writeQueue = task.catch(() => undefined);
    return task;
  }

  return {
    listHandoffs,
    upsertHandoff,
  };
}

export { VALID_STATUSES };
