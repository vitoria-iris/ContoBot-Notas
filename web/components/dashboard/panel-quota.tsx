"use client";

import { useCallback, useEffect, useState } from "react";
import { CircleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { panelQuota, type PanelQuota } from "@/lib/api";
import { useDeploymentConfig } from "@/lib/deployment-config-context";
import { cn } from "@/lib/utils";

/** The month's notes when an external panel manages this workspace. Null in every other install. */
export function usePanelQuota(tenantId: string | null | undefined, pathname: string): PanelQuota | null {
  const selfHosted = useDeploymentConfig().deploymentMode === "self_hosted";
  const [loaded, setLoaded] = useState<{ tenantId: string; quota: PanelQuota } | null>(null);
  // Read again on every page: issuing a note always ends in a navigation.
  useEffect(() => {
    if (!selfHosted || !tenantId) return;
    const abort = new AbortController();
    panelQuota
      .get(abort.signal)
      .then((quota) => !abort.signal.aborted && setLoaded({ tenantId, quota }))
      .catch(() => {});
    return () => abort.abort();
  }, [selfHosted, tenantId, pathname]);
  // Never show one workspace's numbers in another while the new ones load.
  return loaded && loaded.tenantId === tenantId && loaded.quota.access !== "free" ? loaded.quota : null;
}

function PlanButton({ className }: { className: string }) {
  const t = useTranslations("PanelQuota");
  const [state, setState] = useState<"idle" | "opening" | "failed">("idle");
  const open = useCallback(async () => {
    setState("opening");
    try {
      window.location.assign((await panelQuota.planLink()).url);
    } catch {
      setState("failed");
    }
  }, []);
  return (
    <>
      <button type="button" className={className} disabled={state === "opening"} onClick={() => void open()}>
        {state === "opening" ? t("opening") : t("seePlan")}
      </button>
      {state === "failed" && <span role="alert" className="text-[12.5px] text-text-3">{t("failed")}</span>}
    </>
  );
}

/** Says when new notes are about to stop, or already have. */
export function PanelQuotaBanner({ quota }: { quota: PanelQuota }) {
  const t = useTranslations("PanelQuota");
  const kind = quota.access === "plan" ? quota.warning : quota.access;
  if (!kind || kind === "free") return null;
  const values = { used: quota.authorized + quota.pending, limit: quota.limit ?? 0 };
  return (
    <div role="status" className="banner banner-warn mb-6 flex flex-wrap items-center gap-x-4 gap-y-2">
      <p className="flex min-w-0 flex-1 basis-[280px] items-start gap-2.5">
        <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
        <span>
          <strong className="font-medium text-text">{t(`${kind}.title`, values)}</strong> {t(`${kind}.body`)}
        </span>
      </p>
      {quota.canManagePlan && <PlanButton className="btn btn-secondary" />}
    </div>
  );
}

/** How many notes of the month were used. */
export function PanelQuotaUsage({ quota }: { quota: PanelQuota }) {
  const t = useTranslations("PanelQuota");
  const limit = quota.access === "plan" ? (quota.limit ?? 0) : 0;
  const used = quota.authorized + quota.pending;
  return (
    <div className="flex flex-col items-start gap-2 rounded-[14px] border border-border bg-surface p-3.5 shadow-cb-cartao">
      <p className="text-[13px] font-semibold text-cb-tinta">{quota.planName ?? t("month")}</p>
      {limit > 0 ? (
        <>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={limit}
            aria-valuenow={Math.min(used, limit)}
            aria-label={t("used", { used, limit })}
            className="h-1 w-full overflow-hidden rounded-full bg-track"
          >
            <div className={cn("h-full rounded-full", quota.warning ? "bg-warn" : "bg-accent")} style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
          </div>
          <p className="text-[12px] tabular-nums text-text-3">{t("used", { used, limit })}</p>
        </>
      ) : (
        <p className="text-[12px] text-text-3">{t(quota.access === "paused" ? "paused.title" : "no_plan.short")}</p>
      )}
      {quota.canManagePlan && <PlanButton className="cursor-pointer text-[12.5px] font-semibold text-accent transition-opacity hover:opacity-80" />}
    </div>
  );
}
