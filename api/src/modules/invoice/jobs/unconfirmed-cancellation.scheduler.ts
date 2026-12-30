import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BullmqQueueService } from '@/infra/redis/bullmq-queue.service';
import { queueFor } from '@/infra/redis/queue-routing';
import { TenantWorkDiscovery } from '@/infra/persistence/typeorm/tenant-work-discovery';
import { observeScheduledTask } from '@/shared/observability/scheduled-task-telemetry';
import {
  INVOICE_REPOSITORY,
  type IInvoiceRepository,
  type InvoiceWorkRef,
} from '../domain/invoice.repository';

const HOUR_MS = 3_600_000;
const MAX_PER_RUN = 50;
const MAX_PER_TENANT = 10;

/**
 * Once an hour, tries again the cancellations that ran out of attempts without a conclusive answer
 * from the portal. The same signed event is sent (the portal keeps one per note), so it is either
 * confirmed or refused for good; until then the invoice stays `cancelling`. An invoice left
 * `cancelling` with no news for hours is checked the same way.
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
    for (const { id, tenantId, companyId, environment } of await this.next()) {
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
    if (queued > 0)
      this.logger.log({ queued }, 'Queued checks of unconfirmed cancellations');
  }

  /**
   * The invoices of this run: first one of each workspace, then the second of each, and so on. In
   * each round, the one checked longest ago comes first.
   */
  private async next(): Promise<InvoiceWorkRef[]> {
    const found: { round: number; invoice: InvoiceWorkRef }[] = [];
    await this.discovery.visit('unconfirmed-cancellation', async (tenantId) => {
      const mine = await this.invoices.findUnconfirmedCancellations(
        tenantId,
        MAX_PER_TENANT,
      );
      mine.forEach((invoice, round) => found.push({ round, invoice }));
    });
    const checkedAt = ({ invoice }: { invoice: InvoiceWorkRef }) =>
      invoice.checkedAt?.getTime() ?? 0;
    return found
      .sort((a, b) => a.round - b.round || checkedAt(a) - checkedAt(b))
      .slice(0, MAX_PER_RUN)
      .map(({ invoice }) => invoice);
  }
}
