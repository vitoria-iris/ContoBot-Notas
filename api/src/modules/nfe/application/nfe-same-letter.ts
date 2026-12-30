import { XMLParser } from 'fast-xml-parser';
import { CORRECTION_TP_EVENTO, type NfeFiscalEvent } from '../domain/nfe-event';

/** 573 for a correction letter: the SEFAZ has a letter with this sequence, ours or another one. */
export const DUPLICATE_LETTER_CSTAT = '573';
export const isDuplicateLetter = (event: NfeFiscalEvent, cStat: string) =>
  event.tpEvento === CORRECTION_TP_EVENTO && cStat === DUPLICATE_LETTER_CSTAT;

const parser = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
  ignoreAttributes: true,
  htmlEntities: true,
});

interface Letter {
  accessKey: string;
  tpEvento: string;
  nSeq: number;
  correction: string;
  /** Digest of the signed content: equal digests are the very same request. */
  digest: string | null;
}

type Tree = Record<string, unknown>;
const child = (value: unknown, name: string): unknown =>
  value && typeof value === 'object' ? (value as Tree)[name] : undefined;
const at = (value: unknown, ...path: string[]): unknown =>
  path.reduce(child, value);
const textOf = (value: unknown): string =>
  typeof value === 'string'
    ? value.normalize('NFC').replace(/\s+/g, ' ').trim()
    : '';

/** The letter inside a request (`envEvento`) or a registered event (`procEventoNFe`). */
function letterOf(xml: string | null): Letter | null {
  if (!xml) return null;
  let tree: unknown;
  try {
    tree = parser.parse(xml);
  } catch {
    return null;
  }
  const evento =
    at(tree, 'procEventoNFe', 'evento') ?? at(tree, 'envEvento', 'evento');
  const info = at(evento, 'infEvento');
  const letter = {
    accessKey: textOf(at(info, 'chNFe')),
    tpEvento: textOf(at(info, 'tpEvento')),
    nSeq: Number(textOf(at(info, 'nSeqEvento'))),
    correction: textOf(at(info, 'detEvento', 'xCorrecao')),
    digest:
      textOf(
        at(evento, 'Signature', 'SignedInfo', 'Reference', 'DigestValue'),
      ) || null,
  };
  return letter.accessKey &&
    letter.tpEvento &&
    letter.nSeq > 0 &&
    letter.correction
    ? letter
    : null;
}

/**
 * Whether the event the SEFAZ has is the correction letter that was sent: same NF-e, type, sequence
 * and content. The SEFAZ keeps one event for each sequence, and another system of the company may
 * have used it. `unknown` when either one cannot be read.
 */
export function compareLetters(
  requestXml: string | null,
  registeredXml: string | null,
): 'same' | 'different' | 'unknown' {
  const sent = letterOf(requestXml);
  const registered = letterOf(registeredXml);
  if (!sent || !registered) return 'unknown';
  // An answer about another NF-e or sequence says nothing about this one.
  if (
    sent.accessKey !== registered.accessKey ||
    sent.tpEvento !== registered.tpEvento ||
    sent.nSeq !== registered.nSeq
  )
    return 'unknown';
  if (sent.digest !== null && sent.digest === registered.digest) return 'same';
  if (sent.correction === registered.correction) return 'same';
  // Without the signed digest, a different text may be only the way the answer was written.
  return sent.digest !== null && registered.digest !== null
    ? 'different'
    : 'unknown';
}
