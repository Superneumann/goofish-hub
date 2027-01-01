import {
  Activity,
  ArrowRightLeft,
  Bell,
  FileText,
  Radar,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Store,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusBadge } from "@/components/ui/status-badge";
import { GuardLedgerPanel } from "@/components/guard-ledger-panel";
import {
  type GuardOverviewResponse,
  type HealthResponse,
  type RuntimeProbe,
  type StatusResponse,
  type WorkerOverview,
  formatTime,
  formatUptime,
} from "@/lib/api";

interface OverviewPanelProps {
  health: HealthResponse | null;
  status: StatusResponse | null;
  capabilities: string[];
  pricingRuleCount: number;
  draftCount: number;
  alertCount: number;
  loading: boolean;
  onNavigate: (tab: string) => void;
  guard?: GuardOverviewResponse | null;
  workers?: WorkerOverview[];
  nowMs?: number;
  agentToken?: string;
  guardRefreshing?: boolean;
  onRefreshGuard?: () => void | Promise<void>;
}

const RUNTIME_ITEMS: Array<{
  key: keyof StatusResponse["runtime"];
  title: string;
  subtitle: string;
  isolationNote: string;
  icon: typeof Radar;
}> = [
  {
    key: "monitor",
    title: "市场监控采集",
    subtitle: "独立小号定时巡检与 AI 选品推送",
    isolationNote: "独立小号物理隔离",
    icon: Radar,
  },
  {
    key: "seller_ops",
    title: "卖家运营引擎",
    subtitle: "自动发货、每日擦亮、评价与求小红花",
    isolationNote: "受保护常驻 · 不随 Hub 重启",
    icon: Store,
  },
  {
    key: "listing",
    title: "程序化上架连接器",
    subtitle: "离线草稿校验、单图上传与 Dry-Run 预览",
    isolationNote: "默认仅预览 · 生产发布显式开关",
    icon: FileText,
  },
  {
    key: "captcha_assist",
    title: "验证协助服务",
    subtitle: "本机回环自动轨迹 + 桌面人工接管兜底",
    isolationNote: "仅监听 127.0.0.1:18781",
    icon: ShieldCheck,
  },
];

function probeBadge(probe?: RuntimeProbe) {
  if (!probe) {
    return <StatusBadge tone="neutral">未探测</StatusBadge>;
  }
  if (probe.reachable) {
    return <StatusBadge tone="success">在线 · {probe.latencyMs}ms</StatusBadge>;
  }
  return <StatusBadge tone="danger">未运行 / 离线</StatusBadge>;
}

export function OverviewPanel({
  health,
  status,
  capabilities,
  pricingRuleCount,
  draftCount,
  alertCount,
  loading,
  onNavigate,
  guard = null,
  workers,
  nowMs,
  agentToken,
  guardRefreshing = false,
  onRefreshGuard,
}: OverviewPanelProps) {
  return (
    <div className="space-y-4">
      <div className="callout-accent callout-accent--warning space-y-1 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="flex items-center gap-2 font-medium">
            <ShieldAlert className="size-4 shrink-0" />
            卖家主引擎受保护常驻与风控隔离边界
          </span>
          <StatusBadge tone="warning" className="shrink-0">生命周期解耦</StatusBadge>
        </div>
        <p className="text-xs leading-relaxed opacity-90">
          本控制台与 Hub 中枢的刷新、重启或升级绝不连带启停卖家主进程；监控采集须固定使用独立小号，严禁同号双连接。
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>市场监控线索</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {loading && !status ? <Skeleton className="h-8 w-16" /> : (status?.counts.monitor ?? 0)}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0">
            <Button variant="link" className="h-auto p-0 text-xs" onClick={() => onNavigate("events")}>
              查看监控与卖家事件
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>阶梯议价规则</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {loading && !status ? <Skeleton className="h-8 w-16" /> : pricingRuleCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0">
            <Button variant="link" className="h-auto p-0 text-xs" onClick={() => onNavigate("pricing")}>
              配置底价护栏与阶梯策略
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>上架草稿箱</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {loading && !status ? <Skeleton className="h-8 w-16" /> : draftCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0">
            <Button variant="link" className="h-auto p-0 text-xs" onClick={() => onNavigate("drafts")}>
              管理草稿与 Dry-Run 预览
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>跨项目交接 / 告警</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {loading && !status ? (
                <Skeleton className="h-8 w-20" />
              ) : (
                `${status?.counts.handoffs ?? 0} / ${alertCount}`
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0 flex items-center gap-3">
            <Button variant="link" className="h-auto p-0 text-xs" onClick={() => onNavigate("handoffs")}>
              交接清单
            </Button>
            <Button variant="link" className="h-auto p-0 text-xs" onClick={() => onNavigate("ops")}>
              告警台账
            </Button>
          </CardContent>
        </Card>
      </div>

      <div>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">子能力运行态（实时回环探测）</h2>
          <span className="text-xs text-muted-foreground">
            中枢端口：{health?.port ?? 18780} · 运行时长：{formatUptime(health?.uptimeSec)}
          </span>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {RUNTIME_ITEMS.map((item) => {
            const Icon = item.icon;
            const probe = status?.runtime[item.key];
            return (
              <Card key={item.key}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-secondary-foreground">
                        <Icon className="size-4" />
                      </div>
                      <div className="min-w-0 space-y-1">
                        <CardTitle className="text-base">{item.title}</CardTitle>
                        <CardDescription className="text-xs leading-relaxed">{item.subtitle}</CardDescription>
                      </div>
                    </div>
                    <div className="shrink-0">{probeBadge(probe)}</div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-2 pt-0 text-xs text-muted-foreground">
                  <Separator />
                  <div className="flex items-center justify-between pt-1">
                    <span>{item.isolationNote}</span>
                    <span>检测时间：{formatTime(probe?.checkedAt)}</span>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>

      <GuardLedgerPanel
        guard={guard}
        workers={workers}
        nowMs={nowMs}
        agentToken={agentToken}
        refreshing={guardRefreshing}
        onRefresh={onRefreshGuard ?? (() => undefined)}
      />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Activity className="size-4 text-primary" />
            已声明能力清单与快捷导航
          </CardTitle>
          <CardDescription>
            供工作台与跨项目调用方按中性能力契约发现（GET /api/v1/capabilities）。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {capabilities.length === 0 ? (
              <span className="text-xs text-muted-foreground">尚未加载能力列表</span>
            ) : (
              capabilities.map((cap) => (
                <Badge key={cap} variant="secondary" className="font-mono text-xs">
                  {cap}
                </Badge>
              ))
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => onNavigate("pricing")}>
              <Sparkles className="size-4" />
              议价规则模板
            </Button>
            <Button size="sm" variant="outline" onClick={() => onNavigate("drafts")}>
              <FileText className="size-4" />
              新建上架草稿
            </Button>
            <Button size="sm" variant="outline" onClick={() => onNavigate("handoffs")}>
              <ArrowRightLeft className="size-4" />
              跨项目交接
            </Button>
            <Button size="sm" variant="outline" onClick={() => onNavigate("ops")}>
              <Bell className="size-4" />
              告警与评价台账
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
