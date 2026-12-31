import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from '@/modules/nfe/testing/postgres-harness';
import { PanelOfficesRepository } from '@/modules/panel/panel-offices.repository';
import { PanelQuotaService } from '@/modules/panel/panel-quota.service';
import { InvoiceSchedule } from '../domain/invoice-schedule';
import { TypeOrmInvoiceScheduleRepository } from '../infra/typeorm-invoice-schedule.repository';
import {
  ScheduleWarningService,
  WARNING_TIME_LIMIT_MS,
} from './schedule-warning.service';

jest.setTimeout(120_000);

const NOW = new Date('2026-12-30T15:00:00Z'); // Wednesday, 12:00 in Brasília

/** The places of a month on a real schema: notes already issued, in progress and still scheduled. */
describePostgres('schedule warnings on PostgreSQL', () => {
  let h: PostgresHarness;
  let offices: PanelOfficesRepository;
  let repo: TypeOrmInvoiceScheduleRepository;
  let warnings: ScheduleWarningService;

  beforeAll(async () => {
    h = await createPostgresHarness('schedwarn');
    offices = new PanelOfficesRepository(h.helper);
    repo = new TypeOrmInvoiceScheduleRepository(h.runtime, h.transactions);
    warnings = new ScheduleWarningService(
      new PanelQuotaService(offices, {
        get: () => undefined,
      } as unknown as ConfigService),
      repo,
    );
  });
  afterAll(async () => h?.close());
  beforeEach(async () => {
    for (const table of [
      'nfse_invoices',
      'nfe_documents',
      'invoice_schedules',
      'panel_offices',
    ])
      await h.admin.query(`DELETE FROM "${h.schema}".${table}`);
  });

  const plan = async (planNotes: number) => {
    await offices.start(h.tenantId, { exempt: false });
    await offices.update(h.tenantId, { planNotes });
  };
  const note = (status: string, authorizedAt: string | null) =>
    h.admin.query(
      `INSERT INTO "${h.schema}".nfse_invoices (id, tenant_id, company_id, environment, status, idempotency_key, request_hash, customer_snapshot, service_snapshot, tax_snapshot, amount, competence_date, authorized_at)
       VALUES ($1,$2,$3,'live',$4,$5,repeat('a',64),'{}','{}','{}',10,'2026-12-01',$6::timestamptz)`,
      [
        randomUUID(),
        h.tenantId,
        h.liveCompanyId,
        status,
        randomUUID(),
        authorizedAt,
      ],
    );
  const save = async (
    firstOn: string,
    over: Partial<Parameters<typeof InvoiceSchedule.create>[0]> = {},
  ) => {
    const schedule = InvoiceSchedule.create(
      {
        tenantId: h.tenantId,
        environment: 'live',
        companyId: h.liveCompanyId,
        kind: 'once',
        frequency: null,
        firstOn,
        endsOn: null,
        invoiceInput: {},
        createdBy: null,
        ...over,
      },
      NOW,
      60,
    );
    await repo.insert(schedule);
    return schedule;
  };
  const codes = async (schedule: InvoiceSchedule) =>
    (await warnings.warningsFor(schedule, NOW)).map((w) => w.code);

  it('counts the notes of this month for a note that goes out this month', async () => {
    await plan(3);
    await note('authorized', '2026-12-10T12:00:00Z');
    await note('processing', null);
    expect(await codes(await save('2026-12-31'))).toEqual([]);
    expect(
      await codes(await save('2026-12-31', { documentType: 'nfe' })),
    ).toEqual(['SCHEDULE_MONTH_FULL']);
  });

  it('a month that is full does not reach a note of the next one', async () => {
    await plan(1);
    await note('authorized', '2026-12-10T12:00:00Z');
    expect(await codes(await save('2027-01-04'))).toEqual([]);
  });

  it('splits the months at midnight in Brasília', async () => {
    await plan(1);
    // 22:00 of November 30 in Brasília, already December in UTC.
    await note('authorized', '2026-12-01T01:00:00Z');
    expect(await codes(await save('2026-12-31'))).toEqual([]);
  });

  it('counts the schedules already saved, of both kinds of note, and not the test, paused or cancelled ones', async () => {
    await plan(5);
    await save('2027-01-04', { kind: 'recurring', frequency: 'WEEKLY' }); // 4 in January
    await save('2027-01-05', {
      environment: 'test',
      companyId: h.companyId,
    });
    const paused = await save('2027-01-06');
    paused.pause();
    await repo.save(paused);
    const cancelled = await save('2027-01-07');
    cancelled.cancel();
    await repo.save(cancelled);
    expect(await codes(await save('2027-01-08'))).toEqual([]);
    expect(
      await codes(
        await save('2027-01-11', {
          documentType: 'nfe',
          kind: 'recurring',
          frequency: 'MONTHLY',
        }),
      ),
    ).toEqual(['SCHEDULE_MONTH_FULL']);
  });

  it('warns while the account is paused and stops when it is active again', async () => {
    await plan(5);
    await offices.update(h.tenantId, { active: false });
    const schedule = await save('2027-01-08');
    expect(await codes(schedule)).toEqual(['SCHEDULE_ACCOUNT_PAUSED']);
    await offices.update(h.tenantId, { active: true });
    expect(await codes(schedule)).toEqual([]);
  });

  it('keeps the schedule when the plan cannot be read', async () => {
    const schedule = await save('2027-01-08');
    await h.admin.query(
      `ALTER TABLE "${h.schema}".panel_offices RENAME TO panel_offices_away`,
    );
    try {
      expect(await codes(schedule)).toEqual([]);
      expect(await repo.findById(schedule.props.id, h.tenantId)).not.toBeNull();
    } finally {
      await h.admin.query(
        `ALTER TABLE "${h.schema}".panel_offices_away RENAME TO panel_offices`,
      );
    }
  });

  it('answers in time without a warning while a table is busy, and ends its statement in the database', async () => {
    await plan(1);
    const schedule = await save('2027-01-08');
    const waiting = async () => {
      const rows: Array<{ n: number }> = await h.admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND state <> 'idle'`,
        [`${h.schema}_runtime`],
      );
      return rows[0].n;
    };
    const busy = h.admin.createQueryRunner();
    await busy.connect();
    await busy.startTransaction();
    try {
      await busy.query(
        `LOCK TABLE "${h.schema}".panel_offices IN ACCESS EXCLUSIVE MODE`,
      );
      const started = Date.now();
      const answer = codes(schedule);
      await new Promise((done) => setTimeout(done, 500));
      expect(await waiting()).toBe(1);
      expect(await answer).toEqual([]);
      expect(Date.now() - started).toBeLessThan(WARNING_TIME_LIMIT_MS + 2_000);
      await new Promise((done) => setTimeout(done, 500));
      expect(await waiting()).toBe(0);
    } finally {
      await busy.rollbackTransaction();
      await busy.release();
    }
    // The limit is only of those reads: the connection goes back to the pool without it.
    const [setting]: Array<{ statement_timeout: string }> =
      await h.runtime.query('SHOW statement_timeout');
    expect(setting.statement_timeout).toBe('0');
    expect(await codes(schedule)).toEqual([]);
  });

  it('does not start reading after the time is over', async () => {
    const read = jest.fn();
    await expect(
      repo.readUntil(h.tenantId, Date.now() - 1, read),
    ).rejects.toThrow('No time left');
    expect(read).not.toHaveBeenCalled();
  });

  it('reads only the dates of the other active schedules', async () => {
    const saved = await save('2027-01-04', {
      kind: 'recurring',
      frequency: 'WEEKLY',
      endsOn: '2027-03-01',
      invoiceInput: { amount: 100 },
    });
    const target = await save('2027-01-05');
    const { id, status, kind, frequency, anchorOn, endsOn, nextRunOn } =
      saved.props;
    const rows = await repo.activeDates(h.tenantId, {
      exceptId: target.props.id,
      limit: 200,
    });
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id, status, kind, frequency, anchorOn, endsOn, nextRunOn },
    ]);
  });
});
