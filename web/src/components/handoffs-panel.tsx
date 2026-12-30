import * as React from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { ArrowDownToLine, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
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
import { Textarea } from "@/components/ui/textarea";
import { type HandoffRecord, formatHubError, formatTime, hubApi } from "@/lib/api";

interface HandoffsPanelProps {
  handoffs: HandoffRecord[];
  token?: string;
  onRefresh: () => Promise<void>;
  onNavigateDrafts: () => void;
}

function handoffStatusBadge(status: string, conflict?: boolean) {
  if (conflict) {
    return <StatusBadge tone="danger">冲突 · {status}</StatusBadge>;
  }
  switch (status) {
    case "succeeded":
      return <StatusBadge tone="success">已完成</StatusBadge>;
    case "running":
      return <StatusBadge tone="info">执行中</StatusBadge>;
    case "failed":
      return <StatusBadge tone="danger">失败</StatusBadge>;
    default:
      return <StatusBadge tone="neutral">{status}</StatusBadge>;
  }
}

export function HandoffsPanel({
  handoffs,
  token,
  onRefresh,
  onNavigateDrafts,
}: HandoffsPanelProps) {
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [importingId, setImportingId] = React.useState<string | null>(null);

  const [handoffId, setHandoffId] = React.useState("ho_demo_images_001");
  const [sourceProject, setSourceProject] = React.useState("images");
  const [targetProject, setTargetProject] = React.useState("xianyu");
  const [revision, setRevision] = React.useState("1");
  const [summary, setSummary] = React.useState("AI 自媒体高效工作流合集（主图已生成）");
  const [draftTitle, setDraftTitle] = React.useState("AI 自媒体高效工作流合集（网盘自动秒发）");
  const [draftPrice, setDraftPrice] = React.useState("29.9");

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      await hubApi.upsertHandoff(
        {
          handoff_id: handoffId.trim(),
          source_project_id: sourceProject.trim(),
          target_project_id: targetProject.trim(),
          status: "succeeded",
          revision: Number(revision),
          updated_at: new Date().toISOString(),
          summary: summary.trim(),
          result_refs: [],
          payload: {
            title: draftTitle.trim() || summary.trim(),
            description: summary.trim(),
            price: Number(draftPrice),
            images: [],
          },
        },
        token,
      );
      toast.success("标准交接记录已写入");
      setDialogOpen(false);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportDraft = async (record: HandoffRecord) => {
    setImportingId(record.handoff_id);
    try {
      await hubApi.importDraftFromHandoff(record.handoff_id, token);
      toast.success("已从交接单生成上架草稿");
      await onRefresh();
      onNavigateDrafts();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setImportingId(null);
    }
  };

  const columns: ColumnDef<HandoffRecord>[] = [
    {
      accessorKey: "handoff_id",
      header: "交接单 ID",
      cell: ({ row }) => (
        <div>
          <div className="font-mono text-xs font-medium">{row.original.handoff_id}</div>
          <div className="text-xs text-muted-foreground">rev.{row.original.revision}</div>
        </div>
      ),
    },
    {
      id: "direction",
      header: "流向",
      cell: ({ row }) => (
        <span className="font-mono text-xs">
          {row.original.source_project_id} -&gt; {row.original.target_project_id}
        </span>
      ),
    },
    {
      accessorKey: "status",
      header: "状态",
      cell: ({ row }) => handoffStatusBadge(row.original.status, row.original.conflict),
    },
    {
      accessorKey: "summary",
      header: "交接摘要",
      cell: ({ row }) => (
        <span className="line-clamp-2 max-w-sm text-sm text-foreground">
          {row.original.summary || "--"}
        </span>
      ),
    },
    {
      accessorKey: "updated_at",
      header: "更新时间",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">{formatTime(row.original.updated_at)}</span>
      ),
    },
    {
      id: "actions",
      header: "流转",
      cell: ({ row }) => (
        <Button
          size="sm"
          variant="outline"
          disabled={importingId === row.original.handoff_id}
          onClick={() => handleImportDraft(row.original)}
        >
          <ArrowDownToLine className="size-3.5" />
          转草稿
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between md:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>跨项目标准交接（Handoff Envelope）</CardTitle>
            <CardDescription className="leading-relaxed">
              对齐 workstation 交接契约：按 handoff_id 去重与 revision 单调递增，不共享凭据、不互连数据库。
            </CardDescription>
          </div>
          <Button size="sm" className="shrink-0" onClick={() => setDialogOpen(true)}>
            <Plus className="size-4" />
            写入交接单
          </Button>
        </CardHeader>
        <CardContent>
          <DataTable
            columns={columns}
            data={handoffs}
            searchKey="handoff_id"
            searchPlaceholder="按 handoff_id 搜索..."
            emptyText="暂无跨项目交接记录，可点击右上角写入一条测试交接单并体验一键转草稿。"
          />
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>写入跨项目交接单</DialogTitle>
            <DialogDescription>
              支持模拟 images / jisu 等上游项目将素材或选品交付给 xianyu。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">交接单 ID</label>
                <Input
                  required
                  value={handoffId}
                  onChange={(e) => setHandoffId(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">版本号 (revision)</label>
                <Input
                  required
                  type="number"
                  min="0"
                  step="1"
                  value={revision}
                  onChange={(e) => setRevision(e.target.value)}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">来源项目</label>
                <Input
                  required
                  value={sourceProject}
                  onChange={(e) => setSourceProject(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">目标项目</label>
                <Input
                  required
                  value={targetProject}
                  onChange={(e) => setTargetProject(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">草稿建议标题</label>
              <Input
                required
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">草稿建议价格（元）</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={draftPrice}
                onChange={(e) => setDraftPrice(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">摘要说明</label>
              <Textarea
                rows={2}
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
              />
            </div>
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={submitting}>
                {submitting ? "提交中..." : "写入交接"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
