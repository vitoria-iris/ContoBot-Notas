import { nextBusinessDay, nextRunDay } from './recurrence';
import { nextRunMonth, runsInMonth } from './schedule-warning';

// Wednesday 2026-12-30, 12:00 in São Paulo: after the daily run.
const NOW = new Date('2026-12-30T15:00:00Z');
const schedule = (
  over: Partial<Parameters<typeof runsInMonth>[0]> = {},
): Parameters<typeof runsInMonth>[0] => ({
  status: 'active',
  kind: 'once',
  frequency: null,
  anchorOn: '2027-01-11',
  nextRunOn: '2027-01-11',
  endsOn: null,
  ...over,
});
const recurring = (
  frequency: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY',
  on: string,
  endsOn: string | null = null,
) =>
  schedule({
    kind: 'recurring',
    frequency,
    anchorOn: on,
    nextRunOn: on,
    endsOn,
  });

describe('the day the schedules run', () => {
  it('moves a weekend to Monday and keeps the other days', () => {
    expect(nextBusinessDay('2027-01-29')).toBe('2027-01-29');
    expect(nextBusinessDay('2027-01-30')).toBe('2027-02-01');
    expect(nextBusinessDay('2027-01-31')).toBe('2027-02-01');
  });

  it('is today before the daily run and the next business day after it, in Brasília time', () => {
    expect(nextRunDay(new Date('2026-12-30T11:59:00Z'))).toBe('2026-12-30');
    expect(nextRunDay(new Date('2026-12-30T12:00:00Z'))).toBe('2026-12-31');
    // Friday night in Brasília is already Saturday in UTC.
    expect(nextRunDay(new Date('2027-01-09T01:00:00Z'))).toBe('2027-01-11');
  });
});

describe('nextRunMonth', () => {
  it('is the month of the day the note really goes out', () => {
    expect(nextRunMonth(schedule(), NOW)).toBe('2027-01');
    const weekend = schedule({
      anchorOn: '2027-01-30',
      nextRunOn: '2027-01-30',
    });
    expect(nextRunMonth(weekend, NOW)).toBe('2027-02');
  });

  it('is null when nothing will run', () => {
    expect(nextRunMonth(schedule({ nextRunOn: null }), NOW)).toBeNull();
    expect(nextRunMonth(schedule({ status: 'paused' }), NOW)).toBeNull();
  });
});

describe('runsInMonth', () => {
  it('counts a single schedule once, only in its month', () => {
    expect(runsInMonth(schedule(), '2027-01', NOW)).toBe(1);
    expect(runsInMonth(schedule(), '2026-12', NOW)).toBe(0);
    expect(runsInMonth(schedule(), '2027-02', NOW)).toBe(0);
  });

  it('counts every run of a recurrence in the month', () => {
    expect(runsInMonth(recurring('WEEKLY', '2027-01-04'), '2027-01', NOW)).toBe(
      4,
    );
    expect(
      runsInMonth(recurring('BIWEEKLY', '2027-01-04'), '2027-01', NOW),
    ).toBe(2);
    expect(
      runsInMonth(recurring('MONTHLY', '2027-01-04'), '2027-03', NOW),
    ).toBe(1);
  });

  it('stops at the last day of the recurrence', () => {
    expect(
      runsInMonth(
        recurring('WEEKLY', '2027-01-04', '2027-01-15'),
        '2027-01',
        NOW,
      ),
    ).toBe(2);
  });

  it('a weekend at the end of the month counts in the next one', () => {
    const monthly = recurring('MONTHLY', '2027-01-31'); // Sunday
    expect(runsInMonth(monthly, '2027-01', NOW)).toBe(0);
    // Its February date (28th, a Sunday) goes to March in turn.
    expect(runsInMonth(monthly, '2027-02', NOW)).toBe(1);
  });

  it('a date that passed still takes a place on the next run', () => {
    const late = schedule({ anchorOn: '2026-12-29', nextRunOn: '2026-12-29' });
    expect(runsInMonth(late, '2026-12', NOW)).toBe(1);
    // After the last run of the year it moves to January.
    const newYearEve = new Date('2026-12-31T15:00:00Z');
    expect(runsInMonth(late, '2026-12', newYearEve)).toBe(0);
    expect(runsInMonth(late, '2027-01', newYearEve)).toBe(1);
  });

  it('a paused, cancelled or finished schedule takes no place', () => {
    for (const status of ['paused', 'cancelled', 'completed'] as const)
      expect(runsInMonth(schedule({ status }), '2027-01', NOW)).toBe(0);
  });
});
