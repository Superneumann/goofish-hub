const DRAFTS_NAMESPACE = "listing_drafts";
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_PUBLISHING_TIMEOUT_MS = 5 * 60_000;
const DRAFT_STATUSES = ["draft", "prepared", "publishing", "published", "failed"];
const DEFAULT_EGRESS_ID = "egress-seller-default";
const EGRESS_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

let draftCounter = 0;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeLimit(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function toIso(nowMs) {
  return new Date(nowMs).toISOString();
}

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function newDraftId() {
  draftCounter += 1;
  const stamp = Date.now().toString(36);
  const tail = Math.random().toString(36).slice(2, 8);
  return `draft_${stamp}_${draftCounter}_${tail}`;
}

function readPrice(value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "boolean" || Array.isArray(value)) {
    throw httpError(400, "DRAFT_PRICE_INVALID", "draft price must be a non-negative number");
  }
  if (typeof value === "string" && value.trim() === "") {
    throw httpError(400, "DRAFT_PRICE_INVALID", "draft price must be a non-negative number");
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw httpError(400, "DRAFT_PRICE_INVALID", "draft price must be a non-negative number");
  }
  return parsed;
}

function readImages(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const result = [];
  for (const entry of value) {
    const text = readText(entry);
    if (text !== null) {
      result.push(text);
    }
  }
  return result;
}

function buildDraft(source, nowMs, meta) {
  const input = isPlainObject(source) ? source : {};
  const title = readText(input.title);
  if (title === null) {
    throw httpError(400, "DRAFT_TITLE_REQUIRED", "draft requires a non-empty title");
  }

  const timestamp = toIso(nowMs);
  return {
    draftId: readText(input.draftId) || newDraftId(),
    status: "draft",
    itemId: readText(input.itemId) || readText(input.item_id) || null,
    title,
    description: readText(input.description) || "",
    price: readPrice(input.price),
    categoryId: readText(input.categoryId) || readText(input.category_id) || null,
    images: readImages(input.images),
    source: meta.source,
    handoffId: meta.handoffId || null,
    createdAt: timestamp,
    updatedAt: timestamp,
    preparedAt: null,
    publishedAt: null,
    categoryRecommendation: null,
    publishResult: null,
    lastError: null,
  };
}

function mapHandoffRecord(record, handoffId) {
  const body = isPlainObject(record.payload)
    ? record.payload
    : isPlainObject(record.draft)
      ? record.draft
      : isPlainObject(record.data)
        ? record.data
        : {};

  function pick(keys) {
    for (const key of keys) {
      if (body[key] !== undefined && body[key] !== null) {
        return body[key];
      }
      if (record[key] !== undefined && record[key] !== null) {
        return record[key];
      }
    }
    return undefined;
  }

  return {
    title: readText(pick(["title", "item_title"])) || handoffId,
    description: pick(["description", "desc"]),
    price: pick(["price", "sale_price"]),
    categoryId: pick(["categoryId", "category_id"]),
    itemId: pick(["itemId", "item_id"]),
    images: pick(["images", "image_paths"]),
  };
}

function findDraftIndex(list, draftId) {
  for (let i = 0; i < list.length; i += 1) {
    const current = list[i];
    if (isPlainObject(current) && current.draftId === draftId) {
      return i;
    }
  }
  return -1;
}

export function createListingDraftService({
  store,
  listingAdapter,
  handoffService,
  publishingTimeoutMs,
  now,
  riskGuard,
  defaultEgressId,
} = {}) {
  if (
    !store ||
    typeof store.readState !== "function" ||
    typeof store.updateState !== "function"
  ) {
    throw new TypeError("createListingDraftService requires a store with readState/updateState");
  }
  const resolvedPublishingTimeoutMs =
    typeof publishingTimeoutMs === "number" &&
    Number.isFinite(publishingTimeoutMs) &&
    publishingTimeoutMs >= 0
      ? publishingTimeoutMs
      : DEFAULT_PUBLISHING_TIMEOUT_MS;
  const nowMs = typeof now === "function" ? now : Date.now;
  const resolvedRiskGuard =
    riskGuard !== null &&
    typeof riskGuard === "object" &&
    typeof riskGuard.checkPermit === "function"
      ? riskGuard
      : null;
  const resolvedDefaultEgressId =
    typeof defaultEgressId === "string" && EGRESS_ID_PATTERN.test(defaultEgressId)
      ? defaultEgressId
      : DEFAULT_EGRESS_ID;

  async function readAll() {
    const data = await store.readState(DRAFTS_NAMESPACE, []);
    if (!Array.isArray(data)) {
      throw httpError(500, "DRAFTS_STATE_CORRUPT", "listing drafts state is not an array");
    }
    return data;
  }

  async function insertDraft(draft, dedupeByHandoff) {
    let stored = draft;
    await store.updateState(
      DRAFTS_NAMESPACE,
      (current) => {
        const list = Array.isArray(current) ? current.slice() : [];
        if (dedupeByHandoff && draft.handoffId) {
          for (const entry of list) {
            if (isPlainObject(entry) && entry.handoffId === draft.handoffId) {
              stored = entry;
              return list;
            }
          }
        }
        if (findDraftIndex(list, draft.draftId) !== -1) {
          throw httpError(409, "DRAFT_EXISTS", `draft ${draft.draftId} already exists`);
        }
        list.push(draft);
        return list;
      },
      [],
    );
    return clone(stored);
  }

  async function updateDraft(draftId, updater) {
    let result = null;
    await store.updateState(
      DRAFTS_NAMESPACE,
      (current) => {
        const list = Array.isArray(current) ? current.slice() : [];
        const index = findDraftIndex(list, draftId);
        if (index === -1) {
          throw httpError(404, "DRAFT_NOT_FOUND", `draft ${draftId} not found`);
        }
        const next = updater(list[index]);
        list[index] = next;
        result = next;
        return list;
      },
      [],
    );
    return clone(result);
  }

  async function createDraft(input) {
    const source = isPlainObject(input) ? input : {};
    const draft = buildDraft(source, Date.now(), { source: "manual" });
    return insertDraft(draft, false);
  }

  async function importFromHandoff(handoffId) {
    const id = readText(handoffId);
    if (id === null) {
      throw httpError(400, "HANDOFF_ID_REQUIRED", "importFromHandoff requires a handoffId");
    }
    if (!handoffService || typeof handoffService.listHandoffs !== "function") {
      throw httpError(500, "HANDOFF_SERVICE_UNAVAILABLE", "handoffService is not configured");
    }

    const records = await handoffService.listHandoffs();
    let record = null;
    if (Array.isArray(records)) {
      for (const entry of records) {
        if (isPlainObject(entry) && entry.handoff_id === id) {
          record = entry;
          break;
        }
      }
    }
    if (record === null) {
      throw httpError(404, "HANDOFF_NOT_FOUND", `handoff ${id} not found`);
    }

    const draft = buildDraft(mapHandoffRecord(record, id), Date.now(), {
      source: "handoff",
      handoffId: id,
    });
    return insertDraft(draft, true);
  }

  async function listDrafts(limit = DEFAULT_LIST_LIMIT) {
    const take = normalizeLimit(limit, DEFAULT_LIST_LIMIT);
    const all = await readAll();
    const sorted = all.slice().sort((left, right) => {
      const leftTime = Date.parse(left && left.createdAt) || 0;
      const rightTime = Date.parse(right && right.createdAt) || 0;
      return rightTime - leftTime;
    });
    return clone(sorted.slice(0, take));
  }

  async function getDraft(draftId) {
    const id = readText(draftId);
    if (id === null) {
      throw httpError(400, "DRAFT_ID_REQUIRED", "getDraft requires a draftId");
    }
    const all = await readAll();
    const index = findDraftIndex(all, id);
    if (index === -1) {
      throw httpError(404, "DRAFT_NOT_FOUND", `draft ${id} not found`);
    }
    return clone(all[index]);
  }

  async function prepareDraft(draftId) {
    const id = readText(draftId);
    if (id === null) {
      throw httpError(400, "DRAFT_ID_REQUIRED", "prepareDraft requires a draftId");
    }

    const now = Date.now();
    const prepared = await updateDraft(id, (draft) => {
      if (draft.status === "publishing" || draft.status === "published") {
        throw httpError(
          409,
          "DRAFT_ALREADY_PROCESSING_OR_PUBLISHED",
          `draft ${id} is already ${draft.status}`,
        );
      }
      return {
        ...draft,
        status: "prepared",
        preparedAt: draft.preparedAt || toIso(now),
        updatedAt: toIso(now),
      };
    });

    if (
      listingAdapter &&
      typeof listingAdapter.recommendCategory === "function" &&
      !prepared.categoryId
    ) {
      let recommendation = null;
      try {
        const response = await listingAdapter.recommendCategory({
          title: prepared.title,
          description: prepared.description,
        });
        if (response && response.ok === true) {
          recommendation = response.data || null;
        }
      } catch (error) {
        recommendation = null;
      }
      if (recommendation !== null) {
        return updateDraft(id, (draft) => ({
          ...draft,
          categoryRecommendation: recommendation,
          updatedAt: toIso(Date.now()),
        }));
      }
    }

    return prepared;
  }

  async function confirmAndPublish(draftId, options = {}) {
    const id = readText(draftId);
    if (id === null) {
      throw httpError(400, "DRAFT_ID_REQUIRED", "confirmAndPublish requires a draftId");
    }
    const flags = isPlainObject(options) ? options : {};
    if (flags.confirmed !== true) {
      throw httpError(
        400,
        "CONFIRMATION_REQUIRED",
        "publishing requires explicit confirmed: true",
      );
    }
    if (!listingAdapter || typeof listingAdapter.publishItem !== "function") {
      throw httpError(500, "LISTING_ADAPTER_UNAVAILABLE", "listingAdapter is not configured");
    }

    if (resolvedRiskGuard !== null) {
      const requestedEgressId =
        typeof flags.egressId === "string"
          ? flags.egressId
          : typeof flags.egress_id === "string"
            ? flags.egress_id
            : null;
      const egressId =
        requestedEgressId !== null && EGRESS_ID_PATTERN.test(requestedEgressId)
          ? requestedEgressId
          : resolvedDefaultEgressId;
      let permit;
      try {
        permit = await resolvedRiskGuard.checkPermit({ egressId, action: "detail" });
      } catch (error) {
        throw httpError(503, "RISK_GUARD_UNAVAILABLE", "risk_guard_check_failed");
      }
      if (!isPlainObject(permit) || permit.allowed !== true) {
        const reason =
          isPlainObject(permit) && typeof permit.reason === "string" && permit.reason !== ""
            ? permit.reason
            : "blocked_by_risk_guard";
        const error = httpError(429, "RISK_GUARD_BLOCKED", reason);
        error.reason = reason;
        error.retryAfterSec =
          isPlainObject(permit) && Number.isFinite(permit.retry_after_sec)
            ? permit.retry_after_sec
            : 600;
        throw error;
      }
    }

    const claimedAt = nowMs();
    let staleReset = false;
    const claimed = await updateDraft(id, (draft) => {
      if (draft.status === "published") {
        throw httpError(
          409,
          "DRAFT_ALREADY_PROCESSING_OR_PUBLISHED",
          `draft ${id} is already ${draft.status}`,
        );
      }
      if (draft.status === "publishing") {
        const startedAtMs = Date.parse(draft.publishingStartedAt || "");
        const baseMs = Number.isFinite(startedAtMs)
          ? startedAtMs
          : Date.parse(draft.updatedAt || "");
        const stale =
          Number.isFinite(baseMs) && claimedAt - baseMs > resolvedPublishingTimeoutMs;
        if (!stale) {
          throw httpError(
            409,
            "DRAFT_ALREADY_PROCESSING_OR_PUBLISHED",
            `draft ${id} is already ${draft.status}`,
          );
        }
        staleReset = true;
        return {
          ...draft,
          status: "failed",
          updatedAt: toIso(claimedAt),
          lastError: {
            code: "PUBLISH_STALE_TIMEOUT",
            message: "previous publishing attempt timed out",
          },
        };
      }
      return {
        ...draft,
        status: "publishing",
        publishingStartedAt: toIso(claimedAt),
        updatedAt: toIso(claimedAt),
        lastError: null,
      };
    });
    if (staleReset) {
      throw httpError(
        409,
        "PUBLISH_STALE_TIMEOUT",
        `draft ${id} previous publishing attempt timed out; verify remote listing state before retrying`,
      );
    }

    let outcome;
    try {
      outcome = await listingAdapter.publishItem(claimed, { confirmed: true });
    } catch (error) {
      const message = error && typeof error.message === "string" ? error.message : "publish_failed";
      outcome = { ok: false, code: "PUBLISH_FAILED", message };
    }

    const leaseToken = claimed.publishingStartedAt;
    if (outcome && outcome.ok === true) {
      return updateDraft(id, (draft) => {
        if (draft.status !== "publishing" || draft.publishingStartedAt !== leaseToken) {
          return draft;
        }
        return {
          ...draft,
          status: "published",
          publishedAt: toIso(nowMs()),
          updatedAt: toIso(nowMs()),
          publishResult: outcome.data || null,
          lastError: null,
        };
      });
    }

    const code = outcome && typeof outcome.code === "string" ? outcome.code : "PUBLISH_FAILED";
    const message =
      outcome && typeof outcome.message === "string" && outcome.message.trim() !== ""
        ? outcome.message
        : "publish_failed";
    return updateDraft(id, (draft) => {
      if (draft.status !== "publishing" || draft.publishingStartedAt !== leaseToken) {
        return draft;
      }
      return {
        ...draft,
        status: "failed",
        updatedAt: toIso(nowMs()),
        lastError: { code, message },
      };
    });
  }

  return {
    createDraft,
    importFromHandoff,
    listDrafts,
    getDraft,
    prepareDraft,
    confirmAndPublish,
  };
}

export { DRAFT_STATUSES };
