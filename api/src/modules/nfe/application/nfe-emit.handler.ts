import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import { isLastTry } from '@/modules/invoice/application/outbox-last-try';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { endpointTpEmis } from '@/infra/external/nfe/sefaz/endpoints';
import { nfceUrlsFor } from '@/infra/external/nfe/sefaz/nfce-urls';
import { dhEmiFor, UF_TABLE } from '@/infra/external/nfe/sefaz/uf';
import type {
  NfeConsultResult,
  SignedNfe,
} from '@/infra/external/nfe/sefaz/signed-nfe';
import type { GatewayOutcome } from '@/modules/fiscal-core/domain/gateway-outcome';
import type { Company } from '@/modules/company/domain/company';
import { accountNotice } from '@/shared/events/account-notice.events';
import { ApplicationEventBus } from '@/shared/events/application-event-bus';
import { CompanyService } from '@/modules/company/application/company.service';
import { ICompanyNfeSettingsRepository } from '@/modules/company/domain/company-nfe-settings.repository';
import { FiscalDocumentRegistry } from '@/modules/fiscal-core/application/fiscal-document.registry';
import { reconciliationDelayMs } from '@/modules/fiscal-core/domain/reconciliation-schedule';
import type { Uf } from '@/modules/fiscal-core/domain/ports/authority.port';
import type { LoadedCertificate } from '@/modules/fiscal-core/domain/ports/xml.port';
import { OutboxHandlerRegistry } from '@/modules/invoice/application/outbox-handler.registry';
import {
  FiscalPortalBreaker,
  PortalUnavailableError,
} from '@/modules/invoice/application/fiscal-portal-breaker';
import type { OutboxHandler } from '@/modules/invoice/domain/outbox-handler';
import type {
  NewOutboxMessage,
  OutboxMessage,
} from '@/modules/invoice/domain/outbox-message';
import { NFCE_CONTINGENCY_DEADLINE_MS } from '@/modules/nfce/domain/contingency';
import type { ExecutionEnvironment } from '@/shared/domain/execution-environment';
import { randomCnf } from '../domain/access-key';
import { NfeXmlBuilder } from '../domain/builder/nfe-xml-builder';
import type {
  NfeDocument,
  NfeLastError,
  SvcEmission,
} from '../domain/nfe-document';
import { INfeDocumentRepository } from '../domain/nfe-document.repository';
import { draftFromDocument } from '../domain/nfe-draft-mapper';
import { NFE_EMIT, type NfeMessagePayload } from '../domain/nfe-message-types';
import { TypeormNfeContingencyStates } from '../infra/typeorm-nfe-contingency-states';
import { TypeormNfeNumbering } from '../infra/typeorm-nfe-numbering';
import { MAX_RECONCILE_ATTEMPTS } from './nfe-consult.service';
import {
  CERTIFICATE_NOT_OPENED,
  certificateProblemOf,
  isCertificateProblem,
  offlineCertificateRetryAt,
  type CertificateProblem,
} from './nfe-event-context';
import { nfeIssuerOf, nfeRespTec, nfeVerProc } from './nfe-issuer';
import { emitRetryMessage, reconcileMessage } from './nfe-messages';
import {
  NO_ANSWER_CODE,
  NfeOutcomeService,
  UNAVAILABLE_CODE,
  keyOf,
} from './nfe-outcome.service';
import { NfeSefazAccess } from './nfe-sefaz-access';
import { NfeTransitionService, gatewayTypeOf } from './nfe-transition.service';

/** After this long without an answer from an open breaker, the job waits instead of failing. */
const RETRY_DELAY_MS = 60_000;
/** A note that waits for a certificate for longer than this no longer reminds the account. */
const CERTIFICATE_REMINDERS_MS = 30 * 24 * 3_600_000;

/**
 * Emits one NF-e or NFC-e (outbox `nfe.emit`; the model is the document's).
 *
 *  1. Under the row lock, `queued` (or `retry_pending`) becomes `processing`; for a new attempt the
 *     number is drawn (kept when the document already has one), the `cNF`, the key, the XML and its
 *     signature are made, and all of it is committed BEFORE anything is sent (write-ahead).
 *  2. Outside any transaction, the authority's breaker is checked and the signed XML is sent.
 *  3. The answer decides the next state (`NfeOutcomeService`).
 *
 * With the UF in the SVC, a note that was **never transmitted** (`queued`, or `retry_pending` with
 * `transmitted_at` empty) gets a new key with `tpEmis` 6 or 7 and goes to the SVC; one that may have
 * reached its SEFAZ keeps its key and waits for it (spec 4.2.2).
 *
 * A worker that dies after the send leaves the document `processing`; the redelivered message sees
 * that and hands the document to the reconciliation, which asks the SEFAZ by key and never renumbers.
 * The decrypted certificate lives only inside `process`.
 */
@Injectable()
export class NfeEmitHandler implements OutboxHandler, OnModuleInit {
  readonly type = NFE_EMIT;
  private readonly logger = new Logger(NfeEmitHandler.name);

  constructor(
    private readonly registry: OutboxHandlerRegistry,
    private readonly gateways: FiscalDocumentRegistry,
    @Inject(INfeDocumentRepository)
    private readonly documents: INfeDocumentRepository,
    private readonly companies: CompanyService,
    @Inject(ICompanyNfeSettingsRepository)
    private readonly settingsRepository: ICompanyNfeSettingsRepository,
    private readonly numbering: TypeormNfeNumbering,
    private readonly access: NfeSefazAccess,
    private readonly transitions: NfeTransitionService,
    private readonly outcomes: NfeOutcomeService,
    private readonly breaker: FiscalPortalBreaker,
    private readonly config: ConfigService,
    private readonly contingency: TypeormNfeContingencyStates,
    @Optional() private readonly eventBus?: ApplicationEventBus,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async handle(message: OutboxMessage): Promise<void> {
    const { documentId, tenantId } =
      message.payload as unknown as NfeMessagePayload;
    await this.process(
      documentId,
      tenantId,
      message.environment,
      isLastTry(message, this.config),
    );
  }

  async process(
    documentId: string,
    tenantId: string,
    environment: ExecutionEnvironment,
    lastTry = false,
  ): Promise<void> {
    if (environment === 'live' && !this.access.productionEnabled())
      throw new Error('NF-e em produção ainda não liberada');
    const doc = await this.documents.findById(
      documentId,
      tenantId,
      environment,
    );
    if (!doc) {
      this.logger.warn({ documentId }, 'NF-e not found; message dropped');
      return;
    }
    if (doc.status === 'processing') return this.afterLostWorker(doc);
    if (
      doc.status !== 'queued' &&
      doc.status !== 'retry_pending' &&
      doc.status !== 'contingency_pending'
    )
      return;

    const company = await this.companies.findById(
      doc.companyId,
      tenantId,
      environment,
    );
    const settings = await this.settingsRepository.find(
      doc.companyId,
      tenantId,
    );
    const issuer = nfeIssuerOf(company, settings);
    const uf = issuer.uf;
    const model = doc.toSnapshot().model;
    const tpAmb = this.access.tpAmb(environment);
    const emission = await this.svcEmissionFor(doc, uf, tpAmb);

    let certificate: LoadedCertificate;
    try {
      certificate = await this.access.certificate(
        doc.companyId,
        tenantId,
        environment,
        model,
      );
    } catch (error) {
      // An off-line NFC-e is with the consumer: it waits, whoever has to solve the problem.
      const offline = doc.toSnapshot().tpEmis === 9;
      if (
        error instanceof CertificateReadUnavailableError ||
        (offline && !isCertificateProblem(error))
      ) {
        // This try sent nothing: the message is delivered again, while there are tries left.
        if (!lastTry) throw error;
        return offline
          ? this.keepOffline(doc)
          : this.endWithoutSending(doc, {
              type: 'communication',
              code: CERTIFICATE_NOT_OPENED,
              message:
                'Não conseguimos abrir o certificado digital agora, por uma falha nossa. A nota não foi enviada; envie de novo.',
            });
      }
      const problem = certificateProblemOf(error);
      if (offline) {
        this.askForCertificate(doc, company);
        if (doc.toSnapshot().transmittedAt === null)
          return this.waitForCertificate(doc, problem);
      }
      // No usable certificate: the customer has to fix the company (the credit is refunded).
      return this.endWithoutSending(doc, {
        type: 'configuration',
        ...problem,
      });
    }

    // A retry and an off-line NFC-e (already numbered, keyed and signed) send the very same XML.
    const reuse =
      (doc.status === 'retry_pending' && emission === undefined) ||
      doc.status === 'contingency_pending';
    const started = await this.transitions.apply(keyOf(doc), 'processing', {
      from: ['queued', 'retry_pending', 'contingency_pending'],
      change: async (locked) => {
        // A retry sends the very same signed XML: nothing new is numbered, keyed or signed.
        if (reuse) {
          locked.setAuthority(
            this.access.authorityOf(
              uf,
              model,
              endpointTpEmis(locked.accessKey ?? ''),
            ),
          );
          return;
        }
        locked.setAuthority(
          this.access.authorityOf(uf, model, emission?.tpEmis ?? 1),
        );
        // The key of the attempt that is being replaced stays in the history.
        if (emission && locked.accessKey)
          await this.documents.appendHistory(locked.keyChangeEntry());
        if (locked.number === null) {
          const next = await this.numbering.reserveNext({
            companyId: locked.companyId,
            tenantId,
            environment,
            model,
            series:
              (model === 65
                ? settings?.nfceDefaultSeries
                : settings?.defaultSeries) ?? 1,
          });
          locked.assignNumber(next.series, next.number);
        }
        const { series, number } = locked.toSnapshot();
        const cNf = randomCnf(number as number);
        const issuedAtText = dhEmiFor(uf, new Date());
        const base = NfeXmlBuilder.for(
          draftFromDocument(locked.toSnapshot(), issuer),
        )
          .withNumber(series as number, number as number)
          .withCnf(cNf)
          .withIssuedAt(issuedAtText)
          .withTpAmb(tpAmb)
          .withVerProc(nfeVerProc(this.config))
          .withRespTec(nfeRespTec(this.config))
          .withContingency(
            emission
              ? {
                  tpEmis: emission.tpEmis,
                  dhCont: dhEmiFor(uf, emission.at),
                  xJust: emission.reason,
                }
              : null,
          );
        // The NFC-e carries its QR Code (`infNFeSupl`), built with the key of this very attempt.
        const urls = model === 65 ? nfceUrlsFor(uf, tpAmb) : null;
        const built = (
          urls
            ? base.withSupplement({
                qrCodeBase: urls.qrCode,
                urlChave: urls.urlChave,
              })
            : base
        ).build();
        locked.startAttempt(
          cNf,
          built.accessKey,
          this.access.sign(built.xml, certificate, environment),
          new Date(issuedAtText),
          built.qrCode && built.urlChave
            ? { qrCode: built.qrCode, urlChave: built.urlChave }
            : undefined,
          undefined,
          // An NF-e says where this attempt goes; the NFC-e keeps what it has (off-line or online).
          model === 55 ? (emission ?? null) : undefined,
        );
      },
    });
    // Another worker took it first, or it moved on: nothing left to do here.
    if (!started.applied) return;
    await this.send(started.document, uf, certificate, model);
  }

  private async send(
    doc: NfeDocument,
    uf: Uf,
    certificate: LoadedCertificate,
    model: 55 | 65,
  ): Promise<void> {
    const snapshot = doc.toSnapshot();
    const environment = doc.environment;
    // The authority is the one of the key of this attempt: the SVC for `tpEmis` 6 and 7.
    const tpEmis = endpointTpEmis(snapshot.accessKey ?? '');
    const authority = this.access.breakerAuthority(
      uf,
      environment,
      model,
      tpEmis,
    );
    try {
      await this.breaker.assertAvailable(environment, authority);
    } catch (error) {
      if (error instanceof PortalUnavailableError)
        return this.waitFor(doc, error.retryAt);
      throw error;
    }
    // Proof that this attempt may have reached the SEFAZ, committed before the call (decision 14).
    await this.transitions.touch(keyOf(doc), {
      change: (d) => d.markTransmitted(new Date()),
    });
    const gateway = this.gateways.get<SignedNfe>(gatewayTypeOf(model));
    const ctx = this.access.context(
      uf,
      environment,
      certificate,
      model,
      tpEmis,
    );
    const signed: SignedNfe = {
      accessKey: snapshot.accessKey as string,
      signedXml: snapshot.signedXml as string,
      uf,
    };
    const outcome = await gateway.issuer.issue(signed, ctx);
    const resolution = await this.outcomes.settle(
      doc,
      outcome,
      authority,
      () =>
        gateway.consult.consultByKey(signed.accessKey, ctx) as Promise<
          GatewayOutcome<NfeConsultResult>
        >,
    );
    if (resolution.kind === 'settled') return;
    if (resolution.kind === 'unavailable')
      return this.waitFor(
        doc,
        new Date(Date.now() + (resolution.retryAfterMs ?? RETRY_DELAY_MS)),
      );
    await this.toReconciliation(doc);
  }

  /**
   * Whether this attempt goes through the SVC: the UF is in it and the document was never
   * transmitted. `undefined` means the normal way (also for the NFC-e, which has no SVC).
   */
  private async svcEmissionFor(
    doc: NfeDocument,
    uf: Uf,
    tpAmb: 1 | 2,
  ): Promise<SvcEmission | undefined> {
    const s = doc.toSnapshot();
    if (s.model !== 55) return undefined;
    // `queued` always starts a new attempt (a new key); a retry only while nothing was sent and
    // the key is still the normal one. Anything that may have reached the SEFAZ keeps its key.
    const neverTransmitted =
      doc.status === 'queued' ||
      (doc.status === 'retry_pending' &&
        s.transmittedAt === null &&
        s.tpEmis === 1);
    if (!neverTransmitted) return undefined;
    try {
      const state = await this.contingency.get(uf, tpAmb);
      if (state.mode !== 'svc' || !state.dhCont || !state.xJust)
        return undefined;
      const at = new Date(state.dhCont);
      if (Number.isNaN(at.getTime())) return undefined;
      return {
        tpEmis: UF_TABLE[uf].svc === 'SVCAN' ? 6 : 7,
        at,
        reason: state.xJust,
      };
    } catch (error: unknown) {
      // A state that cannot be read never stops an emission: it goes the normal way.
      this.logger.warn(
        { err: error, uf, documentId: doc.id },
        'SVC state unreadable; emitting normally',
      );
      return undefined;
    }
  }

  /** Nothing was sent: the same attempt waits for the authority and goes out again. */
  private async waitFor(doc: NfeDocument, retryAt: Date): Promise<void> {
    // An off-line NFC-e goes back to the state it came from: it is with the consumer already.
    const offline = doc.toSnapshot().tpEmis === 9;
    await this.transitions.apply(
      keyOf(doc),
      offline ? 'contingency_pending' : 'retry_pending',
      {
        from: ['processing'],
        change: (d) => {
          d.scheduleCheck(retryAt);
          d.recordError({
            type: 'communication',
            code: UNAVAILABLE_CODE,
            message:
              'A SEFAZ está fora do ar; a nota será enviada quando voltar',
          });
        },
        messages: [emitRetryMessage(doc, retryAt)],
      },
    );
  }

  /** The send may have reached the SEFAZ: from now on only a consultation by key can tell. */
  private async toReconciliation(
    doc: NfeDocument,
    error: NfeLastError = {
      type: 'communication',
      code: NO_ANSWER_CODE,
      message:
        'Não houve resposta da SEFAZ; estamos conferindo pela chave, sem reenviar',
    },
  ): Promise<void> {
    const delay = reconciliationDelayMs(1);
    const at = new Date(Date.now() + delay);
    await this.transitions.apply(keyOf(doc), 'reconciliation_required', {
      from: ['processing'],
      change: (d) => {
        d.scheduleCheck(at, 1);
        d.recordError(error);
      },
      messages: [reconcileMessage(doc, 1, at)],
    });
  }

  /** The message came back while the document is `processing`: the previous worker died mid-way. */
  private async afterLostWorker(doc: NfeDocument): Promise<void> {
    this.logger.warn(
      { documentId: doc.id },
      'NF-e left processing by a lost worker; reconciling by key',
    );
    await this.toReconciliation(doc);
  }

  /**
   * This delivery gives up before sending. A note that never left ends `rejected`: it can be sent
   * again and the credit comes back. One that may have reached the SEFAZ is looked up by its key.
   * Another delivery of the same note may be sending it right now: each step only goes ahead from the
   * state this one saw, so it never decides for the other.
   */
  private async endWithoutSending(
    doc: NfeDocument,
    error: NfeLastError,
  ): Promise<void> {
    let mayHaveArrived = false;
    const taken = await this.transitions.apply(keyOf(doc), 'processing', {
      from: [doc.status],
      change: (locked) => {
        // `queued` is a new attempt: what was transmitted before it was already answered.
        mayHaveArrived =
          doc.status !== 'queued' && locked.toSnapshot().transmittedAt !== null;
      },
    });
    if (!taken.applied) return;
    if (mayHaveArrived) return this.toReconciliation(doc, error);
    await this.transitions.apply(keyOf(doc), 'rejected', {
      from: ['processing'],
      change: (d) => d.recordError(error),
    });
  }

  /** Tells the account that a note waits for a certificate. The listener does not repeat itself. */
  private askForCertificate(doc: NfeDocument, company: Company): void {
    // E-mails are for live activity only, like every other account notice.
    if (doc.environment !== 'live') return;
    const { contingencyAt, createdAt } = doc.toSnapshot();
    const waited = Date.now() - (contingencyAt ?? createdAt).getTime();
    if (waited >= CERTIFICATE_REMINDERS_MS) return;
    this.eventBus?.publishBestEffort(
      accountNotice(doc.tenantId, {
        kind: 'certificate-needed',
        companyId: doc.companyId,
        companyName: company.tradeName ?? company.legalName,
      }),
    );
  }

  /**
   * An off-line NFC-e that was never sent and has no certificate to be sent with: it stays
   * `contingency_pending`, with the reason, until there is one (`NfeCertificateResumeListener`).
   */
  private async waitForCertificate(
    doc: NfeDocument,
    problem: CertificateProblem,
  ): Promise<void> {
    const s = doc.toSnapshot();
    const now = new Date();
    const at = offlineCertificateRetryAt(s.contingencyAt ?? s.createdAt, now);
    // Filled under the lock: a note that moved on meanwhile gets no other send.
    const messages: NewOutboxMessage[] = [];
    await this.transitions.touch(keyOf(doc), {
      change: (locked) => {
        if (locked.status !== 'contingency_pending') return;
        locked.recordError({
          type: 'configuration',
          code: problem.code,
          message:
            'A nota já está com o consumidor e ainda não foi enviada à SEFAZ: falta um certificado digital válido da empresa. Envie o certificado e a nota será transmitida.',
        });
        // Another message is already due later: one line of looks is enough.
        const due = locked.toSnapshot().nextCheckAt;
        if (due && due > now) return;
        locked.scheduleCheck(at);
        messages.push(emitRetryMessage(locked, at));
      },
      messages,
    });
  }

  /**
   * An off-line NFC-e that could not be sent for a failure of ours stays `contingency_pending` and is
   * tried again, so the warning of the deadline still goes out. Past the deadline, a person has to look:
   * from `manual_review` a synchronization still sends the same XML.
   */
  private async keepOffline(doc: NfeDocument): Promise<void> {
    const s = doc.toSnapshot();
    const rounds = s.reconcileAttempts + 1;
    const issuedAt = s.contingencyAt ?? s.createdAt;
    const late =
      Date.now() - issuedAt.getTime() >= NFCE_CONTINGENCY_DEADLINE_MS;
    const error = (message: string): NfeLastError => ({
      type: 'communication',
      code: CERTIFICATE_NOT_OPENED,
      message: `Não conseguimos abrir o certificado digital agora, por uma falha nossa. ${message}`,
    });
    if (late && rounds >= MAX_RECONCILE_ATTEMPTS) {
      await this.transitions.apply(keyOf(doc), 'manual_review', {
        from: ['contingency_pending'],
        change: (d) => {
          d.scheduleCheck(null);
          d.recordError(
            error(
              'A nota ainda não foi transmitida; sincronize para enviar de novo.',
            ),
          );
        },
      });
      return;
    }
    const at = new Date(Date.now() + reconciliationDelayMs(rounds));
    // Filled under the lock: a note that moved on meanwhile gets no other send.
    const messages: NewOutboxMessage[] = [];
    await this.transitions.touch(keyOf(doc), {
      change: (locked) => {
        if (locked.status !== 'contingency_pending') return;
        locked.scheduleCheck(at, rounds);
        locked.recordError(error('Vamos transmitir a nota assim que der.'));
        messages.push(emitRetryMessage(locked, at));
      },
      messages,
    });
  }
}
