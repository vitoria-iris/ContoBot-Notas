"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { Card, type CardProps } from "@/components/ui/card";
import { useScrollToHash } from "@/lib/use-scroll-to-hash";

interface Group { choices: Record<string, boolean>; choose: (id: string, open: boolean) => void }
const GroupContext = createContext<Group | null>(null);

/** Remembers what the person opened or closed while they are on the page, even when a block is mounted again (its `key` changed). */
export function CollapsibleGroup({ children }: { children: ReactNode }) {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const value = useMemo<Group>(() => ({ choices, choose: (id, open) => setChoices((current) => ({ ...current, [id]: open })) }), [choices]);
  return <GroupContext.Provider value={value}>{children}</GroupContext.Provider>;
}

interface CollapsibleCardProps extends Omit<CardProps, "title" | "id"> {
  /** Also the URL hash that opens the block and scrolls to it. */
  id: string;
  title: string;
  /** One short line with the situation of the block; it shows while the block is closed too. */
  summary: ReactNode;
  /** Something to solve here: the summary gets an icon and the block starts open. The summary must say what it is in words. */
  pending?: boolean;
  defaultOpen?: boolean;
  /** Help text at the top of the content. */
  description?: ReactNode;
  /** Other buttons of the header, beside the open/close button. */
  actions?: ReactNode;
}

/** A Card that opens and closes. The closed content stays mounted (`hidden`), so nothing typed is lost. */
export function CollapsibleCard({ id, title, summary, pending = false, defaultOpen = false, description, actions, children, ...props }: CollapsibleCardProps) {
  const group = useContext(GroupContext);
  // Null until the block opens by itself or the person decides; after that only the person changes it.
  const [open, setOpen] = useState<boolean | null>(() => group?.choices[id] ?? null);
  const [remounted] = useState(open !== null);
  if (open === null && (pending || defaultOpen)) setOpen(true);
  const choose = (value: boolean) => { setOpen(value); group?.choose(id, value); };
  useScrollToHash(id, true, { onMatch: () => choose(true), skipFirst: remounted });

  return (
    <Card id={id} {...props} className="scroll-mt-24">
      {/* On sm+ the actions sit over the free space of the toggle, so every arrow lines up on the right edge. */}
      <div className="sm:grid sm:grid-cols-[1fr_auto_58px] sm:items-center">
        <h2 className="sm:col-span-full sm:row-start-1">
          <button type="button" aria-expanded={open === true} aria-controls={`${id}-content`} aria-labelledby={`${id}-title`} aria-describedby={`${id}-summary`} onClick={() => choose(!open)} className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-4 p-5 text-left">
            <span className={`min-w-0 ${actions ? "sm:max-w-[60%]" : ""}`}>
              <span id={`${id}-title`} className="block text-[14.5px] font-bold">{title}</span>
              <span id={`${id}-summary`} className="mt-0.5 flex items-start gap-1.5 font-sans text-[13px] font-normal text-text-3">
                {pending && <TriangleAlert size={14} aria-hidden className="mt-[3px] flex-none text-warn" />}
                <span className="min-w-0 [overflow-wrap:anywhere]">{summary}</span>
              </span>
            </span>
            <ChevronDown size={18} aria-hidden className={`flex-none text-text-3 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
          </button>
        </h2>
        {actions && <div className="flex flex-wrap gap-2.5 px-5 pb-5 sm:col-start-2 sm:row-start-1 sm:p-0">{actions}</div>}
      </div>
      <div id={`${id}-content`} hidden={!open} className="flex flex-col gap-4 px-5 pb-5 text-sm">
        {description && <div className="flex flex-col gap-2 text-[13px] text-text-3">{description}</div>}
        {children}
      </div>
    </Card>
  );
}
