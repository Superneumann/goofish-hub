import * as React from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { Eye, FlaskConical, LayoutGrid, List, Plus, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { ImageFrame } from "@/components/ui/image-frame";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { type ListingDraft, formatHubError, formatTime, hubApi } from "@/lib/api";

interface DraftsPanelProps {
  drafts: ListingDraft[];
  token?: string;
  onRefresh: () => Promise<void>;
}

function statusTone(status: string): StatusTone {
  switch (status) {
    case "prepared":
      return "info";
    case "published":
      return "success";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function statusLabel(status: string) {
  switch (status) {
    case "prepared":
      return "已预览就绪";
    case "published":
      return "已发布";
    case "failed":
      return "失败";
    default:
      return "草稿";
  }
}

function statusBadge(status: string) {
  return <StatusBadge tone={statusTone(status)}>{statusLabel(status)}</StatusBadge>;
}

function firstImageSrc(draft: ListingDraft): string | null {
  const first = draft.images.find((item) => item.trim() !== "");
  return first ?? null;
}

export function DraftsPanel({ drafts, token, onRefresh }: DraftsPanelProps) {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [selectedDraft, setSelectedDraft] = React.useState<ListingDraft | null>(null);
  const [publishTarget, setPublishTarget] = React.useState<ListingDraft | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [viewMode, setViewMode] = React.useState<"grid" | "table">("grid");
  const [keyword, setKeyword] = React.useState("");
  const [previewDraft, setPreviewDraft] = React.useState<ListingDraft | null>(null);

  const filteredDrafts = React.useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return drafts;
    return drafts.filter(
      (draft) =>
        draft.title.toLowerCase().includes(q) || draft.draftId.toLowerCase().includes(q),
    );
  }, [drafts, keyword]);

  const [title, setTitle] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [price, setPrice] = React.useState("29.9");
  const [categoryId, setCategoryId] = React.useState("");
  const [imagesText, setImagesText] = React.useState("");
  const [creating, setCreating] = React.useState(false);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    setCreating(true);
    try {
      const images = imagesText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await hubApi.createDraft(
        {
          title: title.trim(),
          description: description.trim(),
          price: price.trim() === "" ? null : Number(price),
          categoryId: categoryId.trim() || null,
          images,
        },
        token,
      );
      toast.success("上架草稿已创建");
      setTitle("");
      setDescription("");
      setCategoryId("");
      setImagesText("");
      setCreateOpen(false);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setCreating(false);
    }
  };

  const handlePrepare = async (draft: ListingDraft) => {
    setBusyId(draft.draftId);
    try {
      const result = await hubApi.prepareDraft(draft.draftId, token);
      toast.success("已完成离线准备与 Dry-Run 校验");
      setSelectedDraft(result.draft);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setBusyId(null);
    }
  };

  const handlePublish = async () => {
    if (!publishTarget) return;
    setBusyId(publishTarget.draftId);
    try {
      const result = await hubApi.publishDraft(publishTarget.draftId, true, token);
      toast.success("草稿发布流程已返回结果");
      setSelectedDraft(result.draft);
      setPublishTarget(null);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
      setPublishTarget(null);
    } finally {
      setBusyId(null);
    }
  };

  const columns: ColumnDef<ListingDraft>[] = [
    {
      accessorKey: "title",
      header: "商品草稿",
      cell: ({ row }) => (
        <div className="max-w-xs">
          <div className="truncate font-medium text-foreground">{row.original.title}</div>
          <div className="truncate font-mono text-xs text-muted-foreground">
            {row.original.draftId}
          </div>
        </div>
      ),
    },
    {
      accessorKey: "status",
      header: "状态",
      cell: ({ row }) => statusBadge(row.original.status),
    },
    {
      accessorKey: "price",
      header: "定价",
      cell: ({ row }) => (
        <span className="tabular-nums">
          {row.original.price !== null ? `¥${row.original.price}` : "--"}
        </span>
      ),
    },
    {
      accessorKey: "source",
      header: "来源 / 图片",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">
          {row.original.source} · {row.original.images.length} 图
        </span>
      ),
    },
    {
      accessorKey: "updatedAt",
      header: "更新时间",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">{formatTime(row.original.updatedAt)}</span>
      ),
    },
    {
      id: "actions",
      header: "操作",
      cell: ({ row }) => {
        const draft = row.original;
        const isBusy = busyId === draft.draftId;
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() => handlePrepare(draft)}
            >
              <FlaskConical className="size-3.5" />
              Dry-Run
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelectedDraft(draft)}>
              <Eye className="size-3.5" />
              详情
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={isBusy}
              onClick={() => setPublishTarget(draft)}
            >
              <Send className="size-3.5" />
              发布
            </Button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between md:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>商品上架草稿箱</CardTitle>
            <CardDescription className="leading-relaxed">
              默认仅执行草稿维护与离线 Dry-Run 参数校验；生产发布受环境变量开关与二次确认双重保护。
            </CardDescription>
          </div>
          <Button size="sm" className="shrink-0" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" />
            新建草稿
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="按商品标题或草稿 ID 过滤..."
              className="h-8 max-w-xs"
            />
            <div className="flex items-center gap-1 rounded-md border p-0.5">
              <Button
                size="sm"
                variant={viewMode === "grid" ? "secondary" : "ghost"}
                className="h-7 px-2"
                onClick={() => setViewMode("grid")}
              >
                <LayoutGrid className="size-3.5" />
                网格
              </Button>
              <Button
                size="sm"
                variant={viewMode === "table" ? "secondary" : "ghost"}
                className="h-7 px-2"
                onClick={() => setViewMode("table")}
              >
                <List className="size-3.5" />
                列表
              </Button>
            </div>
          </div>

          {viewMode === "grid" ? (
            filteredDrafts.length === 0 ? (
              <div className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">
                暂无上架草稿，可新建草稿或从跨项目交接一键导入。
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4">
                {filteredDrafts.map((draft) => {
                  const isBusy = busyId === draft.draftId;
                  const cover = firstImageSrc(draft);
                  return (
                    <Card key={draft.draftId} className="overflow-hidden">
                      <ImageFrame
                        src={cover}
                        alt={draft.title}
                        emptyText="无封面图"
                        className="aspect-video w-full"
                        onClick={() => setPreviewDraft(draft)}
                      />
                      <CardContent className="space-y-2 p-3">
                        <div className="line-clamp-2 text-sm font-medium text-foreground">
                          {draft.title}
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          {statusBadge(draft.status)}
                          <span className="tabular-nums text-xs text-muted-foreground">
                            {draft.price !== null ? `¥${draft.price}` : "--"}
                          </span>
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {draft.draftId}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => handlePrepare(draft)}
                          >
                            <FlaskConical className="size-3.5" />
                            Dry-Run
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setSelectedDraft(draft)}>
                            <Eye className="size-3.5" />
                            详情
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isBusy}
                            onClick={() => setPublishTarget(draft)}
                          >
                            <Send className="size-3.5" />
                            发布
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )
          ) : (
            <DataTable
              columns={columns}
              data={filteredDrafts}
              emptyText="暂无上架草稿，可新建草稿或从跨项目交接一键导入。"
            />
          )}
        </CardContent>
      </Card>

      <Dialog
        open={previewDraft !== null}
        onOpenChange={(open) => !open && setPreviewDraft(null)}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{previewDraft?.title ?? "大图预览"}</DialogTitle>
            <DialogDescription>{previewDraft?.draftId}</DialogDescription>
          </DialogHeader>
          <ImageFrame
            src={previewDraft ? firstImageSrc(previewDraft) : null}
            alt={previewDraft?.title ?? "大图预览"}
            emptyText="无封面图"
            className="aspect-[16/10] w-full"
          />
        </DialogContent>
      </Dialog>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建上架草稿</DialogTitle>
            <DialogDescription>
              创建本地草稿，不会触发任何外部平台写入操作。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">商品标题</label>
              <Input
                required
                placeholder="例如 AI 自媒体工作流模板合集（拍下秒发）"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">商品描述</label>
              <Textarea
                rows={3}
                placeholder="填写发货方式、资料清单与售后说明..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">售价（元）</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">类目 ID（可选）</label>
                <Input
                  placeholder="留空可由 Dry-Run 建议"
                  value={categoryId}
                  onChange={(e) => setCategoryId(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">图片路径列表（每行一张，可选）</label>
              <Textarea
                rows={2}
                placeholder="例如 D:\projects\images\outputs\cover.png"
                value={imagesText}
                onChange={(e) => setImagesText(e.target.value)}
              />
            </div>
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={creating}>
                {creating ? "创建中..." : "创建草稿"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={publishTarget !== null} onOpenChange={(open) => !open && setPublishTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认触发发布检查</DialogTitle>
            <DialogDescription>
              将对草稿「{publishTarget?.title}」执行发布确认。若本机未开启 XY_LISTING_LIVE_PUBLISH_ENABLED=true，服务端将安全拦截并返回提示。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPublishTarget(null)}>
              取消
            </Button>
            <Button onClick={handlePublish} disabled={busyId !== null}>
              确认提交
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Sheet open={selectedDraft !== null} onOpenChange={(open) => !open && setSelectedDraft(null)}>
        <SheetContent className="w-full sm:max-w-lg overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{selectedDraft?.title ?? "草稿详情"}</SheetTitle>
            <SheetDescription>
              草稿 ID：{selectedDraft?.draftId} · 状态：{selectedDraft?.status}
            </SheetDescription>
          </SheetHeader>
          {selectedDraft ? (
            <div className="mt-4 space-y-4 text-xs">
              <div className="rounded-lg border bg-muted/40 p-3 space-y-1.5">
                <div>定价：{selectedDraft.price !== null ? `¥${selectedDraft.price}` : "--"}</div>
                <div>来源：{selectedDraft.source}</div>
                <div>关联交接单：{selectedDraft.handoffId || "无"}</div>
                <div>准备时间：{formatTime(selectedDraft.preparedAt)}</div>
              </div>
              {selectedDraft.lastError ? (
                <div className="callout-accent callout-accent--danger whitespace-pre-wrap break-words">
                  {typeof selectedDraft.lastError === "string"
                    ? selectedDraft.lastError
                    : JSON.stringify(selectedDraft.lastError, null, 2)}
                </div>
              ) : null}
              <div>
                <div className="mb-1.5 font-semibold text-foreground">完整 JSON / Dry-Run 载荷</div>
                <pre className="max-h-[420px] overflow-auto rounded-lg border bg-[var(--image-bg)] p-3 text-slate-100">
                  {JSON.stringify(selectedDraft, null, 2)}
                </pre>
              </div>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
