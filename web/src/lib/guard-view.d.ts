export declare const BACKOFF_LEVEL_LABELS: {
  1: "L1: 1h";
  2: "L2: 6h";
  3: "L3: 24h";
};

export type GuardScopeKey =
  | "monitor_crawl"
  | "ext_auto_refresh"
  | "draft_publish"
  | "rate_followup"
  | "auto_pricing";

export declare const SCOPE_META: Record<GuardScopeKey, string>;

export interface GuardEgressLike {
  egress_id: string;
  health_status?: string;
  isolation_ok?: boolean;
  requires_ip_isolation?: boolean;
  requires_manual_ack?: boolean;
  cooldown_until?: number | null;
  public_ip_masked?: string;
  verified_public_ip_masked?: string;
  backoff?: {
    level?: number;
    last_risk_at?: string | null;
    last_cooldown_until?: number | null;
  };
  [key: string]: unknown;
}

export interface GuardEventLike {
  ts?: number | string;
  type?: string;
  egress_id?: string;
  source?: string;
  action?: string;
  outcome?: string;
  risk_code?: string | null;
  risk_hit?: boolean;
  ok?: boolean;
  reason?: string | null;
  public_ip_masked?: string;
  health_status?: string;
  [key: string]: unknown;
}

export interface GuardGlobalLike {
  kill_switch?: boolean;
  kill_reason?: string | null;
  kill_triggered_at?: string | null;
  circuit_state?: string;
}

export interface GuardOverviewLike {
  global_guard?: GuardGlobalLike;
  egress_ledger?: Record<string, GuardEgressLike> | GuardEgressLike[];
  paused_scopes?: Record<string, boolean>;
  recent_events?: GuardEventLike[];
}

export interface GuardBannerSeverity {
  level: "critical" | "manual" | "cooldown" | "normal";
  tone: "danger" | "warning" | "success";
  title: string;
  detail: string;
  primaryEgressId: string | null;
  cooldownUntil: number | null;
  backoffLevel: number;
  lastRiskCode: string | null;
  triggeredAt: string | null;
}

export interface CountdownResult {
  text: string;
  remainingMs: number;
  expired: boolean;
}

export interface QuotaUsage {
  used: number;
  limit: number;
  percent: number;
  rawPercent: number;
  level: "normal" | "warning" | "danger";
}

export interface PausedScopeItem {
  key: GuardScopeKey;
  label: string;
  paused: boolean;
}

export interface IsolationMeta {
  tone: "success" | "danger" | "neutral";
  label: string;
}

export interface NormalizedRecentEvent {
  key: string;
  timeText: string;
  egressId: string;
  source: string;
  action: string;
  outcome: string;
  detail: string;
  isRisk: boolean;
}

export declare function escapeHtml(value: unknown): string;

export declare function normalizeEgressList(
  ledger: Record<string, GuardEgressLike> | GuardEgressLike[] | null | undefined,
): GuardEgressLike[];

export declare function getBannerSeverity(
  guard: GuardOverviewLike | null | undefined,
  nowMs?: number,
): GuardBannerSeverity;

export declare function formatCountdown(
  targetMs: number | null | undefined,
  nowMs?: number,
): CountdownResult;

export declare function calcQuotaUsage(
  used: number | null | undefined,
  limit: number | null | undefined,
): QuotaUsage;

export declare function normalizePausedScopes(
  guard: GuardOverviewLike | null | undefined,
): PausedScopeItem[];

export declare function getIsolationMeta(
  entry: GuardEgressLike | null | undefined,
): IsolationMeta;

export declare function findLastRiskCode(
  recentEvents: GuardEventLike[] | null | undefined,
  egressId?: string,
): string | null;

export declare function formatClockTime(msOrIso: number | string | null | undefined): string;

export declare function normalizeRecentEvents(
  events: GuardEventLike[] | null | undefined,
  limit?: number,
): NormalizedRecentEvent[];
