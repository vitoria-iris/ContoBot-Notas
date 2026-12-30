import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  runWithTenant,
  runWithoutDatabaseScope,
} from '@/infra/persistence/typeorm/tenant-context.storage';
import { UnitOfWorkPort } from '@/infra/transactions/unit-of-work.port';
import { OutboxService } from '@/modules/invoice/application/outbox.service';
import type { NewOutboxMessage } from '@/modules/invoice/domain/outbox-message';
import {
  CERTIFICATE_UPLOADED,
  type CertificateUploadedEvent,
} from '@/shared/events/certificate-uploaded.events';
import { INfeDocumentRepository } from '../domain/nfe-document.repository';
import {
  CERTIFICATE_NOT_FOUND,
  CERTIFICATE_NOT_OPENED,
  CERTIFICATE_UNUSABLE,
} from './nfe-event-context';
import { emitRetryMessage } from './nfe-messages';

/**
 * A new certificate sends at once what was waiting for one. It only puts messages in line: the usual
 * handlers check the state again and do the work, and what is waiting also looks again by itself, so
 * an event that is lost only delays it.
 */
@Injectable()
export class NfeCertificateResumeListener {
  private readonly logger = new Logger(NfeCertificateResumeListener.name);

  constructor(
    @Inject(INfeDocumentRepository)
    private readonly documents: INfeDocumentRepository,
    private readonly outbox: OutboxService,
    private readonly unitOfWork: UnitOfWorkPort,
  ) {}

  @OnEvent(CERTIFICATE_UPLOADED)
  async handle(event: CertificateUploadedEvent): Promise<void> {
    // The event comes inside the request that sent the certificate: start from a clean scope.
    const resumed = await runWithoutDatabaseScope(() =>
      runWithTenant(event.tenantId, () => this.resume(event)),
    );
    if (resumed > 0)
      this.logger.log({
        event: 'nfe_resumed_after_certificate',
        tenantId: event.tenantId,
        companyId: event.companyId,
        resumed,
      });
  }

  private async resume(event: CertificateUploadedEvent): Promise<number> {
    const messages = await this.offlineNotes(event);
    for (const message of messages)
      await this.unitOfWork.execute(() => this.outbox.enqueue(message));
    return messages.length;
  }

  /** The NFC-e issued off-line, already with the consumer, that were not sent for lack of a certificate. */
  private async offlineNotes({
    companyId,
    tenantId,
    environment,
  }: CertificateUploadedEvent): Promise<NewOutboxMessage[]> {
    const waiting = await this.documents.findOfflineWaiting(
      companyId,
      tenantId,
      environment,
      [CERTIFICATE_NOT_FOUND, CERTIFICATE_UNUSABLE, CERTIFICATE_NOT_OPENED],
    );
    const now = new Date();
    return waiting.map((doc) => emitRetryMessage(doc, now));
  }
}
