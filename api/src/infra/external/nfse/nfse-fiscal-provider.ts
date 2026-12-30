import type { DPS } from 'open-nfse';
import type { SefinRefusalFacts } from './sefin-refusal';

/** The DPS kept on an unsettled invoice: it was sent, or was about to be. */
export interface StoredDps {
  /** The Id as sent. The company data it was built from may have changed since. */
  idDps: string;
  lastSentAt: Date;
}

/**
 * A refusal (`errorCode`) is definitive only on the first send of the DPS and when it is clear.
 * When the DPS may have been sent before it comes with `requiresReconciliation: true`: the
 * government may already have the note, whatever this answer says.
 */
export interface FiscalIssueResult {
  success: boolean;
  accessKey?: string;
  nfseNumber?: number;
  xmlAuthorized?: string;
  pdfBuffer?: Buffer;
  errorCode?: string;
  errorMessage?: string;
  requiresReconciliation: boolean;
  /** Set on a definitive rejection: what the Sefin said, to tell a missing procuração from other refusals. */
  refusal?: SefinRefusalFacts;
}

export interface FiscalQueryResult {
  accessKey?: string;
  nfseNumber?: number;
  status: 'authorized' | 'rejected' | 'pending' | 'not_found';
  xmlAuthorized?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface IIssuePayload {
  invoiceId?: string;
  tenantId?: string;
  number?: number;
  competenceDate?: Date;
  issuedAt?: Date;
  pfxBuffer: Buffer;
  p12Password: string;
  environment: 'test' | 'live';
  /** The certificate this payload is signed with; the provider ignores it. */
  signedWith?: {
    certificateId: string;
    source: 'own' | 'proxy';
    holderName: string;
  };
  // Build IIssueParams from invoice/company here
  emitente: {
    cnpj: string;
    legalName?: string;
    municipalReg?: string;
    codMunicipio: string;
    regime: { opSimpNac: number; regApTribSN: number; regEspTrib: number };
  };
  serie: string;
  servico: {
    cTribNac: string;
    cNBS?: string;
    descricao: string;
    codMunicipioPrestacao?: string;
  };
  valores: { vServ: number; aliqIss?: number; pTotTribSN?: number };
  /** Absent for anonymous consumer invoices (tomador omitted from the DPS). */
  tomador?: { documento: { CNPJ: string } | { CPF: string }; nome: string };
  /** Typed DPS built from the fiscal snapshot; absent when the engine did not run. */
  preparedDps?: DPS;
}

export type FiscalCancellationReason =
  'issue_error' | 'service_not_provided' | 'other';

export interface ICancelPayload {
  invoiceId: string;
  tenantId: string;
  accessKey: string;
  environment: 'test' | 'live';
  pfxBuffer: Buffer;
  p12Password: string;
  /** Who signs the cancellation event as its author. */
  eventAuthor: { cnpj: string } | { cpf: string };
  reason: FiscalCancellationReason;
  description: string;
}

export type FiscalCancelResult =
  | { status: 'cancelled' }
  | {
      status: 'rejected';
      errorCode: string;
      errorMessage: string;
      refusal?: SefinRefusalFacts;
    }
  | { status: 'pending'; errorMessage: string };

export interface FiscalProvider {
  issue(payload: IIssuePayload): Promise<FiscalIssueResult>;
  queryByAccessKey(
    key: string,
    environment: 'test' | 'live',
    credentials?: IIssuePayload,
  ): Promise<FiscalQueryResult>;
  /** The DPS stored for the invoice's current number, or null when none was ever about to be sent. */
  storedDps?(
    payload: Pick<
      IIssuePayload,
      'invoiceId' | 'tenantId' | 'environment' | 'number' | 'serie'
    >,
  ): Promise<StoredDps | null>;
  /**
   * Asks the portal whether this DPS was ever registered. `not_found` is the only answer that
   * proves the invoice was never issued; `authorized` returns the NFS-e that already exists.
   */
  queryByDps(
    idDps: string,
    credentials: IIssuePayload,
  ): Promise<FiscalQueryResult>;
  retrievePdf(
    accessKey: string,
    environment: 'test' | 'live',
    credentials?: IIssuePayload,
  ): Promise<Buffer>;
  cancel(payload: ICancelPayload): Promise<FiscalCancelResult>;
  /**
   * Whether a cancellation event sent for this invoice may be registered at the portal: false only
   * when none was ever sent or every send is known not to have been taken. Absent: never uncertain.
   */
  cancellationMayBeRegistered?(
    payload: Pick<ICancelPayload, 'invoiceId' | 'tenantId' | 'environment'>,
  ): Promise<boolean>;
}

export const FISCAL_PROVIDER = 'FISCAL_PROVIDER';
