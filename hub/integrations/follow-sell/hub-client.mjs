/**
 * hub/integrations/follow-sell/hub-client.mjs
 * 本机 Hub (:18780) 标准 HTTP JSON 插槽客户端（零外部依赖 ESM）
 * - 强制回环校验 + redirect: "error"
 * - Token 仅通过运行时配置/环境变量注入，绝不落日志
 */

import { assertLoopbackHttpUrl, SecurityGuardError } from "./guard.mjs";

export function createHubSlotClient(config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const hubCfg = config?.hub && typeof config.hub === "object" ? config.hub : config;
  const rawBaseUrl = hubCfg?.base_url ?? hubCfg?.baseUrl ?? "http://127.0.0.1:18780";
  const baseUrl = assertLoopbackHttpUrl(rawBaseUrl, "hub.base_url");
  const token = typeof hubCfg?.token === "string" ? hubCfg.token.trim() : "";
  const ingestToken = typeof hubCfg?.ingest_token === "string" ? hubCfg.ingest_token.trim() : "";
  const timeoutMs =
    Number.isFinite(Number(hubCfg?.timeout_ms ?? hubCfg?.timeoutMs)) &&
    Number(hubCfg?.timeout_ms ?? hubCfg?.timeoutMs) > 0
      ? Math.trunc(Number(hubCfg?.timeout_ms ?? hubCfg?.timeoutMs))
      : 10000;

  const rankingPath = hubCfg?.ranking_path || "/api/v1/trends/ranking";
  const marksPath = hubCfg?.marks_path || "/api/v1/trends/marks";
  const starSellersPath = hubCfg?.star_sellers_path || "/api/v1/sellers/star";
  const ingestPath = hubCfg?.ingest_path || "/api/ingest/batch";

  async function request(method, reqPath, body = undefined, { useIngestToken = false } = {}) {
    const safeOrigin = assertLoopbackHttpUrl(rawBaseUrl, "hub.base_url");
    if (typeof fetchImpl !== "function") {
      throw new SecurityGuardError("FETCH_UNAVAILABLE", "当前运行环境缺少原生 fetch 实现");
    }

    const headers = { accept: "application/json" };
    if (useIngestToken && ingestToken !== "") {
      headers["x-hub-ingest-token"] = ingestToken;
    } else if (token !== "") {
      headers["x-hub-token"] = token;
    }

    const init = {
      method,
      headers,
      redirect: "error",
    };

    if (body !== undefined && method !== "GET" && method !== "HEAD") {
      headers["content-type"] = "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(timeoutMs);
    }

    const res = await fetchImpl(`${safeOrigin}${reqPath}`, init);
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      throw new SecurityGuardError("REDIRECT_BLOCKED", `Hub 请求返回重定向 (${res.status})，已拦截`);
    }

    const text = typeof res.text === "function" ? await res.text() : "";
    let data = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    return {
      ok: Boolean(res.ok),
      status: res.status,
      data,
      text,
    };
  }

  async function getTrendsRanking(query = {}) {
    const params = new URLSearchParams();
    if (query.tab) params.set("tab", String(query.tab));
    if (query.view) params.set("view", String(query.view));
    if (query.category) params.set("category", String(query.category));
    if (query.min_score !== null && query.min_score !== undefined) {
      params.set("minScore", String(query.min_score));
    }
    if (query.min_price !== null && query.min_price !== undefined) {
      params.set("minPrice", String(query.min_price));
    }
    if (query.max_price !== null && query.max_price !== undefined) {
      params.set("maxPrice", String(query.max_price));
    }
    if (query.limit !== null && query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    if (query.q) params.set("q", String(query.q));

    const qs = params.toString();
    return request("GET", qs ? `${rankingPath}?${qs}` : rankingPath);
  }

  async function postTrendMark({ item_id, action, reason = null, rank = null }) {
    return request("POST", marksPath, { item_id, action, reason, rank });
  }

  async function getStarSellers({ enabledOnly = true, category = null } = {}) {
    const params = new URLSearchParams();
    if (enabledOnly) params.set("enabled", "true");
    if (category) params.set("category", String(category));
    const qs = params.toString();
    return request("GET", qs ? `${starSellersPath}?${qs}` : starSellersPath);
  }

  async function postIngestBatch(payload) {
    return request("POST", ingestPath, payload, { useIngestToken: ingestToken !== "" });
  }

  return {
    baseUrl,
    getTrendsRanking,
    postTrendMark,
    getStarSellers,
    postIngestBatch,
  };
}
