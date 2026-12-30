import {
  generalRatesRefusal,
  ibsCbsRefusalText,
  isIbsCbsRefusalMessagePt,
  looksLikePublicBody,
  type IbsCbsRefusalReason,
} from './ibs-cbs-rate-scope';

const ordinary = {
  serviceCode: '010601',
  nbsCode: '115011000',
  cst: '000',
  classCode: '000001',
};
const company = {
  kind: 'CNPJ' as const,
  taxId: '12345678000195',
  municipalityCode: '3550308',
};
const refusal = (
  overrides: Partial<Record<keyof typeof ordinary, string>> = {},
  publicBody = false,
) =>
  generalRatesRefusal({
    classification: { ...ordinary, ...overrides },
    customer: { ...company, publicBody },
  });

describe('generalRatesRefusal', () => {
  it('accepts an ordinary service under full taxation, with or without a customer', () => {
    expect(refusal()).toBeNull();
    expect(
      generalRatesRefusal({ classification: ordinary, customer: null }),
    ).toBeNull();
  });

  it.each<[string, Parameters<typeof refusal>[0], IbsCbsRefusalReason]>([
    ['financial NBS', { nbsCode: '109011000' }, 'financial_service'],
    ['bank service', { serviceCode: '150101' }, 'financial_service'],
    ['insurance brokerage', { serviceCode: '100101' }, 'financial_service'],
    ['factoring', { serviceCode: '172301' }, 'financial_service'],
    ['real estate NBS', { nbsCode: '110011000' }, 'real_estate'],
    ['construction', { serviceCode: '070201' }, 'real_estate'],
    ['renovation', { serviceCode: '070501' }, 'real_estate'],
    ['real estate brokerage', { serviceCode: '100501' }, 'real_estate'],
    ['health plan', { serviceCode: '042201' }, 'own_regime'],
    ['lottery', { serviceCode: '190101' }, 'own_regime'],
    [
      'reduced class code',
      { cst: '200', classCode: '200028' },
      'reduced_or_specific_rate',
    ],
    [
      'another class code of CST 000',
      { classCode: '000002' },
      'reduced_or_specific_rate',
    ],
  ])('refuses %s', (_name, overrides, reason) => {
    expect(refusal(overrides)).toBe(reason);
  });

  it('refuses a government purchase whatever the service', () => {
    expect(refusal({}, true)).toBe('government_purchase');
  });

  it('every text is recognized as ours, says the note was not sent and never blames the registration', () => {
    const reasons: IbsCbsRefusalReason[] = [
      'nominal_rates_unavailable',
      'government_purchase',
      'financial_service',
      'real_estate',
      'own_regime',
      'reduced_or_specific_rate',
    ];
    for (const reason of reasons) {
      const text = ibsCbsRefusalText(reason);
      expect(isIbsCbsRefusalMessagePt(text)).toBe(true);
      expect(text).toContain('A nota não foi enviada ao governo.');
      expect(text).not.toMatch(/confira o cadastro/i);
    }
  });
});

describe('looksLikePublicBody', () => {
  it.each([
    'Prefeitura Municipal de Exemplo',
    'MUNICIPIO DE EXEMPLO',
    'Município do Exemplo',
    'Estado de São Paulo',
    'Governo do Estado do Exemplo',
    'Secretaria Municipal de Saúde',
    'Ministério da Saúde',
    'Câmara Municipal de Exemplo',
    'Tribunal de Justiça do Estado',
    'Fundo Municipal de Saúde de Exemplo',
    'Universidade Federal do Exemplo',
    'Conselho Regional de Contabilidade',
    'Polícia Militar do Exemplo',
  ])('recognizes %s', (name) => {
    expect(looksLikePublicBody(name)).toBe(true);
  });

  it.each([
    'Cliente Exemplo Ltda',
    'Igreja Ministério da Fé',
    'S/A O Estado de S. Paulo',
    'Câmara de Comércio Exemplo',
    'Universidade Exemplo S.A.',
    'União Química Exemplo S/A',
    'Banco Exemplo S.A.',
    'Posto Estado Novo Ltda',
    '',
    null,
    undefined,
  ])('leaves %s alone', (name) => {
    expect(looksLikePublicBody(name)).toBe(false);
  });
});
