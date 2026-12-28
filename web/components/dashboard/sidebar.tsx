"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Bot,
  Building2,
  CreditCard,
  FileText,
  Package,
  KeyRound,
  LayoutDashboard,
  Lightbulb,
  Plug,
  Settings,
  ShieldCheck,
  Users,
  Webhook,
  X,
  type LucideIcon,
  Contact,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { useAuth } from "@/lib/auth";
import { canOpenPath } from "@/lib/route-permissions";
import { billing } from "@/lib/api";
import type { BillingPlan } from "@/lib/types";
import type { PanelQuota } from "@/lib/api";
import { useBillingEnabled, useDeploymentConfig } from "@/lib/deployment-config-context";
import { ContoBotWordmark } from "@/components/ui/contobot-logo";
import { PanelQuotaUsage } from "@/components/dashboard/panel-quota";
import { NotesBalance } from "@/components/dashboard/notes-balance";
import { SidebarHelp } from "@/components/support/support-contacts";

interface NavItem {
  key: string;
  href: string;
  icon: LucideIcon;
}

const navMain: NavItem[] = [
  { key: "Sidebar.nav.overview", href: "/app", icon: LayoutDashboard },
  { key: "Sidebar.nav.companies", href: "/app/companies", icon: Building2 },
  { key: "Sidebar.nav.invoices", href: "/app/invoices", icon: FileText },
  { key: "Sidebar.nav.nfe", href: "/app/nfe", icon: Package },
  { key: "Sidebar.nav.customers", href: "/app/customers", icon: Contact },
];

const navAccount: NavItem[] = [
  { key: "Sidebar.nav.integrations", href: "/app/integrations", icon: Plug },
  { key: "Sidebar.nav.webhooks", href: "/app/webhooks", icon: Webhook },
  { key: "Sidebar.nav.apiKeys", href: "/app/api-keys", icon: KeyRound },
  { key: "Sidebar.nav.agents", href: "/app/agents", icon: Bot },
  { key: "Sidebar.nav.billing", href: "/app/billing", icon: CreditCard },
  { key: "Sidebar.nav.members", href: "/app/members", icon: Users },
  { key: "Sidebar.nav.roadmap", href: "/app/roadmap", icon: Lightbulb },
  { key: "Sidebar.nav.settings", href: "/app/settings", icon: Settings },
];

/** "Notas de serviço (NFS-e)": the acronym in parentheses never breaks in the middle ("NFS-" / "e)"). */
export function NavLabel({ text }: { text: string }) {
  const match = /^(.*\S)\s+(\([^)]*\))$/.exec(text);
  if (!match) return <>{text}</>;
  return <span className="min-w-0">{match[1]} <span className="whitespace-nowrap">{match[2]}</span></span>;
}

const navAdmin: NavItem = { key: "Sidebar.nav.admin", href: "/app/admin", icon: ShieldCheck };

interface SidebarProps {
  activePath: string;
  open: boolean;
  onClose: () => void;
  closeButtonRef?: React.Ref<HTMLButtonElement>;
  panelQuota?: PanelQuota | null;
}

export function Sidebar({ activePath, open, onClose, closeButtonRef, panelQuota }: SidebarProps) {
  const t = useTranslations();
  const { can, tenantId, isPlatformAdmin } = useAuth();
  const [plan, setPlan] = useState<BillingPlan | null>(null);
  // `can` changes identity on every session refresh (e.g. each window focus);
  // depend on the boolean so the plan is not refetched each time.
  const billingEnabled = useBillingEnabled();
  const { deploymentMode } = useDeploymentConfig();
  const canViewBilling = billingEnabled && can("billing.view");

  useEffect(() => {
    let cancelled = false;
    if (!canViewBilling) return;
    billing
      .plan()
      .then((p) => !cancelled && setPlan(p))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canViewBilling, tenantId]);

  const isActive = (href: string) => (href === "/app" ? activePath === "/app" : activePath.startsWith(href));

  const renderItem = ({ key, href, icon: Icon }: NavItem) => {
    // Same table as the page guard: the menu never shows a page the member cannot open.
    if (!canOpenPath(href, can)) return null;
    if (!billingEnabled && href === "/app/billing") return null;
    // The roadmap exists only in the cloud.
    if (deploymentMode !== "cloud" && href === "/app/roadmap") return null;
    const active = isActive(href);
    return (
      <li key={href}>
        <Link
          href={href}
          onClick={onClose}
          aria-current={active ? "page" : undefined}
          className={cn(
            "group relative flex min-h-10 items-center gap-3 rounded-cb-m px-3 text-[14px] font-medium transition-colors",
            active ? "bg-active text-cb-tinta" : "text-text hover:bg-cb-tinta/5 hover:text-cb-tinta"
          )}
        >
          <Icon size={16} aria-hidden className={cn("flex-none transition-colors", active ? "text-accent" : "text-text-3 group-hover:text-cb-tinta")} />
          <NavLabel text={t(key)} />
        </Link>
      </li>
    );
  };

  return (
    <aside
      id="app-sidebar"
      className={cn(
        "fixed inset-y-0 left-0 z-50 flex w-[272px] max-w-[85vw] flex-col gap-6 bg-cb-superficie px-3.5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4",
        "transition-[transform,visibility] duration-200 ease-out",
        "lg:sticky lg:top-3 lg:z-30 lg:h-[calc(100dvh-1.5rem)] lg:w-[240px] lg:rounded-[24px] lg:border lg:border-border lg:shadow-cb-painel lg:max-w-none lg:translate-x-0 lg:visible",
        open ? "translate-x-0 visible" : "-translate-x-full invisible"
      )}
    >
      <div className="flex items-center justify-between px-2">
        <Link href="/app" onClick={onClose} className="flex items-center gap-2.5 rounded-md py-1">
          <ContoBotWordmark size={17} className="text-cb-tinta" />
        </Link>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onClose}
          aria-label={t("Common.closeMenu")}
          className="-mr-1 flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg text-text-3 transition-colors hover:bg-text/5 hover:text-text lg:hidden"
        >
          <X size={18} aria-hidden />
        </button>
      </div>

      <nav aria-label={t("Common.mainNavigation")} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
        <ul className="flex flex-col gap-0.5">{navMain.map(renderItem)}</ul>
        <div className="flex flex-col gap-1">
          <p className="eyebrow px-3 py-1 font-semibold">{t("Sidebar.account")}</p>
          <ul className="flex flex-col gap-0.5">{navAccount.map(renderItem)}</ul>
        </div>
        <SidebarHelp onNavigate={onClose} />
        {isPlatformAdmin && <ul className="flex flex-col gap-0.5">{renderItem(navAdmin)}</ul>}
      </nav>

      {panelQuota && <PanelQuotaUsage quota={panelQuota} />}
      {!billingEnabled && !panelQuota && (
        <p className="px-3 text-[12.5px] text-text-4">{t("Sidebar.selfHosted")}</p>
      )}
      {billingEnabled && plan && <NotesBalance plan={plan} onNavigate={onClose} />}
    </aside>
  );
}
