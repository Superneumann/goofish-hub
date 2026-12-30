import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface StatusBadgeProps {
  tone?: StatusTone;
  children: React.ReactNode;
  className?: string;
}

/**
 * 四态软底语义胶囊：低饱和浅底 + 深色文字 + 同色系 1px 细边框。
 */
export function StatusBadge({ tone = "neutral", children, className }: StatusBadgeProps) {
  return (
    <Badge variant="outline" className={cn("status-badge", `status-badge--${tone}`, className)}>
      {children}
    </Badge>
  );
}
