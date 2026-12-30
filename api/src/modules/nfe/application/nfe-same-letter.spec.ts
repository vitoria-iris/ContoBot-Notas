import { buildCorrectionEvent } from '../domain/builder/env-evento.builder';
import { compareLetters } from './nfe-same-letter';

const letter = (
  over: { nSeq?: number; correction?: string; key?: string } = {},
) =>
  buildCorrectionEvent({
    accessKey: over.key ?? '3'.repeat(44),
    cnpj: '11222333000181',
    cOrgao: '35',
    tpAmb: 2,
    dhEvento: '2026-12-30T10:00:00-03:00',
    nSeq: over.nSeq ?? 1,
    correction: over.correction ?? 'Corrigir o endereço & o "bairro"',
  }).xml;
const signed = (xml: string, digest: string) =>
  xml.replace(
    '</infEvento>',
    `</infEvento><Signature xmlns="http://www.w3.org/2000/09/xmldsig#"><SignedInfo><Reference><DigestValue>${digest}</DigestValue></Reference></SignedInfo></Signature>`,
  );
/** What the SEFAZ keeps: the event, and its answer beside it. */
const registered = (xml: string) =>
  `<procEventoNFe versao="1.00">${/<evento[\s\S]*<\/evento>/.exec(xml)?.[0]}<retEvento><infEvento><chNFe>${'9'.repeat(44)}</chNFe></infEvento></retEvento></procEventoNFe>`;

describe('compareLetters', () => {
  const sent = signed(letter(), 'QQ==');

  it('is the same letter by its content, however the text was written', () => {
    expect(compareLetters(sent, registered(sent))).toBe('same');
    const rewritten = registered(signed(letter(), 'Qg==')).replace(
      'endereço &amp; o',
      'endere&#231;o  &#38; o',
    );
    expect(compareLetters(sent, rewritten)).toBe('same');
  });

  it('is the same letter by its signed digest', () => {
    const garbled = registered(sent).replace('endereço', 'endere?o');
    expect(compareLetters(sent, garbled)).toBe('same');
  });

  it('is another letter when the signed content is another', () => {
    const other = signed(letter({ correction: 'Corrigir o volume' }), 'Qg==');
    expect(compareLetters(sent, registered(other))).toBe('different');
  });

  it.each<[string, string | null]>([
    ['nothing', null],
    ['an empty text', ''],
    ['a text that is not XML', 'x < y'],
    ['no content', registered(sent).replace(/<detEvento.*<\/detEvento>/, '')],
    [
      'another NF-e',
      registered(signed(letter({ key: '4'.repeat(44) }), 'QQ==')),
    ],
    ['another sequence', registered(signed(letter({ nSeq: 2 }), 'QQ=='))],
    [
      'another text without a signature',
      registered(letter({ correction: 'Corrigir o volume' })),
    ],
  ])('does not know with %s', (_name, xml) => {
    expect(compareLetters(sent, xml)).toBe('unknown');
  });
});
