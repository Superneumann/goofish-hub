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

export type GuardCircuitState = "CLOSED" | "COOLDOWN" | "FAIL_CLOSED" | "KILL_SWITCH";

export interface GuardPolicy {
  detail_per_hour: number;
  detail_per_day: number;
  list_per_hour: number;
  list_per_day?: number;
  probe_ttl_sec?: number;
  max_ingest_batch: number;
}

export interface GuardGlobalState {
  kill_switch: boolean;
  kill_reason: string | null;
  kill_triggered_at: string | null;
  circuit_state: GuardCircuitState;
  protected_never_restart: string[];
}

export interface GuardHostNetwork {
  direct_public_ip_masked: string;
  direct_public_ip_hash: string | null;
  last_probed_at: string | null;
  probe_ok: boolean;
}

export interface GuardCounters {
  success: number;
  fail: number;
  risk_hit: number;
  detail_reads: number;
  list_reads: number;
}

export interface GuardEgressBackoff {
  level: number;
  last_risk_at: string | null;
  last_cooldown_until: number | null;
}

export interface GuardEgressEntry {
  egress_id: string;
  health_status: string;
  isolation_ok: boolean;
  requires_ip_isolation: boolean;
  requires_manual_ack: boolean;
  cooldown_until: number | null;
  post_cooldown_ok_streak: number;
  public_ip_masked: string;
  verified_public_ip_masked?: string;
  public_ip_hash: string | null;
  label?: string;
  type?: string;
  role?: string;
  backoff: GuardEgressBackoff;
  counters: {
    window_1h: GuardCounters;
    window_24h: GuardCounters;
  };
  meta: Record<string, unknown>;
  updated_at: string | null;
}

export interface GuardOverviewResponse {
  schema_version: number;
  updated_at: string | null;
  policy: GuardPolicy;
  global_guard: GuardGlobalState;
  host_network: GuardHostNetwork;
  egress_ledger: Record<string, GuardEgressEntry>;
  recent_events: Record<string, unknown>[];
  paused_scopes?: Record<string, boolean>;
}

export interface GuardEgressProbePayload {
  egress_id: string;
  ok: boolean;
  public_ip: string;
  meta?: Record<string, unknown>;
}

export interface WorkerVerifyState {
  task_id: number;
  state: string;
  updated_at: string;
}

export interface WorkerOverview {
  worker_id: string;
  account: string | null;
  egress_id: string | null;
  version: string | null;
  online: boolean;
  effective_state: string;
  verify_state: WorkerVerifyState | null;
  last_seen: string | null;
}

export type TrendTab = "rising" | "demoted" | "stopped";

export interface TrendPoint {
  ts: number;
  source: string;
  egress_id: string | null;
  action: string | null;
  title: string;
  price: number | null;
  wantCnt: number | null;
  browseCnt: number | null;
  approx_capped: boolean;
  status: string;
}

export interface TrendSubScores {
  vel: number | null;
  acc: number | null;
  rel: number | null;
  conv: number | null;
}

export interface TrendEval {
  title?: string;
  price?: number | null;
  wantNow?: number | null;
  browseNow?: number | null;
  status?: string;
  lastTs?: number;
  lastSource?: string;
  pointsCount: number;
  projDelta24: number | null;
  accel: number | null;
  wbr24: number | null;
  spanHours: number;
  hourSpan: number[] | null;
  subScores: TrendSubScores;
  stage: string;
  trendScore: number;
  flags: string[];
}

export interface TrendItem {
  item_id: string;
  stage: string;
  trendScore: number;
  flags: string[];
  title?: string;
  price?: number | null;
  wantNow?: number | null;
  browseNow?: number | null;
  status?: string;
  lastTs?: number;
  lastSource?: string;
  pointsCount: number;
  projDelta24: number | null;
  accel: number | null;
  wbr24: number | null;
  spanHours: number;
  hourSpan: number[] | null;
  subScores: TrendSubScores;
  pinned: boolean;
  dismissed: boolean;
  tier: string;
}

export interface TrendMark {
  pinned: boolean;
  dismissed: boolean;
  tier: string;
  reason?: string;
  updatedAt?: string;
}

export interface TrendItemDetail {
  item_id: string;
  points: TrendPoint[];
  eval: TrendEval | null;
  mark: TrendMark | null;
}

export type TrendMarkActionType =
  | "pin"
  | "unpin"
  | "dismiss"
  | "restore"
  | "to_draft"
  | "open_link"
  | "missed_hot";

export interface TrendMarkAction {
  item_id: string;
  action: TrendMarkActionType;
  reason?: string | null;
  rank?: number | null;
}

export interface TrendMarkResult {
  ok: boolean;
  item_id: string;
  tier: string;
  pinned: boolean;
  dismissed: boolean;
}

export interface TrendRankingParams {
  tab?: TrendTab;
  minPrice?: number;
  maxPrice?: number;
  minScore?: number;
  limit?: number;
  q?: string;
}

export interface TrendRebuildResult {
  ok: boolean;
  scannedLines: number;
  corruptLines: number;
  itemCount: number;
  elapsedMs: number;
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
  RISK_GUARD_BLOCKED: "风控熔断已拦截当前操作，请避开冷却期后再试",
  GLOBAL_KILL_SWITCH: "全局风控急停开关已开启，所有对外操作已暂停",
  EGRESS_FAIL_CLOSED_OR_UNISOLATED: "出口网络隔离未通过校验，已按 fail-closed 策略阻断",
  OPEN_MANUAL_ACK_REQUIRED: "风控熔断已升级，需人工确认复位后才能恢复",
  COOLDOWN_ACTIVE: "风控退避冷却进行中，请稍后再试",
  enabled_boolean_required: "急停开关参数 enabled 必须为布尔值",
  risk_guard_unavailable: "风控熔断服务暂不可用，已按 fail-closed 策略阻断",
};

export function formatHubError(error: unknown): string {
  if (error instanceof HubApiError) {
    if (
      error.code === "RISK_GUARD_BLOCKED" &&
      Object.prototype.hasOwnProperty.call(ERROR_TEXT_MAP, error.message)
    ) {
      return ERROR_TEXT_MAP[error.message];
    }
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
  getGuardOverview: () =>
    requestJson<{ ok: boolean; guard: GuardOverviewResponse; workers?: WorkerOverview[] }>(
      "/api/v1/guard/overview",
    ),
  getTrendsRanking: (params: TrendRankingParams = {}, token?: string) => {
    const search = new URLSearchParams();
    if (params.tab !== undefined) search.set("tab", params.tab);
    if (params.minPrice !== undefined && Number.isFinite(params.minPrice)) {
      search.set("minPrice", String(params.minPrice));
    }
    if (params.maxPrice !== undefined && Number.isFinite(params.maxPrice)) {
      search.set("maxPrice", String(params.maxPrice));
    }
    if (params.minScore !== undefined && Number.isFinite(params.minScore)) {
      search.set("minScore", String(params.minScore));
    }
    if (params.limit !== undefined && Number.isFinite(params.limit)) {
      search.set("limit", String(params.limit));
    }
    if (params.q !== undefined && params.q.trim() !== "") {
      search.set("q", params.q);
    }
    const query = search.toString();
    return requestJson<{ ok: boolean; items: TrendItem[] }>(
      `/api/v1/trends/ranking${query === "" ? "" : `?${query}`}`,
      { token },
    );
  },
  getTrendItemDetail: (itemId: string, token?: string) =>
    requestJson<{ ok: boolean; item: TrendItemDetail }>(
      `/api/v1/trends/items/${encodeURIComponent(itemId)}`,
      { token },
    ),
  postTrendMark: (payload: TrendMarkAction, token?: string) =>
    requestJson<TrendMarkResult>("/api/v1/trends/marks", {
      method: "POST",
      body: payload,
      token,
    }),
  rebuildTrends: (token?: string) =>
    requestJson<TrendRebuildResult>("/api/v1/trends/rebuild", {
      method: "POST",
      token,
    }),
  setGuardKillSwitch: (enabled: boolean, reason: string | null, token?: string) =>
    requestJson<{ ok: boolean; global_guard: GuardGlobalState }>("/api/v1/guard/kill-switch", {
      method: "POST",
      body: { enabled, reason },
      token,
    }),
  ackGuardReset: (
    egressId: string,
    note: string,
    token?: string,
    cookieUpdated?: boolean,
  ) =>
    requestJson<{ ok: boolean; egress: GuardEgressEntry }>(
      `/api/v1/guard/egress/${encodeURIComponent(egressId)}/ack-reset`,
      {
        method: "POST",
        body: { note, cookie_updated: Boolean(cookieUpdated) },
        token,
      },
    ),
  reportEgressProbe: (payload: GuardEgressProbePayload, token?: string) => {
    if (typeof payload.ok !== "boolean") {
      throw new HubApiError(
        0,
        "INVALID_PROBE_PAYLOAD",
        "上报探针结果必须显式提供布尔值 ok，禁止发送空探活请求",
      );
    }
    return requestJson<{ ok: boolean; egress: GuardEgressEntry }>(
      "/api/v1/guard/egress/probe",
      { method: "POST", body: payload, token },
    );
  },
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
