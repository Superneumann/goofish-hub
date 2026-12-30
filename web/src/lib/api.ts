export interface HealthResponse {
  ok: boolean;
  service: string;
  port: number;
  uptimeSec: number;
}

export interface RuntimeProbe {
  reachable: boolean;
  latencyMs: number;
  checkedAt: string;
}

export interface StatusResponse {
  ok: boolean;
  runtime: {
    monitor: RuntimeProbe;
    seller_ops: RuntimeProbe;
    captcha_assist: RuntimeProbe;
    listing: RuntimeProbe;
  };
  counts: {
    monitor: number;
    seller: number;
    handoffs: number;
  };
}

export interface CapabilitiesResponse {
  capabilities: string[];
}

export interface PricingRule {
  itemId: string;
  title: string | null;
  listPrice: number;
  floorPrice: number;
  stepAmount: number;
  maxRounds: number;
}

export interface ListingDraft {
  draftId: string;
  status: "draft" | "prepared" | "publishing" | "published" | "failed" | string;
  itemId: string | null;
  title: string;
  description: string;
  price: number | null;
  categoryId: string | null;
  images: string[];
  source: string;
  handoffId: string | null;
  createdAt: string;
  updatedAt: string;
  preparedAt: string | null;
  publishedAt: string | null;
  categoryRecommendation: Record<string, unknown> | null;
  publishResult: Record<string, unknown> | null;
  lastError: Record<string, unknown> | string | null;
}

export interface HubEventRecord {
  id?: string;
  receivedAt?: string;
  ts?: string;
  type?: string;
  event?: string;
  title?: string;
  itemId?: string;
  price?: number | string;
  summary?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpsAlertRecord {
  id?: string;
  type?: string;
  severity?: string;
  accountId?: string;
  message?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface OpsFollowupRecord {
  orderId?: string;
  buyerId?: string;
  status?: string;
  dryRun?: boolean;
  message?: string;
  updatedAt?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface HandoffRecord {
  handoff_id: string;
  source_project_id: string;
  target_project_id: string;
  status: string;
  revision: number;
  updated_at?: string;
  result_refs?: string[];
  summary?: string;
  error?: string | null;
  conflict?: boolean;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export class HubApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HubApiError";
    this.status = status;
    this.code = code;
  }
}

const ERROR_TEXT_MAP: Record<string, string> = {
  unauthorized: "鉴权未通过：请在右上角配置与 Hub 一致的会话 Token",
  not_found: "目标资源不存在",
  LIVE_PUBLISH_DISABLED: "生产发布开关默认关闭（仅允许草稿与 Dry-Run 预览）",
  CONFIRM_REQUIRED: "发布操作需要显式确认",
  CONFIRMATION_REQUIRED: "发布操作需要显式确认",
  DRAFT_NOT_FOUND: "草稿不存在",
  HANDOFF_NOT_FOUND: "指定的交接记录不存在",
  DRAFT_TITLE_REQUIRED: "草稿标题不能为空",
  DRAFT_PRICE_INVALID: "价格必须为非负数字",
};

export function formatHubError(error: unknown): string {
  if (error instanceof HubApiError) {
    if (Object.prototype.hasOwnProperty.call(ERROR_TEXT_MAP, error.code)) {
      return ERROR_TEXT_MAP[error.code];
    }
    if (Object.prototype.hasOwnProperty.call(ERROR_TEXT_MAP, error.message)) {
      return ERROR_TEXT_MAP[error.message];
    }
    return error.message || `请求失败（HTTP ${error.status}）`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "网络或服务不可达，请确认 xianyu-hub 正在本机运行";
}

async function requestJson<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string; timeoutMs?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (options.token && options.token.trim() !== "") {
    headers.authorization = `Bearer ${options.token.trim()}`;
  }

  const timeoutMs = options.timeoutMs ?? 30_000;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let response: Response;
  let text: string;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    if (timedOut) {
      throw new HubApiError(0, "REQUEST_TIMEOUT", "请求超时，请检查 Hub 服务状态");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  let data: Record<string, unknown> = {};
  if (text.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        data = { error: text.slice(0, 200) };
      }
    } catch {
      data = { error: text.slice(0, 200) };
    }
  }

  if (!response.ok) {
    const code =
      typeof data.code === "string"
        ? data.code
        : typeof data.error === "string"
          ? data.error
          : `HTTP_${response.status}`;
    const message = typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
    throw new HubApiError(response.status, code, message);
  }

  return data as T;
}

export const hubApi = {
  getHealth: () => requestJson<HealthResponse>("/api/v1/health"),
  getCapabilities: () => requestJson<CapabilitiesResponse>("/api/v1/capabilities"),
  getStatus: () => requestJson<StatusResponse>("/api/v1/status"),
  getMonitorEvents: (limit = 50) =>
    requestJson<{ ok: boolean; events: HubEventRecord[] }>(`/api/v1/monitor/events?limit=${limit}`),
  postMonitorWebhook: (payload: Record<string, unknown>) =>
    requestJson<{ ok: boolean; event: HubEventRecord }>("/api/v1/webhooks/monitor", {
      method: "POST",
      body: payload,
    }),
  getSellerEvents: (limit = 50) =>
    requestJson<{ ok: boolean; events: HubEventRecord[] }>(`/api/v1/seller/events?limit=${limit}`),
  getPricingRules: (token?: string) =>
    requestJson<{ ok: boolean; rules: PricingRule[] }>("/api/v1/pricing/rules", { token }),
  upsertPricingRule: (rule: Partial<PricingRule>, token?: string) =>
    requestJson<{ ok: boolean; rule: PricingRule }>("/api/v1/pricing/rules", {
      method: "POST",
      body: rule,
      token,
    }),
  getOpsAlerts: (limit = 50) =>
    requestJson<{ ok: boolean; alerts: OpsAlertRecord[] }>(`/api/v1/ops/alerts?limit=${limit}`),
  getOpsFollowups: (limit = 50) =>
    requestJson<{ ok: boolean; followups: OpsFollowupRecord[] }>(
      `/api/v1/ops/followups?limit=${limit}`,
    ),
  getDrafts: (limit = 50) =>
    requestJson<{ ok: boolean; drafts: ListingDraft[] }>(`/api/v1/listings/drafts?limit=${limit}`),
  createDraft: (payload: Record<string, unknown>, token?: string) =>
    requestJson<{ ok: boolean; draft: ListingDraft }>("/api/v1/listings/drafts", {
      method: "POST",
      body: payload,
      token,
    }),
  importDraftFromHandoff: (handoffId: string, token?: string) =>
    requestJson<{ ok: boolean; draft: ListingDraft }>("/api/v1/listings/drafts/from-handoff", {
      method: "POST",
      body: { handoffId },
      token,
    }),
  prepareDraft: (draftId: string, token?: string) =>
    requestJson<{ ok: boolean; draft: ListingDraft }>(
      `/api/v1/listings/drafts/${encodeURIComponent(draftId)}/prepare`,
      { method: "POST", token },
    ),
  publishDraft: (draftId: string, confirm: boolean, token?: string) =>
    requestJson<{ ok: boolean; draft: ListingDraft }>(
      `/api/v1/listings/drafts/${encodeURIComponent(draftId)}/publish`,
      { method: "POST", body: { confirm }, token },
    ),
  getHandoffs: () => requestJson<{ ok: boolean; handoffs: HandoffRecord[] }>("/api/v1/handoffs"),
  upsertHandoff: (record: Partial<HandoffRecord>, token?: string) =>
    requestJson<{ ok: boolean; record?: HandoffRecord }>("/api/v1/handoffs", {
      method: "POST",
      body: record,
      token,
    }),
};

export function formatTime(iso?: string | null): string {
  if (!iso) return "--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatUptime(seconds?: number): string {
  if (typeof seconds !== "number" || seconds < 0) return "--";
  if (seconds < 60) return `${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins} 分 ${seconds % 60} 秒`;
  const hours = Math.floor(mins / 60);
  return `${hours} 小时 ${mins % 60} 分`;
}
