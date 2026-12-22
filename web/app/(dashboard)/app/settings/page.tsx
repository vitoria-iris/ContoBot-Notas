"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useBillingEnabled } from "@/lib/deployment-config-context";
import { ApiError, billing as billingApi } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { BillingPlan } from "@/lib/types";
import { OfficeModeCard } from "@/components/settings/office-mode-card";
import { useOfficeMode } from "@/lib/use-office-mode";
import { PaymentsCard } from "@/components/settings/payments-card";
import { NameForm } from "@/components/profile/name-form";
import { WeeklySummaryToggle } from "@/components/profile/weekly-summary-toggle";
import { EnvSwitch } from "@/components/dashboard/env-switch";
import { HIGHLIGHT_ENV_EVENT } from "@/components/onboarding/first-note-banner";
import { clearFlag, readFlag } from "@/lib/onboarding-flags";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useApiErrorText } from "@/lib/use-api-error";

export default function SettingsPage() {
  const t = useTranslations("Settings");
  const apiError = useApiErrorText();
  const tc = useTranslations("Common");
  const tb = useTranslations("Billing");
  const { can, profile, tenantId, fiscalEnvironment, switchFiscalEnvironment } = useAuth();
  const tp = useTranslations("Profile");
  const { error: toastError, success } = useToast();
  const billingEnabled = useBillingEnabled();
  const canManage = can("billing.manage");
  const isAdmin = can("settings.manage");
  const { settings: officeSettings, setSettings: setOfficeSettings } = useOfficeMode(isAdmin);
  // null while loading.
  const [billing, setBilling] = useState<BillingPlan | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<"portal" | "cancel-pix" | null>(null);
  const [highlightEnv, setHighlightEnv] = useState(() => Boolean(tenantId && readFlag(tenantId, "envHighlightPending")));

  const load = useCallback((isCancelled: () => boolean = () => false) => {
    billingApi
      .plan()
      .then((plan) => { if (!isCancelled()) { setBilling(plan); setFailed(false); } })
      .catch(() => { if (!isCancelled()) setFailed(true); });
  }, []);

  useEffect(() => {
    if (!billingEnabled) return;
    let cancelled = false;
    load(() => cancelled);
    return () => { cancelled = true; };
  }, [load, billingEnabled]);

  // After the first test note the selector is pointed out for a few seconds.
  useEffect(() => {
    if (tenantId && readFlag(tenantId, "envHighlightPending")) clearFlag(tenantId, "envHighlightPending");
    const onHighlight = () => {
      if (tenantId) clearFlag(tenantId, "envHighlightPending");
      setHighlightEnv(true);
    };
    window.addEventListener(HIGHLIGHT_ENV_EVENT, onHighlight);
    return () => { window.removeEventListener(HIGHLIGHT_ENV_EVENT, onHighlight); };
  }, [tenantId]);

  useEffect(() => {
    if (!highlightEnv) return;
    const timer = setTimeout(() => setHighlightEnv(false), 6000);
    return () => clearTimeout(timer);
  }, [highlightEnv]);

  const handleEnvironment = (env: "test" | "live") => {
    setHighlightEnv(false);
    switchFiscalEnvironment(env);
    window.dispatchEvent(new CustomEvent("fiscal-environment-change", { detail: env }));
  };

  const fail = (cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 429) toastError(tb("errors.ERROR_RATE_LIMIT_EXCEEDED", { seconds: cause.retryAfterSeconds ?? 60 }));
    else if (cause instanceof ApiError && cause.status === 409) toastError(tb("errors.customer_required"));
    else toastError(apiError(cause, tb("errors.generic")));
  };

  const openPortal = async () => {
    if (busy) return;
    setBusy("portal");
    try {
      window.location.assign((await billingApi.portal()).url);
    } catch (cause) {
      fail(cause);
      setBusy(null);
    }
  };

  const cancelPix = async () => {
    if (busy) return;
    setBusy("cancel-pix");
    try {
      await billingApi.cancelPix();
      success(tb("pixCancelled"));
      load();
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex max-w-[720px] flex-col gap-6">
      <PageHeader title={t("title")} subtitle={t("subtitle")} />

      <section aria-labelledby="environment-title" className="dash-in flex flex-col gap-4 rounded-[18px] border border-border bg-surface p-5 shadow-cb-cartao">
        <div className="flex flex-col gap-1">
          <h2 id="environment-title" className="text-[14.5px] font-bold">{t("environment.title")}</h2>
          <p className="text-[13px] text-text-3">{t("environment.description")}</p>
        </div>
        <EnvSwitch value={fiscalEnvironment} onChange={handleEnvironment} highlight={highlightEnv} />
      </section>

      <section aria-labelledby="profile-title" className="dash-in flex flex-col gap-4 rounded-[18px] border border-border bg-surface p-5 shadow-cb-cartao">
        <div className="flex flex-col gap-1">
          <h2 id="profile-title" className="text-[14.5px] font-bold">{tp("title")}</h2>
          <p className="text-[13px] text-text-3">{tp("subtitle", { email: profile?.email ?? "" })}</p>
        </div>
        <NameForm key={profile?.name ?? ""} initial={profile?.name ?? ""} submitLabel={tp("save")} />
        {billingEnabled && <WeeklySummaryToggle key={String(profile?.weeklySummary)} initial={profile?.weeklySummary !== false} />}
      </section>

      {isAdmin && officeSettings && (officeSettings.proxyModeAvailable || officeSettings.proxyMode) && <OfficeModeCard settings={officeSettings} onChange={setOfficeSettings} />}

      {billingEnabled && <PaymentsCard billing={billing} failed={failed} canManage={canManage} busy={busy} onPortal={() => void openPortal()} onCancelPix={() => void cancelPix()} />}

      <section
        aria-labelledby="danger-zone"
        className="dash-in dash-in-3 flex flex-col gap-4 rounded-[18px] border border-danger-border bg-danger-surface p-5 sm:flex-row sm:items-center"
      >
        <div className="flex flex-1 flex-col gap-1">
          <h2 id="danger-zone" className="text-[14.5px] font-bold text-danger">
            {t("deleteWorkspace")}
          </h2>
          <p className="text-[13px] text-text-3">{t("deleteWorkspaceDesc")}</p>
        </div>
        <Button variant="danger" disabled className="max-sm:w-full">
          {tc("delete")}
        </Button>
      </section>
    </div>
  );
}
