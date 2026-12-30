import { Injectable } from '@nestjs/common';
import { TypeOrmRepositoryHelper } from '@/infra/persistence/typeorm/typeorm-repository.helper';
import {
  runAsSystem,
  runWithTenant,
} from '@/infra/persistence/typeorm/tenant-context.storage';
import type { PanelOffice } from './panel-quota';

export interface NotesUsed {
  /** Authorized in the month. A note cancelled later still counts. */
  authorized: number;
  /** Accepted and not finished yet: each holds a place until it is authorized or refused (see `heldForReview`). */
  pending: number;
}
export interface PanelOfficeSummary extends NotesUsed {
  id: string;
  office: PanelOffice | null;
  ownerName: string | null;
  ownerEmail: string | null;
  members: number;
  companies: number;
  createdAt: Date;
}

const COLUMNS = `p.tenant_id AS "tenantId", p.name, p.reference, p.active, p.exempt, p.plan_name AS "planName",
  p.plan_notes AS "planNotes", p.included_notes AS "includedNotes", p.extra_notes AS "extraNotes", p.extra_month AS "extraMonth"`;

const PENDING = `'queued','contingency_pending','processing','retry_pending','reconciliation_required'`;

/** The first day of a month (YYYY-MM), as the queries below receive it. */
const firstDay = (month: string) => `${month}-01`;
/**
 * Where a month starts and ends in Brasília, from the parameter that carries its first day. The month
 * comes from the caller, never from the database's now(): that one stands still from the start of the
 * transaction, so a request that waits across midnight would be counted in the month before.
 */
const bounds = (firstDayParam: string) => ({
  start: `(${firstDayParam}::timestamp AT TIME ZONE 'America/Sao_Paulo')`,
  end: `((${firstDayParam}::timestamp + interval '1 month') AT TIME ZONE 'America/Sao_Paulo')`,
});

/** NFS-e, NF-e and NFC-e, only `live`. Counted from the documents, so there is no counter to drift. */
const usage = (firstDayParam: string, where: string) => {
  const { start, end } = bounds(firstDayParam);
  const authorized = `COUNT(*) FILTER (WHERE status IN ('authorized','cancelling','cancelled') AND authorized_at >= ${start} AND authorized_at < ${end})`;
  /** A note waiting for a person may stay there for months: it holds a place only in the month it was sent. */
  const heldForReview = (sentAt: string) =>
    `(status = 'manual_review' AND ${sentAt} >= ${start})`;
  return `
  SELECT tenant_id, ${authorized}::int AS authorized,
    COUNT(*) FILTER (WHERE (status IN (${PENDING}) AND (scheduled_for IS NULL OR scheduled_for < ${end})) OR ${heldForReview('GREATEST(created_at, scheduled_for)')})::int AS pending
  FROM $S.nfse_invoices WHERE environment = 'live' ${where} GROUP BY tenant_id
  UNION ALL
  SELECT tenant_id, ${authorized}::int AS authorized,
    COUNT(*) FILTER (WHERE status IN (${PENDING}) OR ${heldForReview('created_at')})::int AS pending
  FROM $S.nfe_documents WHERE environment = 'live' ${where} GROUP BY tenant_id`;
};

type OfficeRow = PanelOffice & { extraNotes: number };

@Injectable()
export class PanelOfficesRepository {
  constructor(private readonly db: TypeOrmRepositoryHelper) {}

  /** `$S.` is the schema: the runtime role has no search_path. */
  private query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const manager = this.db.manager();
    const { options, driver } = manager.connection;
    const schema = driver.escape(
      ('schema' in options ? options.schema : undefined) ?? 'corvo',
    );
    return manager.query<T[]>(
      sql.replaceAll('$S.', () => `${schema}.`),
      params,
    );
  }

  /** The caller's own row. Row-level security refuses any other workspace's. */
  find(tenantId: string): Promise<PanelOffice | null> {
    return runWithTenant(tenantId, async () => {
      const [row] = await this.query<OfficeRow>(
        `SELECT ${COLUMNS} FROM $S.panel_offices p WHERE p.tenant_id = $1`,
        [tenantId],
      );
      return row ?? null;
    });
  }

  /** Places taken in the month under way (YYYY-MM, Brasília time). */
  used(tenantId: string, month: string): Promise<NotesUsed> {
    return runWithTenant(tenantId, async () => {
      const [row] = await this.query<NotesUsed>(
        `SELECT COALESCE(SUM(u.authorized), 0)::int AS authorized, COALESCE(SUM(u.pending), 0)::int AS pending
         FROM (${usage('$2', 'AND tenant_id = $1')}) u`,
        [tenantId, firstDay(month)],
      );
      return row ?? { authorized: 0, pending: 0 };
    });
  }

  /**
   * Places already taken in a month that has not started (YYYY-MM, Brasília time): the notes
   * scheduled for it. Nothing can be authorized there yet, and only the NFS-e can be scheduled.
   */
  usedAhead(tenantId: string, month: string): Promise<NotesUsed> {
    const { start, end } = bounds('$2');
    return runWithTenant(tenantId, async () => {
      const [row] = await this.query<{ pending: number }>(
        `SELECT COUNT(*)::int AS pending FROM $S.nfse_invoices
         WHERE environment = 'live' AND tenant_id = $1 AND status IN (${PENDING},'manual_review')
           AND scheduled_for >= ${start}
           AND scheduled_for < ${end}`,
        [tenantId, firstDay(month)],
      );
      return { authorized: 0, pending: row?.pending ?? 0 };
    });
  }

  /** Every workspace, with the places taken in `month`, the one under way. */
  list(month: string): Promise<PanelOfficeSummary[]> {
    return runAsSystem('panel', async () => {
      const rows = await this.query<
        OfficeRow & Omit<PanelOfficeSummary, 'office'> & { managed: boolean }
      >(
        `SELECT t.id, t.created_at AS "createdAt", u.name AS "ownerName", u.email AS "ownerEmail",
           (p.tenant_id IS NOT NULL) AS managed, ${COLUMNS},
           (SELECT COUNT(*)::int FROM $S.tenant_memberships m WHERE m.tenant_id = t.id AND m.is_active) AS members,
           (SELECT COUNT(DISTINCT c.tax_id)::int FROM $S.nfse_companies c WHERE c.tenant_id = t.id AND c.environment = 'live') AS companies,
           COALESCE(n.authorized, 0)::int AS authorized, COALESCE(n.pending, 0)::int AS pending
         FROM $S.tenants t
         LEFT JOIN $S.auth_users u ON u.id = t.id
         LEFT JOIN $S.panel_offices p ON p.tenant_id = t.id
         LEFT JOIN (SELECT tenant_id, SUM(authorized) AS authorized, SUM(pending) AS pending FROM (${usage('$1', '')}) x GROUP BY tenant_id) n ON n.tenant_id = t.id
         ORDER BY t.created_at, t.id`,
        [firstDay(month)],
      );
      return rows.map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        ownerName: row.ownerName,
        ownerEmail: row.ownerEmail,
        members: row.members,
        companies: row.companies,
        authorized: row.authorized,
        pending: row.pending,
        office: row.managed
          ? {
              tenantId: row.id,
              name: row.name,
              reference: row.reference,
              active: row.active,
              exempt: row.exempt,
              planName: row.planName,
              planNotes: row.planNotes,
              includedNotes: row.includedNotes,
              extraNotes: row.extraNotes,
              extraMonth: row.extraMonth,
            }
          : null,
      }));
    });
  }

  tenantExists(tenantId: string): Promise<boolean> {
    return runAsSystem('panel', async () => {
      const rows = await this.query('SELECT 1 FROM $S.tenants WHERE id = $1', [
        tenantId,
      ]);
      return rows.length > 0;
    });
  }

  findAsPanel(
    by: 'tenant_id' | 'reference',
    value: string,
  ): Promise<PanelOffice | null> {
    return runAsSystem('panel', async () => {
      const [row] = await this.query<OfficeRow>(
        `SELECT ${COLUMNS} FROM $S.panel_offices p WHERE p.${by === 'reference' ? 'reference' : 'tenant_id'} = $1`,
        [value],
      );
      return row ?? null;
    });
  }

  /** Starts managing a workspace. Does nothing when it is already managed. */
  start(
    tenantId: string,
    office: { name?: string | null; exempt: boolean },
  ): Promise<void> {
    return runAsSystem('panel', async () => {
      await this.query(
        `INSERT INTO $S.panel_offices (tenant_id, name, exempt) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING`,
        [tenantId, office.name ?? null, office.exempt],
      );
    });
  }

  update(
    tenantId: string,
    patch: Partial<Omit<PanelOffice, 'tenantId'>>,
  ): Promise<void> {
    const names: Record<keyof typeof patch, string> = {
      name: 'name',
      reference: 'reference',
      active: 'active',
      exempt: 'exempt',
      planName: 'plan_name',
      planNotes: 'plan_notes',
      includedNotes: 'included_notes',
      extraNotes: 'extra_notes',
      extraMonth: 'extra_month',
    };
    const keys = (Object.keys(names) as Array<keyof typeof patch>).filter(
      (key) => patch[key] !== undefined,
    );
    if (keys.length === 0) return Promise.resolve();
    return runAsSystem('panel', async () => {
      await this.query(
        `UPDATE $S.panel_offices SET ${keys.map((key, i) => `${names[key]} = $${i + 2}`).join(', ')}, updated_at = now() WHERE tenant_id = $1`,
        [tenantId, ...keys.map((key) => patch[key])],
      );
    });
  }

  /** The whole list of workspaces whose external plan includes notes: whoever is missing loses them. */
  setIncluded(
    workspaces: Array<{ reference: string; notes: number }>,
  ): Promise<void> {
    return runAsSystem('panel', async () => {
      // One statement, so nobody is ever seen without the notes they keep.
      await this.query(
        `UPDATE $S.panel_offices p SET included_notes = d.notes, updated_at = now()
         FROM (SELECT o.tenant_id, w.notes FROM $S.panel_offices o
               LEFT JOIN jsonb_to_recordset($1::jsonb) AS w(reference uuid, notes integer) ON w.reference = o.reference
               WHERE o.reference IS NOT NULL) d
         WHERE d.tenant_id = p.tenant_id AND p.included_notes IS DISTINCT FROM d.notes`,
        [JSON.stringify(workspaces)],
      );
    });
  }

  /** An open invitation from a workspace the panel manages and that is in good standing. */
  hasInvitationFromManaged(email: string): Promise<boolean> {
    return runAsSystem('signup-policy', async () => {
      const rows = await this.query(
        `SELECT 1 FROM $S.tenant_invitations i JOIN $S.panel_offices p ON p.tenant_id = i.tenant_id
         WHERE i.email = $1 AND i.status = 'pending' AND i.expires_at > now()
           AND p.active AND (p.exempt OR p.plan_notes IS NOT NULL OR p.included_notes IS NOT NULL) LIMIT 1`,
        [email],
      );
      return rows.length > 0;
    });
  }
}
