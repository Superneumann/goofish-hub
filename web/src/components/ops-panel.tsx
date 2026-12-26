import { type ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  type OpsAlertRecord,
  type OpsFollowupRecord,
  formatTime,
} from "@/lib/api";

interface OpsPanelProps {
  alerts: OpsAlertRecord[];
  followups: OpsFollowupRecord[];
}

export function OpsPanel({ alerts, followups }: OpsPanelProps) {
  const alertColumns: ColumnDef<OpsAlertRecord>[] = [
    {
      accessorKey: "type",
      header: "告警类型",
      cell: ({ row }) => (
        <Badge variant="destructive" className="font-mono text-xs">
          {row.original.type || "alert"}
        </Badge>
      ),
    },
    {
      accessorKey: "accountId",
      header: "脱敏账号别名",
      cell: ({ row }) => (
        <span className="font-mono text-xs">{row.original.accountId || "--"}</span>
      ),
    },
    {
      accessorKey: "message",
      header: "说明",
      cell: ({ row }) => (
        <span className="text-sm text-foreground">{row.original.message || "无详细说明"}</span>
      ),
    },
    {
      accessorKey: "createdAt",
      header: "触发时间",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">{formatTime(row.original.createdAt)}</span>
      ),
    },
  ];

  const followupColumns: ColumnDef<OpsFollowupRecord>[] = [
    {
      accessorKey: "orderId",
      header: "订单号",
      cell: ({ row }) => <span className="font-mono text-xs">{row.original.orderId || "--"}</span>,
    },
    {
      accessorKey: "status",
      header: "执行态",
      cell: ({ row }) => {
        const dry = row.original.dryRun === true || row.original.status === "dry_run";
        return dry ? (
          <Badge variant="secondary">干跑记录 (Dry-Run)</Badge>
        ) : (
          <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
            {row.original.status || "recorded"}
          </Badge>
        );
      },
    },
    {
      accessorKey: "message",
      header: "跟进文案 / 备注",
      cell: ({ row }) => (
        <span className="line-clamp-1 max-w-md text-xs text-muted-foreground">
          {row.original.message || "--"}
        </span>
      ),
    },
    {
      accessorKey: "updatedAt",
      header: "记录时间",
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">
          {formatTime(row.original.updatedAt || row.original.createdAt)}
        </span>
      ),
    },
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle>运营增强与告警归集</CardTitle>
        <CardDescription>
          统一追踪擦亮连续失败告警、风控阻断事件与评价感谢跟进防重台账（默认干跑，不会误发消息）。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="alerts">
          <TabsList>
            <TabsTrigger value="alerts">告警归集 ({alerts.length})</TabsTrigger>
            <TabsTrigger value="followups">评价跟进台账 ({followups.length})</TabsTrigger>
          </TabsList>
          <TabsContent value="alerts" className="pt-3">
            <DataTable
              columns={alertColumns}
              data={alerts}
              searchKey="message"
              searchPlaceholder="搜索告警说明..."
              emptyText="当前无告警记录，各通道状态正常。"
            />
          </TabsContent>
          <TabsContent value="followups" className="pt-3">
            <DataTable
              columns={followupColumns}
              data={followups}
              searchKey="orderId"
              searchPlaceholder="按订单号搜索台账..."
              emptyText="暂无评价跟进记录；首次真机校准建议保持 XY_RATE_FOLLOWUP_DRY_RUN=true。"
            />
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
