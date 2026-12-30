import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BullmqQueueService } from '@/infra/redis/bullmq-queue.service';
import { queueFor } from '@/infra/redis/queue-routing';
import { TenantWorkDiscovery } from '@/infra/persistence/typeorm/tenant-work-discovery';
import { observeScheduledTask } from '@/shared/observability/scheduled-task-telemetry';
import {
  INVOICE_REPOSITORY,
  type IInvoiceRepository,
} from '../domain/invoice.repository';

const HOUR_MS = 3_600_000;
const MAX_PER_RUN = 50;
const MAX_PER_TENANT = 10;

/**
 * Once an hour, tries again the cancellations that ran out of attempts without a conclusive answer
 * from the portal. The same signed event is sent (the portal keeps one per note), so it is either
 * confirmed or refused for good; until then the invoice stays `cancelling`.
 */
@Injectable()
export class UnconfirmedCancellationScheduler {
  private readonly logger = new Logger(UnconfirmedCancellationScheduler.name);

  constructor(
    private readonly discovery: TenantWorkDiscovery,
    @Inject(INVOICE_REPOSITORY) private readonly invoices: IInvoiceRepository,
    private readonly queues: BullmqQueueService,
  ) {}

  @Cron('25 * * * *')
  async handle(): Promise<void> {
    await observeScheduledTask('invoice.unconfirmed-cancellation', () =>
      this.run(),
    );
  }

  private async run(): Promise<void> {
    // One job per invoice per hour, however many workers run this.
    const bucket = Math.floor(Date.now() / HOUR_MS);
    let queued = 0;
    await this.discovery.visit('unconfirmed-cancellation', async (tenantId) => {
      const room = Math.min(MAX_PER_RUN - queued, MAX_PER_TENANT);
      if (room <= 0) return;
      const found = await this.invoices.findUnconfirmedCancellations(
        tenantId,
        room,
      );
      for (const { id, companyId, environment } of found) {
        try {
          await this.queues.add(
            queueFor('nfse-cancellation', environment),
            'cancel',
            { invoiceId: id, companyId, tenantId },
            {
              idempotencyKey: `cancellation-check:${id}:${bucket}`,
              attempts: 1,
              removeOnComplete: true,
              removeOnFail: 100,
            },
          );
          queued += 1;
        } catch (error: unknown) {
          this.logger.error(
            { err: error, invoiceId: id },
            'Could not queue the cancellation check',
          );
        }
      }
    });
    if (queued > 0)
      this.logger.log({ queued }, 'Queued checks of unconfirmed cancellations');
  }
}
