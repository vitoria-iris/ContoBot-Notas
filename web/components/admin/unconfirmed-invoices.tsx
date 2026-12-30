"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/i18n-helpers";
import { platformAdmin, type PlatformUnconfirmedInvoice } from "@/lib/platform-admin";
import { useApiErrorText } from "@/lib/use-api-error";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";

const REASON_MIN = 10;
const REASON_MAX = 500;

/**
 * Platform admin: NFS-e the government says exist and never shows. After looking for one on the
 * government's portal, the admin may close it. The page says what can go wrong before that.
 */
export function UnconfirmedInvoices({ items }: { items: PlatformUnconfirmedInvoice[] }) {
  const t = useTranslations("Admin.unconfirmed");
  const ta = useTranslations("Admin.attention");
  const tc = useTranslations("Admin.common");
  const locale = useLocale();
  const apiError = useApiErrorText();
  const [now] = useState(() => Date.now());
  const [closing, setClosing] = useState<PlatformUnconfirmedInvoice | null>(null);
  const [checked, setChecked] = useState(false);
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState<string[]>([]);
  const inFlight = useRef(false);
  const trimmed = reason.trim();
  const reasonOk = trimmed.length >= REASON_MIN;

  function open(invoice: PlatformUnconfirmedInvoice) {
    setChecked(false); setReason(""); setTried(false); setError(null); setClosing(invoice);
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (inFlight.current || !closing) return;
    setTried(true);
    if (!checked || !reasonOk) return;
    inFlight.current = true; setSubmitting(true); setError(null);
    try {
      await platformAdmin.closeUnconfirmed(closing.tenantId, closing.invoiceId, { checkedOnPortal: true, reason: trimmed });
      setRequested((ids) => [...ids, closing.invoiceId]);
      setClosing(null);
    } catch (cause) {
      setError(apiError(cause, t("errorGeneric")));
    } finally { inFlight.current = false; setSubmitting(false); }
  }

  const where = (invoice: PlatformUnconfirmedInvoice) =>
    t("where", { taxId: invoice.taxId, series: invoice.dpsSeries ?? "-", number: invoice.dpsNumber === null ? "-" : String(invoice.dpsNumber) });

  return (
    <Card className="overflow-hidden">
      <h2 className="border-b border-border px-5 py-3.5 text-[14.5px] font-bold">{t("title")}</h2>
      {items.length === 0 ? (
        <p className="px-5 py-6 text-[13.5px] text-text-3">{ta("emptySection")}</p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((invoice) => (
            <li key={invoice.invoiceId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3 text-[13.5px]">
              <div className="min-w-0">
                <p className="font-medium text-text">{where(invoice)}</p>
                <p className="text-text-3">
                  {invoice.environment === "live" ? t("live") : t("test")} · {ta("since", { date: formatDate(invoice.reviewSince, locale) })}
                </p>
                {invoice.lastMessage && <p className="text-text-3">{invoice.lastMessage}</p>}
              </div>
              <div className="flex flex-none items-center gap-3">
                <Link href={`/app/admin/users/${invoice.userId}`} className="text-accent underline-offset-2 hover:underline">{tc("openUser")}</Link>
                {requested.includes(invoice.invoiceId) ? (
                  <p role="status" className="text-text-2">{t("requested")}</p>
                ) : new Date(invoice.closableAt).getTime() > now ? (
                  <p className="text-text-3">{t("waiting")}</p>
                ) : (
                  <Button variant="secondary" onClick={() => open(invoice)}>{t("close")}</Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Modal open={closing !== null} onClose={() => { if (!submitting) setClosing(null); }} title={t("dialogTitle")}>
        <form noValidate onSubmit={send} className="flex flex-col gap-4">
          {closing && <p className="text-sm font-medium text-text">{where(closing)}</p>}
          <p className="text-sm text-text-2">{t("before")}</p>
          <p className="banner banner-warn text-sm">{t("warning")}</p>
          <p className="text-sm text-text-2">{t("after")}</p>
          <label className="flex items-start gap-2 text-sm text-text">
            <input type="checkbox" className="mt-1" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
            {t("checked")}
          </label>
          {tried && !checked && <p role="alert" className="text-sm text-danger">{t("errorChecked")}</p>}
          <Field label={t("reason")} hint={t("reasonHint")} error={tried && !reasonOk ? t("errorReason") : undefined} required>
            {(control) => <textarea {...control} className="field resize-y" rows={3} maxLength={REASON_MAX} value={reason} onChange={(event) => setReason(event.target.value)} />}
          </Field>
          {error && <p role="alert" className="banner banner-danger">{error}</p>}
          <div className="flex justify-end gap-3">
            <Button variant="secondary" onClick={() => setClosing(null)} disabled={submitting}>{t("cancel")}</Button>
            <Button type="submit" loading={submitting} variant="danger">{t("confirm")}</Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
