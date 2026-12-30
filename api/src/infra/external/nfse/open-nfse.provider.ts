import {
  resolveDpsLayout,
  XML_LAYOUT,
  type ConfiguredDpsLayout,
  type DpsLayoutPolicy,
} from '@/modules/invoice/domain/fiscal/dps/dps-layout';
import { wasDpsXmlValidated } from '@/modules/invoice/domain/fiscal/dps/validated-dps-xml';
import { Injectable, Logger, Optional } from '@nestjs/common';
import type {
  MunicipalityAgreementAnswer,
  MunicipalityAgreementPort,
} from '@/modules/company/domain/municipality-agreement';
import { renderInvoicePdf } from '@/modules/invoice/infra/danfse/danfse';
import { ConfigService } from '@nestjs/config';
import { runWithTenant } from '@/infra/persistence/typeorm/tenant-context.storage';
import { requireTenantId } from '@/infra/persistence/typeorm/tenant-scope';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Dispatcher } from 'undici';
import { GovRouteSelector } from '@/modules/portal-reachability/gov-route.selector';
import {
  NfseClient,
  Ambiente,
  TipoAmbiente,
  TipoAmbienteDps,
  buildDpsId,
  buildDpsXml,
  pendingEmissionId,
  ReceitaRejectionError,
  ValidationError,
  NotFoundError,
  HttpStatusError,
  fetchDpsStatus,
  defaultIsTransient,
  JustificativaCancelamento,
  InvalidXmlError,
  buildCancelamentoXml,
  signPedRegEventoXml,
  pendingEventId,
  parseNfseXml,
  type PendingEvent,
  type RetryStore,
  type NfseEmitResult,
  type DpsDryRunResult,
  type NfseQueryResult,
  type NsuQueryResult,
} from 'open-nfse';
import { ConcurrentInvoiceTransitionError } from '@/modules/invoice/domain/errors';
import { InvoiceOrmEntity } from '@/modules/invoice/infra/invoice.orm-entity';
import type {
  FiscalProvider,
  FiscalIssueResult,
  FiscalQueryResult,
  IIssuePayload,
  ICancelPayload,
  FiscalCancelResult,
  FiscalCancellationReason,
  StoredDps,
} from './nfse-fiscal-provider';
import { issueParams, type SefinEnvironment } from './issue-params';
import {
  DPS_NUMBER_ALREADY_USED,
  explainRejection,
  rejectionCode,
} from './rejection-guidance';
import { failureMessage, neverConnected } from './connection-failure';
import { sefinRefusalFacts, type SefinRefusalFacts } from './sefin-refusal';
import { GovRateLimiter } from './gov-rate-limiter';
import { ParsedCertificateCache } from './parsed-certificate.cache';

const CANCELLATION_REASON: Record<
  FiscalCancellationReason,
  JustificativaCancelamento
> = {
  issue_error: JustificativaCancelamento.ErroEmissao,
  service_not_provided: JustificativaCancelamento.ServicoNaoPrestado,
  other: JustificativaCancelamento.Outros,
};

/** The portal says the DPS id is malformed (400, E2400): the form of the id is wrong, not the DPS. */
function isMalformedDpsId(error: unknown): boolean {
  return (
    error instanceof HttpStatusError &&
    error.status === 400 &&
    (error.body ?? '').includes('E2400')
  );
}

/** The Sefin says the DPS number already became an NFS-e (E0014), alone or among other errors. */
function saysDpsNumberIsUsed(facts: SefinRefusalFacts): boolean {
  return facts.errors.some(
    (e) => e.codigo && rejectionCode(e.codigo) === DPS_NUMBER_ALREADY_USED,
  );
}

/**
 * The Sefin read this DPS and refused it, so it did not become a note. Anything else (an answer that
 * could not be read, a conflict, a timeout) leaves the result unknown even on the first send.
 */
function isClearRefusal(error: unknown, facts: SefinRefusalFacts): boolean {
  if (error instanceof ReceitaRejectionError)
    return facts.errors.some((e) => e.codigo && e.codigo !== 'UNKNOWN');
  return (
    error instanceof HttpStatusError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 409
  );
}

/**
 * The cancellation event kept on the invoice. `notRegistered` is written only when the last answer
 * proves that no send so far reached the portal's records; without it the event may be registered.
 */
type StoredCancellation = Exclude<PendingEvent, { kind: 'emission' }> & {
  notRegistered?: boolean;
};

const CANCELLATION_EVENT = '101101';
/** The portal's own "this event is already registered for this note" (same key and type of event). */
const EVENT_ALREADY_REGISTERED = ['E0802', 'E1805'];
/** The note has some event that does not allow this one: it may be the very cancellation. */
const EVENT_NOT_ALLOWED_BY_ANOTHER = 'E0840';
/** The portal's lookup may lag behind a send: "no event" only counts this long after the last one. */
const EVENT_LOOKUP_SAFE_AGE_MS = 3_600_000;

/** What a failed send of the cancellation event proves about it. */
type CancellationFailure =
  /** Registered already, whoever sent it. */
  | 'registered'
  /** Read and refused: this send registered nothing and another would be refused too. */
  | 'refused'
  /** Did not get in (no connection, throttled, blocked before the portal read it): may be sent again. */
  | 'not_registered'
  | 'unknown';

function cancellationFailure(error: unknown): CancellationFailure {
  const facts = sefinRefusalFacts(error);
  const codes = facts.errors.flatMap((e) =>
    e.codigo && e.codigo !== 'UNKNOWN' ? [rejectionCode(e.codigo)] : [],
  );
  if (codes.some((code) => EVENT_ALREADY_REGISTERED.includes(code)))
    return 'registered';
  if (error instanceof ReceitaRejectionError) {
    if (codes.length === 0) return 'unknown';
    return defaultIsTransient(error) ? 'not_registered' : 'refused';
  }
  // Raised by our own checks before sending, except this one, which is the portal's answer unread.
  if (error instanceof ValidationError)
    return error instanceof InvalidXmlError ? 'unknown' : 'refused';
  if (isClearRefusal(error, facts) || neverConnected(error))
    return 'not_registered';
  return 'unknown';
}

/** The signed DPS kept on the invoice; `resentAt` marks that it was sent again after the first send. */
type StoredEvent = PendingEvent & { resentAt?: Date };

/** `first` claims the invoice for the first send of a DPS number; see `store`. */
type InvoiceDpsStore = RetryStore & {
  save(entry: PendingEvent, first?: boolean): Promise<void>;
};

/**
 * The stored DPS carries a number the invoice no longer has: the invoice only takes a new number
 * after the government settled the old one, so the old DPS is neither looked up nor sent again.
 */
function isOfAnotherNumber(
  pending: PendingEvent | undefined,
  payload: Pick<IIssuePayload, 'number' | 'serie'>,
): boolean {
  if (pending?.kind !== 'emission') return false;
  const { serie, nDPS } = pending as Partial<typeof pending>;
  if (serie === undefined || nDPS === undefined) return false;
  return Number(nDPS) !== payload.number || serie !== payload.serie;
}

@Injectable()
export class OpenNfseProvider
  implements FiscalProvider, MunicipalityAgreementPort
{
  private readonly logger = new Logger(OpenNfseProvider.name);
  /** `NFSE_SEFIN_ENVIRONMENT=restricted` forces every invoice, live included, to the homologation Sefin. */
  private readonly homologationOnly: boolean;
  private readonly configuredLayout: ConfiguredDpsLayout;
  private readonly layoutPolicy: DpsLayoutPolicy;
  /** Sefin environments whose DPS lookup takes the 42 digits without the "DPS" prefix (see `dpsStatus`). */
  private readonly dpsIdWithoutPrefix = new Set<SefinEnvironment>();
  /** Opened A1 certificates, kept in memory only (see `ParsedCertificateCache`). */
  private readonly certificates = new ParsedCertificateCache();

  constructor(
    @InjectDataSource() private readonly database: DataSource,
    config: ConfigService,
    /** Backup route: absent (tests) means every government call goes direct. */
    @Optional() private readonly routes?: GovRouteSelector,
    @Optional() private readonly limiter?: GovRateLimiter,
  ) {
    this.homologationOnly =
      config.get<SefinEnvironment>('NFSE_SEFIN_ENVIRONMENT') === 'restricted';
    this.configuredLayout =
      config.get<ConfiguredDpsLayout>('rtc.dpsLayout') ?? 'rtc-v1.01';
    this.layoutPolicy = {
      cutoverAt: config.get<string>('rtc.nt009CutoverAt'),
    };
    if (this.homologationOnly) {
      this.logger.warn(
        'NFSE_SEFIN_ENVIRONMENT=restricted: live invoices go to the Sefin Produção Restrita (homologation), not to production.',
      );
    }
  }

  /** Test invoices always go to the Produção Restrita; live ones go to production unless homologation-only. */
  private sefinFor(environment: 'test' | 'live'): SefinEnvironment {
    return environment === 'test' || this.homologationOnly
      ? 'restricted'
      : 'production';
  }

  /**
   * One call to a government host, behind the shared rate limit. `sefin` serves issue, cancel and
   * the DPS/note lookups; `adn` serves the portal feed and the municipal parameters. A 429 (or a
   * 503 with Retry-After) pauses the host for every replica.
   */
  private async gov<T>(
    environment: 'test' | 'live',
    host: 'sefin' | 'adn',
    call: () => Promise<T>,
  ): Promise<T> {
    if (!this.limiter) return call();
    const key = `${host}:${this.sefinFor(environment)}`;
    await this.limiter.acquire(key);
    try {
      return await call();
    } catch (error) {
      await this.limiter.noteError(key, error);
      throw error;
    }
  }

  /** `replayPendingEvents` answers with the error instead of throwing it: the pause must still happen. */
  private async noteReplayError(
    environment: 'test' | 'live',
    result: { status: string; error?: unknown } | undefined,
  ): Promise<void> {
    if (result?.error)
      await this.limiter?.noteError(
        `sefin:${this.sefinFor(environment)}`,
        result.error,
      );
  }

  private ambienteFor(environment: 'test' | 'live'): Ambiente {
    return this.sefinFor(environment) === 'restricted'
      ? Ambiente.ProducaoRestrita
      : Ambiente.Producao;
  }

  /** The `tpAmb` of an event: the same as the Sefin that receives it (1 production, 2 Produção Restrita). */
  private tpAmbFor(environment: 'test' | 'live'): TipoAmbienteDps {
    return this.sefinFor(environment) === 'production'
      ? TipoAmbienteDps.Producao
      : TipoAmbienteDps.Homologacao;
  }

  /**
   * The DPS of an invoice is written before every send, and each write is one atomic UPDATE that
   * only lands while the invoice is unsettled and still has this number. The first one (`first`)
   * needs the slot free of a DPS of the same number, so one attempt only is ever the first sender;
   * the others need the very same DPS to be there. When it does not land, another attempt owns the
   * invoice: nothing is sent.
   */
  private store(
    payload: Pick<
      IIssuePayload,
      'invoiceId' | 'tenantId' | 'environment' | 'number'
    >,
  ): InvoiceDpsStore {
    const tenantId = payload.tenantId!;
    requireTenantId(tenantId);
    const repo = this.database.getRepository(InvoiceOrmEntity);
    const identity = {
      id: payload.invoiceId!,
      tenantId: payload.tenantId!,
      environment: payload.environment,
    };
    return {
      save: async (entry: PendingEvent, first = false) =>
        runWithTenant(tenantId, async () => {
          let where =
            'id = :id AND tenant_id = :tenantId AND environment = :environment';
          let params: Record<string, unknown> = identity;
          if (entry.kind === 'emission') {
            where += ` AND status NOT IN ('authorized', 'rejected', 'failed', 'cancelling', 'cancelled') AND (dps_number IS NULL OR dps_number = :number) AND ${
              first
                ? "(pending_emission IS NULL OR pending_emission->>'nDPS' <> :nDPS OR pending_emission->>'serie' <> :serie)"
                : "pending_emission->>'id' = :pendingId"
            }`;
            params = {
              ...identity,
              number: payload.number ?? Number(entry.nDPS),
              ...(first
                ? { nDPS: entry.nDPS, serie: entry.serie }
                : { pendingId: entry.id }),
            };
          }
          // The event of a cancellation belongs to an invoice still being cancelled.
          else where += " AND status = 'cancelling'";
          const written = await repo
            .createQueryBuilder()
            .update()
            .set({
              pendingEmission: () => 'CAST(:pending AS jsonb)',
              dpsId: entry.kind === 'emission' ? entry.idDps : undefined,
            })
            .where(where, params)
            .setParameter('pending', JSON.stringify(entry))
            .execute();
          if (written?.affected === 0)
            throw new ConcurrentInvoiceTransitionError(identity.id);
        }),
      list: async () =>
        runWithTenant(tenantId, async () => {
          const row = await repo
            .createQueryBuilder('i')
            .addSelect('i.pendingEmission')
            .where(
              'i.id = :id AND i.tenant_id = :tenantId AND i.environment = :environment',
              identity,
            )
            .getOneOrFail();
          if (!row.pendingEmission) return [];
          const entry = row.pendingEmission as unknown as PendingEvent;
          return [
            {
              ...entry,
              firstAttemptAt: new Date(entry.firstAttemptAt),
              lastAttemptAt: new Date(entry.lastAttemptAt),
              ...(entry.notBefore
                ? { notBefore: new Date(entry.notBefore) }
                : {}),
            },
          ];
        }),
      // Keep signed XML until the fiscal result is committed, including across a crash.
      delete: async () => {},
    };
  }
  /**
   * The backup route for this call: a CONNECT-proxy dispatcher while our network cannot reach the
   * government, `undefined` (direct) otherwise. The client keeps mTLS end to end through the tunnel.
   */
  private async routeFor(
    payload: Pick<
      IIssuePayload,
      'environment' | 'pfxBuffer' | 'p12Password' | 'tenantId'
    >,
  ): Promise<Dispatcher | undefined> {
    if (!this.routes || !(await this.routes.useProxy())) return undefined;
    try {
      const host =
        this.sefinFor(payload.environment) === 'restricted'
          ? 'sefin.producaorestrita.nfse.gov.br'
          : 'sefin.nfse.gov.br';
      const pem = await this.certificates.get(
        payload.tenantId,
        payload.pfxBuffer,
        payload.p12Password,
      );
      return await this.routes.dispatcherFor(host, 'nfse', pem);
    } catch {
      return undefined;
    }
  }

  private client(
    payload: Pick<
      IIssuePayload,
      'environment' | 'pfxBuffer' | 'p12Password' | 'tenantId'
    >,
    retryStore?: RetryStore,
    at: Date = new Date(),
    dispatcher?: Dispatcher,
  ): NfseClient {
    return new NfseClient({
      ambiente: this.ambienteFor(payload.environment),
      // The client opens the certificate once per note; the cache makes that a lookup.
      certificado: this.certificates.provider(
        payload.tenantId,
        payload.pfxBuffer,
        payload.p12Password,
      ),
      retryStore,
      // Every endpoint of the client is Sefin/ADN, so the proxy only ever sees allowlisted hosts.
      ...(dispatcher ? { dispatcher } : {}),
      dpsLayout: this.xmlLayoutFor(payload.environment, at),
    });
  }

  private xmlLayoutFor(
    environment: 'test' | 'live',
    at: Date,
  ): 'v1.01' | 'nt009-r1' {
    return XML_LAYOUT[
      resolveDpsLayout({
        ...this.layoutPolicy,
        configured: this.configuredLayout,
        sefinEnvironment: this.sefinFor(environment),
        at,
      })
    ];
  }
  /** Municipality agreement with the Sefin (`consultarConvenio`). Always fresh: the caller stores the answer. */
  async lookup(input: {
    municipalityCode: string;
    environment: 'test' | 'live';
    pfxBuffer: Buffer;
    password: string;
  }): Promise<MunicipalityAgreementAnswer> {
    const route = {
      environment: input.environment,
      pfxBuffer: input.pfxBuffer,
      p12Password: input.password,
    };
    const client = this.client(
      route,
      undefined,
      undefined,
      await this.routeFor(route),
    );
    try {
      const result = await this.gov(input.environment, 'adn', () =>
        client.consultarConvenio(input.municipalityCode, {
          useCache: false,
        }),
      );
      const agreement = result.parametrosConvenio;
      if (!agreement)
        return {
          municipalityCode: input.municipalityCode,
          found: false,
          ...(result.mensagem ? { message: result.mensagem } : {}),
        };
      return {
        municipalityCode: input.municipalityCode,
        found: true,
        agreementType: agreement.tipoConvenio,
        nationalEnvironment: agreement.aderenteAmbienteNacional,
        nationalIssuer: agreement.aderenteEmissorNacional,
        rfbStandardIssuance: agreement.situacaoEmissaoPadraoContribuintesRFB,
        ...(result.mensagem ? { message: result.mensagem } : {}),
      };
    } finally {
      await client.close();
    }
  }

  private result(result: NfseEmitResult | NfseQueryResult): FiscalIssueResult {
    return {
      success: true,
      accessKey: result.chaveAcesso,
      nfseNumber: Number(result.nfse.infNFSe.nNFSe),
      xmlAuthorized: result.xmlNfse,
      requiresReconciliation: false,
    };
  }
  /**
   * Event 101101. The pending_emission slot (free once authorized) holds the signed event from
   * before the first send, so a send whose answer was lost is never mistaken for one not made.
   * After such a send only the portal settles it: a refusal of a later send is not enough.
   */
  async cancel(payload: ICancelPayload): Promise<FiscalCancelResult> {
    const store = this.store(payload);
    const client = this.client(
      payload,
      store,
      undefined,
      await this.routeFor(payload),
    );
    try {
      const [pending] = await store.list();
      if (pending?.kind === 'cancelamento_simples')
        return await this.resendCancellation(payload, client, store, pending);
      let sending: StoredCancellation | undefined;
      try {
        const event = await this.prepareCancellation(payload);
        const result = await this.gov(
          payload.environment,
          'sefin',
          async () => {
            await store.save(event);
            sending = event;
            return client.cancelar({
              ...this.cancellationParams(payload),
              retryStore: store,
            });
          },
        );
        if (result.status === 'ok') return { status: 'cancelled' };
        await this.noteReplayError(payload.environment, result);
        if (cancellationFailure(result.error) === 'not_registered')
          await this.markNotRegistered(store, sending!);
        return {
          status: 'pending',
          errorMessage: failureMessage(result.error),
        };
      } catch (error) {
        if (!sending && !(error instanceof ValidationError)) throw error;
        return await this.settleFirstSend(store, sending, error);
      }
    } finally {
      await client.close();
    }
  }

  /** Whether a cancellation event of this invoice may be registered at the portal. */
  async cancellationMayBeRegistered(
    payload: Pick<ICancelPayload, 'invoiceId' | 'tenantId' | 'environment'>,
  ): Promise<boolean> {
    const [pending] = await this.store(payload).list();
    return (
      pending?.kind === 'cancelamento_simples' &&
      (pending as StoredCancellation).notRegistered !== true
    );
  }

  private cancellationParams(payload: ICancelPayload) {
    return {
      chaveAcesso: payload.accessKey,
      autor:
        'cpf' in payload.eventAuthor
          ? { CPF: payload.eventAuthor.cpf }
          : { CNPJ: payload.eventAuthor.cnpj },
      cMotivo: CANCELLATION_REASON[payload.reason],
      xMotivo: payload.description,
      // The library defaults the event's tpAmb to 2: a production note's event must say 1 (E0803).
      tpAmb: this.tpAmbFor(payload.environment),
    };
  }

  private async prepareCancellation(
    payload: ICancelPayload,
  ): Promise<StoredCancellation> {
    const certificate = await this.openCertificate(payload);
    const params = this.cancellationParams(payload);
    const now = new Date();
    return {
      kind: 'cancelamento_simples',
      id: pendingEventId(
        payload.accessKey,
        CANCELLATION_EVENT,
        'cancelamento_simples',
      ),
      chaveNfse: payload.accessKey,
      tipoEvento: CANCELLATION_EVENT,
      cMotivo: params.cMotivo,
      xMotivo: params.xMotivo,
      xmlAssinado: signPedRegEventoXml(
        buildCancelamentoXml(params, {
          layout: this.xmlLayoutFor(payload.environment, now),
        }),
        certificate,
      ),
      firstAttemptAt: now,
      lastAttemptAt: now,
      attempts: 1,
      lastError: {
        message: 'Prepared before fiscal submission',
        errorName: 'Prepared',
        transient: true,
      },
    };
  }

  private openCertificate(payload: ICancelPayload) {
    return this.certificates.get(
      payload.tenantId,
      payload.pfxBuffer,
      payload.p12Password,
    );
  }

  /** Every send so far is known not to have been registered. Keeps what the library stored (`notBefore`). */
  private async markNotRegistered(
    store: RetryStore,
    sent: StoredCancellation,
  ): Promise<void> {
    const [current] = await store.list();
    await store.save({
      ...(current?.kind === 'cancelamento_simples' ? current : sent),
      notRegistered: true,
    } as StoredCancellation);
  }

  /** The error of a send with no unanswered one before it. */
  private async settleFirstSend(
    store: RetryStore,
    sent: StoredCancellation | undefined,
    error: unknown,
  ): Promise<FiscalCancelResult> {
    const failure = cancellationFailure(error);
    if (failure === 'registered') return { status: 'cancelled' };
    if (failure === 'refused') return this.cancelRejection(error as Error);
    if (failure === 'not_registered' && sent)
      await this.markNotRegistered(store, sent);
    throw error;
  }

  private async resendCancellation(
    payload: ICancelPayload,
    client: NfseClient,
    store: RetryStore,
    pending: StoredCancellation,
  ): Promise<FiscalCancelResult> {
    if (pending.notBefore && pending.notBefore > new Date())
      return {
        status: 'pending',
        errorMessage: 'Awaiting fiscal retry window',
      };
    const { notRegistered, ...event } = pending;
    // Fails here, before anything is marked as sent, when the certificate cannot be opened.
    await this.openCertificate(payload);
    const [replayed] = await this.gov(
      payload.environment,
      'sefin',
      async () => {
        // From here until the answer, this send may be registered.
        await store.save({ ...event, lastAttemptAt: new Date() });
        return client.replayPendingEvents(store);
      },
    );
    await this.noteReplayError(payload.environment, replayed);
    if (replayed?.status === 'success') return { status: 'cancelled' };
    if (
      replayed?.status !== 'failed_permanent' &&
      replayed?.status !== 'still_pending'
    )
      return {
        status: 'pending',
        errorMessage: 'Awaiting fiscal retry window',
      };

    const { error } = replayed;
    const failure = cancellationFailure(error);
    if (failure === 'registered') return { status: 'cancelled' };
    if (replayed.status === 'still_pending') {
      if (notRegistered && failure === 'not_registered')
        await this.markNotRegistered(store, event);
      return { status: 'pending', errorMessage: failureMessage(error) };
    }
    if (notRegistered) return this.settleFirstSend(store, event, error);
    // This send was not registered, so the time that counts is still that of the unanswered one.
    if (failure !== 'unknown') await store.save(event);
    if (failure !== 'refused')
      return { status: 'pending', errorMessage: failureMessage(error) };
    return this.settleRefusalByPortal(payload, client, event, error);
  }

  /**
   * An earlier send had no answer and this one was refused. The portal says which one holds: the
   * event is there (cancelled) or, long enough after the unanswered send, it is not (refused).
   */
  private async settleRefusalByPortal(
    payload: ICancelPayload,
    client: NfseClient,
    event: StoredCancellation,
    refusal: Error,
  ): Promise<FiscalCancelResult> {
    const pending: FiscalCancelResult = {
      status: 'pending',
      errorMessage: failureMessage(refusal),
    };
    let registered: boolean;
    try {
      registered = await this.hasCancellationEvent(payload, client);
    } catch (error) {
      this.logger.warn(
        { invoiceId: payload.invoiceId, reason: failureMessage(error) },
        'Could not look up the cancellation event at the portal',
      );
      return pending;
    }
    if (registered) return { status: 'cancelled' };
    const age = Date.now() - event.lastAttemptAt.getTime();
    const blockedByAnother = sefinRefusalFacts(refusal).errors.some(
      (e) =>
        e.codigo && rejectionCode(e.codigo) === EVENT_NOT_ALLOWED_BY_ANOTHER,
    );
    return age < EVENT_LOOKUP_SAFE_AGE_MS || blockedByAnother
      ? pending
      : this.cancelRejection(refusal);
  }

  /** `GET /nfse/{key}/eventos/101101/1`. Any answer that is neither the event nor the portal's own 404 throws. */
  private async hasCancellationEvent(
    payload: ICancelPayload,
    client: NfseClient,
  ): Promise<boolean> {
    const { sefin } = await (
      client as unknown as {
        ensureState(): Promise<{ sefin: { get<T>(path: string): Promise<T> } }>;
      }
    ).ensureState();
    try {
      const body = await this.gov(payload.environment, 'sefin', () =>
        sefin.get<{ eventoXmlGZipB64?: unknown } | undefined>(
          `/nfse/${payload.accessKey}/eventos/${CANCELLATION_EVENT}/1`,
        ),
      );
      if (typeof body?.eventoXmlGZipB64 === 'string') return true;
      throw new Error('Unexpected answer to the event lookup');
    } catch (error) {
      if (
        error instanceof NotFoundError &&
        sefinRefusalFacts(error).sefinResponse
      )
        return false;
      throw error;
    }
  }

  private cancelRejection(error: Error): FiscalCancelResult {
    return {
      status: 'rejected',
      errorCode:
        error instanceof ReceitaRejectionError
          ? error.codigo
          : 'INVALID_FISCAL_INPUT',
      errorMessage: error.message,
      refusal: sefinRefusalFacts(error),
    };
  }

  /**
   * Signs the DPS WITHOUT transmitting it and returns the pending emission to
   * persist before the first POST. A `preparedDps` (RTC layout, built by the
   * DpsBuilder) goes through `emitirDpsPronta`; the legacy payload keeps the
   * `emitir` dry-run. Both reach `replayPendingEvents` through the same
   * RetryStore, so timeout/429 handling and idempotency are identical.
   */
  private async prepareEmission(
    client: NfseClient,
    payload: IIssuePayload,
  ): Promise<PendingEvent> {
    const prepared = payload.preparedDps;
    let signed: DpsDryRunResult;
    let idDps: string;
    if (prepared) {
      // The DpsBuilder just validated this exact XML; the XSD (the costliest step of an emission)
      // is skipped only when the bytes and the layout are the ones it validated.
      // The layout is the one the Sefin takes when the DPS is sent, not the one in force on dhEmi.
      const xmlLayout = this.xmlLayoutFor(payload.environment, new Date());
      const alreadyValidated = wasDpsXmlValidated(
        buildDpsXml(prepared, { layout: xmlLayout }),
        xmlLayout,
      );
      signed = await client.emitirDpsPronta(prepared, {
        dryRun: true,
        ...(alreadyValidated ? { skipValidation: true } : {}),
      });
      idDps = prepared.infDPS.Id;
    } else {
      signed = await client.emitir({
        ...issueParams(payload, this.sefinFor(payload.environment)),
        nDPS: String(payload.number),
        dryRun: true,
      });
      idDps = buildDpsId({
        cLocEmi: payload.emitente.codMunicipio,
        tipoInsc: 'CNPJ',
        inscricaoFederal: payload.emitente.cnpj,
        serie: payload.serie,
        nDPS: String(payload.number),
      });
    }
    if (!('dryRun' in signed) || !signed.dryRun)
      throw new Error('Expected signed DPS preview');
    const now = new Date();
    return {
      kind: 'emission',
      id: pendingEmissionId(idDps),
      idDps,
      xmlAssinado: signed.xmlDpsAssinado,
      emitenteCnpj: payload.emitente.cnpj,
      serie: payload.serie,
      nDPS: String(payload.number),
      firstAttemptAt: now,
      lastAttemptAt: now,
      lastError: {
        message: 'Prepared before fiscal submission',
        errorName: 'Prepared',
        transient: true,
      },
    };
  }
  async issue(payload: IIssuePayload): Promise<FiscalIssueResult> {
    if (!payload.invoiceId || !payload.tenantId || !payload.number)
      throw new Error('Persistent invoice/DPS identity is required');
    payload = { ...payload, issuedAt: payload.issuedAt ?? new Date() };
    const store = this.store(payload);
    // The client takes the layout of the moment the DPS is sent: a note dated 31/12 that goes out
    // after the cutover must leave in the new layout (dhEmi keeps the original date).
    const client = this.client(
      payload,
      store,
      new Date(),
      await this.routeFor(payload),
    );
    // The DPS is stored before its first POST and kept until the invoice settles, so one found
    // here may already have been sent (lost answer, or the process stopped in between).
    let mayHaveBeenSent = true;
    try {
      let pending: PendingEvent | undefined = (await store.list())[0];
      if (isOfAnotherNumber(pending, payload)) pending = undefined;
      mayHaveBeenSent = pending !== undefined;
      if (pending?.kind === 'emission') {
        const { idDps } = pending;
        try {
          const status = await this.dpsStatus(
            client,
            idDps,
            payload.environment,
          );
          return this.result(
            await this.gov(payload.environment, 'sefin', () =>
              client.fetchByChave(status.chaveAcesso),
            ),
          );
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
      }
      if (!pending) {
        pending = await this.prepareEmission(client, payload);
        await store.save(pending, true);
      } else if (!pending.notBefore || pending.notBefore <= new Date()) {
        const now = new Date();
        const resent: StoredEvent = {
          ...pending,
          lastAttemptAt: now,
          resentAt: now,
        };
        await store.save(resent);
      }
      let [replayed] = await this.gov(payload.environment, 'sefin', () =>
        client.replayPendingEvents(store),
      );
      if (replayed?.status === 'layout_mismatch') {
        // The stored DPS was signed in another layout (a retry that crossed the 01/01/2027 cutover).
        // The Sefin lookup above already said the note does not exist, so the DPS is rebuilt from
        // the invoice in the layout in force now. Same Id (same CNPJ, series and number): the
        // numbering does not move, and the pending is overwritten, never sent in the old layout.
        this.logger.warn(
          `Pending DPS ${replayed.pending.idDps} was signed in layout ${replayed.versaoGuardada}; rebuilding it in ${replayed.versaoVigente}`,
        );
        const sentId = replayed.pending.idDps;
        pending = await this.prepareEmission(client, payload);
        // The company data changed since: another Id would be another note for the same sale.
        if (pending.kind !== 'emission' || pending.idDps !== sentId)
          return {
            success: false,
            requiresReconciliation: true,
            errorMessage:
              'The DPS sent before cannot be rebuilt with the same Id',
          };
        await store.save(pending);
        [replayed] = await this.gov(payload.environment, 'sefin', () =>
          client.replayPendingEvents(store),
        );
        if (replayed?.status === 'layout_mismatch')
          return {
            success: false,
            requiresReconciliation: true,
            errorMessage: `Pending DPS layout ${replayed.versaoGuardada} does not match the current ${replayed.versaoVigente}`,
          };
      }
      await this.noteReplayError(payload.environment, replayed);
      if (replayed?.status === 'success_emission')
        return this.result(replayed.emission);
      if (replayed?.status === 'failed_permanent') {
        const refusal = sefinRefusalFacts(replayed.error);
        const numberUsed = saysDpsNumberIsUsed(refusal);
        // Another attempt may have sent the same DPS while this first send waited for its answer.
        const [stored] = (await store.list()) as StoredEvent[];
        const contested =
          mayHaveBeenSent ||
          !stored ||
          stored.resentAt !== undefined ||
          stored.id !== replayed.id;
        return {
          success: false,
          // Only a clear refusal of the first send says the note does not exist. After any other
          // send, whatever this answer says, only the portal can tell.
          requiresReconciliation:
            contested || !isClearRefusal(replayed.error, refusal),
          errorCode: numberUsed ? DPS_NUMBER_ALREADY_USED : 'FISCAL_REJECTED',
          errorMessage: explainRejection(replayed.error.message),
          refusal,
        };
      }
      return {
        success: false,
        requiresReconciliation: true,
        errorMessage:
          replayed?.status === 'still_pending'
            ? failureMessage(replayed.error)
            : 'Awaiting fiscal retry window',
      };
    } catch (error) {
      if (
        error instanceof ReceitaRejectionError ||
        error instanceof ValidationError
      )
        return {
          success: false,
          requiresReconciliation: mayHaveBeenSent,
          errorCode:
            error instanceof ReceitaRejectionError
              ? rejectionCode(error.codigo)
              : 'INVALID_FISCAL_INPUT',
          errorMessage: explainRejection(error.message),
          refusal: sefinRefusalFacts(error),
        };
      throw error;
    } finally {
      await client.close();
    }
  }
  /**
   * One page of the portal's per-CNPJ feed (`fetchByNsu`), read with the company's certificate.
   * `test` reads the Produção Restrita; `live` reads production unless homologation-only is set.
   */
  async fetchPortalDocuments(
    credentials: Pick<IIssuePayload, 'pfxBuffer' | 'p12Password'>,
    environment: 'test' | 'live',
    lastNsu: number,
    cnpjConsulta?: string,
  ): Promise<NsuQueryResult> {
    const client = this.client(
      { ...credentials, environment },
      undefined,
      undefined,
      await this.routeFor({ ...credentials, environment }),
    );
    try {
      return await this.gov(environment, 'adn', () =>
        client.fetchByNsu({
          ultimoNsu: lastNsu,
          ...(cnpjConsulta ? { cnpjConsulta } : {}),
        }),
      );
    } finally {
      await client.close();
    }
  }

  async queryByAccessKey(
    key: string,
    environment: 'test' | 'live',
    credentials?: IIssuePayload,
  ): Promise<FiscalQueryResult> {
    if (!credentials) throw new Error('Certificate credentials are required');
    const client = this.client(
      { ...credentials, environment },
      undefined,
      undefined,
      await this.routeFor({ ...credentials, environment }),
    );
    try {
      return {
        ...this.result(
          await this.gov(environment, 'sefin', () => client.fetchByChave(key)),
        ),
        status: 'authorized',
      };
    } catch (error) {
      if (error instanceof NotFoundError) return { status: 'not_found' };
      throw error;
    } finally {
      await client.close();
    }
  }
  /**
   * The DPS lookup (`GET /dps/{id}`). The Sefin of the Produção Restrita (1.6.0) refuses the id with
   * the "DPS" prefix (400 E2400 "O ID da DPS deve conter 42 números") and wants only the 42 digits,
   * while the production one may still take the prefix. The form that works is remembered per
   * environment; when the portal answers E2400 the other form is asked once. Nothing is guessed:
   * a 404 still means "no note" and any other failure is raised as before.
   */
  private async dpsStatus(
    client: NfseClient,
    idDps: string,
    environment: 'test' | 'live',
  ) {
    const sefin = this.sefinFor(environment);
    const digitsFirst = this.dpsIdWithoutPrefix.has(sefin);
    const ask = (digits: boolean) =>
      this.gov(environment, 'sefin', () =>
        digits
          ? this.fetchDpsStatusDigits(client, idDps)
          : client.fetchDpsStatus(idDps),
      );
    try {
      return await ask(digitsFirst);
    } catch (error) {
      if (!isMalformedDpsId(error)) throw error;
    }
    const status = await ask(!digitsFirst);
    if (digitsFirst) this.dpsIdWithoutPrefix.delete(sefin);
    else this.dpsIdWithoutPrefix.add(sefin);
    return status;
  }

  /** Same lookup with the 42 digits only (the lib's own client always sends the "DPS" prefix). */
  private async fetchDpsStatusDigits(client: NfseClient, idDps: string) {
    const { sefin } = await (
      client as unknown as {
        ensureState(): Promise<{ sefin: { get<T>(path: string): Promise<T> } }>;
      }
    ).ensureState();
    return fetchDpsStatus(
      {
        get: <T>(path: string) =>
          sefin.get<T>(path.replace('/dps/DPS', '/dps/')),
      } as never,
      idDps,
    );
  }

  async storedDps(
    payload: Pick<
      IIssuePayload,
      'invoiceId' | 'tenantId' | 'environment' | 'number' | 'serie'
    >,
  ): Promise<StoredDps | null> {
    const [pending] = await this.store(payload).list();
    if (pending?.kind !== 'emission' || isOfAnotherNumber(pending, payload))
      return null;
    return { idDps: pending.idDps, lastSentAt: pending.lastAttemptAt };
  }

  async queryByDps(
    idDps: string,
    credentials: IIssuePayload,
  ): Promise<FiscalQueryResult> {
    const client = this.client(
      credentials,
      undefined,
      undefined,
      await this.routeFor(credentials),
    );
    try {
      const status = await this.dpsStatus(
        client,
        idDps,
        credentials.environment,
      );
      const note = await this.gov(credentials.environment, 'sefin', () =>
        client.fetchByChave(status.chaveAcesso),
      );
      this.warnOnForeignEnvironment(
        credentials.environment,
        idDps,
        status,
        note,
      );
      return { ...this.result(note), status: 'authorized' };
    } catch (error) {
      if (error instanceof NotFoundError) return { status: 'not_found' };
      throw error;
    } finally {
      await client.close();
    }
  }
  /**
   * The portal says which environment a note belongs to. When it disagrees with the one we asked
   * (endpoint), log it with both sides so the cause can be traced; the workflow also refuses the note.
   */
  private warnOnForeignEnvironment(
    environment: 'test' | 'live',
    idDps: string,
    status: { tipoAmbiente: TipoAmbiente },
    note: { tipoAmbiente: TipoAmbiente; chaveAcesso: string },
  ): void {
    const asked =
      this.ambienteFor(environment) === Ambiente.Producao
        ? TipoAmbiente.Producao
        : TipoAmbiente.Homologacao;
    if (status.tipoAmbiente === asked && note.tipoAmbiente === asked) return;
    this.logger.warn(
      {
        idDps,
        invoiceEnvironment: environment,
        askedAmbiente: this.ambienteFor(environment),
        dpsStatusTipoAmbiente: status.tipoAmbiente,
        noteTipoAmbiente: note.tipoAmbiente,
        accessKey: note.chaveAcesso,
      },
      'The portal answered with a note of another environment than the one asked',
    );
  }
  async retrievePdf(
    key: string,
    environment: 'test' | 'live',
    credentials?: IIssuePayload,
  ): Promise<Buffer> {
    const result = await this.queryByAccessKey(key, environment, credentials);
    if (!result.xmlAuthorized) throw new Error('Invoice not found');
    return renderInvoicePdf(parseNfseXml(result.xmlAuthorized), {
      ambiente: this.ambienteFor(environment),
    });
  }
}
