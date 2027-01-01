import * as React from "react";
import {
  Activity,
  ArrowRightLeft,
  Bell,
  FileText,
  KeyRound,
  LayoutDashboard,
  Maximize2,
  Minimize2,
  RefreshCw,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { DraftsPanel } from "@/components/drafts-panel";
import { GuardStatusBar } from "@/components/guard-status-bar";
import { EventsPanel } from "@/components/events-panel";
import { HandoffsPanel } from "@/components/handoffs-panel";
import { OpsPanel } from "@/components/ops-panel";
import { OverviewPanel } from "@/components/overview-panel";
import { PricingPanel } from "@/components/pricing-panel";
import { TrendsPanel } from "@/components/trends-panel";
import {
  type GuardOverviewResponse,
  type HandoffRecord,
  type HealthResponse,
  type HubEventRecord,
  type ListingDraft,
  type OpsAlertRecord,
  type OpsFollowupRecord,
  type PricingRule,
  type StatusResponse,
  type WorkerOverview,
  HubApiError,
  formatHubError,
  hubApi,
} from "@/lib/api";
import { normalizeEgressList } from "@/lib/guard-view";

type NavKey =
  | "overview"
  | "pricing"
  | "trends"
  | "drafts"
  | "events"
  | "ops"
  | "handoffs";

const NAV_ITEMS: Array<{ key: NavKey; label: string; icon: typeof LayoutDashboard }> = [
  { key: "overview", label: "运行总览", icon: LayoutDashboard },
  { key: "pricing", label: "阶梯议价", icon: Sparkles },
  { key: "trends", label: "爆款趋势", icon: TrendingUp },
  { key: "drafts", label: "上架草稿箱", icon: FileText },
  { key: "events", label: "实时事件流", icon: Activity },
  { key: "ops", label: "运营告警", icon: Bell },
  { key: "handoffs", label: "跨项目交接", icon: ArrowRightLeft },
];

export default function App() {
  const [activeNav, setActiveNav] = React.useState<NavKey>("overview");
  const [loading, setLoading] = React.useState(true);
  const [hubOnline, setHubOnline] = React.useState(false);
  const [focusMode, setFocusMode] = React.useState(false);
  const [guardOverview, setGuardOverview] = React.useState<GuardOverviewResponse | null>(null);
  const [guardWorkers, setGuardWorkers] = React.useState<WorkerOverview[]>([]);
  const [guardError, setGuardError] = React.useState<string | null>(null);
  const [guardAuthError, setGuardAuthError] = React.useState<string | null>(null);
  const [guardLastUpdatedAt, setGuardLastUpdatedAt] = React.useState<number | null>(null);
  const [guardPollingPaused, setGuardPollingPaused] = React.useState(false);
  const [guardRefreshing, setGuardRefreshing] = React.useState(false);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const refreshSeqRef = React.useRef(0);
  const guardSeqRef = React.useRef(0);
  const guardOverviewRef = React.useRef<GuardOverviewResponse | null>(null);
  const cooldownZeroRef = React.useRef<Set<string>>(new Set());
  guardOverviewRef.current = guardOverview;

  const [health, setHealth] = React.useState<HealthResponse | null>(null);
  const [status, setStatus] = React.useState<StatusResponse | null>(null);
  const [capabilities, setCapabilities] = React.useState<string[]>([]);
  const [rules, setRules] = React.useState<PricingRule[]>([]);
  const [pricingAuthError, setPricingAuthError] = React.useState<string | null>(null);
  const [drafts, setDrafts] = React.useState<ListingDraft[]>([]);
  const [monitorEvents, setMonitorEvents] = React.useState<HubEventRecord[]>([]);
  const [sellerEvents, setSellerEvents] = React.useState<HubEventRecord[]>([]);
  const [alerts, setAlerts] = React.useState<OpsAlertRecord[]>([]);
  const [followups, setFollowups] = React.useState<OpsFollowupRecord[]>([]);
  const [handoffs, setHandoffs] = React.useState<HandoffRecord[]>([]);

  const [agentToken, setAgentToken] = React.useState("");
  const [tokenDraft, setTokenDraft] = React.useState("");
  const [tokenDialogOpen, setTokenDialogOpen] = React.useState(false);

  const fetchGuardOnly = React.useCallback(async () => {
    const seq = guardSeqRef.current + 1;
    guardSeqRef.current = seq;
    setGuardRefreshing(true);
    try {
      const guardRes = await hubApi.getGuardOverview();
      if (guardSeqRef.current !== seq) return;
      if (
        guardRes?.guard &&
        typeof guardRes.guard === "object" &&
        guardRes.guard.global_guard &&
        typeof guardRes.guard.global_guard === "object"
      ) {
        setGuardOverview(guardRes.guard);
        setGuardWorkers(Array.isArray(guardRes?.workers) ? guardRes.workers : []);
        setGuardError(null);
        setGuardAuthError(null);
        setGuardLastUpdatedAt(Date.now());
      } else {
        setGuardOverview(null);
        setGuardError("响应结构异常");
      }
    } catch (error) {
      if (guardSeqRef.current !== seq) return;
      if (error instanceof HubApiError && (error.status === 401 || error.status === 403)) {
        setGuardAuthError(formatHubError(error));
        setGuardPollingPaused(true);
      } else {
        setGuardError(formatHubError(error));
      }
    } finally {
      if (guardSeqRef.current === seq) {
        setGuardRefreshing(false);
      }
    }
  }, [agentToken]);

  const refreshAll = React.useCallback(
    async (silent = false) => {
      const seq = refreshSeqRef.current + 1;
      refreshSeqRef.current = seq;
      setLoading(true);
      void fetchGuardOnly();
      try {
        const [
          healthRes,
          statusRes,
          capsRes,
          draftsRes,
          monitorRes,
          sellerRes,
          alertsRes,
          followupsRes,
          handoffsRes,
        ] = await Promise.all([
          hubApi.getHealth(),
          hubApi.getStatus(),
          hubApi.getCapabilities(),
          hubApi.getDrafts(100),
          hubApi.getMonitorEvents(100),
          hubApi.getSellerEvents(100),
          hubApi.getOpsAlerts(100),
          hubApi.getOpsFollowups(100),
          hubApi.getHandoffs(),
        ]);

        if (refreshSeqRef.current !== seq) {
          return;
        }
        setHubOnline(true);
        setHealth(healthRes);
        setStatus(statusRes);
        setCapabilities(capsRes.capabilities ?? []);
        setDrafts(draftsRes.drafts ?? []);
        setMonitorEvents(monitorRes.events ?? []);
        setSellerEvents(sellerRes.events ?? []);
        setAlerts(alertsRes.alerts ?? []);
        setFollowups(followupsRes.followups ?? []);
        setHandoffs(handoffsRes.handoffs ?? []);

        try {
          const rulesRes = await hubApi.getPricingRules(agentToken);
          if (refreshSeqRef.current !== seq) return;
          setRules(rulesRes.rules ?? []);
          setPricingAuthError(null);
        } catch (pricingError) {
          if (refreshSeqRef.current !== seq) return;
          setRules([]);
          setPricingAuthError(formatHubError(pricingError));
        }

        if (!silent) {
          toast.success("已刷新中枢最新状态");
        }
      } catch (error) {
        if (refreshSeqRef.current !== seq) {
          return;
        }
        setHubOnline(false);
        if (!silent) {
          toast.error(formatHubError(error));
        }
      } finally {
        if (refreshSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [agentToken, fetchGuardOnly],
  );

  React.useEffect(() => {
    void refreshAll(true);
  }, [refreshAll]);

  React.useEffect(() => {
    setGuardPollingPaused(false);
    cooldownZeroRef.current.clear();
  }, [agentToken]);

  React.useEffect(() => {
    if (guardPollingPaused) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchGuardOnly();
      }
    }, 15000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchGuardOnly();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [fetchGuardOnly, guardPollingPaused]);

  React.useEffect(() => {
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      const guard = guardOverviewRef.current;
      if (!guard) return;
      const entries = normalizeEgressList(
        guard.egress_ledger as unknown as Parameters<typeof normalizeEgressList>[0],
      );
      const activeKeys = new Set<string>();
      let triggered = false;
      for (const entry of entries) {
        const cooldownUntil = entry.cooldown_until;
        if (typeof cooldownUntil !== "number" || cooldownUntil <= 0) continue;
        const key = `${entry.egress_id}:${cooldownUntil}`;
        activeKeys.add(key);
        if (now >= cooldownUntil && !cooldownZeroRef.current.has(key)) {
          cooldownZeroRef.current.add(key);
          triggered = true;
        }
      }
      if (triggered) {
        void fetchGuardOnly();
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [fetchGuardOnly]);

  const handleJumpToEgress = React.useCallback((egressId: string) => {
    setActiveNav("overview");
    window.setTimeout(() => {
      const targetId = `guard-egress-row-${egressId}`;
      const target = document.getElementById(targetId);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      if (window.location.hash !== `#${targetId}`) {
        window.location.hash = `#${targetId}`;
      }
    }, 60);
  }, []);

  React.useEffect(() => {
    if (!focusMode) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setFocusMode(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focusMode]);

  const activeTitle = NAV_ITEMS.find((item) => item.key === activeNav)?.label ?? "运行总览";

  const handleSaveToken = (event: React.FormEvent) => {
    event.preventDefault();
    setAgentToken(tokenDraft.trim());
    setTokenDialogOpen(false);
    toast.success("已更新当前页面会话 Token（仅存于内存，刷新页面即清空）");
  };

  return (
    <SidebarProvider style={{ "--sidebar-width": "14rem" } as React.CSSProperties}>
      {focusMode ? null : (
      <Sidebar collapsible="icon">
        <SidebarHeader className="border-b border-sidebar-border px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground text-sm font-bold">
              XY
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">闲鱼运营中枢</div>
              <div className="truncate text-xs text-muted-foreground">
                127.0.0.1:{health?.port ?? 18780}
              </div>
            </div>
          </div>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>运营模块</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <SidebarMenuItem key={item.key}>
                      <SidebarMenuButton
                        isActive={activeNav === item.key}
                        onClick={() => setActiveNav(item.key)}
                      >
                        <Icon className="size-4" />
                        <span>{item.label}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>

        <SidebarFooter className="border-t border-sidebar-border p-3 text-xs text-muted-foreground">
          <div className="flex items-center justify-between">
            <span>本地回环模式</span>
            <StatusBadge tone={hubOnline ? "success" : "neutral"} className="text-[11px]">
              {hubOnline ? "已连接" : "离线"}
            </StatusBadge>
          </div>
        </SidebarFooter>
      </Sidebar>
      )}

      <SidebarInset className={focusMode ? "relative" : undefined}>
        {focusMode ? null : (
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b bg-background/95 px-4 backdrop-blur">
          <SidebarTrigger />
          <Separator orientation="vertical" className="h-5" />
          <h1 className="text-base font-semibold text-foreground">{activeTitle}</h1>

          <div className="ml-auto flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setTokenDraft(agentToken);
                setTokenDialogOpen(true);
              }}
            >
              <KeyRound className="size-3.5" />
              {agentToken ? "已设会话 Token" : "会话 Token"}
            </Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void refreshAll(false)}>
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新
            </Button>
            <Button size="sm" variant="outline" onClick={() => setFocusMode(true)}>
              <Maximize2 className="size-3.5" />
              专注模式
            </Button>
          </div>
        </header>
        )}

        {focusMode ? (
          <Button
            size="sm"
            variant="outline"
            className="absolute top-3 right-4 z-30 shadow-sm"
            onClick={() => setFocusMode(false)}
          >
            <Minimize2 className="size-3.5" />
            退出专注
          </Button>
        ) : null}

        <main className="mx-auto w-full max-w-6xl flex-1 p-5">
          {focusMode ? null : (
            <div className="mb-4">
              <GuardStatusBar
                guard={guardOverview}
                guardError={guardError}
                guardAuthError={guardAuthError}
                lastUpdatedAt={guardLastUpdatedAt}
                refreshing={guardRefreshing}
                agentToken={agentToken}
                nowMs={nowMs}
                onRefresh={() => refreshAll(true)}
                onJumpToEgress={handleJumpToEgress}
                onOpenTokenDialog={() => {
                  setTokenDraft(agentToken);
                  setTokenDialogOpen(true);
                }}
              />
            </div>
          )}
          {activeNav === "overview" ? (
            <OverviewPanel
              health={health}
              status={status}
              capabilities={capabilities}
              pricingRuleCount={rules.length}
              draftCount={drafts.length}
              alertCount={alerts.length}
              loading={loading}
              onNavigate={(tab) => setActiveNav(tab as NavKey)}
              guard={guardOverview}
              workers={guardWorkers}
              nowMs={nowMs}
              agentToken={agentToken}
              guardRefreshing={guardRefreshing}
              onRefreshGuard={fetchGuardOnly}
            />
          ) : null}

          {activeNav === "pricing" ? (
            <PricingPanel
              rules={rules}
              authError={pricingAuthError}
              agentToken={agentToken}
              onRefresh={() => refreshAll(true)}
              onOpenTokenDialog={() => {
                setTokenDraft(agentToken);
                setTokenDialogOpen(true);
              }}
            />
          ) : null}

          {activeNav === "trends" ? (
            <TrendsPanel
              agentToken={agentToken}
              onOpenTokenDialog={() => {
                setTokenDraft(agentToken);
                setTokenDialogOpen(true);
              }}
            />
          ) : null}

          {activeNav === "drafts" ? (
            <DraftsPanel drafts={drafts} token={agentToken} onRefresh={() => refreshAll(true)} />
          ) : null}

          {activeNav === "events" ? (
            <EventsPanel
              monitorEvents={monitorEvents}
              sellerEvents={sellerEvents}
              onRefresh={() => refreshAll(true)}
            />
          ) : null}

          {activeNav === "ops" ? <OpsPanel alerts={alerts} followups={followups} /> : null}

          {activeNav === "handoffs" ? (
            <HandoffsPanel
              handoffs={handoffs}
              token={agentToken}
              onRefresh={() => refreshAll(true)}
              onNavigateDrafts={() => setActiveNav("drafts")}
            />
          ) : null}
        </main>
      </SidebarInset>

      <Dialog open={tokenDialogOpen} onOpenChange={setTokenDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>配置页面会话 Token（仅内存态）</DialogTitle>
            <DialogDescription>
              如果本机 Hub 配置了 XIANYU_HUB_AGENT_TOKEN，议价规则读写、草稿写操作、交接写入、全局急停与人工复位均需携带该 Bearer Token。此值仅保留在当前浏览器标签页内存中，不写入 localStorage 或文件。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveToken} className="space-y-3">
            <Input
              type="password"
              placeholder="留空表示无鉴权本机开发模式"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setTokenDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit">应用到当前会话</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </SidebarProvider>
  );
}
