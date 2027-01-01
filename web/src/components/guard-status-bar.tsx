import React, { useState } from "react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import type { GuardOverviewResponse } from "@/lib/api";
import { formatHubError, HubApiError, hubApi } from "@/lib/api";
import { BACKOFF_LEVEL_LABELS, formatClockTime, formatCountdown, getBannerSeverity, normalizePausedScopes } from "@/lib/guard-view";
import type { GuardOverviewLike } from "@/lib/guard-view";

export interface GuardStatusBarProps {
  guard: GuardOverviewResponse | null;
  guardError?: string | null;
  guardAuthError?: string | null;
  lastUpdatedAt?: number | null;
  refreshing?: boolean;
  agentToken: string;
  nowMs?: number;
  onRefresh: () => Promise<void> | void;
  onJumpToEgress?: (egressId: string) => void;
  onOpenTokenDialog: () => void;
}

function bannerToneClass(tone: "danger" | "warning" | "success" | "neutral"): string {
  if (tone === "danger") {
    return "callout-accent callout-accent--danger";
  }
  if (tone === "warning") {
    return "callout-accent callout-accent--warning";
  }
  if (tone === "neutral") {
    return "callout-accent callout-accent--neutral";
  }
  return "callout-accent";
}

export function GuardStatusBar({
  guard,
  guardError = null,
  guardAuthError = null,
  lastUpdatedAt = null,
  refreshing = false,
  agentToken,
  nowMs,
  onRefresh,
  onJumpToEgress,
  onOpenTokenDialog,
}: GuardStatusBarProps) {
  const [killDialogOpen, setKillDialogOpen] = useState(false);
  const [killReason, setKillReason] = useState("");
  const [killSubmitting, setKillSubmitting] = useState(false);
  const [killTargetEnabled, setKillTargetEnabled] = React.useState<boolean>(false);

  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const guardView = guard as GuardOverviewLike | null;
  const severity = getBannerSeverity(guardView, now);
  const scopes = normalizePausedScopes(guardView);
  const killSwitchActive = guardView?.global_guard?.kill_switch === true;
  const cooldownText = formatCountdown(severity.cooldownUntil, now);
  const backoffLabel =
    severity.backoffLevel > 0
      ? BACKOFF_LEVEL_LABELS[severity.backoffLevel as 1 | 2 | 3] ?? `L${severity.backoffLevel}`
      : null;

  const openKillDialog = () => {
    setKillReason("");
    setKillTargetEnabled(!killSwitchActive);
    setKillDialogOpen(true);
  };

  const handleKillSwitchSubmit = async () => {
    if (!guard) {
      return;
    }
    const trimmed = killReason.trim();
    if (trimmed.length === 0) {
      toast.error(killTargetEnabled ? "请填写急停原因" : "请填写解除急停原因");
      return;
    }
    const enable = killTargetEnabled;
    setKillSubmitting(true);
    try {
      await hubApi.setGuardKillSwitch(enable, trimmed, agentToken);
      toast.success(enable ? "已开启全局急停" : "已解除全局急停");
      setKillDialogOpen(false);
      await onRefresh();
    } catch (error) {
      if (error instanceof HubApiError && error.status === 401) {
        toast.error("鉴权未通过：请重新配置会话 Token");
        setKillDialogOpen(false);
        onOpenTokenDialog();
      } else {
        toast.error(formatHubError(error));
      }
    } finally {
      setKillSubmitting(false);
    }
  };

  const triggerAtText = severity.triggeredAt ? formatClockTime(severity.triggeredAt) : "--:--:--";

  const hasLoadIssue = !guard && Boolean(guardError || guardAuthError);
  const bannerTone: "danger" | "warning" | "success" | "neutral" = !guard
    ? hasLoadIssue
      ? "danger"
      : "neutral"
    : severity.tone;
  const badgeText = !guard
    ? hasLoadIssue
      ? "风控状态异常"
      : "风控未加载"
    : severity.level === "critical"
      ? "全局阻断"
      : severity.level === "manual"
        ? "需人工解锁"
        : severity.level === "cooldown"
          ? "退避冷却中"
          : "风控门禁正常";
  const headingText = !guard
    ? hasLoadIssue
      ? "风控状态读取失败"
      : "正在加载风控状态…"
    : severity.title;
  const descriptionText = !guard
    ? hasLoadIssue
      ? "暂无法同步风控门禁状态，其余总览模块仍可查看"
      : "等待 Hub 返回最新风控状态"
    : severity.level === "manual"
      ? `存在需人工接管解锁的出口（连续风控已达上限）${severity.primaryEgressId ? `：${severity.primaryEgressId}` : ""}`
      : severity.level === "normal"
        ? "风控门禁正常 · 配额与出口隔离保护中"
        : severity.detail;

  return (
    <div
      className={`${bannerToneClass(bannerTone)} flex flex-col gap-2.5 rounded-lg border border-border bg-card px-4 py-3 text-xs`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={bannerTone}>{badgeText}</StatusBadge>
        <span className="font-medium text-foreground">{headingText}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {descriptionText}
        </span>
        {severity.level === "critical" ? (
          <span className="text-muted-foreground">
            触发时间：<span className="text-foreground tabular-nums">{triggerAtText}</span>
          </span>
        ) : null}
        {severity.level === "cooldown" ? (
          <span className="flex flex-wrap items-center gap-2">
            {backoffLabel ? <StatusBadge tone="warning">{backoffLabel}</StatusBadge> : null}
            <span className="text-muted-foreground">
              倒计时：<span className="font-medium text-foreground tabular-nums">{cooldownText.text}</span>
            </span>
            {severity.lastRiskCode ? (
              <span className="text-muted-foreground">
                最近风控码：<span className="font-medium text-[var(--danger)]">{severity.lastRiskCode}</span>
              </span>
            ) : null}
          </span>
        ) : null}
        {severity.level === "manual" && severity.lastRiskCode ? (
          <span className="text-muted-foreground">
            最近风控码：<span className="font-medium text-[var(--danger)]">{severity.lastRiskCode}</span>
          </span>
        ) : null}
        {lastUpdatedAt ? (
          <span className="text-muted-foreground">
            更新：<span className="text-foreground tabular-nums">{formatClockTime(lastUpdatedAt)}</span>
          </span>
        ) : null}
      </div>

      {guardAuthError ? (
        <div className="callout-accent callout-accent--danger flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1">Bearer Token 鉴权失效：{guardAuthError}</span>
          <Button variant="outline" size="xs" className="shrink-0" onClick={onOpenTokenDialog}>
            配置会话 Token
          </Button>
        </div>
      ) : null}

      {guardError ? (
        <div className="callout-accent callout-accent--danger flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1">{guardError}</span>
          <Button variant="outline" size="xs" className="shrink-0" disabled={refreshing} onClick={() => void onRefresh()}>
            {refreshing ? "刷新中…" : "刷新状态"}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">受控范围：</span>
        {scopes.map((scope) => (
          <StatusBadge key={scope.key} tone={scope.paused ? "warning" : "success"}>
            {scope.label} · {scope.paused ? "已暂停" : "运行中"}
          </StatusBadge>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="min-w-0 text-muted-foreground">静默护栏：卖家主引擎（Ydisks）物理隔离，中枢熔断不连带重启</span>
        <div className="flex shrink-0 items-center gap-2">
          {(severity.level === "manual" || severity.level === "cooldown") &&
          severity.primaryEgressId &&
          onJumpToEgress ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                if (severity.primaryEgressId) {
                  onJumpToEgress(severity.primaryEgressId);
                }
              }}
            >
              跳转到出口行
            </Button>
          ) : null}
          <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void onRefresh()}>
            {refreshing ? "刷新中…" : "刷新状态"}
          </Button>
          {killSwitchActive ? (
            <Button variant="outline" size="sm" disabled={!guard} onClick={openKillDialog}>
              解除急停
            </Button>
          ) : (
            <Button variant="destructive" size="sm" disabled={!guard} onClick={openKillDialog}>
              一键急停
            </Button>
          )}
        </div>
      </div>

      <Dialog open={killDialogOpen} onOpenChange={setKillDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{killTargetEnabled ? "开启全局急停" : "解除全局急停"}</DialogTitle>
            <DialogDescription>
              {killTargetEnabled
                ? "开启后所有对外操作立即暂停；卖家主引擎 ydisks_seller_engine 受保护不重启。"
                : "解除后将恢复对外访问的风控放行；卖家主引擎 ydisks_seller_engine 受保护不重启。"}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label className="text-xs text-muted-foreground" htmlFor="guard-kill-reason">
              {killTargetEnabled ? "急停原因（必填）" : "解除原因（必填）"}
            </label>
            <Input
              id="guard-kill-reason"
              value={killReason}
              onChange={(event) => setKillReason(event.target.value)}
              placeholder={killTargetEnabled ? "例如：发现平台风控告警" : "例如：已确认平台风控解除"}
              disabled={killSubmitting}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setKillDialogOpen(false)}
              disabled={killSubmitting}
            >
              取消
            </Button>
            <Button
              variant={killTargetEnabled ? "destructive" : "default"}
              onClick={() => void handleKillSwitchSubmit()}
              disabled={killSubmitting || killReason.trim().length === 0}
            >
              {killSubmitting ? "提交中…" : killTargetEnabled ? "确认开启" : "确认解除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
