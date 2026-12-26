const PROBE_TIMEOUT_MS = 800;
const BASE_CAPABILITIES = ["monitor", "seller_ops", "handoff"];

function readUrl(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  return trimmed;
}

function checkTimestamp() {
  return new Date().toISOString();
}

function reachableResult(reachable, startedAt) {
  return {
    reachable,
    latencyMs: Date.now() - startedAt,
    checkedAt: checkTimestamp(),
  };
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        settle(value);
      },
      () => {
        clearTimeout(timer);
        settle(null);
      },
    );
  });
}

async function probeEndpoint(url) {
  const startedAt = Date.now();
  if (!url) {
    return reachableResult(false, startedAt);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
    });
    await response.body?.cancel().catch(() => {});
    return reachableResult(true, startedAt);
  } catch (error) {
    void error;
    return reachableResult(false, startedAt);
  } finally {
    clearTimeout(timer);
  }
}

function readAdapter(source, method) {
  if (!source || typeof source !== "object") {
    return null;
  }
  return typeof source[method] === "function" ? source : null;
}

async function probeCaptcha(captchaSolverAdapter) {
  const startedAt = Date.now();
  const adapter = readAdapter(captchaSolverAdapter, "probeHealth");
  if (!adapter) {
    return reachableResult(false, startedAt);
  }

  const outcome = await withTimeout(
    Promise.resolve().then(() => adapter.probeHealth(PROBE_TIMEOUT_MS)),
    PROBE_TIMEOUT_MS,
  );
  if (!outcome || typeof outcome !== "object") {
    return reachableResult(false, startedAt);
  }
  return reachableResult(outcome.available === true, startedAt);
}

async function probeListing(listingAdapter) {
  const startedAt = Date.now();
  const adapter = readAdapter(listingAdapter, "probeCli");
  if (!adapter) {
    return reachableResult(false, startedAt);
  }

  const outcome = await withTimeout(
    Promise.resolve().then(() => adapter.probeCli()),
    PROBE_TIMEOUT_MS,
  );
  if (!outcome || typeof outcome !== "object") {
    return reachableResult(false, startedAt);
  }
  return reachableResult(outcome.ok === true, startedAt);
}

export function createRuntimeStatusService({
  config,
  captchaSolverAdapter = null,
  listingAdapter = null,
} = {}) {
  const source = config && typeof config === "object" ? config : {};
  const monitorUrl = readUrl(source.monitorUrl);
  const ydisksUrl = readUrl(source.ydisksUrl);
  const pricingEnabled = Boolean(source.pricing && source.pricing.enabled === true);
  const captchaConfigured = readAdapter(captchaSolverAdapter, "probeHealth") !== null;
  const listingConfigured = readAdapter(listingAdapter, "probeCli") !== null;

  function getCapabilities() {
    const capabilities = BASE_CAPABILITIES.slice();
    if (pricingEnabled) {
      capabilities.push("pricing_assist");
    }
    if (captchaConfigured) {
      capabilities.push("captcha_assist");
    }
    if (listingConfigured) {
      capabilities.push("listing");
    }
    return capabilities;
  }

  async function getStatus() {
    const [monitorResult, ydisksResult, captchaResult, listingResult] = await Promise.all([
      probeEndpoint(monitorUrl),
      probeEndpoint(ydisksUrl),
      probeCaptcha(captchaSolverAdapter),
      probeListing(listingAdapter),
    ]);

    return {
      runtime: {
        monitor: monitorResult,
        seller_ops: ydisksResult,
        captcha_assist: captchaResult,
        listing: listingResult,
      },
      capabilities: getCapabilities(),
      checkedAt: checkTimestamp(),
    };
  }

  return {
    getCapabilities,
    getStatus,
  };
}

export { PROBE_TIMEOUT_MS };
