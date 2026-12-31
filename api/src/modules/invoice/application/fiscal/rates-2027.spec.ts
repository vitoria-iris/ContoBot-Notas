import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Company } from '@/modules/company/domain/company';
import type { CompanyFiscalProfile } from '@/modules/company/domain/fiscal-profile';
import {
  DpsBuilder,
  type DpsBuildInput,
} from '@/modules/invoice/domain/fiscal/dps/dps-builder';
import type { FiscalCalculationResult } from '@/modules/invoice/domain/fiscal/fiscal-calculation-result';
import type { RtcCalculationInput } from '@/modules/invoice/domain/fiscal/rtc/rtc-calculator.port';
import { Invoice } from '@/modules/invoice/domain/invoice';
import { normalizeInvoiceInput } from '@/modules/invoice/domain/normalize-invoice-input';
import { DefaultRtcMapper } from '@/modules/invoice/infra/fiscal/rtc/default-rtc-mapper';
import { closeDpsXsdValidator } from '@/infra/xsd/dps-xsd-validator';
import {
  calculationEngine,
  calculationProfile,
  calculationServiceProfile,
} from './testing/calculation-fixtures';
import { FakeRtcCalculator } from './testing/fake-rtc-calculator';

/**
 * The turns of 2027 through the whole calculation and the DPS, with answers
 * captured from the real calculator and fictitious companies.
 */
const mapper = new DefaultRtcMapper();
const answerOf = (name: string): unknown =>
  (
    JSON.parse(
      readFileSync(
        join(process.cwd(), '..', `docs/fiscal/rtc/fixtures/${name}.json`),
        'utf8',
      ),
    ) as { steps: { response: unknown }[] }
  ).steps[0].response;
const answers = {
  2026: answerOf('ok-consultoria-2026'),
  2027: answerOf('ok-consultoria-2027'),
};

const calculator = () =>
  new FakeRtcCalculator({
    handler: (input: RtcCalculationInput) =>
      mapper.fromCalcResponse(
        input.nominalRates ? answers[2027] : answers[2026],
        input,
        '1.7.2/V0073',
      ),
  });

const MEI = calculationProfile();
const SIMPLES = calculationProfile({ taxRegime: 'SIMPLES_NACIONAL' });
const SIMPLES_WITH_OPTION = calculationProfile({
  taxRegime: 'SIMPLES_NACIONAL',
  ibsCbsRegularOption: true,
  ibsCbsRegularFrom: '2027-01-01',
});
const PRESUMIDO = calculationProfile({
  taxRegime: 'LUCRO_PRESUMIDO',
  simpleNational: false,
});

const calculate = async (
  profile: CompanyFiscalProfile,
  day: string,
  customerName = 'Cliente Exemplo Ltda',
) => {
  const rtc = calculator();
  const engine = calculationEngine(
    profile,
    [
      calculationServiceProfile({
        serviceCode: '010601',
        nbsCode: '115011000',
        cst: '000',
        classCode: '000001',
        operationIndicator: '100301',
      }),
    ],
    [],
    rtc,
  );
  const company = Company.create(
    {
      legalName: 'Empresa Exemplo Ltda',
      taxId: '11222333000181',
      taxRegime: profile.taxRegime,
      municipalReg: '12345',
      municipalityCode: '3550308',
    } as Parameters<typeof Company.create>[0],
    'ten-1',
  );
  const invoice = Invoice.create(
    {
      companyId: 'comp-1',
      customer: { name: customerName, taxId: '12345678000195' },
      service: {
        description: 'Consultoria',
        code: '010601',
        municipalityCode: '3550308',
      },
      amount: 1000,
      competenceDate: new Date(`${day}T00:00:00Z`),
      environment: 'test',
    } as unknown as Parameters<typeof Invoice.create>[0],
    'ten-1',
  );
  return { rtc, result: await engine.calculate(invoice, company) };
};

const calculated = async (profile: CompanyFiscalProfile, day: string) => {
  const { rtc, result } = await calculate(profile, day);
  if (!result.ok) throw new Error(result.error.message);
  return { calls: rtc.calls.length, value: result.value };
};

const rates = (value: FiscalCalculationResult) => [
  value.taxes.cbs?.rate,
  value.taxes.ibsState?.rate,
  value.taxes.ibsCity?.rate,
];
const RATES_2026 = ['0.90', '0.10', '0.00'];
const RATES_2027 = ['10.40', '0.05', '0.05'];

const buildDps = (
  value: FiscalCalculationResult,
  day: string,
  layout: 'rtc-v1.01' | 'nt009-r1',
) => {
  const invoice: DpsBuildInput['invoice'] = {
    number: '7',
    serie: '1',
    issuedAt: `${day}T15:00:00.000Z`,
    competenceDate: day,
    description: 'Consultoria',
    municipalityCode: '3550308',
    environment: 'live',
    sefin: layout === 'nt009-r1' ? 'restricted' : 'production',
    customer: {
      kind: 'CNPJ',
      taxId: '12345678000195',
      name: 'Cliente Exemplo Ltda',
    },
    discountAmount: '0.00',
  };
  return new DpsBuilder().build(
    {
      result: value,
      invoice,
      emitente: {
        cnpj: '11222333000181',
        municipalReg: '12345',
        municipalityCode: '3550308',
        specialTaxRegime: null,
        simplesIssRate: null,
      },
    },
    layout,
  );
};

describe('IBS/CBS rates at the 2027 turns', () => {
  afterAll(() => closeDpsXsdValidator());

  it.each([
    ['2026-12-31', RATES_2026],
    ['2027-01-01', RATES_2027],
    ['2027-02-28', RATES_2027],
    ['2027-03-01', RATES_2027],
  ])('regular regime on %s uses %j', async (day, expected) => {
    const { value } = await calculated(PRESUMIDO, day);
    expect(rates(value)).toEqual(expected);
  });

  it.each(['2026-12-31', '2027-01-01', '2027-02-28', '2027-03-01'])(
    'MEI and Simples without the option never ask for IBS/CBS (%s)',
    async (day) => {
      for (const profile of [MEI, SIMPLES]) {
        const { calls, value } = await calculated(profile, day);
        expect(calls).toBe(0);
        expect(value.taxes.cbs).toBeUndefined();
      }
    },
  );

  it.each([
    ['2027-01-01', RATES_2027],
    ['2027-02-28', RATES_2027],
    ['2027-03-01', RATES_2027],
  ])('Simples with the option on %s uses %j', async (day, expected) => {
    const { value } = await calculated(SIMPLES_WITH_OPTION, day);
    expect(rates(value)).toEqual(expected);
  });

  it('Simples with the option has no IBS/CBS on 2026-12-31', async () => {
    expect((await calculated(SIMPLES_WITH_OPTION, '2026-12-31')).calls).toBe(0);
  });

  it('refuses a public body in 2027 by the customer name, and keeps 2026 as it was', async () => {
    const city = 'Prefeitura Municipal de Exemplo';
    const refused = await calculate(PRESUMIDO, '2027-01-01', city);
    expect(refused.result).toMatchObject({
      ok: false,
      error: { details: { reason: 'government_purchase' } },
    });
    expect(refused.rtc.calls).toHaveLength(0);
    expect((await calculate(PRESUMIDO, '2026-12-31', city)).result.ok).toBe(
      true,
    );
    expect((await calculate(SIMPLES, '2027-01-01', city)).result.ok).toBe(true);
  });

  describe.each(['rtc-v1.01', 'nt009-r1'] as const)('DPS in %s', (layout) => {
    it.each([
      ['regular', PRESUMIDO, true],
      ['Simples with the option', SIMPLES_WITH_OPTION, true],
      ['Simples', SIMPLES, false],
      ['MEI', MEI, false],
    ])(
      '%s: valid against the schema in January and March',
      async (_name, profile, hasGroup) => {
        for (const day of ['2027-01-01', '2027-03-01']) {
          const { value } = await calculated(profile, day);
          const dps = await buildDps(value, day, layout);
          if (!dps.ok) throw new Error(JSON.stringify(dps.error));
          expect(dps.value.infDPS.IBSCBS !== undefined).toBe(hasGroup);
        }
      },
    );
  });

  describe('a single note, by the São Paulo clock', () => {
    afterEach(() => jest.useRealTimers());
    const accepts = (now: string, competenceDate: string) => {
      jest.useFakeTimers({ now: new Date(now) });
      return normalizeInvoiceInput({
        companyId: 'comp-1',
        customer: { name: 'Cliente Exemplo Ltda', taxId: '12345678000195' },
        service: {
          description: 'Consultoria',
          code: '010601',
          municipalityCode: '3550308',
        },
        amount: 1000,
        competenceDate,
      } as unknown as Parameters<typeof normalizeInvoiceInput>[0]);
    };

    it.each([
      ['2027-01-01T02:59:59Z', '2027-01-01T03:00:00Z', '2027-01-01'],
      ['2027-03-01T02:59:59Z', '2027-03-01T03:00:00Z', '2027-03-01'],
    ])('%s is still the day before; %s is %s', (before, after, day) => {
      expect(() => accepts(before, day)).toThrow('cannot be in the future');
      expect(() => accepts(after, day)).not.toThrow();
    });
  });
});
