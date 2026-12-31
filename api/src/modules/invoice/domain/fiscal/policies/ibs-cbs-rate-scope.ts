import type { ServiceTaxClassification } from '../classification/service-tax-classification';
import type { FiscalCustomer } from '../normalized-invoice';

/**
 * From 2027 on Corvo tells the engine which IBS/CBS rates to apply, and it only
 * knows the general ones (rule `ibscbs.nominal-rates`). Whatever the law gives
 * a reduction or a rate of its own is refused with the reason, never issued
 * with the general rate: Ato Conjunto RFB/CGIBS nº 29/2026, arts. 5 (financial
 * services and real estate) and 6 (government purchases), plus every class code
 * other than full taxation.
 */

/** Every refusal text starts with this: the e-mail and the dashboard show it as it is. */
export const IBS_CBS_REFUSAL_PREFIX = 'IBS e CBS: ';

export const isIbsCbsRefusalMessagePt = (message: string): boolean =>
  message.startsWith(IBS_CBS_REFUSAL_PREFIX);

export type IbsCbsRefusalReason =
  | 'nominal_rates_unavailable'
  | 'government_purchase'
  | 'financial_service'
  | 'real_estate'
  | 'own_regime'
  | 'reduced_or_specific_rate';

const REFUSAL_TEXT: Record<IbsCbsRefusalReason, string> = {
  nominal_rates_unavailable:
    'ainda não temos as alíquotas oficiais para a data desta nota. O cadastro da empresa e o serviço não são a causa. A nota não foi enviada ao governo.',
  government_purchase:
    'venda a órgão público tem redução de alíquota em 2027 e ainda não é atendida aqui. A nota não foi enviada ao governo. Fale com o seu contador e emita pelo portal nacional.',
  financial_service:
    'serviço financeiro tem alíquota própria em 2027 e ainda não é atendido aqui. A nota não foi enviada ao governo. Fale com o seu contador e emita pelo portal nacional.',
  real_estate:
    'serviço ligado a imóveis pode ter redução ou alíquota própria em 2027 e ainda não é atendido aqui. A nota não foi enviada ao governo. Fale com o seu contador e emita pelo portal nacional.',
  own_regime:
    'este serviço tem regime próprio em 2027 e ainda não é atendido aqui. A nota não foi enviada ao governo. Fale com o seu contador e emita pelo portal nacional.',
  reduced_or_specific_rate:
    'a classificação deste serviço (CST e cClassTrib) não é a de tributação integral. Redução e alíquota própria de 2027 ainda não são atendidas aqui. A nota não foi enviada ao governo. Fale com o seu contador e emita pelo portal nacional.',
};

export const ibsCbsRefusalText = (reason: IbsCbsRefusalReason): string =>
  `${IBS_CBS_REFUSAL_PREFIX}${REFUSAL_TEXT[reason]}`;

/** "Situações tributadas integralmente pelo IBS e CBS." */
const FULL_TAXATION = { cst: '000', classCode: '000001' } as const;

/** NBS chapters: 1.09 financial services, 1.10 real estate services. */
const FINANCIAL_NBS = '109';
const REAL_ESTATE_NBS = '110';

/**
 * LC 116 items by cTribNac prefix. The engine checks the NBS against the class
 * code but not against the service code, so both are looked at here.
 */
const FINANCIAL_SERVICES = [
  '15', // bank and financial sector services
  '1001', // brokerage of foreign exchange, insurance, cards, health and pension plans
  '1002', // brokerage of securities
  '1004', // brokerage of leasing, franchising and factoring contracts
  '1723', // factoring
];
const REAL_ESTATE_SERVICES = [
  '0702', // construction works
  '0704', // demolition
  '0705', // repair and renovation of buildings, roads and bridges
  '1005', // brokerage of movable or immovable property
];
const OWN_REGIME_SERVICES = [
  '0422', // health plans
  '0423', // other health plans
  '1901', // lotteries and betting
];

const startsWithAny = (code: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => code.startsWith(prefix));

/**
 * Names of the direct administration, autarquias and public foundations (art.
 * 6). The note carries no such flag, so the name is the only sign. A company
 * whose name just looks like one gets a clear refusal, which is the safe side.
 */
const PUBLIC_BODY_NAMES: readonly RegExp[] = [
  /\b(PREFEITURA|SUBPREFEITURA|AUTARQUIA)\b/,
  /^(O )?(MUNICIPIO|GOVERNO|ESTADO) D[AEO]S?\b/,
  /^(UNIAO( FEDERAL)?|DISTRITO FEDERAL)$/,
  /\bGOVERNO (DO ESTADO|DO DISTRITO|FEDERAL|MUNICIPAL)\b/,
  /\bSECRETARIA (MUNICIPAL|ESTADUAL|NACIONAL|ESPECIAL|EXECUTIVA|D[AEO]S? )/,
  /\bMINISTERIO (PUBLICO|D[AEO]S? (AGRICULTURA|CIDADES|CIENCIA|COMUNICACOES|CULTURA|DEFESA|DESENVOLVIMENTO|DIREITOS|EDUCACAO|ESPORTE|FAZENDA|GESTAO|IGUALDADE|INTEGRACAO|JUSTICA|MEIO AMBIENTE|MINAS|MULHERES|PESCA|PLANEJAMENTO|PORTOS|POVOS|PREVIDENCIA|RELACOES|SAUDE|TRABALHO|TRANSPORTES|TURISMO)\b)/,
  /\bCAMARA (MUNICIPAL|LEGISLATIVA|D[AEO]S? (DEPUTADOS|VEREADORES))\b/,
  /\b(SENADO FEDERAL|ASSEMBLEIA LEGISLATIVA|DEFENSORIA PUBLICA|PROCURADORIA GERAL|CONTROLADORIA GERAL|ADVOCACIA GERAL)\b/,
  /\bTRIBUNAL (D[AEO]S? (JUSTICA|CONTAS)|REGIONAL|SUPERIOR)\b/,
  /\b(SUPERIOR|SUPREMO) TRIBUNAL\b/,
  /\bFUNDO (MUNICIPAL|ESTADUAL|NACIONAL|DISTRITAL)\b/,
  /\bFUNDACAO (NACIONAL|MUNICIPAL|ESTADUAL|UNIVERSIDADE)\b/,
  /\b(UNIVERSIDADE|INSTITUTO|COLEGIO) (FEDERAL|ESTADUAL|MUNICIPAL)\b/,
  /\bINSTITUTO NACIONAL D[AEO]\b/,
  /\bAGENCIA (NACIONAL|REGULADORA)\b/,
  /\bBANCO CENTRAL DO BRASIL\b/,
  /\bCONSELHO (REGIONAL|FEDERAL) D[AEO]\b/,
  /\bDEPARTAMENTO (NACIONAL|ESTADUAL|MUNICIPAL)\b/,
  /\bPOLICIA (CIVIL|MILITAR|FEDERAL|RODOVIARIA)\b/,
  /\bCORPO DE BOMBEIROS MILITAR\b/,
  /\bCOMANDO D[AEO] (EXERCITO|MARINHA|AERONAUTICA)\b/,
];

export function looksLikePublicBody(name: string | null | undefined): boolean {
  const plain = (name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
  return PUBLIC_BODY_NAMES.some((pattern) => pattern.test(plain));
}

/** Why the general rates cannot be applied to this note, or null when they can. */
export function generalRatesRefusal(input: {
  classification: Pick<
    ServiceTaxClassification,
    'serviceCode' | 'nbsCode' | 'cst' | 'classCode'
  >;
  customer: FiscalCustomer | null;
}): IbsCbsRefusalReason | null {
  const { serviceCode, cst, classCode } = input.classification;
  const nbs = input.classification.nbsCode ?? '';
  if (input.customer?.publicBody === true) return 'government_purchase';
  if (
    nbs.startsWith(FINANCIAL_NBS) ||
    startsWithAny(serviceCode, FINANCIAL_SERVICES)
  )
    return 'financial_service';
  if (
    nbs.startsWith(REAL_ESTATE_NBS) ||
    startsWithAny(serviceCode, REAL_ESTATE_SERVICES)
  )
    return 'real_estate';
  if (startsWithAny(serviceCode, OWN_REGIME_SERVICES)) return 'own_regime';
  if (cst !== FULL_TAXATION.cst || classCode !== FULL_TAXATION.classCode)
    return 'reduced_or_specific_rate';
  return null;
}
