import { endpointTpEmis } from '@/infra/external/nfe/sefaz/endpoints';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  NfeConsultResult,
  SignedNfe,
} from '@/infra/external/nfe/sefaz/signed-nfe';
import { FiscalDocumentRegistry } from '@/modules/fiscal-core/application/fiscal-document.registry';
import type { GatewayOutcome } from '@/modules/fiscal-core/domain/gateway-outcome';
import type { SigningContext } from '@/modules/fiscal-core/domain/ports/gateway.port';
import { reconciliationDelayMs } from '@/modules/fiscal-core/domain/reconciliation-schedule';
import {
  FiscalPortalBreaker,
  PortalUnavailableError,
} from '@/modules/invoice/application/fiscal-portal-breaker';
import type { NewOutboxMessage } from '@/modules/invoice/domain/outbox-message';
import type { ExecutionEnvironment } from '@/shared/domain/execution-environment';
import { accountNotice } from '@/shared/events/account-notice.events';
import { ApplicationEventBus } from '@/shared/events/application-event-bus';
import { INfeDocumentRepository } from '../domain/nfe-document.repository';
import type { NfeDocument } from '../domain/nfe-document';
import {
  CANCEL_TP_EVENTO,
  CORRECTION_TP_EVENTO,
  canLook,
  type NfeFiscalEvent,
} from '../domain/nfe-event';
import { TypeormNfeEvents } from '../infra/typeorm-nfe-events';
import { NfeEventContext, certificateRetryAt } from './nfe-event-context';
import {
  NfeEventOutcomeService,
  isDuplicateCancel,
} from './nfe-event-outcome.service';
import { eventReconcileMessage, eventSendMessage } from './nfe-messages';
import {
  DUPLICATE_LETTER_CSTAT,
  compareLetters,
  isDuplicateLetter,
} from './nfe-same-letter';
import { NfeSefazAccess } from './nfe-sefaz-access';
import { gatewayTypeOf } from './nfe-transition.service';

/** Looks close to each other (same schedule as the NF-e); the next ones are far apart. */
export const MAX_EVENT_LOOKS = 5;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How long an event waits before the account hears about it. */
export const NOTICE_AFTER_MS = DAY_MS;
/** How long an event is looked at without anybody asking. */
export const LOOKS_END_AFTER_MS = 30 * DAY_MS;

/**
 * When to look again at an event the first looks did not settle: some times on the first day, then
 * once a day. `null`: it waited long enough, and now only someone who synchronizes the note looks.
 */
export function farLookAt(
  trackedAt: Date | null,
  now: Date = new Date(),
): Date | null {
  const waited = now.getTime() - (trackedAt ?? now).getTime();
  if (waited >= LOOKS_END_AFTER_MS) return null;
  return new Date(now.getTime() + (waited < DAY_MS ? 3 * HOUR_MS : DAY_MS));
}

const OTHER_LETTER_MESSAGE =
  'A SEFAZ já tem outra carta de correção com este número de sequência. Envie a correção de novo: ela recebe o próximo número.';

/**
 * An event whose answer was lost (`pending_check`): asks the SEFAZ for the NF-e by its key (the
 * answer lists the registered events as `procEventoNFe`). The event is registered when it is
 * there (a correction letter, only when it is the same letter); when the SEFAZ answers and it is
 * not there, it goes back to `pending` and the SAME signed request is sent again (never a new one).
 * While the SEFAZ does not answer, the looks go on, farther apart after `MAX_EVENT_LOOKS`, and the
 * account is told. No look decides or sends anything without a clear answer.
 */
@Injectable()
export class NfeEventReconcile {
  private readonly logger = new Logger(NfeEventReconcile.name);

  constructor(
    private readonly gateways: FiscalDocumentRegistry,
    @Inject(INfeDocumentRepository)
    private readonly documents: INfeDocumentRepository,
    private readonly events: TypeormNfeEvents,
    private readonly context: NfeEventContext,
    private readonly access: NfeSefazAccess,
    private readonly breaker: FiscalPortalBreaker,
    private readonly outcomes: NfeEventOutcomeService,
    @Optional() private readonly eventBus?: ApplicationEventBus,
  ) {}

  async reconcile(
    eventId: string,
    tenantId: string,
    environment: ExecutionEnvironment,
    look = 1,
  ): Promise<void> {
    this.context.assertEnvironment(environment);
    const event = await this.events.find(eventId, tenantId);
    if (!event || event.status !== 'pending_check') return;
    const doc = await this.documents.findById(
      event.documentId,
      tenantId,
      environment,
    );
    if (!doc) return;
    const snapshot = doc.toSnapshot();
    if (!snapshot.accessKey) return;

    const issuer = await this.context.issuer(
      doc.companyId,
      tenantId,
      environment,
    );
    const model = snapshot.model;
    const tpEmis = endpointTpEmis(snapshot.accessKey ?? '');
    const authority = this.access.breakerAuthority(
      issuer.uf,
      environment,
      model,
      tpEmis,
    );
    try {
      await this.breaker.assertAvailable(environment, authority);
    } catch (error) {
      // Paused: look again when it may be back, without spending a look.
      if (error instanceof PortalUnavailableError)
        return this.lookLater(
          event,
          doc,
          eventReconcileMessage(doc, event, look, error.retryAt, true),
        );
      throw error;
    }

    let certificate;
    try {
      certificate = await this.access.certificate(
        doc.companyId,
        tenantId,
        environment,
      );
    } catch {
      // The SEFAZ may have the event already: without a certificate to ask with, it is never refused.
      return this.waitForCertificate(event, doc, look);
    }
    const ctx = this.access.context(
      issuer.uf,
      environment,
      certificate,
      model,
      tpEmis,
    );
    const lookAgain = () => this.lookAgain(event, doc, look);
    const found = await this.ask(doc, ctx, environment, authority);
    if (!found) return lookAgain();
    return this.decide(event, doc, found, lookAgain);
  }

  /**
   * Someone asks about a note with events that wait for an answer: one question to the SEFAZ, now,
   * for all of them. Without a clear answer nothing changes, and the automatic looks go on as they
   * were. An event that is not tracked is left alone. False: there was nothing to ask about.
   */
  async checkNow(doc: NfeDocument): Promise<boolean> {
    const { tenantId, environment } = doc;
    const { accessKey, model } = doc.toSnapshot();
    if (!accessKey) return false;
    const waiting = (await this.events.list(doc.id, tenantId)).filter(canLook);
    if (waiting.length === 0) return false;
    this.context.assertEnvironment(environment);
    const issuer = await this.context.issuer(
      doc.companyId,
      tenantId,
      environment,
    );
    const certificate = await this.access.certificate(
      doc.companyId,
      tenantId,
      environment,
    );
    const tpEmis = endpointTpEmis(accessKey);
    const found = await this.ask(
      doc,
      this.access.context(issuer.uf, environment, certificate, model, tpEmis),
      environment,
      this.access.breakerAuthority(issuer.uf, environment, model, tpEmis),
    );
    if (found)
      for (const event of waiting)
        await this.decide(event, doc, found, () => Promise.resolve());
    return true;
  }

  /** What the SEFAZ has for the key, or `null` without an answer. */
  private async ask(
    doc: NfeDocument,
    ctx: SigningContext,
    environment: ExecutionEnvironment,
    authority: string,
  ): Promise<NfeConsultResult | null> {
    const { accessKey, model } = doc.toSnapshot();
    const answer = (await this.gateways
      .get<SignedNfe>(gatewayTypeOf(model))
      .consult.consultByKey(
        accessKey as string,
        ctx,
      )) as GatewayOutcome<NfeConsultResult>;
    if (answer.kind === 'ok') {
      await this.breaker.recordSuccess(environment, authority);
      return answer.value;
    }
    if (answer.kind !== 'rejected')
      await this.breaker.recordCommunication(
        answer,
        environment,
        authority,
        doc.tenantId,
      );
    return null;
  }

  /** Ends the event, or sends it again, only by what the SEFAZ said; `lookAgain` when it is not clear. */
  private async decide(
    event: NfeFiscalEvent,
    doc: NfeDocument,
    answer: NfeConsultResult,
    lookAgain: () => Promise<void>,
  ): Promise<void> {
    const found = answer.events.find(
      (e) => e.tpEvento === event.tpEvento && e.nSeq === event.nSeq,
    );
    if (event.tpEvento === CORRECTION_TP_EVENTO) {
      const match =
        found && compareLetters(event.requestXml, found.procEventoXml);
      // The sequence belongs to another letter, so this one was not registered.
      if (match === 'different')
        return this.outcomes.rejected(
          event,
          doc,
          DUPLICATE_LETTER_CSTAT,
          OTHER_LETTER_MESSAGE,
        );
      // Not known to be this letter, or said to exist and not shown: neither registered nor refused.
      if (
        match === 'unknown' ||
        (!found && isDuplicateLetter(event, event.cStat ?? ''))
      )
        return lookAgain();
    }
    if (found)
      return this.outcomes.registered(event, doc, {
        protocol: found.protocol || null,
        procXml: found.procEventoXml || null,
        cStat: '135',
        xMotivo: 'Evento registrado e vinculado a NF-e',
      });
    // Cancelled on the SEFAZ side with the event list left out of the answer: it is registered.
    if (event.tpEvento === CANCEL_TP_EVENTO && answer.status === 'cancelled')
      return this.outcomes.registered(event, doc, {
        protocol: null,
        procXml: null,
        cStat: answer.cStat,
        xMotivo: answer.xMotivo,
      });
    // The SEFAZ said "duplicate" for it: resending would only be refused again, so keep looking.
    if (isDuplicateCancel(event, event.cStat ?? '')) return lookAgain();
    if (answer.status === 'authorized' || answer.status === 'cancelled') {
      // The SEFAZ knows the NF-e and has no such event: send the same request again.
      this.tellIfLate(event, doc);
      return this.outcomes.backToPending(
        event,
        doc,
        eventSendMessage(doc, event, `resend-${Date.now()}`),
      );
    }
    return lookAgain();
  }

  /** Nothing was asked: the same look waits for a certificate that opens. */
  private async waitForCertificate(
    event: NfeFiscalEvent,
    doc: NfeDocument,
    look: number,
  ): Promise<void> {
    const at =
      certificateRetryAt(event.updatedAt) ?? farLookAt(event.trackedAt);
    if (!at) return this.stop(event, doc);
    await this.lookLater(
      event,
      doc,
      eventReconcileMessage(doc, event, look, at, true),
    );
  }

  private async lookAgain(
    event: NfeFiscalEvent,
    doc: NfeDocument,
    look: number,
  ): Promise<void> {
    const next = look + 1;
    const at =
      look < MAX_EVENT_LOOKS
        ? new Date(Date.now() + reconciliationDelayMs(next))
        : farLookAt(event.trackedAt);
    if (!at) return this.stop(event, doc);
    await this.lookLater(
      event,
      doc,
      eventReconcileMessage(doc, event, next, at),
    );
  }

  private async lookLater(
    event: NfeFiscalEvent,
    doc: NfeDocument,
    message: NewOutboxMessage,
  ): Promise<void> {
    await this.outcomes.lookLater(event, doc, message);
    this.tellIfLate(event, doc);
  }

  /** Left `pending_check` on purpose: the SEFAZ never confirmed, and someone can still ask again. */
  private stop(event: NfeFiscalEvent, doc: NfeDocument): void {
    this.logger.warn(
      { documentId: doc.id, eventId: event.id },
      'The SEFAZ did not confirm the event in the time it is looked at automatically',
    );
  }

  /** Tells the account about an event that waits for long. The listener does not repeat itself. */
  private tellIfLate(event: NfeFiscalEvent, doc: NfeDocument): void {
    // E-mails are for live activity only, like every other account notice.
    if (doc.environment !== 'live' || !event.trackedAt) return;
    if (Date.now() - event.trackedAt.getTime() < NOTICE_AFTER_MS) return;
    const { number, model } = doc.toSnapshot();
    this.eventBus?.publishBestEffort(
      accountNotice(doc.tenantId, {
        kind: 'nfe-event-unconfirmed',
        documentId: doc.id,
        eventId: event.id,
        model,
        number,
        request:
          event.tpEvento === CANCEL_TP_EVENTO ? 'cancellation' : 'correction',
      }),
    );
  }
}
