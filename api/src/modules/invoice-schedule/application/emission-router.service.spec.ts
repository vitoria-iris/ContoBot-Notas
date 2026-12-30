import { ScheduleValidationError } from '../domain/invoice-schedule';
import { EmissionRouterService } from './emission-router.service';

const TENANT = 't';
const auth = {} as never;
const WARNING = { code: 'SCHEDULE_MONTH_FULL', message: 'full' };
function build(warnings: unknown[] = []) {
  const invoice = { id: 'inv' };
  const schedule = { props: { id: 'sch' } };
  const invoices = { emit: jest.fn().mockResolvedValue(invoice) };
  const schedules = {
    createFromEmission: jest.fn().mockResolvedValue(schedule),
    createNfeFromEmission: jest.fn().mockResolvedValue(schedule),
  };
  const scheduleWarnings = {
    warningsFor: jest.fn().mockResolvedValue(warnings),
  };
  const meiLimit = {};
  return {
    router: new EmissionRouterService(
      invoices as never,
      schedules as never,
      meiLimit as never,
      scheduleWarnings as never,
    ),
    invoices,
    schedules,
    invoice,
    schedule,
  };
}
const dto = (options?: Record<string, unknown>) =>
  ({ amount: 10, competenceDate: '2026-11-09', options }) as never;

describe('EmissionRouterService', () => {
  it.each([
    [undefined],
    [{}],
    [{ type: 'IMMEDIATE' }],
    [{ email: { send: true } }],
  ])('issues a note as always for %j', async (options) => {
    const { router, invoices, schedules, invoice } = build();
    const out = await router.emit(dto(options), TENANT, auth, 'key-1');
    expect(out).toEqual({ kind: 'invoice', invoice });
    expect(invoices.emit).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      auth,
      'key-1',
    );
    expect(schedules.createFromEmission).not.toHaveBeenCalled();
  });

  it.each(['SCHEDULE', 'RECURRING'])(
    '%s creates a schedule and issues nothing',
    async (type) => {
      const { router, invoices, schedules, schedule } = build();
      const request = dto({ type, recurrence: { frequency: 'WEEKLY' } });
      const out = await router.emit(request, TENANT, auth, 'key-9');
      expect(out).toEqual({ kind: 'schedule', schedule });
      expect(schedules.createFromEmission).toHaveBeenCalledWith(
        request,
        TENANT,
        auth,
        undefined,
        'key-9',
      );
      expect(invoices.emit).not.toHaveBeenCalled();
    },
  );

  it('brings the warnings of the saved schedule, for an NFS-e and an NF-e', async () => {
    const { router, schedule } = build([WARNING]);
    expect(await router.emit(dto({ type: 'SCHEDULE' }), TENANT, auth)).toEqual({
      kind: 'schedule',
      schedule,
      warnings: [WARNING],
    });
    expect(await router.scheduleNfe({}, TENANT, auth, 'key-1')).toEqual({
      schedule,
      warnings: [WARNING],
    });
  });

  it('leaves the field out when there is nothing to warn about', async () => {
    const { router, schedule } = build();
    expect(await router.scheduleNfe({}, TENANT, auth)).toEqual({ schedule });
  });

  it('refuses a recurrence on an immediate emission', async () => {
    const { router, invoices } = build();
    await expect(
      router.emit(
        dto({ type: 'IMMEDIATE', recurrence: { frequency: 'WEEKLY' } }),
        TENANT,
        auth,
      ),
    ).rejects.toBeInstanceOf(ScheduleValidationError);
    expect(invoices.emit).not.toHaveBeenCalled();
  });
});
