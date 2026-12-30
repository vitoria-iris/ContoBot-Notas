import type {
  NfeEventStatus,
  NfeInutilizationStatus,
} from './nfe-event-status';

/** A fiscal event of an NF-e: cancellation (110111) or correction letter (110110). */
export interface NfeFiscalEvent {
  id: string;
  tenantId: string;
  documentId: string;
  tpEvento: string;
  nSeq: number;
  status: NfeEventStatus;
  protocol: string | null;
  /** What the customer wrote: the justification or the correction. */
  text: string | null;
  /** The signed request. A resend sends exactly this text. */
  requestXml: string | null;
  procXml: string | null;
  /** Where the registered `procEventoNFe` was stored (`null` until it is). */
  xmlPath: string | null;
  cStat: string | null;
  xMotivo: string | null;
  /**
   * Since when it waits for an answer and is looked at until there is one. Null: it never waited, or
   * it had already stopped being looked at before this mark existed, and nothing resumes it.
   */
  trackedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A request to void a range of numbers. */
export interface NfeInutilization {
  id: string;
  tenantId: string;
  companyId: string;
  environment: 'test' | 'live';
  /** 55 NF-e, 65 NFC-e. */
  model: 55 | 65;
  series: number;
  start: number;
  end: number;
  justification: string;
  status: NfeInutilizationStatus;
  protocol: string | null;
  cStat: string | null;
  xMotivo: string | null;
  requestXml: string | null;
  procXml: string | null;
  /** Where the approved `procInutNFe` was stored (`null` until it is). */
  xmlPath: string | null;
  idempotencyKey: string | null;
  requestHash: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * `cStat` is the SEFAZ's own code (three digits). A refusal of ours, such as an unusable certificate,
 * has none: only its text is stored.
 */
export function sefazCStat(code: string | null): string | null {
  return code !== null && /^\d{1,10}$/.test(code) ? code : null;
}

export const CANCEL_TP_EVENTO = '110111';
export const CORRECTION_TP_EVENTO = '110110';

/** A request without an answer that a person can ask the SEFAZ about again. */
export const canLook = (event: NfeFiscalEvent): boolean =>
  event.status === 'pending_check' && event.trackedAt !== null;
