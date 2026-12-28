import { useId, type ReactNode } from "react";

/** A titled group of fields of the advanced fiscal forms, with one line that says what it is for. */
export function FiscalFormSection({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  const id = useId();
  return <div role="group" aria-labelledby={id} className="flex flex-col gap-4 border-t border-border pt-5 first:border-t-0 first:pt-0">
    <div><h4 id={id} className="text-sm font-bold">{title}</h4>{hint && <p className="mt-0.5 text-[13px] text-text-3">{hint}</p>}</div>
    <div className="grid items-start gap-4 sm:grid-cols-2">{children}</div>
  </div>;
}
