/**
 * hub/integrations/follow-sell/guard.mjs
 * Fail-Closed 本地安全护栏（零外部依赖 ESM）
 *
 * 所有发往 :8600 的 HTTP 请求必须统一经由本模块封装的 safeFollowSellFetch 发出：
 * 1. 回环地址强校验（启动时 + 每次发包前双重校验）：仅允许 http://127.0.0.1 或 http://localhost，
 *    拒绝 0.0.0.0、局域网 IP、公网域名、带 userinfo@ URL 及任何 3xx 重定向绕过（redirect: "error"）。
 * 2. 方法与路径白名单（Deny-by-Default）：路径归一化防穿越，显式拦截 /api/system/shutdown、/api/accounts、
 *    发布提交路径及非白名单 Method。
 * 3. 一键切回纯自研总开关（follow_sell.enabled 默认 false）：关闭时零请求发往 :8600。
 */

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * 第一步核实确认的 :8600 显式路由白名单（Deny-by-Default）：
 * - POST /api/hot/batch   : 批量导入爆款链接至盯盘表（不触发任何自动上架）
 * - POST /api/sellers     : 同步明星店卖家至监控列表
 * - GET  /api/health      : 只读健康状态摘要
 * - GET  /api/hot/stats   : 只读爆款盯盘统计摘要
 * - GET  /api/sellers     : 只读盯盘卖家列表
 * 注：经源码核实 xianyu_follow_sell 无可用历史快照只读 GET 路由，故严禁猜测并加入白名单。
 */
export const DEFAULT_FOLLOW_SELL_ROUTE_WHITELIST = Object.freeze([
  "POST /api/hot/batch",
  "POST /api/sellers",
  "GET /api/health",
  "GET /api/hot/stats",
  "GET /api/sellers",
]);

export class SecurityGuardError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "SecurityGuardError";
    this.code = code;
    if (details !== null) {
      this.details = details;
    }
  }
}

export class RouteNotAllowedError extends Error {
  constructor(method, pathname, message = null) {
    super(message || `路由未在白名单内，已拒绝访问: ${method} ${pathname}`);
    this.name = "RouteNotAllowedError";
    this.code = "ROUTE_NOT_ALLOWED";
    this.method = method;
    this.pathname = pathname;
  }
}

/**
 * 严格校验目标服务基址：
 * - 仅允许 http: 协议
 * - hostname 必须严格等于 127.0.0.1 或 localhost（阻止 0.0.0.0、内网 IP、公网域名、混淆十进制/八进制 IP）
 * - 严禁携带 username / password / @
 * - 严禁夹带非根路径、查询串或 hash
 */
export function assertLoopbackHttpUrl(rawUrl, label = "follow_sell.base_url") {
  if (typeof rawUrl !== "string") {
    throw new SecurityGuardError("INVALID_URL", `${label} 必须为非空字符串`);
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "" || /[\r\n\t\s\0]/.test(trimmed)) {
    throw new SecurityGuardError("INVALID_URL", `${label} 格式非法或包含空白/控制字符`);
  }

  // 解析前先校验原始 authority，阻止 http://@127.0.0.1 或十进制/八进制/简写 IP 绕过
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/.exec(trimmed);
  if (!schemeMatch) {
    throw new SecurityGuardError("INVALID_URL", `${label} 必须为完整的 http URL`);
  }
  const rawScheme = schemeMatch[1].toLowerCase();
  const rawAuthority = schemeMatch[2];
  if (rawScheme !== "http") {
    throw new SecurityGuardError(
      "DISALLOWED_PROTOCOL",
      `${label} 协议仅允许 http:，禁止使用 ${rawScheme}:`,
    );
  }
  if (rawAuthority.includes("@")) {
    throw new SecurityGuardError(
      "CREDENTIALS_IN_URL",
      `${label} 严禁包含用户名、密码或 @ 凭据段`,
    );
  }

  const rawHostOnly = rawAuthority.split(":")[0].toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(rawHostOnly)) {
    throw new SecurityGuardError(
      "NON_LOOPBACK_HOST",
      `${label} 仅允许 127.0.0.1 或 localhost，已拒绝: ${rawHostOnly || "<empty>"}`,
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityGuardError("INVALID_URL", `${label} 无法解析为合法 URL`);
  }

  if (parsed.protocol !== "http:") {
    throw new SecurityGuardError(
      "DISALLOWED_PROTOCOL",
      `${label} 协议仅允许 http:，已拒绝: ${parsed.protocol}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SecurityGuardError(
      "CREDENTIALS_IN_URL",
      `${label} 严禁携带 URL 凭据（username/password）`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    throw new SecurityGuardError(
      "NON_LOOPBACK_HOST",
      `${label} hostname 仅允许严格等于 127.0.0.1 或 localhost，已拒绝: ${hostname}`,
    );
  }
  if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search !== "" || parsed.hash !== "") {
    throw new SecurityGuardError(
      "INVALID_BASE_URL_PATH",
      `${label} 基址不得携带路径前缀、查询参数或片段`,
    );
  }

  return parsed.origin;
}

/**
 * 归一化路径并校验方法 + 路径白名单（防止 ../ 与百分号编码路径穿越）
 */
export function normalizeAndValidateRoute(
  method,
  rawPath,
  { whitelist = DEFAULT_FOLLOW_SELL_ROUTE_WHITELIST } = {},
) {
  if (typeof method !== "string" || method.trim() === "") {
    throw new RouteNotAllowedError(String(method ?? ""), String(rawPath ?? ""), "HTTP method 非法");
  }
  const upperMethod = method.trim().toUpperCase();

  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new RouteNotAllowedError(upperMethod, String(rawPath ?? ""), "请求路径不能为空");
  }
  const trimmedPath = rawPath.trim();

  // 严禁完整 URL、协议相对 URL、反斜杠、控制字符或片段
  if (
    !trimmedPath.startsWith("/") ||
    trimmedPath.startsWith("//") ||
    trimmedPath.includes("\\") ||
    trimmedPath.includes("#") ||
    /[\r\n\t\0]/.test(trimmedPath)
  ) {
    throw new RouteNotAllowedError(upperMethod, trimmedPath, `非法路径格式，已拒绝: ${trimmedPath}`);
  }

  const qIdx = trimmedPath.indexOf("?");
  const rawPathname = qIdx >= 0 ? trimmedPath.slice(0, qIdx) : trimmedPath;

  // 显式拦截字面或百分号编码的点段/斜杠穿越尝试（如 /api/hot/../system/shutdown 或 %2e%2e）
  if (
    /(^|\/)\.\.?(\/|$)/.test(rawPathname) ||
    /%2e/i.test(rawPathname) ||
    /%2f/i.test(rawPathname) ||
    /%5c/i.test(rawPathname) ||
    rawPathname.includes("//")
  ) {
    throw new RouteNotAllowedError(
      upperMethod,
      rawPathname,
      `检测到路径穿越或编码绕过，已拒绝: ${upperMethod} ${rawPathname}`,
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmedPath, "http://127.0.0.1");
  } catch {
    throw new RouteNotAllowedError(upperMethod, rawPathname, `无法解析路径: ${rawPathname}`);
  }

  if (parsed.origin !== "http://127.0.0.1") {
    throw new RouteNotAllowedError(upperMethod, rawPathname, `路径试图切换主机，已拒绝: ${rawPathname}`);
  }

  const normalizedPathname = parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;

  const allowedSet = whitelist instanceof Set ? whitelist : new Set(whitelist);
  const routeKey = `${upperMethod} ${normalizedPathname}`;
  if (!allowedSet.has(routeKey)) {
    throw new RouteNotAllowedError(upperMethod, normalizedPathname);
  }

  return {
    method: upperMethod,
    pathname: normalizedPathname,
    search: parsed.search,
    normalizedPath: `${normalizedPathname}${parsed.search}`,
  };
}

function isRedirectError(err) {
  if (!err || typeof err !== "object") return false;
  const msg = String(err.message || "").toLowerCase();
  const causeMsg = String(err.cause?.message || "").toLowerCase();
  const causeCode = String(err.cause?.code || "").toLowerCase();
  return (
    msg.includes("redirect") ||
    causeMsg.includes("redirect") ||
    causeCode.includes("redirect")
  );
}

/**
 * 创建绑定到指定配置的 Fail-Closed 安全护栏实例
 */
export function createFollowSellGuard(
  config = {},
  {
    fetchImpl = globalThis.fetch,
    whitelist = DEFAULT_FOLLOW_SELL_ROUTE_WHITELIST,
    logger = null,
  } = {},
) {
  const fsCfg = config?.follow_sell && typeof config.follow_sell === "object" ? config.follow_sell : config;
  const rawBaseUrl = fsCfg?.base_url ?? fsCfg?.baseUrl ?? "http://127.0.0.1:8600";

  // 启动时强制回环校验（即使 enabled=false 也在启动期拒绝非法配置）
  const validatedBaseUrl = assertLoopbackHttpUrl(rawBaseUrl, "follow_sell.base_url");
  const timeoutMs =
    Number.isFinite(Number(fsCfg?.timeout_ms ?? fsCfg?.timeoutMs)) &&
    Number(fsCfg?.timeout_ms ?? fsCfg?.timeoutMs) > 0
      ? Math.trunc(Number(fsCfg?.timeout_ms ?? fsCfg?.timeoutMs))
      : 15000;

  let enabled = Boolean(fsCfg?.enabled === true);
  let upstreamPullEnabled = Boolean(fsCfg?.upstream_pull_enabled === true);
  let downstreamPushEnabled = fsCfg?.downstream_push_enabled !== false;
  let sellerSyncEnabled = fsCfg?.seller_sync_enabled !== false;

  const allowedRoutes = new Set(whitelist);

  function getBaseUrl() {
    return validatedBaseUrl;
  }

  function isEnabled() {
    return enabled;
  }

  function isUpstreamPullEnabled() {
    return enabled && upstreamPullEnabled;
  }

  function isDownstreamPushEnabled() {
    return enabled && downstreamPushEnabled;
  }

  function isSellerSyncEnabled() {
    return enabled && sellerSyncEnabled;
  }

  function setEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    return enabled;
  }

  async function safeFollowSellFetch(method, reqPath, body = undefined, { timeoutMs: reqTimeoutMs } = {}) {
    // 每次请求前二次强校验回环地址与白名单路由
    const safeOrigin = assertLoopbackHttpUrl(rawBaseUrl, "follow_sell.base_url");
    const route = normalizeAndValidateRoute(method, reqPath, { whitelist: allowedRoutes });

    // 一键切回纯自研模式总开关：关闭时零请求发往 :8600
    if (!enabled) {
      return {
        ok: false,
        skipped: true,
        reason: "integration_disabled",
        status: 0,
        data: null,
      };
    }

    if (typeof fetchImpl !== "function") {
      throw new SecurityGuardError("FETCH_UNAVAILABLE", "当前运行环境缺少原生 fetch 实现");
    }

    const targetUrl = `${safeOrigin}${route.normalizedPath}`;
    // 最终完整 URL 再次确认回环归属
    assertLoopbackHttpUrl(new URL(targetUrl).origin, "follow_sell.target_url");

    const headers = {
      accept: "application/json",
    };
    const init = {
      method: route.method,
      headers,
      redirect: "error",
    };

    if (body !== undefined && route.method !== "GET" && route.method !== "HEAD") {
      headers["content-type"] = "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    const effectiveTimeout =
      Number.isFinite(Number(reqTimeoutMs)) && Number(reqTimeoutMs) > 0
        ? Math.trunc(Number(reqTimeoutMs))
        : timeoutMs;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(effectiveTimeout);
    }

    let response;
    try {
      response = await fetchImpl(targetUrl, init);
    } catch (err) {
      if (isRedirectError(err)) {
        throw new SecurityGuardError(
          "REDIRECT_BLOCKED",
          `检测到重定向响应，已按 Fail-Closed 策略拦截: ${route.method} ${route.pathname}`,
        );
      }
      throw err;
    }

    // 二次兜底拦截任何 3xx 重定向响应（防止自定义 fetch 实现忽略 redirect: "error"）
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new SecurityGuardError(
        "REDIRECT_BLOCKED",
        `目标服务返回重定向状态 (${response.status})，已拦截以防绕过回环校验`,
      );
    }

    const text = typeof response.text === "function" ? await response.text() : "";
    let data = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (logger && typeof logger.debug === "function") {
      logger.debug({
        event: "follow_sell_fetch",
        method: route.method,
        path: route.pathname,
        status: response.status,
      });
    }

    return {
      ok: Boolean(response.ok),
      skipped: false,
      status: response.status,
      data,
      text,
    };
  }

  return {
    getBaseUrl,
    isEnabled,
    isUpstreamPullEnabled,
    isDownstreamPushEnabled,
    isSellerSyncEnabled,
    setEnabled,
    safeFollowSellFetch,
    allowedRoutes: Array.from(allowedRoutes),
  };
}

/**
 * 便捷单次调用封装（内部走与 createFollowSellGuard 完全一致的双重校验与 redirect: "error"）
 */
export async function safeFollowSellFetch(method, reqPath, body = undefined, options = {}) {
  const guard = createFollowSellGuard(
    {
      follow_sell: {
        enabled: options.enabled !== undefined ? Boolean(options.enabled) : true,
        base_url: options.baseUrl ?? options.base_url ?? "http://127.0.0.1:8600",
        timeout_ms: options.timeoutMs ?? options.timeout_ms ?? 15000,
      },
    },
    {
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      whitelist: options.whitelist ?? DEFAULT_FOLLOW_SELL_ROUTE_WHITELIST,
      logger: options.logger ?? null,
    },
  );
  return guard.safeFollowSellFetch(method, reqPath, body, {
    timeoutMs: options.timeoutMs ?? options.timeout_ms,
  });
}
