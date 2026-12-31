import { Injectable, Logger } from '@nestjs/common';
import { panelMonth } from '@/modules/panel/panel-quota';
import { PanelQuotaService } from '@/modules/panel/panel-quota.service';
import type { InvoiceSchedule } from '../domain/invoice-schedule';
import { InvoiceScheduleRepository } from '../domain/invoice-schedule.repository';
import {
  accessWarning,
  monthFullWarning,
  nextRunMonth,
  runsInMonth,
  type ScheduleWarning,
} from '../domain/schedule-warning';
import { MAX_ACTIVE_SCHEDULES } from './schedule.service';

/** The answer of a schedule already saved waits this long for its warning, at most. */
export const WARNING_TIME_LIMIT_MS = 2_000;

/**
 * Tells, right after a schedule is saved, that its note may not go out on the day: the account is
 * paused or without a plan, or the month the note goes out in has no room left. Nothing is reserved
 * or refused here: whether the note goes out is still decided when it is issued.
 *
 * The month is the one of the day the note really runs, in Brasília time. It is full when the notes
 * already issued or in progress, plus every run the active schedules still have in it (this one
 * included), are more than the plan has. For a recurrence that is the month of its next note only.
 *
 * The time to work it out is limited, for the answer and for each statement in the database.
 */
@Injectable()
export class ScheduleWarningService {
  private readonly logger = new Logger(ScheduleWarningService.name);

  constructor(
    private readonly quota: PanelQuotaService,
    private readonly schedules: InvoiceScheduleRepository,
  ) {}

  /** Never throws: the schedule is already saved, and a warning that cannot be worked out is left out. */
  async warningsFor(
    schedule: InvoiceSchedule,
    now: Date = new Date(),
  ): Promise<ScheduleWarning[]> {
    try {
      const warning = await this.inTime((deadline) =>
        this.warningFor(schedule, now, deadline),
      );
      return warning ? [warning] : [];
    } catch (error) {
      this.logger.warn({
        event: 'invoice_schedule_warning_failed',
        scheduleId: schedule.props.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private async inTime<T>(work: (deadline: number) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('The warning took too long')),
        WARNING_TIME_LIMIT_MS,
      );
    });
    try {
      return await Promise.race([
        work(Date.now() + WARNING_TIME_LIMIT_MS),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async warningFor(
    schedule: InvoiceSchedule,
    now: Date,
    deadline: number,
  ): Promise<ScheduleWarning | null> {
    const { id, tenantId, environment } = schedule.props;
    // The plan only limits real notes.
    if (environment !== 'live') return null;
    const month = nextRunMonth(schedule.props, now);
    if (!month) return null;
    const status = await this.schedules.readUntil(tenantId, deadline, () =>
      this.quota.status(tenantId, panelMonth(now), month),
    );
    if (status.limit === null) return null;
    const blocked = accessWarning(status.access);
    if (blocked) return blocked;

    const others = await this.schedules.readUntil(tenantId, deadline, () =>
      this.schedules.activeDates(tenantId, {
        exceptId: id,
        limit: MAX_ACTIVE_SCHEDULES,
      }),
    );
    const planned = [schedule.props, ...others]
      .map((dates) => runsInMonth(dates, month, now))
      .reduce((total, runs) => total + runs, 0);
    return status.authorized + status.pending + planned > status.limit
      ? monthFullWarning(month)
      : null;
  }
}
