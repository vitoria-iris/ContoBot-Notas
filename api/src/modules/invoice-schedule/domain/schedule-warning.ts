import type { PanelAccess } from '@/modules/panel/panel-quota';
import type { InvoiceScheduleProps } from './invoice-schedule';
import {
  firstOccurrenceAfter,
  nextBusinessDay,
  nextRunDay,
} from './recurrence';

/** The month the note goes out has no free place in the plan. */
export const SCHEDULE_MONTH_FULL = 'SCHEDULE_MONTH_FULL';
/** The issuing of new notes is paused for this account. */
export const SCHEDULE_ACCOUNT_PAUSED = 'SCHEDULE_ACCOUNT_PAUSED';
/** The account has no plan to issue real notes. */
export const SCHEDULE_NO_PLAN = 'SCHEDULE_NO_PLAN';

export const SCHEDULE_WARNING_CODES = [
  SCHEDULE_MONTH_FULL,
  SCHEDULE_ACCOUNT_PAUSED,
  SCHEDULE_NO_PLAN,
] as const;

/** The schedule was accepted, but its note may not go out on the day. It never blocks anything. */
export interface ScheduleWarning {
  code: (typeof SCHEDULE_WARNING_CODES)[number];
  message: string;
}

/** What the calendar of a schedule needs: never the content of its note. */
export type RunningSchedule = Pick<
  InvoiceScheduleProps,
  'status' | 'kind' | 'frequency' | 'anchorOn' | 'endsOn' | 'nextRunOn'
>;

/** The month (YYYY-MM) the next note really goes out in: a weekend date runs on Monday, maybe in the next month. */
export function nextRunMonth(
  schedule: RunningSchedule,
  now: Date,
): string | null {
  if (schedule.status !== 'active' || !schedule.nextRunOn) return null;
  return runDay(schedule.nextRunOn, nextRunDay(now)).slice(0, 7);
}

/** How many notes an active schedule still issues in `month` (YYYY-MM), by the day each one really runs. */
export function runsInMonth(
  schedule: RunningSchedule,
  month: string,
  now: Date,
): number {
  if (schedule.status !== 'active' || !schedule.nextRunOn) return 0;
  const earliest = nextRunDay(now);
  let due = schedule.nextRunOn;
  let runs = 0;
  for (;;) {
    const day = runDay(due, earliest);
    if (day.slice(0, 7) > month) return runs;
    if (day.slice(0, 7) === month) runs += 1;
    if (schedule.kind === 'once' || !schedule.frequency) return runs;
    // The same step the schedule takes after each run.
    due = firstOccurrenceAfter(schedule.anchorOn, schedule.frequency, day).on;
    if (schedule.endsOn && due > schedule.endsOn) return runs;
  }
}

/** A date that already passed (an attempt that failed) runs on the next day the job works. */
const runDay = (due: string, earliest: string): string =>
  nextBusinessDay(due > earliest ? due : earliest);

export function accessWarning(access: PanelAccess): ScheduleWarning | null {
  if (access === 'paused')
    return {
      code: SCHEDULE_ACCOUNT_PAUSED,
      message:
        'O agendamento foi salvo, mas a emissão de notas novas está pausada nesta conta. Se ela continuar pausada, a nota pode não sair no dia marcado. / ' +
        'The schedule was saved, but issuing new notes is paused for this account. While it stays paused, the note may not go out on the scheduled day.',
    };
  if (access === 'no_plan')
    return {
      code: SCHEDULE_NO_PLAN,
      message:
        'O agendamento foi salvo, mas esta conta está sem plano para emitir notas reais. Sem um plano, a nota pode não sair no dia marcado. / ' +
        'The schedule was saved, but this account has no plan to issue real notes. Without a plan, the note may not go out on the scheduled day.',
    };
  return null;
}

export function monthFullWarning(month: string): ScheduleWarning {
  const label = month.split('-').reverse().join('/');
  return {
    code: SCHEDULE_MONTH_FULL,
    message:
      `O agendamento foi salvo, mas o plano não tem notas para tudo o que já foi emitido e agendado em ${label}. A nota pode não sair no dia marcado. / ` +
      `The schedule was saved, but the plan does not have enough notes for everything already issued and scheduled in ${label}. The note may not go out on the scheduled day.`,
  };
}
