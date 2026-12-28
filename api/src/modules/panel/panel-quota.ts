/** The row the panel keeps about a workspace. No row: nobody manages it. */
export interface PanelOffice {
  tenantId: string;
  name: string | null;
  reference: string | null;
  active: boolean;
  exempt: boolean;
  planName: string | null;
  planNotes: number | null;
  includedNotes: number | null;
  /** Given by hand, only for `extraMonth` (YYYY-MM). */
  extraNotes: number;
  extraMonth: string | null;
}

export type PanelAccess = 'free' | 'plan' | 'paused' | 'no_plan';
export interface PanelQuota {
  access: PanelAccess;
  /** Live notes of the month; null = no limit. */
  limit: number | null;
}

/** Share of the month's notes that triggers the first warning. */
export const NEAR_LIMIT = 0.8;

/** What a workspace may issue in `month` (YYYY-MM, Brasília time). */
export function panelQuota(
  office: PanelOffice | null,
  month: string,
): PanelQuota {
  if (!office) return { access: 'free', limit: null };
  if (!office.active) return { access: 'paused', limit: 0 };
  if (office.exempt) return { access: 'free', limit: null };
  if (office.planNotes === null && office.includedNotes === null)
    return { access: 'no_plan', limit: 0 };
  const extra = office.extraMonth === month ? office.extraNotes : 0;
  return {
    access: 'plan',
    limit: (office.planNotes ?? 0) + (office.includedNotes ?? 0) + extra,
  };
}

/** YYYY-MM in Brasília time. */
export function panelMonth(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
  })
    .format(now)
    .slice(0, 7);
}

/** 'full' at the limit, 'near' from 80% on, null before that or without a limit. */
export function warningFor(
  quota: PanelQuota,
  used: number,
): 'near' | 'full' | null {
  if (quota.access !== 'plan' || !quota.limit) return null;
  if (used >= quota.limit) return 'full';
  return used >= Math.ceil(quota.limit * NEAR_LIMIT) ? 'near' : null;
}
