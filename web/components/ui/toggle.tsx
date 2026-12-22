"use client";

import { useId } from "react";
import { cn } from "@/lib/utils";

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}

/** Switch with a real <label>; the label text is the accessible name. */
function Toggle({ checked, onChange, label, description, disabled }: ToggleProps) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={description ? `${id}-desc` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative inline-flex h-[20px] w-[35px] shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50",
          checked ? "bg-accent" : "bg-border-strong"
        )}
      >
        <span
          aria-hidden
          className={cn(
            "inline-block h-[15px] w-[15px] rounded-full bg-white shadow-sm transition-transform duration-200",
            checked ? "translate-x-[17.5px]" : "translate-x-[2.5px]"
          )}
        />
      </button>
      <div className="flex flex-col gap-0.5">
        <span id={`${id}-label`} className="text-[13px] font-semibold leading-tight text-cb-tinta">
          {label}
        </span>
        {description && (
          <span id={`${id}-desc`} className="text-[12px] leading-tight text-text-4">
            {description}
          </span>
        )}
      </div>
    </div>
  );
}

export { Toggle, type ToggleProps };
