"use client";

import { useTranslations } from "next-intl";
import type { ScheduleWarning } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

const TEXT = { SCHEDULE_MONTH_FULL: "monthFull", SCHEDULE_ACCOUNT_PAUSED: "accountPaused", SCHEDULE_NO_PLAN: "noPlan" } as const;

/**
 * The schedule is saved, but its note may not go out on the day: says why and waits for the person to read it.
 * `alreadySent`: a first note was sent along with it, and the warning is only about the next one.
 */
export function ScheduleWarningDialog({ warnings, alreadySent = false, onClose }: { warnings: readonly ScheduleWarning[]; alreadySent?: boolean; onClose: () => void }) {
  const t = useTranslations("Schedules.warning");
  return (
    <Modal open onClose={onClose} title={t("title")}>
      <div className="flex flex-col gap-3 text-[14px] text-text-2" data-testid="schedule-warning">
        {alreadySent && <p>{t("alreadySent")}</p>}
        <p>{t(alreadySent ? "introNext" : "intro")}</p>
        {warnings.map((warning) => (
          <p key={warning.code} className="banner banner-warn">
            {warning.code in TEXT ? t(TEXT[warning.code as keyof typeof TEXT]) : warning.message}
          </p>
        ))}
      </div>
      <div className="mt-6 flex justify-end">
        <Button variant="accent" onClick={onClose}>{t("confirm")}</Button>
      </div>
    </Modal>
  );
}
