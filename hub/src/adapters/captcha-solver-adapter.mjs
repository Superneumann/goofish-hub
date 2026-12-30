const DEFAULT_TIMEOUT_MS = 65000;
const DEFAULT_HEALTH_TIMEOUT_MS = 800;
const SLIDER_PATH = "/api/captcha/slider-solve";
const HEALTH_PATH = "/health";
const SECRET_HEADER = "X-Slider-Secret";
const SOLVE_STATUSES = ["solved", "need_manual", "timeout", "failed", "unavailable"];
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
const ACCOUNT_ALIAS_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function readText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function readTimeout(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function isLoopbackHost(hostname) {
  if (typeof hostname !== "string") {
    return false;
  }
  return LOOPBACK_HOSTS.includes(hostname.toLowerCase());
}

function normalizeBaseUrl(value) {
  const trimmed = readText(value);
  if (!trimmed) {
    throw new TypeError("createCaptchaSolverAdapter requires baseUrl");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    void error;
    throw new TypeError("captcha solver baseUrl is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("captcha solver baseUrl must use http or https");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new TypeError("captcha solver baseUrl must be a loopback address");
  }
  return parsed.origin;
}

function buildUrl(baseUrl, path) {
  return `${baseUrl}${path}`;
}

function unavailable(message) {
  return { success: false, status: "unavailable", message };
}

function normalizeCookiesPatch(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value;
}

function normalizeSolveStatus(value, success) {
  if (typeof value === "string" && SOLVE_STATUSES.includes(value)) {
    return value;
  }
  return success ? "solved" : "failed";
}

export function createCaptchaSolverAdapter(options = {}) {
  const source = options && typeof options === "object" ? options : {};
  const baseUrl = normalizeBaseUrl(source.baseUrl);
  const secret = readText(source.secret);
  const timeoutMs = readTimeout(source.timeoutMs, DEFAULT_TIMEOUT_MS);
  const fetchImpl = typeof source.fetchImpl === "function" ? source.fetchImpl : fetch;

  async function probeHealth(healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
    const startedAt = Date.now();
    const effectiveTimeout = readTimeout(healthTimeoutMs, DEFAULT_HEALTH_TIMEOUT_MS);
    try {
      const response = await fetchImpl(buildUrl(baseUrl, HEALTH_PATH), {
        method: "GET",
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      const available = Boolean(response && response.ok);
      if (response && response.body && typeof response.body.cancel === "function") {
        await response.body.cancel().catch(() => {});
      }
      return {
        available,
        status: available ? "available" : "unavailable",
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      void error;
      return {
        available: false,
        status: "unavailable",
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async function requestSolve(request = {}) {
    if (!secret) {
      return unavailable("solver_secret_missing");
    }

    const input = request && typeof request === "object" ? request : {};

    const targetUrl = readText(input.url);
    if (!targetUrl) {
      return { success: false, status: "failed", message: "captcha_url_invalid" };
    }
    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch (error) {
      void error;
      return { success: false, status: "failed", message: "captcha_url_invalid" };
    }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return { success: false, status: "failed", message: "captcha_url_invalid" };
    }

    const accountId = readText(input.accountId);
    if (!accountId || !ACCOUNT_ALIAS_PATTERN.test(accountId)) {
      return { success: false, status: "failed", message: "account_alias_invalid" };
    }

    const browserTimeout = readTimeout(input.browserTimeout, 60);
    const mode = readText(input.mode) || "manual_fallback";
    const effectiveTimeoutMs = Math.max(timeoutMs, Math.ceil(browserTimeout * 1000) + 5000);

    const body = {
      url: targetUrl,
      account_id: accountId,
      browser_timeout: browserTimeout,
      mode,
    };

    let response;
    try {
      response = await fetchImpl(buildUrl(baseUrl, SLIDER_PATH), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [SECRET_HEADER]: secret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(effectiveTimeoutMs),
      });
    } catch (error) {
      const name = error && typeof error === "object" ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        return { success: false, status: "timeout", message: "solver_timeout" };
      }
      return unavailable("solver_unreachable");
    }

    if (!response || typeof response.status !== "number") {
      return unavailable("solver_unreachable");
    }
    if (!response.ok) {
      if (response.body && typeof response.body.cancel === "function") {
        await response.body.cancel().catch(() => {});
      }
      return { success: false, status: "failed", message: `solver_http_${response.status}` };
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      void error;
      return { success: false, status: "failed", message: "solver_invalid_response" };
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { success: false, status: "failed", message: "solver_invalid_response" };
    }

    const success = payload.success === true;
    const result = {
      success,
      status: normalizeSolveStatus(payload.status, success),
      message: readText(payload.message) || (success ? "solved" : "solve_failed"),
    };

    const cookiesPatch = normalizeCookiesPatch(payload.cookies_patch);
    if (cookiesPatch) {
      result.cookies_patch = cookiesPatch;
    }

    return result;
  }

  return {
    probeHealth,
    requestSolve,
  };
}

export { DEFAULT_TIMEOUT_MS, DEFAULT_HEALTH_TIMEOUT_MS, SECRET_HEADER };
