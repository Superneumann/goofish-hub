import * as React from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { Plus, Sparkles } from "lucide-react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import { type PricingRule, formatHubError, hubApi } from "@/lib/api";

interface PricingPanelProps {
  rules: PricingRule[];
  authError: string | null;
  agentToken: string;
  onRefresh: () => Promise<void>;
  onOpenTokenDialog: () => void;
}

const SAMPLE_VIRTUAL_RULES: PricingRule[] = [
  {
    itemId: "virtual-guide-ai-writing-001",
    title: "AI 写作与自媒体效率合集（虚拟资料自动发货）",
    listPrice: 29.9,
    floorPrice: 19.9,
    stepAmount: 3,
    maxRounds: 4,
  },
  {
    itemId: "virtual-template-pack-002",
    title: "职场与自媒体常用模板包（网盘秒发）",
    listPrice: 19.9,
    floorPrice: 12.9,
    stepAmount: 2,
    maxRounds: 3,
  },
  {
    itemId: "virtual-course-bundle-003",
    title: "全套实战专题合集（含后续更新）",
    listPrice: 59,
    floorPrice: 39,
    stepAmount: 5,
    maxRounds: 4,
  },
];

export function PricingPanel({
  rules,
  authError,
  agentToken,
  onRefresh,
  onOpenTokenDialog,
}: PricingPanelProps) {
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [itemId, setItemId] = React.useState("");
  const [title, setTitle] = React.useState("");
  const [listPrice, setListPrice] = React.useState("29.9");
  const [floorPrice, setFloorPrice] = React.useState("19.9");
  const [stepAmount, setStepAmount] = React.useState("3");
  const [maxRounds, setMaxRounds] = React.useState("4");

  const openEditor = (existing?: PricingRule) => {
    if (existing) {
      setItemId(existing.itemId);
      setTitle(existing.title ?? "");
      setListPrice(String(existing.listPrice));
      setFloorPrice(String(existing.floorPrice));
      setStepAmount(String(existing.stepAmount));
      setMaxRounds(String(existing.maxRounds));
    } else {
      setItemId("");
      setTitle("");
      setListPrice("29.9");
      setFloorPrice("19.9");
      setStepAmount("3");
      setMaxRounds("4");
    }
    setDialogOpen(true);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      await hubApi.upsertPricingRule(
        {
          itemId: itemId.trim(),
          title: title.trim() || null,
          listPrice: Number(listPrice),
          floorPrice: Number(floorPrice),
          stepAmount: Number(stepAmount),
          maxRounds: Number(maxRounds),
        },
        agentToken,
      );
      toast.success("阶梯议价规则已保存");
      setDialogOpen(false);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportSamples = async () => {
    setImporting(true);
    try {
      for (const rule of SAMPLE_VIRTUAL_RULES) {
        await hubApi.upsertPricingRule(rule, agentToken);
      }
      toast.success(`已导入 ${SAMPLE_VIRTUAL_RULES.length} 条虚拟资料示例规则`);
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setImporting(false);
    }
  };

  const columns: ColumnDef<PricingRule>[] = [
    {
      accessorKey: "itemId",
      header: "商品 ID",
      cell: ({ row }) => <span className="font-mono text-xs">{row.original.itemId}</span>,
    },
    {
      accessorKey: "title",
      header: "商品标题",
      cell: ({ row }) => (
        <span className="font-medium text-foreground">{row.original.title || "未命名商品"}</span>
      ),
    },
    {
      accessorKey: "listPrice",
      header: "挂牌价",
      cell: ({ row }) => <span className="tabular-nums">¥{row.original.listPrice}</span>,
    },
    {
      accessorKey: "floorPrice",
      header: "底价护栏",
      cell: ({ row }) => (
        <StatusBadge tone="info" className="tabular-nums">
          底价 ¥{row.original.floorPrice}
        </StatusBadge>
      ),
    },
    {
      accessorKey: "stepAmount",
      header: "单轮降幅 / 轮次",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground tabular-nums">
          -¥{row.original.stepAmount} / 最多 {row.original.maxRounds} 轮
        </span>
      ),
    },
    {
      id: "actions",
      header: "操作",
      cell: ({ row }) => (
        <Button size="sm" variant="outline" onClick={() => openEditor(row.original)}>
          编辑
        </Button>
      ),
    },
  ];

  const ruleCount = rules.length;
  const lowestFloor = ruleCount > 0 ? Math.min(...rules.map((rule) => rule.floorPrice)) : null;
  const maxRoundsOverall = ruleCount > 0 ? Math.max(...rules.map((rule) => rule.maxRounds)) : null;

  return (
    <div className="space-y-4">
      {authError ? (
        <div className="callout-accent callout-accent--danger flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-xs font-semibold">需要会话 Bearer Token</p>
            <p className="truncate text-xs opacity-90">{authError}</p>
          </div>
          <Button size="sm" variant="outline" className="shrink-0" onClick={onOpenTokenDialog}>
            设置会话 Token
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground">
        <span>
          规则总数 <strong className="text-foreground tabular-nums">{ruleCount}</strong>
        </span>
        <span>
          最低底价{" "}
          <strong className="text-foreground tabular-nums">
            {lowestFloor === null ? "—" : `¥${lowestFloor}`}
          </strong>
        </span>
        <span>
          最长议价轮次{" "}
          <strong className="text-foreground tabular-nums">
            {maxRoundsOverall === null ? "—" : `${maxRoundsOverall} 轮`}
          </strong>
        </span>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between lg:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>阶梯议价规则（底价硬护栏）</CardTitle>
            <CardDescription className="leading-relaxed">
              所有 LLM 回复均受底价护栏校验，低于当前轮次底价自动回退规则模板；生产开关未开启时透传给默认回复。
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={importing}
              onClick={handleImportSamples}
            >
              <Sparkles className="size-4" />
              {importing ? "导入中..." : "导入虚拟资料示例"}
            </Button>
            <Button size="sm" onClick={() => openEditor()}>
              <Plus className="size-4" />
              新增规则
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <DataTable
            columns={columns}
            data={rules}
            searchKey="itemId"
            searchPlaceholder="按商品 ID 搜索规则..."
            emptyText="暂无议价规则，可点击右上角「导入虚拟资料示例」或手动新增。"
          />
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑阶梯议价规则</DialogTitle>
            <DialogDescription>
              挂牌价必须大于等于底价护栏，单轮降幅用于计算每轮最低可报价。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSave} className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">商品 ID</label>
              <Input
                required
                placeholder="例如 virtual-guide-001"
                value={itemId}
                onChange={(e) => setItemId(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">商品标题（可选）</label>
              <Input
                placeholder="例如 AI 写作效率合集"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">挂牌价（元）</label>
                <Input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={listPrice}
                  onChange={(e) => setListPrice(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">底价护栏（元）</label>
                <Input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={floorPrice}
                  onChange={(e) => setFloorPrice(e.target.value)}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">每轮降幅（元）</label>
                <Input
                  required
                  type="number"
                  step="0.01"
                  min="0"
                  value={stepAmount}
                  onChange={(e) => setStepAmount(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">最大议价轮次</label>
                <Input
                  required
                  type="number"
                  step="1"
                  min="1"
                  value={maxRounds}
                  onChange={(e) => setMaxRounds(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={submitting}>
                {submitting ? "保存中..." : "保存规则"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
