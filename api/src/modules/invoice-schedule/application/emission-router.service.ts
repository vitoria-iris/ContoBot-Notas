import { Injectable } from '@nestjs/common';
import type { AuthContext } from '@/modules/auth/auth-context';
import { executionEnvironment } from '@/modules/auth/execution-environment.guard';
import { MeiLimitService } from '@/modules/mei-limit/application/mei-limit.service';
import type { MeiWarning } from '@/modules/mei-limit/domain/mei-limit';
import { InvoiceService } from '@/modules/invoice/application/invoice.service';
import type { Invoice } from '@/modules/invoice/domain/invoice';
import type { CreateInvoiceDto } from '@/modules/invoice/http/invoice.dto';
import {
  InvoiceSchedule,
  ScheduleValidationError,
} from '../domain/invoice-schedule';
import type { ScheduleWarning } from '../domain/schedule-warning';
import { ScheduleService } from './schedule.service';
import { ScheduleWarningService } from './schedule-warning.service';

/** `warnings`: the note may not go out on the day (the schedule is saved anyway). */
export interface ScheduledEmission {
  schedule: InvoiceSchedule;
  warnings?: ScheduleWarning[];
}

export type EmissionResult =
  /** `warnings`: the MEI limit would be passed with this note (it is issued anyway). */
  | { kind: 'invoice'; invoice: Invoice; warnings?: MeiWarning[] }
  | ({ kind: 'schedule' } & ScheduledEmission);

/**
 * One entry point for `POST /invoices` and the MCP tool: IMMEDIATE issues a note as always,
 * SCHEDULE and RECURRING create a schedule instead (the note only exists when it runs).
 */
@Injectable()
export class EmissionRouterService {
  constructor(
    private readonly invoices: InvoiceService,
    private readonly schedules: ScheduleService,
    private readonly meiLimit: MeiLimitService,
    private readonly scheduleWarnings: ScheduleWarningService,
  ) {}

  /** `type: "nfe"` with SCHEDULE or RECURRING: a schedule that issues an NF-e on each run. */
  async scheduleNfe(
    body: Record<string, unknown>,
    tenantId: string,
    authContext: AuthContext,
    idempotencyKey?: string,
  ): Promise<ScheduledEmission> {
    return this.withWarnings(
      await this.schedules.createNfeFromEmission(
        body,
        tenantId,
        authContext,
        undefined,
        idempotencyKey,
      ),
    );
  }

  private async withWarnings(
    schedule: InvoiceSchedule,
  ): Promise<ScheduledEmission> {
    const warnings = await this.scheduleWarnings.warningsFor(schedule);
    return { schedule, ...(warnings.length > 0 && { warnings }) };
  }

  async emit(
    dto: CreateInvoiceDto,
    tenantId: string,
    authContext: AuthContext,
    idempotencyKey?: string,
  ): Promise<EmissionResult> {
    const options = dto.options;
    if (options?.type === 'SCHEDULE' || options?.type === 'RECURRING')
      return {
        kind: 'schedule',
        ...(await this.withWarnings(
          await this.schedules.createFromEmission(
            dto,
            tenantId,
            authContext,
            undefined,
            idempotencyKey,
          ),
        )),
      };
    if (options?.recurrence)
      throw new ScheduleValidationError(
        'options.recurrence',
        'not_allowed',
        'options.recurrence is only allowed when options.type is RECURRING',
      );
    const invoice = await this.invoices.emit(
      dto,
      tenantId,
      authContext,
      idempotencyKey,
    );
    // A note that is not queued anymore (a repeated request) is already counted or settled.
    const warnings =
      invoice.status === 'queued'
        ? await this.meiLimit.warningsFor(
            tenantId,
            executionEnvironment(authContext),
            invoice.companyId,
            invoice.amount,
          )
        : [];
    return {
      kind: 'invoice',
      invoice,
      ...(warnings.length > 0 && { warnings }),
    };
  }
}
