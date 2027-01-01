import * as React from "react";
import { Eye, Pin, PinOff, RefreshCw, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  HubApiError,
  type TrendItem,
  type TrendItemDetail,
  type TrendTab,
  formatHubError,
  formatTime,
  hubApi,
} from "@/lib/api";

export interface TrendsPanelProps {
  agentToken: string;
  onOpenTokenDialog: () => void;
}

interface FilterState {
  q: string;
  minPrice: string;
  maxPrice: string;
  minScore: string;
}

const EMPTY_FILTER: FilterState = {
  q: "",
  minPrice: "",
  maxPrice: "",
  minScore: "",
};

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
}

function formatPointTime(ts: unknown): string {
  const parsedMs =
    typeof ts === "number"
      ? ts
      : typeof ts === "string" && ts.trim() !== ""
        ? Number(ts)
        : Number.NaN;
  if (!Number.isFinite(parsedMs)) return "-";
  const date = new Date(parsedMs);
  if (Number.isNaN(date.getTime())) return "-";
  return formatTime(date.toISOString());
}

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

const STAGE_META: Record<
  string,
  { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }
> = {
  rising_hot: { label: "爆发飙升", tone: "danger" },
  early_signal: { label: "早期苗子", tone: "warning" },
  steady: { label: "稳态常青", tone: "success" },
  peaked_falling: { label: "见顶回落", tone: "info" },
  stale_or_noise: { label: "过期 / 噪声", tone: "neutral" },
};

function getStageMeta(stage: string) {
  return STAGE_META[stage] ?? { label: stage || "—", tone: "info" as const };
}

export function TrendsPanel({ agentToken, onOpenTokenDialog }: TrendsPanelProps) {
  const [tab, setTab] = React.useState<TrendTab>("rising");
  const [filterDraft, setFilterDraft] = React.useState<FilterState>(EMPTY_FILTER);
  const [appliedFilter, setAppliedFilter] = React.useState<FilterState>(EMPTY_FILTER);
  const [items, setItems] = React.useState<TrendItem[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [markingId, setMarkingId] = React.useState<string | null>(null);
  const [rebuilding, setRebuilding] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [authBlocked, setAuthBlocked] = React.useState(false);
  const [detailOpen, setDetailOpen] = React.useState(false);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detail, setDetail] = React.useState<TrendItemDetail | null>(null);
  const [detailError, setDetailError] = React.useState<string | null>(null);

  const rankingSeqRef = React.useRef(0);
  const detailSeqRef = React.useRef(0);

  const token = agentToken.trim();
  const hasToken = token !== "";

  const handleError = React.useCallback((error: unknown) => {
    setErrorMessage(formatHubError(error));
    if (error instanceof HubApiError && error.status === 401) {
      setAuthBlocked(true);
    }
  }, []);

  const loadRanking = React.useCallback(async () => {
    if (!hasToken) return;
    const seq = ++rankingSeqRef.current;
    setLoading(true);
    setErrorMessage(null);
    setAuthBlocked(false);
    try {
      const res = await hubApi.getTrendsRanking(
        {
          tab,
          q: appliedFilter.q.trim() || undefined,
          minPrice: parseOptionalNumber(appliedFilter.minPrice),
          maxPrice: parseOptionalNumber(appliedFilter.maxPrice),
          minScore: parseOptionalNumber(appliedFilter.minScore),
        },
        token,
      );
      if (seq !== rankingSeqRef.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
    } catch (error) {
      if (seq !== rankingSeqRef.current) return;
      setItems([]);
      handleError(error);
    } finally {
      if (seq === rankingSeqRef.current) setLoading(false);
    }
  }, [appliedFilter, hasToken, handleError, tab, token]);

  React.useEffect(() => {
    void loadRanking();
  }, [loadRanking]);

  const applyFilter = (event?: React.FormEvent) => {
    event?.preventDefault();
    const minPrice = parseOptionalNumber(filterDraft.minPrice);
    const maxPrice = parseOptionalNumber(filterDraft.maxPrice);
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      setErrorMessage("最低价不能高于最高价");
      return;
    }
    setAppliedFilter({ ...filterDraft });
  };

  const resetFilter = () => {
    setFilterDraft(EMPTY_FILTER);
    setAppliedFilter(EMPTY_FILTER);
  };

  const handleRebuild = async () => {
    if (!hasToken) {
      onOpenTokenDialog();
      return;
    }
    setRebuilding(true);
    try {
      const res = await hubApi.rebuildTrends(token);
      toast.success(
        `榜单已重建：扫描 ${res.scannedLines} 行，入库 ${res.itemCount} 条，耗时 ${res.elapsedMs}ms`,
      );
      await loadRanking();
    } catch (error) {
      handleError(error);
      toast.error(formatHubError(error));
    } finally {
      setRebuilding(false);
    }
  };

  const handleMark = async (
    item: TrendItem,
    action: "pin" | "unpin" | "dismiss" | "restore",
    rank: number | null = null,
  ) => {
    setMarkingId(item.item_id);
    try {
      await hubApi.postTrendMark(
        {
          item_id: item.item_id,
          action,
          rank,
        },
        token,
      );
      if (action === "dismiss") {
        toast.success("已移入 Tier C 停采");
      } else if (action === "restore") {
        toast.success("已恢复监控");
      } else if (action === "pin") {
        toast.success("已 Pin 置顶");
      } else {
        toast.success("已取消 Pin");
      }
      await loadRanking();
    } catch (error) {
      handleError(error);
      toast.error(formatHubError(error));
    } finally {
      setMarkingId(null);
    }
  };

  const openDetail = async (item: TrendItem) => {
    const seq = ++detailSeqRef.current;
    setDetailOpen(true);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await hubApi.getTrendItemDetail(item.item_id, token);
      if (seq !== detailSeqRef.current) return;
      setDetail(res.item);
    } catch (error) {
      if (seq !== detailSeqRef.current) return;
      setDetailError(formatHubError(error));
      handleError(error);
    } finally {
      if (seq === detailSeqRef.current) setDetailLoading(false);
    }
  };

  const handleDetailOpenChange = (open: boolean) => {
    if (!open) {
      detailSeqRef.current += 1;
      setDetailLoading(false);
    }
    setDetailOpen(open);
  };

  if (!hasToken) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>爆款趋势榜单</CardTitle>
          <CardDescription>
            榜单与打标接口需要会话 Bearer Token，请先配置与 Hub 一致的 Token。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="callout-accent callout-accent--warning flex flex-wrap items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-xs font-semibold">尚未配置会话 Token</p>
              <p className="text-xs opacity-90">配置后即可查看爆款趋势榜单并执行 Pin / 忽略操作。</p>
            </div>
            <Button size="sm" variant="outline" className="shrink-0" onClick={onOpenTokenDialog}>
              配置会话 Token
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {errorMessage ? (
        <div className="callout-accent callout-accent--danger flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-xs font-semibold">
              {authBlocked ? "鉴权失败" : "榜单加载失败"}
            </p>
            <p className="truncate text-xs opacity-90">{errorMessage}</p>
          </div>
          {authBlocked ? (
            <Button size="sm" variant="outline" className="shrink-0" onClick={onOpenTokenDialog}>
              配置会话 Token
            </Button>
          ) : null}
        </div>
      ) : null}

      <Card>
        <CardHeader className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between lg:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>爆款趋势榜单</CardTitle>
            <CardDescription className="leading-relaxed">
              基于被动旁路采集样本计算速度、加速度、相对热度与转化四子分；被忽略的商品会自动移入 Tier C
              停采。
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={rebuilding}
              onClick={() => void handleRebuild()}
            >
              <RefreshCw className="size-4" />
              {rebuilding ? "重建中..." : "重建榜单"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            onSubmit={applyFilter}
            className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
          >
            <div className="min-w-40 flex-1 space-y-1">
              <label className="text-xs text-muted-foreground">关键词</label>
              <Input
                placeholder="按标题关键词筛选..."
                value={filterDraft.q}
                onChange={(e) => setFilterDraft((prev) => ({ ...prev, q: e.target.value }))}
              />
            </div>
            <div className="w-24 space-y-1">
              <label className="text-xs text-muted-foreground">最低价</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={filterDraft.minPrice}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, minPrice: e.target.value }))
                }
              />
            </div>
            <div className="w-24 space-y-1">
              <label className="text-xs text-muted-foreground">最高价</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={filterDraft.maxPrice}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, maxPrice: e.target.value }))
                }
              />
            </div>
            <div className="w-28 space-y-1">
              <label className="text-xs text-muted-foreground">最低趋势分</label>
              <Input
                type="number"
                step="1"
                value={filterDraft.minScore}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, minScore: e.target.value }))
                }
              />
            </div>
            <Button type="submit" size="sm">
              筛选
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={resetFilter}>
              重置
            </Button>
          </form>

          <Tabs value={tab} onValueChange={(value) => setTab(value as TrendTab)}>
            <TabsList>
              <TabsTrigger value="rising">上升榜（rising）</TabsTrigger>
              <TabsTrigger value="demoted">回落榜（demoted）</TabsTrigger>
              <TabsTrigger value="stopped">停采池（stopped）</TabsTrigger>
            </TabsList>
            <TabsContent value="rising">
              {renderTable()}
            </TabsContent>
            <TabsContent value="demoted">
              {renderTable()}
            </TabsContent>
            <TabsContent value="stopped">
              {renderTable()}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <Dialog open={detailOpen} onOpenChange={handleDetailOpenChange}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>商品趋势明细</DialogTitle>
            <DialogDescription>
              {detail?.item_id ?? "加载中..."}
              {detail?.eval?.title ? ` · ${detail.eval.title}` : ""}
            </DialogDescription>
          </DialogHeader>
          {detailLoading ? (
            <p className="text-sm text-muted-foreground">正在加载明细...</p>
          ) : detailError ? (
            <div className="callout-accent callout-accent--danger px-4 py-3 text-xs">
              {detailError}
            </div>
          ) : detail ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
                <ScoreCard label="速度 vel" value={formatNumber(detail.eval?.subScores.vel ?? null, 2)} />
                <ScoreCard label="加速度 acc" value={formatNumber(detail.eval?.subScores.acc ?? null, 2)} />
                <ScoreCard label="相对热度 rel" value={formatNumber(detail.eval?.subScores.rel ?? null, 2)} />
                <ScoreCard label="转化 conv" value={formatNumber(detail.eval?.subScores.conv ?? null, 2)} />
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                <span>
                  当前阶段{" "}
                  <StatusBadge tone={getStageMeta(detail.eval?.stage ?? "").tone}>
                    {getStageMeta(detail.eval?.stage ?? "").label}
                  </StatusBadge>
                </span>
                <span>
                  趋势分{" "}
                  <strong className="text-foreground tabular-nums">
                    {formatNumber(detail.eval?.trendScore ?? null, 1)}
                  </strong>
                </span>
                <span>
                  24h 投影增量{" "}
                  <strong className="text-foreground tabular-nums">
                    {formatNumber(detail.eval?.projDelta24 ?? null, 0)}
                  </strong>
                </span>
                <span>
                  样本点 <strong className="text-foreground tabular-nums">{detail.points.length}</strong>
                </span>
                <span>
                  标记{" "}
                  {detail.mark?.tier ? (
                    <StatusBadge tone="info">{detail.mark.tier}</StatusBadge>
                  ) : (
                    "—"
                  )}
                </span>
              </div>
              <div className="max-h-72 overflow-auto rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>时间</TableHead>
                      <TableHead>来源</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">价格</TableHead>
                      <TableHead className="text-right">想要</TableHead>
                      <TableHead className="text-right">浏览</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {detail.points.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={6} className="text-center text-xs text-muted-foreground">
                          暂无采样点
                        </TableCell>
                      </TableRow>
                    ) : (
                      detail.points.map((point, index) => (
                        <TableRow key={`${point.ts}-${index}`}>
                          <TableCell className="text-xs tabular-nums">
                            {formatPointTime(point.ts)}
                          </TableCell>
                          <TableCell className="text-xs">{point.source}</TableCell>
                          <TableCell className="text-xs">{point.status}</TableCell>
                          <TableCell className="text-right text-xs tabular-nums">
                            {point.price === null ? "—" : `¥${point.price}`}
                          </TableCell>
                          <TableCell className="text-right text-xs tabular-nums">
                            {formatNumber(point.wantCnt)}
                          </TableCell>
                          <TableCell className="text-right text-xs tabular-nums">
                            {formatNumber(point.browseCnt)}
                            {point.approx_capped ? "+" : ""}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">暂无明细数据</p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );

  function renderTable() {
    return (
      <div className="rounded-lg border border-border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>商品</TableHead>
              <TableHead>阶段</TableHead>
              <TableHead className="text-right">趋势分</TableHead>
              <TableHead className="text-right">价格</TableHead>
              <TableHead className="text-right">想要 / 浏览</TableHead>
              <TableHead className="text-right">24h 投影</TableHead>
              <TableHead>标记</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-xs text-muted-foreground">
                  加载中...
                </TableCell>
              </TableRow>
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-xs text-muted-foreground">
                  暂无符合条件的趋势商品
                </TableCell>
              </TableRow>
            ) : (
              items.map((item, index) => {
                const busy = markingId === item.item_id;
                return (
                  <TableRow key={item.item_id}>
                    <TableCell className="max-w-64">
                      <div className="space-y-0.5">
                        <p className="line-clamp-2 text-sm font-medium text-foreground">
                          {item.title || "未命名商品"}
                        </p>
                        <p className="font-mono text-[11px] text-muted-foreground">
                          {item.item_id}
                        </p>
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={getStageMeta(item.stage).tone}>
                        {getStageMeta(item.stage).label}
                      </StatusBadge>
                    </TableCell>
                    <TableCell className="text-right text-sm font-semibold tabular-nums">
                      {formatNumber(item.trendScore, 1)}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {item.price === null || item.price === undefined ? "—" : `¥${item.price}`}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {formatNumber(item.wantNow)} / {formatNumber(item.browseNow)}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {formatNumber(item.projDelta24)}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        <StatusBadge tone="info">{item.tier}</StatusBadge>
                        {item.pinned ? <StatusBadge tone="success">Pin</StatusBadge> : null}
                        {item.dismissed ? <StatusBadge tone="danger">已忽略</StatusBadge> : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap justify-end gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void openDetail(item)}
                        >
                          <Eye className="size-3.5" />
                          详情
                        </Button>
                        {item.dismissed ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleMark(item, "restore", index + 1)}
                          >
                            <RotateCcw className="size-3.5" />
                            恢复
                          </Button>
                        ) : (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                void handleMark(item, item.pinned ? "unpin" : "pin", index + 1)
                              }
                            >
                              {item.pinned ? (
                                <PinOff className="size-3.5" />
                              ) : (
                                <Pin className="size-3.5" />
                              )}
                              {item.pinned ? "取消 Pin" : "Pin"}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void handleMark(item, "dismiss", index + 1)}
                            >
                              <X className="size-3.5" />
                              忽略
                            </Button>
                          </>
                        )}
                        <span className="sr-only">排名 {index + 1}</span>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
    );
  }
}

function ScoreCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}
