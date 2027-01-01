"use client";

import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  formatTime,
  hubApi,
  type GuardCounters,
  type GuardEgressEntry,
  type GuardOverviewResponse,
  type WorkerOverview,
} from "@/lib/api";
import {
  BACKOFF_LEVEL_LABELS,
  calcQuotaUsage,
  findLastRiskCode,
  formatCountdown,
  getIsolationMeta,
  normalizeEgressList,
  normalizeRecentEvents,
} from "@/lib/guard-view";
import type { GuardEventLike, GuardEgressLike } from "@/lib/guard-view";
import { cn } from "@/lib/utils";

export interface GuardLedgerPanelProps {
  guard: GuardOverviewResponse | null;
  workers?: WorkerOverview[];
  nowMs?: number;
  agentToken?: string | null;
  refreshing?: boolean;
  onRefresh: () => void | Promise<void>;
  onError?: (message: string) => void;
}

function readMetaText(entry: GuardEgressEntry, key: string): string {
  const value = entry.meta ? entry.meta[key] : undefined;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "—";
}

function readMetaNumber(entry: GuardEgressEntry, key: string): number | null {
  const value = entry.meta ? entry.meta[key] : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function healthTone(status: string): StatusTone {
  if (status === "CLOSED" || status === "OK" || status === "HEALTHY") return "success";
  if (status === "COOLDOWN") return "warning";
  if (status === "FAIL_CLOSED" || status === "OPEN_MANUAL" || status === "DEGRADED") return "danger";
  return "neutral";
}

function isolationTone(tone: "success" | "danger" | "neutral"): StatusTone {
  return tone;
}

function quotaColorVar(level: "normal" | "warning" | "danger"): string {
  if (level === "danger") return "var(--danger)";
  if (level === "warning") return "var(--warning)";
  return "var(--success)";
}

function QuotaBar({ label, used, limit }: { label: string; used: number | null | undefined; limit: number | null | undefined }) {
  const usage = calcQuotaUsage(used, limit);
  const displayPercent = Math.round(usage.rawPercent);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">
          {usage.used} / {usage.limit} ({displayPercent}%)
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${usage.percent}%`, backgroundColor: quotaColorVar(usage.level) }}
        />
      </div>
    </div>
  );
}

function WindowStats({ title, counters }: { title: string; counters: GuardCounters | undefined }) {
  const success = counters?.success ?? 0;
  const fail = counters?.fail ?? 0;
  const riskHit = counters?.risk_hit ?? 0;
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      <span className="text-muted-foreground">{title}</span>
      <span className="tabular-nums">
        成功 {success} / 失败 {fail} /{" "}
        <span className={cn(riskHit > 0 && "font-medium text-destructive")}>风控命中 {riskHit}</span>
      </span>
    </div>
  );
}

function readListPerDay(guard: GuardOverviewResponse | null): number {
  const value = guard?.policy?.list_per_day;
  return typeof value === "number" && Number.isFinite(value) ? value : 120;
}

function isResettable(entry: GuardEgressEntry): boolean {
  return (
    entry.requires_manual_ack === true ||
    entry.health_status === "COOLDOWN" ||
    entry.health_status === "OPEN_MANUAL" ||
    entry.health_status === "FAIL_CLOSED"
  );
}

export function GuardLedgerPanel({
  guard,
  workers,
  nowMs,
  agentToken,
  refreshing = false,
  onRefresh,
  onError,
}: GuardLedgerPanelProps) {
  const effectiveNow = nowMs ?? Date.now();
  const [highlightedId, setHighlightedId] = React.useState<string | null>(null);

  const [probeTarget, setProbeTarget] = React.useState<GuardEgressEntry | null>(null);
  const [probeOk, setProbeOk] = React.useState<boolean | null>(null);
  const [probeIp, setProbeIp] = React.useState("");
  const [probeLatency, setProbeLatency] = React.useState("");
  const [probeSubmitting, setProbeSubmitting] = React.useState(false);
  const [probeError, setProbeError] = React.useState("");

  const [resetTarget, setResetTarget] = React.useState<GuardEgressEntry | null>(null);
  const [resetNote, setResetNote] = React.useState("");
  const [resetCookieUpdated, setResetCookieUpdated] = React.useState(false);
  const [resetSubmitting, setResetSubmitting] = React.useState(false);
  const [resetError, setResetError] = React.useState("");

  React.useEffect(() => {
    const syncFromHash = () => {
      const hash = window.location.hash;
      const prefix = "#guard-egress-row-";
      if (hash.startsWith(prefix)) {
        setHighlightedId(hash.slice(prefix.length));
      } else {
        setHighlightedId(null);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  const entries = React.useMemo(
    () => normalizeEgressList(guard?.egress_ledger as unknown as Record<string, GuardEgressLike> | undefined),
    [guard?.egress_ledger],
  );
  const recentEvents = React.useMemo(
    () => normalizeRecentEvents(guard?.recent_events as unknown as GuardEventLike[] | undefined, 20),
    [guard?.recent_events],
  );

  const hostNetwork = guard?.host_network;
  const policy = guard?.policy;

  const triggerRefresh = async () => {
    await Promise.resolve(onRefresh());
  };

  const openProbeDialog = (entry: GuardEgressEntry) => {
    setProbeTarget(entry);
    setProbeOk(null);
    setProbeIp("");
    setProbeLatency("");
    setProbeError("");
  };

  const closeProbeDialog = () => {
    if (probeSubmitting) return;
    setProbeTarget(null);
    setProbeError("");
  };

  const submitProbe = async () => {
    if (!probeTarget) return;
    if (probeOk === null) {
      setProbeError("请显式选择探针结果（成功 / 失败）");
      return;
    }
    const publicIp = probeIp.trim();
    if (!publicIp) {
      setProbeError("请填写探测到的出口公网 IP（服务端自动脱敏并加盐哈希）");
      return;
    }
    let latency: number | undefined;
    if (probeLatency.trim()) {
      const parsed = Number(probeLatency.trim());
      if (!Number.isFinite(parsed) || parsed < 0) {
        setProbeError("延迟 ms 必须为非负数字");
        return;
      }
      latency = parsed;
    }
    setProbeSubmitting(true);
    setProbeError("");
    try {
      const meta: Record<string, unknown> = {};
      if (typeof latency === "number") meta.latency_ms = latency;
      await hubApi.reportEgressProbe(
        {
          egress_id: probeTarget.egress_id,
          ok: probeOk,
          public_ip: publicIp,
          meta: Object.keys(meta).length > 0 ? meta : undefined,
        },
        agentToken || undefined,
      );
      setProbeTarget(null);
      await triggerRefresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "上报探针失败";
      setProbeError(message);
      onError?.(message);
    } finally {
      setProbeSubmitting(false);
    }
  };

  const openResetDialog = (entry: GuardEgressEntry) => {
    setResetTarget(entry);
    setResetNote("");
    setResetCookieUpdated(false);
    setResetError("");
  };

  const closeResetDialog = () => {
    if (resetSubmitting) return;
    setResetTarget(null);
    setResetError("");
  };

  const submitReset = async () => {
    if (!resetTarget) return;
    const note = resetNote.trim();
    if (!note) {
      setResetError("请填写人工解锁原因");
      return;
    }
    if (!resetCookieUpdated) {
      setResetError("请勾选确认已完成人工验证或更换小号 Cookie");
      return;
    }
    setResetSubmitting(true);
    setResetError("");
    try {
      await hubApi.ackGuardReset(resetTarget.egress_id, note, agentToken || undefined, true);
      setResetTarget(null);
      await triggerRefresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "人工解锁失败";
      setResetError(message);
      onError?.(message);
    } finally {
      setResetSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>本机直连基线</CardTitle>
            <CardDescription className="leading-relaxed">
              仅刷新账本读取当前状态；不会盲发空探活请求，避免误触发 FAIL_CLOSED。
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void triggerRefresh()}
            disabled={refreshing}
          >
            {refreshing ? "刷新中…" : "刷新账本"}
          </Button>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">本机直连出口 IP</span>
              <span className="tabular-nums">{hostNetwork?.direct_public_ip_masked || "—"}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">最近探活</span>
              <span className="tabular-nums">{hostNetwork?.last_probed_at || "未探活"}</span>
            </div>
            <StatusBadge tone={hostNetwork?.probe_ok ? "success" : hostNetwork?.last_probed_at ? "danger" : "neutral"}>
              {hostNetwork?.probe_ok ? "探针正常" : hostNetwork?.last_probed_at ? "探活失败" : "未探活"}
            </StatusBadge>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>采集 Worker 在线态</CardTitle>
          <CardDescription>展示已注册采集 Worker 的在线状态与滑块验证等待情况。</CardDescription>
        </CardHeader>
        <CardContent>
          {!workers || workers.length === 0 ? (
            <div className="callout-accent rounded-md p-4 text-sm text-muted-foreground">
              暂无已注册采集 Worker
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {workers.map((worker) => {
                const waiting = worker.verify_state?.state === "waiting";
                return (
                  <div
                    key={worker.worker_id}
                    className={cn(
                      "flex flex-col gap-2 rounded-md border p-3",
                      waiting && "callout-accent",
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{worker.worker_id}</span>
                      <StatusBadge tone={worker.online ? "success" : "neutral"}>
                        {worker.online ? "在线" : "离线"}
                      </StatusBadge>
                      {waiting && <StatusBadge tone="warning">待拖滑块</StatusBadge>}
                    </div>
                    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                      <span>账号 {worker.account || "—"}</span>
                      <span>出口 {worker.egress_id || "—"}</span>
                      <span>
                        版本 {worker.version || "—"} · 状态 {worker.effective_state || "—"}
                      </span>
                      <span className="tabular-nums">
                        最近心跳 {worker.last_seen ? formatTime(worker.last_seen) : "—"}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>出口健康账本</CardTitle>
          <CardDescription>按出口查看隔离状态、健康态、退避倒计时与滑动窗口配额。</CardDescription>
        </CardHeader>
        <CardContent>
          {entries.length === 0 ? (
            <div className="callout-accent rounded-md p-4 text-sm text-muted-foreground">
              暂无出口账本记录。完成一次本机基线探活或上报探针后，账本将在此显示。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>出口标识与角色</TableHead>
                    <TableHead>脱敏 IP 与隔离校验</TableHead>
                    <TableHead>健康态与退避</TableHead>
                    <TableHead>滑动窗口统计</TableHead>
                    <TableHead className="min-w-[220px]">详情配额</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((rawEntry) => {
                    const entry = rawEntry as unknown as GuardEgressEntry;
                    const label =
                      entry.label ||
                      (typeof entry.meta?.label === "string" ? entry.meta.label : "") ||
                      entry.egress_id;
                    const typeText = entry.type || readMetaText(entry, "type");
                    const roleText = entry.role || readMetaText(entry, "role");
                    const maskedIp = entry.public_ip_masked || entry.verified_public_ip_masked || "—";
                    const isolation = getIsolationMeta(rawEntry);
                    const lastRiskCode = findLastRiskCode(
                      guard?.recent_events as unknown as GuardEventLike[] | undefined,
                      entry.egress_id,
                    );
                    const backoffLevel = entry.backoff?.level ?? 0;
                    const backoffLabel =
                      BACKOFF_LEVEL_LABELS[backoffLevel as 1 | 2 | 3] ?? `L${backoffLevel}`;
                    const cooldownTarget =
                      entry.cooldown_until ?? entry.backoff?.last_cooldown_until ?? null;
                    const countdown = formatCountdown(cooldownTarget, effectiveNow);
                    const latencyMs = readMetaNumber(entry, "latency_ms");
                    const window1h = entry.counters?.window_1h;
                    const window24h = entry.counters?.window_24h;
                    const detailHour = window1h?.detail_reads ?? 0;
                    const detailDay = window24h?.detail_reads ?? 0;
                    const listHour = window1h?.list_reads ?? 0;
                    const listDay = window24h?.list_reads ?? 0;
                    const rowHighlighted = highlightedId === entry.egress_id;

                    return (
                      <TableRow
                        key={entry.egress_id}
                        id={`guard-egress-row-${entry.egress_id}`}
                        className={cn(rowHighlighted && "bg-secondary/60 ring-1 ring-primary/40")}
                      >
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-2">
                              <span className="font-medium">{label}</span>
                              {entry.requires_manual_ack === true && (
                                <Badge variant="destructive">需人工解锁</Badge>
                              )}
                            </div>
                            <span className="text-xs text-muted-foreground">{entry.egress_id}</span>
                            <span className="text-xs text-muted-foreground">
                              类型 {typeText} · 角色 {roleText}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <span className="tabular-nums">{maskedIp}</span>
                            <StatusBadge tone={isolationTone(isolation.tone)}>{isolation.label}</StatusBadge>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-2">
                              <StatusBadge tone={healthTone(entry.health_status)}>
                                {entry.health_status || "UNKNOWN"}
                              </StatusBadge>
                            </div>
                            <span className="text-xs text-muted-foreground">
                              退避 {backoffLabel} · 倒计时{" "}
                              <span className="tabular-nums">{countdown.text}</span>
                            </span>
                            {lastRiskCode && (
                              <span className="text-xs font-medium text-destructive">
                                最近风控码 {lastRiskCode}
                              </span>
                            )}
                            <span className="text-xs text-muted-foreground">
                              延迟 {latencyMs === null ? "—" : `${latencyMs} ms`}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1.5">
                            <WindowStats title="1h" counters={window1h} />
                            <WindowStats title="24h" counters={window24h} />
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-2">
                            <QuotaBar
                              label="1h 详情数"
                              used={detailHour}
                              limit={policy?.detail_per_hour}
                            />
                            <QuotaBar
                              label="24h 详情数"
                              used={detailDay}
                              limit={policy?.detail_per_day}
                            />
                            <QuotaBar
                              label="1h 列表数"
                              used={listHour}
                              limit={policy?.list_per_hour}
                            />
                            <QuotaBar
                              label="24h 列表数"
                              used={listDay}
                              limit={readListPerDay(guard)}
                            />
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openProbeDialog(entry)}
                              disabled={probeSubmitting}
                            >
                              上报探针
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openResetDialog(entry)}
                              disabled={!isResettable(entry) || resetSubmitting}
                            >
                              人工解锁
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4">
          <Accordion type="single" collapsible defaultValue="recent-events">
            <AccordionItem value="recent-events" className="border-b-0">
              <AccordionTrigger className="py-2">
                近期风控事件（最近 {recentEvents.length} 条）
              </AccordionTrigger>
              <AccordionContent>
                {recentEvents.length === 0 ? (
                  <p className="text-sm text-muted-foreground">暂无近期风控事件。</p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>时间</TableHead>
                          <TableHead>出口</TableHead>
                          <TableHead>来源</TableHead>
                          <TableHead>动作</TableHead>
                          <TableHead>结果</TableHead>
                          <TableHead>风控码 / 原因</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {recentEvents.map((event) => (
                          <TableRow key={event.key}>
                            <TableCell className="tabular-nums">{event.timeText}</TableCell>
                            <TableCell>{event.egressId}</TableCell>
                            <TableCell>{event.source}</TableCell>
                            <TableCell>{event.action}</TableCell>
                            <TableCell>
                              <span className={cn(event.isRisk && "font-medium text-destructive")}>
                                {event.outcome}
                              </span>
                            </TableCell>
                            <TableCell className={cn(event.isRisk && "text-destructive")}>
                              {event.detail}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </CardContent>
      </Card>

      <Dialog open={probeTarget !== null} onOpenChange={(open) => !open && closeProbeDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>上报探针结果</DialogTitle>
            <DialogDescription>
              出口 {probeTarget?.egress_id} · 请显式选择探针结果并填写出口公网 IP（仅提交至本机回环 Hub，服务端会自动脱敏并加盐哈希，不落明文）。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <span className="text-sm font-medium">探针结果</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={probeOk === true ? "default" : "outline"}
                  onClick={() => setProbeOk(true)}
                  disabled={probeSubmitting}
                >
                  探针成功
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={probeOk === false ? "destructive" : "outline"}
                  onClick={() => setProbeOk(false)}
                  disabled={probeSubmitting}
                >
                  探针失败
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="guard-probe-ip">
                探测到的出口公网 IP
              </label>
              <Input
                id="guard-probe-ip"
                value={probeIp}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => setProbeIp(event.target.value)}
                placeholder="例如 203.0.113.20（服务端自动脱敏）"
                disabled={probeSubmitting}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="guard-probe-latency">
                延迟 ms（可选）
              </label>
              <Input
                id="guard-probe-latency"
                value={probeLatency}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                  setProbeLatency(event.target.value)
                }
                placeholder="例如 180"
                inputMode="numeric"
                disabled={probeSubmitting}
              />
            </div>
            {probeError && (
              <div className="callout-accent rounded-md p-2 text-sm text-destructive">{probeError}</div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeProbeDialog} disabled={probeSubmitting}>
              取消
            </Button>
            <Button onClick={() => void submitProbe()} disabled={probeSubmitting}>
              {probeSubmitting ? "提交中…" : "提交探针结果"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={resetTarget !== null} onOpenChange={(open) => !open && closeResetDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>人工解锁出口</DialogTitle>
            <DialogDescription>
              出口 {resetTarget?.egress_id} · 人工解锁前请确认已完成人工验证或更换小号 Cookie。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="guard-reset-note">
                解锁原因（必填）
              </label>
              <Input
                id="guard-reset-note"
                value={resetNote}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => setResetNote(event.target.value)}
                placeholder="例如：已完成人工滑块验证"
                disabled={resetSubmitting}
              />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={resetCookieUpdated}
                onCheckedChange={(checked) => setResetCookieUpdated(checked === true)}
                disabled={resetSubmitting}
              />
              <span>已确认完成人工验证或更换小号 Cookie（cookie_updated）</span>
            </label>
            {resetError && (
              <div className="callout-accent rounded-md p-2 text-sm text-destructive">{resetError}</div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeResetDialog} disabled={resetSubmitting}>
              取消
            </Button>
            <Button onClick={() => void submitReset()} disabled={resetSubmitting}>
              {resetSubmitting ? "提交中…" : "确认人工解锁"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default GuardLedgerPanel;
