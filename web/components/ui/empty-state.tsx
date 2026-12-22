import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  tone?: "neutral" | "danger";
  className?: string;
}

export function EmptyState({ icon: Icon, title, description, action, tone = "neutral", className }: EmptyStateProps) {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={cn("flex flex-col items-center gap-3 px-6 py-14 text-center", className)}
    >
      {Icon && (
        <span
          aria-hidden
          className={cn(
            "flex h-10 w-10 items-center justify-center rounded-full border",
            tone === "danger" ? "border-danger-border bg-danger-surface text-danger" : "border-border bg-cb-superficie text-text-3"
          )}
        >
          <Icon size={18} />
        </span>
      )}
      <p className={cn("font-cb-titulo text-[16px] font-bold", tone === "danger" ? "text-danger" : "text-cb-tinta")}>{title}</p>
      {description && <p className="max-w-[360px] text-[13px] text-text-3">{description}</p>}
      {action}
    </div>
  );
}
