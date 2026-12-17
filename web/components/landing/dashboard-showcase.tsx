"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";
import { ContoBotWordmark } from "@/components/ui/contobot-logo";
import { useTranslations } from "next-intl";

export function DashboardShowcase() {
  const t = useTranslations("Dashboard");
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { once: true, margin: "-80px" });

  return (
    <section
      id="features"
      className="bg-paper text-ink px-6 sm:px-10 pt-[calc(6vw+48px)] pb-[calc(6vw+48px)] flex flex-col items-center gap-10 [clip-path:polygon(0_6vw,100%_0,100%_calc(100%-6vw),0_100%)]"
    >
      <div className="flex flex-col items-start gap-3 w-full max-w-[1120px]">
        <h2 className="max-w-[640px] text-[clamp(32px,4.4vw,56px)] font-semibold leading-[1.02] tracking-[-0.035em] text-balance">
          {t("title")}
        </h2>
        <p className="max-w-[560px] text-[17px] leading-[1.55] text-ink-2 text-pretty">
          {t("description")}
        </p>
      </div>

      <motion.div
        ref={ref}
        initial={{ y: 30, scale: 0.98 }}
        animate={inView ? { y: 0, scale: 1 } : {}}
        transition={{ duration: 0.7, ease: [0.25, 0.1, 0.25, 1] }}
        className="w-full max-w-[1120px] relative"
      >
        <div role="img" aria-label={t("alt")} className="rounded-cb-g border bg-bg p-5 shadow-cb sm:p-9">
          <div className="flex items-center justify-between border-b pb-5">
            <ContoBotWordmark size={20} />
            <span className="text-sm text-text-2">{t("example")}</span>
          </div>
          <div className="my-6 grid grid-cols-3 gap-3">
            {([["issued", 136], ["queued", 4], ["creditsUsed", "142 / 200"]] as const).map(([label, value]) => (
              <div key={label} className="rounded-cb-m bg-surface p-2 sm:p-5">
                <div className="text-xs text-text-2 sm:text-sm">{t(label)}</div>
                <div className="mt-2 font-cb-titulo text-sm font-bold sm:text-3xl">{value}</div>
              </div>
            ))}
          </div>
          <p className="font-semibold">{t("daily")}</p>
          <div className="mt-4 flex h-36 items-end gap-1 border-b sm:gap-3">
            {[3, 5, 2, 7, 4, 6, 9, 3, 4, 8, 6, 11, 4, 6, 8, 10, 12, 7, 9, 12].map((count, index) => (
              <span key={index} className="flex-1 rounded-t-sm bg-accent" style={{ height: count * 8 + "%" }} />
            ))}
          </div>
        </div>
      </motion.div>
    </section>
  );
}
