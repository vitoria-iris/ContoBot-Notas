import {
  panelMonth,
  panelQuota,
  warningFor,
  type PanelOffice,
} from './panel-quota';

const office = (patch: Partial<PanelOffice> = {}): PanelOffice => ({
  tenantId: 't',
  name: null,
  reference: null,
  active: true,
  exempt: false,
  planName: null,
  planNotes: null,
  includedNotes: null,
  extraNotes: 0,
  extraMonth: null,
  ...patch,
});
const quota = (patch: Partial<PanelOffice>) =>
  panelQuota(office(patch), '2026-12');

describe('panelQuota', () => {
  it('has no limit when no panel manages the workspace', () => {
    expect(panelQuota(null, '2026-12')).toEqual({
      access: 'free',
      limit: null,
    });
  });

  it('adds its own plan and the notes included elsewhere', () => {
    expect(quota({ planNotes: 500, includedNotes: 50 })).toEqual({
      access: 'plan',
      limit: 550,
    });
  });

  it('adds the manual extra only in its own month', () => {
    const extra = { planNotes: 500, extraNotes: 100 };
    expect(quota({ ...extra, extraMonth: '2026-12' }).limit).toBe(600);
    expect(quota({ ...extra, extraMonth: '2026-11' }).limit).toBe(500);
  });

  it('pauses even an exempt workspace, and blocks one without a plan', () => {
    expect(quota({ exempt: true })).toEqual({ access: 'free', limit: null });
    expect(quota({ exempt: true, active: false }).access).toBe('paused');
    expect(quota({})).toEqual({ access: 'no_plan', limit: 0 });
  });
});

describe('panelMonth', () => {
  it('turns the month at midnight in Brasília', () => {
    expect(panelMonth(new Date('2027-01-01T02:59:59Z'))).toBe('2026-12');
    expect(panelMonth(new Date('2027-01-01T03:00:00Z'))).toBe('2027-01');
  });
});

describe('warningFor', () => {
  it('warns from 80% on and at the limit', () => {
    const plan = { access: 'plan' as const, limit: 50 };
    expect([39, 40, 49, 50].map((used) => warningFor(plan, used))).toEqual([
      null,
      'near',
      'near',
      'full',
    ]);
    expect(warningFor({ access: 'free', limit: null }, 999)).toBeNull();
  });
});
