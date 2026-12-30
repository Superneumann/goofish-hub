import * as React from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { Eye, FlaskConical } from "lucide-react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type HubEventRecord, formatHubError, formatTime, hubApi } from "@/lib/api";

interface EventsPanelProps {
  monitorEvents: HubEventRecord[];
  sellerEvents: HubEventRecord[];
  onRefresh: () => Promise<void>;
}

interface NormalizedEventRow {
  id: string;
  eventType: string;
  summary: string;
  receivedAt: string;
  raw: HubEventRecord;
}

function normalizeEvents(events: HubEventRecord[]): NormalizedEventRow[] {
  return events.map((item, idx) => {
    const payload = item.payload && typeof item.payload === "object" ? item.payload : {};
    const eventType = String(
      item.type ?? item.event ?? payload.type ?? payload.event ?? "event",
    );
    const title = String(
      item.title ??
        item.summary ??
        payload.title ??
        payload.summary ??
        payload.item_title ??
        payload.message ??
        "无摘要",
    );
    const price = item.price ?? payload.price;
    const summary = price !== undefined && price !== null && price !== "" ? `${title}（¥${price}）` : title;
    return {
      id: String(item.id ?? `evt_${idx}`),
      eventType,
      summary,
      receivedAt: String(item.receivedAt ?? item.ts ?? ""),
      raw: item,
    };
  });
}

export function EventsPanel({ monitorEvents, sellerEvents, onRefresh }: EventsPanelProps) {
  const [selected, setSelected] = React.useState<NormalizedEventRow | null>(null);
  const [sendingMock, setSendingMock] = React.useState(false);

  const monitorRows = React.useMemo(() => normalizeEvents(monitorEvents), [monitorEvents]);
  const sellerRows = React.useMemo(() => normalizeEvents(sellerEvents), [sellerEvents]);

  const handleSendSampleMonitor = async () => {
    setSendingMock(true);
    try {
      await hubApi.postMonitorWebhook({
        event: "monitor.sample_hit",
        title: "【本地模拟线索】AI 自媒体工具精选低价信号",
        price: 15.8,
        source: "console-offline-smoke",
      });
      toast.success("已写入 1 条本地模拟监控线索");
      await onRefresh();
    } catch (error) {
      toast.error(formatHubError(error));
    } finally {
      setSendingMock(false);
    }
  };

  const columns: ColumnDef<NormalizedEventRow>[] = [
    {
      accessorKey: "eventType",
      header: "事件类型",
      cell: ({ row }) => (
        <StatusBadge tone="info" className="font-mono text-xs">
          {row.original.eventType}
        </StatusBadge>
      ),
    },
    {
      accessorKey: "summary",
      header: "内容摘要",
      cell: ({ row }) => (
        <span className="line-clamp-2 max-w-md text-foreground">{row.original.summary}</span>
      ),
    },
    {
      accessorKey: "receivedAt",
      header: "接收时间",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">{formatTime(row.original.receivedAt)}</span>
      ),
    },
    {
      id: "actions",
      header: "查看",
      cell: ({ row }) => (
        <Button size="sm" variant="ghost" onClick={() => setSelected(row.original)}>
          <Eye className="size-3.5" />
          载荷
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between md:gap-6">
          <div className="min-w-0 flex-1 space-y-1.5">
            <CardTitle>实时事件流（监控线索与卖家回调）</CardTitle>
            <CardDescription className="leading-relaxed">
              只读观测本机持久化事件日志；可发送本地模拟线索验证 Webhook 通道，无需真实账号。
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            disabled={sendingMock}
            onClick={handleSendSampleMonitor}
          >
            <FlaskConical className="size-4" />
            {sendingMock ? "写入中..." : "写入模拟监控线索"}
          </Button>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="monitor">
            <TabsList>
              <TabsTrigger value="monitor">市场监控线索 ({monitorRows.length})</TabsTrigger>
              <TabsTrigger value="seller">卖家运营事件 ({sellerRows.length})</TabsTrigger>
            </TabsList>
            <TabsContent value="monitor" className="pt-3">
              <DataTable
                columns={columns}
                data={monitorRows}
                searchKey="summary"
                searchPlaceholder="搜索监控线索摘要..."
                emptyText="暂无监控线索，可点击右上角「写入模拟监控线索」验证。"
              />
            </TabsContent>
            <TabsContent value="seller" className="pt-3">
              <DataTable
                columns={columns}
                data={sellerRows}
                searchKey="summary"
                searchPlaceholder="搜索卖家事件摘要..."
                emptyText="暂无卖家事件，接入真实回调或干跑测试后将在此显示。"
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <Sheet open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <SheetContent className="w-full sm:max-w-lg overflow-y-auto">
          <SheetHeader>
            <SheetTitle>事件载荷详情</SheetTitle>
            <SheetDescription>
              类型：{selected?.eventType} · 时间：{formatTime(selected?.receivedAt)}
            </SheetDescription>
          </SheetHeader>
          {selected ? (
            <pre className="mt-4 max-h-[520px] overflow-auto rounded-lg border bg-[var(--image-bg)] p-3 text-xs text-slate-100">
              {JSON.stringify(selected.raw, null, 2)}
            </pre>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
