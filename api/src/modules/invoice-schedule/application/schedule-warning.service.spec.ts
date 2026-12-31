import { Logger } from '@nestjs/common';
import { panelQuota, type PanelOffice } from '@/modules/panel/panel-quota';
import type { PanelQuotaService } from '@/modules/panel/panel-quota.service';
import { InvoiceSchedule } from '../domain/invoice-schedule';
import type { InvoiceScheduleRepository } from '../domain/invoice-schedule.repository';
import {
  ScheduleWarningService,
  WARNING_TIME_LIMIT_MS,
} from './schedule-warning.service';

const NOW = new Date('2026-12-30T15:00:00Z');
const TENANT = '11111111-1111-4111-8111-111111111111';

type Except = { exceptId: string };
type Input = Partial<Parameters<typeof InvoiceSchedule.create>[0]>;
const schedule = (over: Input = {}) =>
  InvoiceSchedule.create(
    {
      tenantId: TENANT,
      environment: 'live',
      companyId: 'c1',
      kind: 'once',
      frequency: null,
      firstOn: '2027-01-11',
      endsOn: null,
      invoiceInput: {},
      createdBy: null,
      ...over,
    },
    NOW,
    60,
  );
const weekly = (over: Input = {}) =>
  schedule({ kind: 'recurring', frequency: 'WEEKLY', ...over });

function build(
  office: Partial<PanelOffice> | null,
  options: { used?: number; saved?: InvoiceSchedule[] } = {},
) {
  const full = office && {
    tenantId: TENANT,
    name: null,
    reference: null,
    active: true,
    exempt: false,
    planName: null,
    planNotes: null,
    includedNotes: null,
    extraNotes: 0,
    extraMonth: null,
    ...office,
  };
  const status = jest.fn((_tenant: string, _now: string, month: string) =>
    Promise.resolve({
      ...panelQuota(full, month),
      planName: null,
      authorized: options.used ?? 0,
      pending: 0,
      warning: null,
    }),
  );
  const activeDates = jest.fn((_tenant: string, { exceptId }: Except) =>
    Promise.resolve(
      (options.saved ?? [])
        .map((s) => s.props)
        .filter((s) => s.id !== exceptId),
    ),
  );
  const readUntil = jest.fn(
    (_tenant: string, _deadline: number, read: () => Promise<unknown>) =>
      read(),
  );
  const service = new ScheduleWarningService(
    { status } as unknown as PanelQuotaService,
    { activeDates, readUntil } as unknown as InvoiceScheduleRepository,
  );
  return { service, status, activeDates, readUntil };
}
const codes = async (
  service: ScheduleWarningService,
  target: InvoiceSchedule,
) => (await service.warningsFor(target, NOW)).map((w) => w.code);

describe('ScheduleWarningService', () => {
  it.each(['nfse', 'nfe'] as const)(
    'warns about a full month for a single and a recurring %s',
    async (documentType) => {
      const { service } = build({ planNotes: 5 }, { used: 5 });
      expect(await codes(service, schedule({ documentType }))).toEqual([
        'SCHEDULE_MONTH_FULL',
      ]);
      expect(
        await codes(
          service,
          weekly({ documentType, firstOn: '2027-01-25', endsOn: '2027-01-26' }),
        ),
      ).toEqual(['SCHEDULE_MONTH_FULL']);
    },
  );

  it('says nothing while there is a place, up to the last one', async () => {
    const { service } = build({ planNotes: 5 }, { used: 4 });
    expect(await service.warningsFor(schedule(), NOW)).toEqual([]);
  });

  it('counts the notes the other active schedules still issue in the month', async () => {
    const saved = [weekly({ firstOn: '2027-01-04' })]; // four Mondays
    const room = build({ planNotes: 5 }, { saved });
    expect(await codes(room.service, schedule())).toEqual([]);
    const none = build({ planNotes: 4 }, { saved });
    expect(await codes(none.service, schedule())).toEqual([
      'SCHEDULE_MONTH_FULL',
    ]);
    expect(none.activeDates).toHaveBeenCalledWith(TENANT, {
      exceptId: expect.any(String) as string,
      limit: 200,
    });
  });

  it('counts the new schedule once, even when it is already in the saved list', async () => {
    const target = schedule();
    const { service } = build({ planNotes: 1 }, { saved: [target] });
    expect(await codes(service, target)).toEqual([]);
  });

  it('counts every run of the new recurrence in its first month', async () => {
    const target = weekly({ firstOn: '2027-01-04' });
    expect(await codes(build({ planNotes: 4 }).service, target)).toEqual([]);
    expect(await codes(build({ planNotes: 3 }).service, target)).toEqual([
      'SCHEDULE_MONTH_FULL',
    ]);
  });

  it('looks at the month the note really goes out, with the extra notes of that month', async () => {
    const saturday = schedule({ firstOn: '2027-01-30' });
    const { service, status } = build(
      { planNotes: 1, extraNotes: 1, extraMonth: '2027-02' },
      { used: 1 },
    );
    expect(await codes(service, saturday)).toEqual([]);
    expect(status).toHaveBeenCalledWith(TENANT, '2026-12', '2027-02');
    expect(await service.warningsFor(schedule(), NOW)).toEqual([
      {
        code: 'SCHEDULE_MONTH_FULL',
        message: expect.stringContaining('01/2027') as string,
      },
    ]);
  });

  it('warns when the account is paused or has no plan, without counting notes', async () => {
    const paused = build({ planNotes: 5, active: false });
    expect(await codes(paused.service, schedule())).toEqual([
      'SCHEDULE_ACCOUNT_PAUSED',
    ]);
    expect(await codes(paused.service, weekly())).toEqual([
      'SCHEDULE_ACCOUNT_PAUSED',
    ]);
    expect(await codes(build({}).service, schedule())).toEqual([
      'SCHEDULE_NO_PLAN',
    ]);
    expect(paused.activeDates).not.toHaveBeenCalled();
  });

  it('never warns where there is no limit, nor about test notes', async () => {
    expect(await codes(build(null).service, schedule())).toEqual([]);
    expect(await codes(build({ exempt: true }).service, schedule())).toEqual(
      [],
    );
    const paused = build({ active: false });
    expect(
      await codes(paused.service, schedule({ environment: 'test' })),
    ).toEqual([]);
    expect(paused.status).not.toHaveBeenCalled();
  });

  it('a repeated request for a schedule that no longer runs brings no warning', async () => {
    const target = schedule();
    target.cancel();
    expect(await codes(build({ active: false }).service, target)).toEqual([]);
  });

  it('leaves the warning out when it cannot be worked out', async () => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const first = build({ planNotes: 1 });
    first.status.mockRejectedValue(new Error('down'));
    expect(await first.service.warningsFor(schedule(), NOW)).toEqual([]);
    const second = build({ planNotes: 1 });
    second.activeDates.mockRejectedValue(new Error('down'));
    expect(await second.service.warningsFor(schedule(), NOW)).toEqual([]);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it.each(['status', 'activeDates'] as const)(
    'answers without a warning when %s takes longer than the limit',
    async (slow) => {
      jest.useFakeTimers({ now: NOW });
      const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      try {
        const built = build({ planNotes: 1 }, { used: 1 });
        built[slow].mockReturnValue(new Promise<never>(() => undefined));
        const answer = built.service.warningsFor(schedule(), NOW);
        await jest.advanceTimersByTimeAsync(WARNING_TIME_LIMIT_MS);
        expect(await answer).toEqual([]);
        expect(built.readUntil).toHaveBeenLastCalledWith(
          TENANT,
          NOW.getTime() + WARNING_TIME_LIMIT_MS,
          expect.any(Function),
        );
        expect(log).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  it('leaves no timer behind when the warning comes in time', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const { service } = build({ planNotes: 1 }, { used: 1 });
      expect(await codes(service, schedule())).toEqual(['SCHEDULE_MONTH_FULL']);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
