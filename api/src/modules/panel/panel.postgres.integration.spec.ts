import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import {
  runAsSystem,
  runWithTenant,
} from '@/infra/persistence/typeorm/tenant-context.storage';
import { BillingRepository } from '@/modules/billing/domain/billing.repository';
import { TypeOrmBillingRepository } from '@/modules/billing/infra/typeorm-billing.repository';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from '@/modules/nfe/testing/postgres-harness';
import type { ApplicationEventBus } from '@/shared/events/application-event-bus';
import { PanelBillingUsageService } from './panel-billing-usage.service';
import { PanelOfficesRepository } from './panel-offices.repository';
import { panelMonth } from './panel-quota';
import { PanelQuotaService } from './panel-quota.service';

jest.setTimeout(120_000);

describePostgres('panel quota on PostgreSQL', () => {
  let h: PostgresHarness;
  let offices: PanelOfficesRepository;
  let quota: PanelQuotaService;
  let usage: PanelBillingUsageService;
  let billing: BillingRepository;
  const other = randomUUID();
  const otherCompany = randomUUID();
  const publish = jest.fn();

  const note = (
    input: {
      tenantId?: string;
      environment?: string;
      status?: string;
      authorizedAt?: string | null;
      scheduledFor?: string | null;
    } = {},
    run: (sql: string, params: unknown[]) => Promise<unknown> = (sql, params) =>
      h.admin.query(sql, params),
  ) => {
    const tenantId = input.tenantId ?? h.tenantId;
    const live = (input.environment ?? 'live') === 'live';
    return run(
      `INSERT INTO "${h.schema}".nfse_invoices (id, tenant_id, company_id, environment, status, idempotency_key, request_hash, customer_snapshot, service_snapshot, tax_snapshot, amount, competence_date, authorized_at, scheduled_for)
       VALUES ($1,$2,$3,$4,$5,$6,repeat('a',64),'{}','{}','{}',10,'2026-01-01',$7::timestamptz,$8::timestamptz)`,
      [
        randomUUID(),
        tenantId,
        tenantId === other
          ? otherCompany
          : live
            ? h.liveCompanyId
            : h.companyId,
        input.environment ?? 'live',
        input.status ?? 'authorized',
        randomUUID(),
        input.authorizedAt === undefined
          ? new Date().toISOString()
          : input.authorizedAt,
        input.scheduledFor ?? null,
      ],
    );
  };
  const product = (status: string, model: number) =>
    h.admin.query(
      `INSERT INTO "${h.schema}".nfe_documents (id,tenant_id,company_id,environment,status,model,nat_op,id_dest,recipient,totals,payment,idempotency_key,request_hash,authorized_at)
       VALUES ($1,$2,$3,'live',$4,$5,'Venda',1,'{}','{}','{}',$6,repeat('a',64),now())`,
      [randomUUID(), h.tenantId, h.liveCompanyId, status, model, randomUUID()],
    );
  const plan = async (notes: number, tenantId = h.tenantId) => {
    await offices.start(tenantId, { exempt: false });
    await offices.update(tenantId, { planName: 'Inicial', planNotes: notes });
  };
  const reserve = (tenantId = h.tenantId, scheduledFor?: Date) =>
    billing.locked(tenantId, () => usage.reserve(tenantId, scheduledFor));
  /** Accepts a note the way the invoice lifecycle does: lock, reserve and write in one transaction. */
  const accept = (scheduledFor?: Date) =>
    billing.locked(h.tenantId, async () => {
      await usage.reserve(h.tenantId, scheduledFor);
      await note(
        {
          status: 'queued',
          authorizedAt: null,
          scheduledFor: scheduledFor?.toISOString() ?? null,
        },
        (sql, params) => h.helper.manager().query(sql, params),
      );
    });
  /** 09:00 in Brasília (12:00 UTC) of a day of the month `ahead` months from this one. */
  const inMonth = (ahead: number, day = 1, hour = 12) => {
    const [year, month] = panelMonth().split('-').map(Number);
    return new Date(Date.UTC(year, month - 1 + ahead, day, hour));
  };

  beforeAll(async () => {
    h = await createPostgresHarness('panel');
    offices = new PanelOfficesRepository(h.helper);
    quota = new PanelQuotaService(offices, {
      get: () => undefined,
    } as unknown as ConfigService);
    usage = new PanelBillingUsageService(quota, {
      publishBestEffort: publish,
    } as unknown as ApplicationEventBus);
    billing = new TypeOrmBillingRepository(h.runtime, h.transactions);
    await h.admin.query(`INSERT INTO "${h.schema}".tenants (id) VALUES ($1)`, [
      other,
    ]);
    await h.admin.query(
      `INSERT INTO "${h.schema}".nfse_companies (id,tenant_id,legal_name,tax_id,environment) VALUES ($1,$2,'Other','11444777000161','live')`,
      [otherCompany, other],
    );
  });
  afterAll(async () => h?.close());
  beforeEach(async () => {
    publish.mockReset();
    for (const table of ['nfse_invoices', 'nfe_documents', 'panel_offices'])
      await h.admin.query(`DELETE FROM "${h.schema}".${table}`);
  });

  it('never limits a workspace the panel does not manage', async () => {
    for (let i = 0; i < 3; i++) await note();
    await expect(reserve()).resolves.toBeNull();
  });

  it('counts only live notes authorized this month, plus the ones in progress', async () => {
    await plan(100);
    await note();
    await note({ status: 'cancelled' }); // authorized first: still counts
    await note({ status: 'rejected', authorizedAt: null });
    await note({ status: 'failed', authorizedAt: null });
    await note({ environment: 'test' });
    await note({ authorizedAt: '2020-01-15T12:00:00Z' });
    await note({ status: 'queued', authorizedAt: null });
    await note({ status: 'manual_review', authorizedAt: null });
    await note({
      status: 'queued',
      authorizedAt: null,
      scheduledFor: new Date(Date.now() + 40 * 86_400_000).toISOString(),
    });
    await product('authorized', 55);
    await product('authorized', 65);
    await product('rejected', 55);
    await note({ tenantId: other });
    expect(await offices.used(h.tenantId, panelMonth())).toEqual({
      authorized: 4,
      pending: 2,
    });
  });

  it('holds the place of a note in manual review only in the month it was sent', async () => {
    await plan(2);
    const old = (table: string, status: string) =>
      h.admin.query(
        `UPDATE "${h.schema}".${table} SET created_at = now() - interval '40 days' WHERE status = $1`,
        [status],
      );
    await note({ status: 'manual_review', authorizedAt: null });
    await product('manual_review', 55);
    expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(2);
    await expect(reserve()).rejects.toMatchObject({
      code: 'monthly_limit_exceeded',
    });
    await old('nfse_invoices', 'manual_review');
    await old('nfe_documents', 'manual_review');
    expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(0);
    await expect(reserve()).resolves.toBeNull();
    // Created long ago but scheduled for this month: it was sent this month.
    await h.admin.query(
      `UPDATE "${h.schema}".nfse_invoices SET scheduled_for = now()`,
    );
    expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(1);
    // Still being processed: the government may authorize it at any time, so it keeps its place.
    await note({ status: 'processing', authorizedAt: null });
    await old('nfse_invoices', 'processing');
    expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(2);
  });

  it('gives the place back when a note is refused', async () => {
    await plan(1);
    await note({ status: 'processing', authorizedAt: null });
    await expect(reserve()).rejects.toMatchObject({
      code: 'monthly_limit_exceeded',
    });
    await h.admin.query(
      `UPDATE "${h.schema}".nfse_invoices SET status='rejected'`,
    );
    await expect(reserve()).resolves.toBeNull();
  });

  it('lets only one of two simultaneous notes take the last place', async () => {
    await plan(1);
    const issue = () =>
      billing.locked(h.tenantId, async () => {
        await usage.reserve(h.tenantId);
        await note({ status: 'queued', authorizedAt: null }, (sql, params) =>
          h.helper.manager().query(sql, params),
        );
      });
    const results = await Promise.allSettled([issue(), issue(), issue()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(1);
  });

  describe('when the month turns during a request', () => {
    const limitReached = { code: 'monthly_limit_exceeded' };
    /** Only `Date` moves. PostgreSQL stays in the month in which the transaction started. */
    const turnTheMonth = () =>
      jest.useFakeTimers({
        now: inMonth(1),
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
    const fillNextMonth = async () => {
      await plan(2);
      await accept(inMonth(1));
      await accept(inMonth(1));
    };
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('counts the new month for a request that waited for its turn across midnight', async () => {
      await fillNextMonth();
      const scheduledFor = inMonth(1);
      let release = () => {};
      let locked = () => {};
      const holding = new Promise<void>((done) => (locked = done));
      const first = billing.locked(h.tenantId, async () => {
        locked();
        await new Promise<void>((done) => (release = done));
      });
      await holding;
      const waiting = Promise.allSettled([accept(), accept(scheduledFor)]);
      await new Promise((done) => setTimeout(done, 300));
      turnTheMonth();
      release();
      await first;
      for (const result of await waiting)
        expect(result).toMatchObject({
          status: 'rejected',
          reason: limitReached,
        });
    });

    it('keeps one month for the limit and the count when it turns between them', async () => {
      await fillNextMonth();
      const scheduledFor = inMonth(1);
      const reader = new PanelOfficesRepository(h.helper);
      jest.spyOn(offices, 'find').mockImplementation(async (tenantId) => {
        const office = await reader.find(tenantId);
        turnTheMonth();
        return office;
      });
      await expect(reserve(h.tenantId, scheduledFor)).rejects.toMatchObject(
        limitReached,
      );
      jest.useRealTimers();
      // Accepted while this month was still under way, and this month has room.
      await expect(reserve()).resolves.toBeNull();
    });
  });

  describe('notes scheduled for the next month', () => {
    const limitReached = { code: 'monthly_limit_exceeded' };

    it('takes places in the month the note goes out, not in this one', async () => {
      await plan(2);
      await accept(inMonth(1));
      await accept(inMonth(1, 15));
      await expect(accept(inMonth(1, 2))).rejects.toMatchObject({
        ...limitReached,
        message: `As 2 notas de ${panelMonth(inMonth(1)).split('-').reverse().join('/')} já foram agendadas.`,
      });
      // This month is still whole, and so is the one after.
      expect(await offices.used(h.tenantId, panelMonth())).toEqual({
        authorized: 0,
        pending: 0,
      });
      await accept();
      await accept();
      await expect(accept()).rejects.toMatchObject(limitReached);
      await expect(reserve(h.tenantId, inMonth(2))).resolves.toBeNull();
    });

    it('is not held back by a month that is already full', async () => {
      await plan(1);
      await note();
      await expect(accept()).rejects.toMatchObject(limitReached);
      await expect(accept(inMonth(1))).resolves.toBeUndefined();
    });

    it('lets only as many simultaneous requests through as there are places', async () => {
      await plan(2);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => accept(inMonth(1))),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      for (const result of results)
        if (result.status === 'rejected')
          expect(result.reason).toMatchObject(limitReached);
    });

    it('splits the months at midnight in Brasília, not in UTC', async () => {
      await plan(1);
      const lastMinute = new Date(inMonth(1, 1, 3).getTime() - 60_000); // 23:59 of the last day
      await accept(lastMinute);
      expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(1);
      await expect(accept()).rejects.toMatchObject(limitReached);
      await accept(inMonth(1, 1, 3)); // 00:00 of day 1
      await expect(accept(inMonth(1))).rejects.toMatchObject(limitReached);
      expect((await offices.used(h.tenantId, panelMonth())).pending).toBe(1);
    });

    it('gives the place back when the scheduled note is cancelled or refused', async () => {
      await plan(1);
      await accept(inMonth(1));
      await expect(accept(inMonth(1))).rejects.toMatchObject(limitReached);
      await h.admin.query(
        `UPDATE "${h.schema}".nfse_invoices SET status = 'cancelled'`,
      );
      await expect(accept(inMonth(1))).resolves.toBeUndefined();
    });

    it('uses the extra notes of that month only', async () => {
      await plan(1);
      await accept(inMonth(1));
      await offices.update(h.tenantId, {
        extraNotes: 1,
        extraMonth: panelMonth(),
      });
      await expect(accept(inMonth(1))).rejects.toMatchObject(limitReached);
      await offices.update(h.tenantId, {
        extraMonth: panelMonth(inMonth(1)),
      });
      await expect(accept(inMonth(1))).resolves.toBeUndefined();
    });

    it('leaves the notes already scheduled as they are, even above the limit', async () => {
      await plan(1);
      for (let i = 0; i < 3; i++)
        await note({
          status: 'queued',
          authorizedAt: null,
          scheduledFor: inMonth(1).toISOString(),
        });
      await expect(accept(inMonth(1))).rejects.toMatchObject(limitReached);
      const rows = await h.admin.query<Array<{ status: string }>>(
        `SELECT status FROM "${h.schema}".nfse_invoices`,
      );
      expect(rows.map((r) => r.status)).toEqual(['queued', 'queued', 'queued']);
      await expect(accept()).resolves.toBeUndefined();
    });

    it('counts neither test notes nor the ones of another workspace', async () => {
      await plan(1);
      const scheduled = {
        status: 'queued',
        authorizedAt: null,
        scheduledFor: inMonth(1).toISOString(),
      };
      await note({ ...scheduled, environment: 'test' });
      await note({ ...scheduled, tenantId: other });
      await expect(accept(inMonth(1))).resolves.toBeUndefined();
    });

    it('stays unlimited where no panel manages the workspace', async () => {
      for (let i = 0; i < 3; i++) await accept(inMonth(1));
      await offices.start(h.tenantId, { exempt: true });
      await expect(accept(inMonth(1))).resolves.toBeUndefined();
    });

    it('does not warn about this month because of the next one', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        await plan(1);
        await accept(inMonth(1));
        jest.advanceTimersByTime(5_000);
        expect(publish).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('refuses new notes when paused or without a plan, and returns when reactivated', async () => {
    await offices.start(h.tenantId, { exempt: false });
    await expect(reserve()).rejects.toMatchObject({ code: 'plan_blocked' });
    await plan(10);
    await offices.update(h.tenantId, { active: false });
    await expect(reserve()).rejects.toMatchObject({ code: 'plan_blocked' });
    await offices.update(h.tenantId, { active: true });
    await expect(reserve()).resolves.toBeNull();
  });

  it('adds the manual extra of the month', async () => {
    await plan(1);
    await note();
    await expect(reserve()).rejects.toMatchObject({
      code: 'monthly_limit_exceeded',
    });
    await offices.update(h.tenantId, {
      extraNotes: 1,
      extraMonth: panelMonth(),
    });
    await expect(reserve()).resolves.toBeNull();
  });

  it('gives and takes the notes included elsewhere from the whole list', async () => {
    const [mine, theirs] = [randomUUID(), randomUUID()];
    await plan(5);
    await offices.update(h.tenantId, { reference: mine });
    await offices.start(other, { exempt: false });
    await offices.update(other, { reference: theirs, includedNotes: 9 });
    await offices.setIncluded([
      { reference: mine, notes: 50 },
      { reference: randomUUID(), notes: 70 },
    ]);
    expect(await quota.status(h.tenantId)).toMatchObject({ limit: 55 });
    expect(await quota.status(other)).toMatchObject({ access: 'no_plan' });
  });

  it('keeps every workspace blind to the others, and unable to change its own row', async () => {
    await plan(5);
    await plan(7, other);
    await note({ tenantId: other });
    const visible = await runWithTenant(h.tenantId, () =>
      h.runtime.query<Array<{ tenant_id: string }>>(
        `SELECT tenant_id FROM "${h.schema}".panel_offices`,
      ),
    );
    expect(visible).toEqual([{ tenant_id: h.tenantId }]);
    // Even asked by name, another workspace's row and count do not come.
    const leaked = await runWithTenant(h.tenantId, () =>
      h.runtime.query<unknown[]>(
        `SELECT 1 FROM "${h.schema}".panel_offices WHERE tenant_id = $1 UNION ALL SELECT 1 FROM "${h.schema}".nfse_invoices WHERE tenant_id = $1`,
        [other],
      ),
    );
    expect(leaked).toEqual([]);
    await runWithTenant(h.tenantId, () =>
      h.runtime.query(
        `UPDATE "${h.schema}".panel_offices SET plan_notes = 999`,
      ),
    );
    await expect(
      runWithTenant(h.tenantId, () =>
        h.runtime.query(
          `INSERT INTO "${h.schema}".panel_offices (tenant_id, exempt) VALUES ($1, true)`,
          [h.tenantId],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    const plans = await h.admin.query<Array<{ plan_notes: number }>>(
      `SELECT plan_notes FROM "${h.schema}".panel_offices ORDER BY plan_notes`,
    );
    expect(plans.map((p) => p.plan_notes)).toEqual([5, 7]);
    expect(await quota.status(h.tenantId)).toMatchObject({ authorized: 0 });
    // Asking for another workspace from inside a request is refused outright.
    expect(() =>
      runWithTenant(h.tenantId, () => {
        void offices.find(other);
      }),
    ).toThrow();
  });

  it('warns once outside the transaction when the month is almost over', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const fresh = new PanelBillingUsageService(quota, {
        publishBestEffort: publish,
      } as unknown as ApplicationEventBus);
      const again = () =>
        billing.locked(h.tenantId, () => fresh.reserve(h.tenantId));
      await plan(5);
      for (let i = 0; i < 3; i++) await note();
      await again();
      await again();
      expect(publish).not.toHaveBeenCalled();
      jest.advanceTimersByTime(5_000);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith({
        name: 'panel.quota-used',
        tenantId: h.tenantId,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('lists counts for the panel', async () => {
    await plan(5);
    await note();
    await note({ tenantId: other });
    const rows = await offices.list(panelMonth());
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === h.tenantId)).toMatchObject({
      authorized: 1,
      companies: 1,
      office: { planNotes: 5 },
    });
    expect(rows.find((r) => r.id === other)).toMatchObject({
      authorized: 1,
      office: null,
    });
    expect(await runAsSystem('panel', () => offices.tenantExists(other))).toBe(
      true,
    );
  });
});
