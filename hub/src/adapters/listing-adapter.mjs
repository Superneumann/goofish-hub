const DEFAULT_CLI_TIMEOUT_MS = 30000;
const DEFAULT_PROBE_CACHE_TTL_MS = 60000;
const LOCKED_CLI_VERSION = "v0.10.0";
const BIN_NAME_PLACEHOLDER = "[goofish-bin]";
const VALID_DELIVERY_MODES = new Set(["包邮", "按距离计费", "一口价", "无需邮寄"]);

// 已对照本地锁定 fancyboi999/goofish-cli v0.10.0 (goofish.exe) 实机校准。
const COMMANDS = {
  version: ["version"],
  uploadMedia: ["media", "upload"],
  recommendCategory: ["category", "recommend"],
  publish: ["item", "publish"],
};

function readText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function readTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CLI_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

function readNonNegativePrice(value) {
  if (value === undefined || value === null || typeof value === "boolean" || Array.isArray(value)) {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function normalizeVersionNumber(raw) {
  const text = readText(raw);
  if (!text) {
    return null;
  }
  const match = text.match(/v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
  return match ? match[1] : null;
}

function sanitize(value, goofishBin) {
  let output = typeof value === "string" ? value : "";
  if (goofishBin) {
    output = output.split(goofishBin).join(BIN_NAME_PLACEHOLDER);
  }
  output = output.replace(/[A-Za-z]:\\[^\s"']+/g, "[path]");
  output = output.replace(/\/(?:[^\s/"]+\/)+[^\s/"]+/g, "[path]");
  return output;
}

function hasUnsafeCliValue(value, { allowLeadingDash = false } = {}) {
  if (typeof value !== "string") {
    return false;
  }
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    return true;
  }
  if (!allowLeadingDash && value.startsWith("-")) {
    return true;
  }
  return false;
}

function failure(code, message) {
  const result = { ok: false, code };
  if (message) {
    result.message = message;
  }
  return result;
}

function parseJsonOutput(stdout) {
  const text = readText(stdout);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    void error;
    return null;
  }
}

function normalizeExecResult(execOutcome) {
  if (!execOutcome || typeof execOutcome !== "object") {
    return { stdout: "", stderr: "" };
  }
  return {
    stdout: typeof execOutcome.stdout === "string" ? execOutcome.stdout : "",
    stderr: typeof execOutcome.stderr === "string" ? execOutcome.stderr : "",
  };
}

function serializeOptionalJson(value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return null;
}

function buildPublishArgs(draft, { dryRun = false } = {}) {
  const title = readText(draft.title);
  if (!title) {
    return { error: failure("DRAFT_INVALID", "draft_title_required") };
  }
  if (hasUnsafeCliValue(title)) {
    return { error: failure("DRAFT_INVALID", "draft_cli_arg_invalid") };
  }
  const desc = readText(draft.description) || readText(draft.desc) || title;
  if (hasUnsafeCliValue(desc)) {
    return { error: failure("DRAFT_INVALID", "draft_cli_arg_invalid") };
  }
  const price = readNonNegativePrice(draft.price);
  if (price === null) {
    return { error: failure("DRAFT_INVALID", "draft_price_required") };
  }

  const localImages = Array.isArray(draft.images)
    ? draft.images.map((entry) => readText(entry)).filter((entry) => entry !== null)
    : [];
  for (const entry of localImages) {
    if (hasUnsafeCliValue(entry)) {
      return { error: failure("MEDIA_PATH_INVALID", "media_path_cli_arg_invalid") };
    }
  }

  // goofish item publish [OPTIONS] TITLE DESC [IMAGES]... PRICE
  const args = [title, desc, ...localImages, String(price)];

  const imagesJson = serializeOptionalJson(draft.imagesJson ?? draft.images_json ?? draft.imageReceipts);
  if (imagesJson) {
    args.push("--images-json", imagesJson);
  }

  const categorySource =
    draft.categoryJson ??
    draft.category_json ??
    (draft.categoryRecommendation &&
    typeof draft.categoryRecommendation === "object" &&
    draft.categoryRecommendation.cat_id &&
    draft.categoryRecommendation.cat_name &&
    draft.categoryRecommendation.channel_cat_id
      ? draft.categoryRecommendation
      : null);
  const categoryJson = serializeOptionalJson(categorySource);
  if (categoryJson) {
    args.push("--category-json", categoryJson);
  }

  const locationJson = serializeOptionalJson(draft.locationJson ?? draft.location_json);
  if (locationJson) {
    args.push("--location-json", locationJson);
  }

  const delivery = readText(draft.delivery);
  if (delivery && VALID_DELIVERY_MODES.has(delivery)) {
    args.push("--delivery", delivery);
  }

  const originalPrice = readNonNegativePrice(draft.originalPrice ?? draft.original_price);
  if (originalPrice !== null) {
    args.push("--original-price", String(originalPrice));
  }

  const postPrice = readNonNegativePrice(draft.postPrice ?? draft.post_price);
  if (postPrice !== null) {
    args.push("--post-price", String(postPrice));
  }

  if (Array.isArray(draft.attrs)) {
    for (const entry of draft.attrs) {
      const attr = readText(entry);
      if (attr) {
        if (hasUnsafeCliValue(attr)) {
          return { error: failure("DRAFT_INVALID", "draft_attr_cli_arg_invalid") };
        }
        args.push("--attr", attr);
      }
    }
  }

  if (dryRun) {
    args.push("--dry-run");
  }
  args.push("--format", "json");

  return { args };
}

export function createListingAdapter(options = {}) {
  const source = options && typeof options === "object" ? options : {};
  const goofishBin = readText(source.goofishBin);
  const livePublishEnabled = source.livePublishEnabled === true;
  const cliTimeoutMs = readTimeout(source.cliTimeoutMs);
  const probeCacheTtlMs =
    typeof source.probeCacheTtlMs === "number" && Number.isFinite(source.probeCacheTtlMs) && source.probeCacheTtlMs >= 0
      ? Math.floor(source.probeCacheTtlMs)
      : DEFAULT_PROBE_CACHE_TTL_MS;
  const execFileImpl = typeof source.execFileImpl === "function" ? source.execFileImpl : null;

  let cachedProbe = null;
  let cachedProbeExpiresAt = 0;
  let inFlightProbe = null;

  function runExec(file, args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (outcome) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(outcome);
      };
      const settleError = (error) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(error);
      };
      const done = (error, stdout, stderr) => {
        if (error) {
          settleError(error);
          return;
        }
        settle({ stdout: typeof stdout === "string" ? stdout : "", stderr: typeof stderr === "string" ? stderr : "" });
      };

      let returned;
      try {
        returned = execFileImpl(
          file,
          args,
          { shell: false, windowsHide: true, timeout: cliTimeoutMs, maxBuffer: 8 * 1024 * 1024 },
          done,
        );
      } catch (error) {
        settleError(error);
        return;
      }

      if (returned && typeof returned.then === "function") {
        returned.then((value) => settle(normalizeExecResult(value)), (error) => settleError(error));
      }
    });
  }

  async function runCommand(commandKey, extraArgs = []) {
    if (!execFileImpl) {
      return failure("GOOFISH_EXEC_MISSING");
    }
    if (!goofishBin) {
      return failure("GOOFISH_BIN_MISSING");
    }

    const baseArgs = COMMANDS[commandKey];
    if (!Array.isArray(baseArgs)) {
      return failure("GOOFISH_COMMAND_UNKNOWN");
    }

    const args = baseArgs.concat(extraArgs);
    let outcome;
    try {
      outcome = await runExec(goofishBin, args);
    } catch (error) {
      const raw = error && typeof error === "object" ? error.message : "";
      return failure("GOOFISH_CLI_FAILED", sanitize(raw, goofishBin) || "goofish_cli_failed");
    }

    const stderr = sanitize(outcome.stderr, goofishBin);
    if (readText(stderr)) {
      return failure("GOOFISH_CLI_FAILED", stderr);
    }
    return { ok: true, stdout: outcome.stdout, stderr };
  }

  async function probeCli(probeOptions = {}) {
    const forceRefresh = Boolean(probeOptions && probeOptions.forceRefresh === true);
    const now = Date.now();
    if (!forceRefresh && cachedProbe && now < cachedProbeExpiresAt) {
      return { ...cachedProbe };
    }
    if (!forceRefresh && inFlightProbe) {
      return inFlightProbe;
    }

    const runner = (async () => {
      const response = await runCommand("version");
      if (!response.ok) {
        return response;
      }
      const version = readText(response.stdout);
      const parsedVersion = normalizeVersionNumber(version);
      const lockedNumber = normalizeVersionNumber(LOCKED_CLI_VERSION);
      const result = {
        ok: true,
        version: version || null,
        lockedVersion: LOCKED_CLI_VERSION,
        versionMatched: Boolean(parsedVersion && lockedNumber && parsedVersion === lockedNumber),
      };
      if (probeCacheTtlMs > 0) {
        cachedProbe = result;
        cachedProbeExpiresAt = Date.now() + probeCacheTtlMs;
      }
      return { ...result };
    })();

    inFlightProbe = runner;
    try {
      return await runner;
    } finally {
      if (inFlightProbe === runner) {
        inFlightProbe = null;
      }
    }
  }

  async function uploadMedia(filePaths) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return failure("MEDIA_PATH_INVALID");
    }
    const normalized = [];
    for (const entry of filePaths) {
      const filePath = readText(entry);
      if (!filePath || hasUnsafeCliValue(filePath)) {
        return failure("MEDIA_PATH_INVALID");
      }
      normalized.push(filePath);
    }

    const receipts = [];
    for (const filePath of normalized) {
      const response = await runCommand("uploadMedia", [filePath, "--format", "json"]);
      if (!response.ok) {
        return response;
      }
      const data = parseJsonOutput(response.stdout);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return failure("GOOFISH_INVALID_RESPONSE", "goofish_upload_invalid_json");
      }
      receipts.push(data);
    }

    return {
      ok: true,
      data: receipts.length === 1 ? receipts[0] : { receipts, count: receipts.length },
      receipts,
    };
  }

  async function recommendCategory(request = {}) {
    const input = request && typeof request === "object" ? request : {};
    const title = readText(input.title);
    if (!title) {
      return failure("TITLE_REQUIRED");
    }
    if (hasUnsafeCliValue(title)) {
      return failure("TITLE_INVALID");
    }

    const extraArgs = [title];
    const imagesJson = serializeOptionalJson(input.imagesJson ?? input.images_json ?? input.imageReceipts);
    if (imagesJson) {
      extraArgs.push("--images-json", imagesJson);
    }
    extraArgs.push("--format", "json");

    const response = await runCommand("recommendCategory", extraArgs);
    if (!response.ok) {
      return response;
    }
    const data = parseJsonOutput(response.stdout);
    if (!data) {
      return failure("GOOFISH_INVALID_RESPONSE", "goofish_category_invalid_json");
    }
    return { ok: true, data };
  }

  async function previewPublish(draft) {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
      return failure("DRAFT_INVALID");
    }
    const built = buildPublishArgs(draft, { dryRun: true });
    if (built.error) {
      return built.error;
    }

    const response = await runCommand("publish", built.args);
    if (!response.ok) {
      return response;
    }
    const data = parseJsonOutput(response.stdout);
    if (!data) {
      return failure("GOOFISH_INVALID_RESPONSE", "goofish_publish_invalid_json");
    }
    return { ok: true, data };
  }

  async function publishItem(draft, publishOptions = {}) {
    const flags = publishOptions && typeof publishOptions === "object" ? publishOptions : {};
    const confirmed = flags.confirmed === true;
    if (!livePublishEnabled || !confirmed) {
      return failure("PUBLISH_NOT_CONFIRMED");
    }
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
      return failure("DRAFT_INVALID");
    }
    const built = buildPublishArgs(draft, { dryRun: false });
    if (built.error) {
      return built.error;
    }

    const response = await runCommand("publish", built.args);
    if (!response.ok) {
      return response;
    }
    const data = parseJsonOutput(response.stdout);
    if (!data) {
      return failure("GOOFISH_INVALID_RESPONSE", "goofish_publish_invalid_json");
    }
    return { ok: true, data };
  }

  function exportYdisksDraftRow(draft) {
    const input = draft && typeof draft === "object" && !Array.isArray(draft) ? draft : {};
    const images = Array.isArray(input.images)
      ? input.images.filter((entry) => typeof entry === "string" && entry.trim() !== "")
      : [];
    return {
      itemId: readText(input.itemId) || readText(input.item_id) || null,
      title: readText(input.title) || null,
      description: readText(input.description) || null,
      price: readNonNegativePrice(input.price),
      categoryId: readText(input.categoryId) || readText(input.category_id) || null,
      images,
    };
  }

  return {
    probeCli,
    uploadMedia,
    recommendCategory,
    previewPublish,
    publishItem,
    exportYdisksDraftRow,
  };
}

export { DEFAULT_CLI_TIMEOUT_MS, DEFAULT_PROBE_CACHE_TTL_MS, LOCKED_CLI_VERSION, COMMANDS };
