import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

type BadgeVariant = "accent" | "warn" | "danger" | "info" | "gray";

interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  dot?: boolean;
}

const variantStyles: Record<BadgeVariant, string> = {
  accent: "text-accent bg-accent-surface",
  warn: "text-warn bg-warn/10",
  danger: "text-danger bg-danger/10",
  info: "text-info bg-info/10",
  gray: "text-text bg-cb-trilho",
};

function Badge({ variant = "gray", dot = true, className, children, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-[5px] text-[11.5px] font-semibold leading-none",
        variantStyles[variant],
        className
      )}
      {...props}
    >
      {dot && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export { Badge, type BadgeProps, type BadgeVariant };
