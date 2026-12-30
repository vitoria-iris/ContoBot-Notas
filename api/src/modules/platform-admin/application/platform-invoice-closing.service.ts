import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BullmqQueueService } from '@/infra/redis/bullmq-queue.service';
import { queueFor } from '@/infra/redis/queue-routing';
import { runAsPlatformAdminOnTenant } from '@/infra/persistence/typeorm/tenant-context.storage';
import {
  INVOICE_EVENT_REPOSITORY,
  INVOICE_REPOSITORY,
  type IInvoiceEventRepository,
  type IInvoiceRepository,
} from '@/modules/invoice/domain/invoice.repository';
import {
  CLOSE_WAIT_MS,
  DPS_REGISTRATION_UNCONFIRMED,
} from '@/modules/invoice/domain/unconfirmed-registration';
import { PlatformAdminAuditRepository } from '../infra/platform-admin-audit.repository';
import type { PlatformAdminActor } from '../platform-admin.guard';

/**
 * The way out of an NFS-e the portal never settles: the platform admin looked for it on the portal
 * by hand and closes it. Here the request is checked and recorded; the worker asks the portal one
 * last time and only then ends the invoice (`NfseWorkflowService`, `review: 'close'`).
 */
@Injectable()
export class PlatformInvoiceClosingService {
  constructor(
    @Inject(INVOICE_REPOSITORY) private readonly invoices: IInvoiceRepository,
    @Inject(INVOICE_EVENT_REPOSITORY)
    private readonly events: IInvoiceEventRepository,
    private readonly queues: BullmqQueueService,
    private readonly audit: PlatformAdminAuditRepository,
  ) {}

  async request(
    actor: PlatformAdminActor,
    tenantId: string,
    invoiceId: string,
    reason: string,
    now = new Date(),
  ): Promise<{ invoiceId: string; accepted: true }> {
    return runAsPlatformAdminOnTenant(tenantId, async () => {
      const invoice = await this.invoices.findByIdAndTenantId(
        invoiceId,
        tenantId,
      );
      if (!invoice)
        throw new NotFoundException({
          code: 'RESOURCE_NOT_FOUND',
          message: 'Resource not found',
        });
      const { lastErrorCode, dpsSeries, dpsNumber } = invoice.toSnapshot();
      if (
        invoice.status !== 'manual_review' ||
        lastErrorCode !== DPS_REGISTRATION_UNCONFIRMED
      )
        throw new ConflictException({
          code: 'INVOICE_NOT_CLOSABLE',
          message:
            'Only an invoice in manual review because of an unconfirmed registration can be closed',
        });
      const since = Math.max(
        ...(await this.events.findByInvoiceId(invoiceId, tenantId))
          .filter((event) => event.toStatus === 'manual_review')
          .map((event) => event.createdAt.getTime()),
        invoice.toSnapshot().createdAt.getTime(),
      );
      if (now.getTime() - since < CLOSE_WAIT_MS)
        throw new ConflictException({
          code: 'INVOICE_CLOSE_TOO_SOON',
          message: 'The portal is still being asked about this invoice',
        });
      // The audit row comes first: if it cannot be written, nothing is closed.
      await this.audit.insert({
        actorUserId: actor.authUserId,
        actorEmail: actor.email,
        action: 'invoice_close_requested',
        targetTenantId: tenantId,
        reason,
        payload: { invoiceId, dpsSeries, dpsNumber, checkedOnPortal: true },
        success: true,
        ipHash: actor.ipHash,
      });
      await this.queues.add(
        queueFor('nfse-reconciliation', invoice.environment),
        'reconcile',
        {
          invoiceId,
          tenantId,
          companyId: invoice.companyId,
          review: 'close',
          closeReason: reason,
        },
        {
          idempotencyKey: `review-close:${invoiceId}`,
          attempts: 3,
          backoffMs: 30_000,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
      return { invoiceId, accepted: true };
    });
  }
}
