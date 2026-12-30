import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TenantWorkDiscovery } from '@/infra/persistence/typeorm/tenant-work-discovery';
import { BullmqQueueService } from '@/infra/redis/bullmq-queue.service';
import { queueFor } from '@/infra/redis/queue-routing';
import { observeScheduledTask } from '@/shared/observability/scheduled-task-telemetry';
import {
  INVOICE_REPOSITORY,
  type IInvoiceRepository,
} from '../domain/invoice.repository';
import { CLOSED_LOOKUP_DAYS } from '../domain/unconfirmed-registration';

const DAY_MS = 86_400_000;
const BATCH = 200;
const PER_TENANT = 50;

/**
 * Once a day, asks the portal about the invoices a person closed without its confirmation. Each one
 * becomes a query-only `review: 'closed-check'` job: a note that showed up makes the invoice valid
 * again and the owner is told.
 */
@Injectable()
export class ClosedInvoiceCheckScheduler {
  private readonly logger = new Logger(ClosedInvoiceCheckScheduler.name);

  constructor(
    private readonly discovery: TenantWorkDiscovery,
    @Inject(INVOICE_REPOSITORY)
    private readonly invoices: IInvoiceRepository,
    private readonly queues: BullmqQueueService,
  ) {}

  @Cron('50 6 * * *')
  async handle(): Promise<void> {
    await observeScheduledTask('invoice.closed-invoice-check', () =>
      this.run(new Date()),
    );
  }

  async run(now: Date): Promise<void> {
    const since = new Date(now.getTime() - CLOSED_LOOKUP_DAYS * DAY_MS);
    let queued = 0;
    await this.discovery.visit(
      'closed-without-confirmation',
      async (tenantId) => {
        const room = Math.min(BATCH - queued, PER_TENANT);
        if (room <= 0) return;
        for (const invoice of await this.invoices.findClosedWithoutConfirmation(
          tenantId,
          since,
          room,
        )) {
          try {
            await this.queues.add(
              queueFor('nfse-reconciliation', invoice.environment),
              'reconcile',
              {
                invoiceId: invoice.id,
                tenantId: invoice.tenantId,
                companyId: invoice.companyId,
                review: 'closed-check',
              },
              {
                idempotencyKey: `closed-check:${invoice.id}:${Math.floor(now.getTime() / DAY_MS)}`,
                attempts: 1,
                removeOnComplete: true,
                removeOnFail: 100,
              },
            );
            queued += 1;
          } catch (error: unknown) {
            this.logger.error(
              { err: error, invoiceId: invoice.id },
              'Could not queue the check of a closed invoice',
            );
          }
        }
      },
    );
    this.logger.log({ queued }, 'Closed invoice checks queued');
  }
}
