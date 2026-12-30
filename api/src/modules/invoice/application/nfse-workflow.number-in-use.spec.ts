/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { gunzipSync, gzipSync } from 'node:zlib';
import forge from 'node-forge';
import type { ConfigService } from '@nestjs/config';
import type { Dispatcher } from 'undici';
import { OpenNfseProvider } from '@/infra/external/nfse/open-nfse.provider';
import { Invoice } from '../domain/invoice';
import type { InvoiceEvent } from '../domain/invoice-event';
import { fiscalSnapshotFor } from '../domain/fiscal/__fixtures__/fiscal-snapshot';
import { portalNfseXml } from '../domain/fiscal/__fixtures__/portal-nfse-xml';
import { DpsBuilder } from '../domain/fiscal/dps/dps-builder';
import { DpsNumberingService } from './dps-numbering.service';
import { InvoiceWebhookPublisher } from './invoice-webhook.publisher';
import {
  DPS_REGISTRATION_UNCONFIRMED,
  NfseWorkflowService,
  type FiscalJobData,
} from './nfse-workflow.service';

jest.mock('./fiscal/fiscal.metrics');
// The real SDK (not the suite's stub): what the portal answers goes through its own HTTP parsing,
// error classes and replay. Only the network is simulated.
jest.mock('open-nfse', (): unknown =>
  process
    .getBuiltinModule('module')
    .createRequire(process.cwd() + '/package.json')('open-nfse'),
);

const { MockAgent } = process
  .getBuiltinModule('module')
  .createRequire(process.cwd() + '/node_modules/open-nfse/package.json')(
  'undici',
) as typeof import('undici');

const { synthChaveAcesso } = process
  .getBuiltinModule('module')
  .createRequire(process.cwd() + '/package.json')(
  'open-nfse/testing',
) as typeof import('open-nfse/testing');

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = {
  id: 'company-1',
  taxId: '11222333000181',
  legalName: 'Empresa Teste',
  municipalReg: '123',
  municipalRegForDps: '123',
  municipalityCode: '3550308',
};
const ORIGIN = 'https://sefin.nfse.gov.br';
const BASE = '/SefinNacional';

const gzipB64 = (xml: string) =>
  Buffer.from(gzipSync(Buffer.from(xml))).toString('base64');

function testCertificate(password: string): Buffer {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 86_400_000);
  certificate.setSubject([
    { name: 'commonName', value: `Empresa ${company.taxId}` },
  ]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  return Buffer.from(
    forge.asn1
      .toDer(
        forge.pkcs12.toPkcs12Asn1(keys.privateKey, [certificate], password, {
          algorithm: '3des',
        }),
      )
      .getBytes(),
    'binary',
  );
}

/** A national portal in memory: one note per DPS number, and a lookup that may lag or fail. */
class SimulatedPortal {
  readonly agent = new MockAgent();
  /** DPS numbers in the order they were sent. */
  readonly sent: number[] = [];
  readonly notes = new Map<number, { accessKey: string; xml: string }>();
  lookup: 'current' | 'behind' | 'down' = 'current';
  /** What happens to the next sends, one per send; `answer` when empty. */
  readonly nextSends: Array<'answer' | 'lose-answer' | 'lose-request'> = [];

  constructor() {
    this.agent.disableNetConnect();
    const portal = this.agent.get(ORIGIN);
    const json = (statusCode: number, body: unknown) => ({
      statusCode,
      data: JSON.stringify(body),
    });
    const head = {
      tipoAmbiente: 1,
      versaoAplicativo: 'simulado',
      dataHoraProcessamento: '2026-12-01T12:00:00.000Z',
    };
    portal
      .intercept({ method: 'POST', path: `${BASE}/nfse` })
      .reply(({ body }) => {
        const { dpsXmlGZipB64 } = JSON.parse(body as string) as {
          dpsXmlGZipB64: string;
        };
        const xml = gunzipSync(Buffer.from(dpsXmlGZipB64, 'base64')).toString();
        const number = Number(/<nDPS>(\d+)<\/nDPS>/.exec(xml)![1]);
        this.sent.push(number);
        const outcome = this.nextSends.shift() ?? 'answer';
        if (outcome === 'lose-request') return json(503, {});
        if (this.notes.has(number))
          return json(400, {
            ...head,
            erros: [
              { codigo: 'E0014', descricao: 'DPS já utilizada em uma NFS-e' },
            ],
          });
        const note = this.register(number, '100.00');
        if (outcome === 'lose-answer') return json(503, {});
        return json(201, {
          ...head,
          idDps: 'simulado',
          chaveAcesso: note.accessKey,
          nfseXmlGZipB64: gzipB64(note.xml),
        });
      })
      .persist();
    portal
      .intercept({ method: 'GET', path: (p) => p.startsWith(`${BASE}/dps/`) })
      .reply(({ path }) => {
        if (this.lookup === 'down') return json(503, {});
        const note = this.notes.get(Number(path.slice(-15)));
        if (!note || this.lookup === 'behind') return json(404, {});
        return json(200, {
          ...head,
          idDps: path.split('/').pop(),
          chaveAcesso: note.accessKey,
        });
      })
      .persist();
    portal
      .intercept({ method: 'GET', path: (p) => p.startsWith(`${BASE}/nfse/`) })
      .reply(({ path }) => {
        const key = path.split('/').pop();
        const note = [...this.notes.values()].find((n) => n.accessKey === key)!;
        return json(200, {
          ...head,
          chaveAcesso: note.accessKey,
          nfseXmlGZipB64: gzipB64(note.xml),
        });
      })
      .persist();
  }

  register(number: number, amount: string) {
    const note = {
      accessKey: synthChaveAcesso(number, company.taxId),
      xml: portalNfseXml({
        providerCnpj: company.taxId,
        amount,
        competenceDate: '2026-11-01',
        series: '1',
        number,
      }),
    };
    this.notes.set(number, note);
    return note;
  }
}

/** What survives a process restart: the invoice row (with its stored DPS), the sequence and the queue. */
class Database {
  row!: ReturnType<Invoice['toSnapshot']>;
  pending: string | null = null;
  lastNumber = 6;
  readonly statuses: string[] = [];
  readonly jobs: FiscalJobData[] = [];
  /** The process stops when it tries to record this status. */
  stopBefore?: string;

  load = () => Promise.resolve(Invoice.reconstitute({ ...this.row }));
  save = (invoice: Invoice) => {
    this.row = invoice.toSnapshot();
    if (['authorized', 'rejected'].includes(this.row.status))
      this.pending = null;
    return Promise.resolve(invoice);
  };
  transition = async (invoice: Invoice, event: InvoiceEvent) => {
    if (invoice.status === this.stopBefore) {
      this.stopBefore = undefined;
      throw new Error('process stopped');
    }
    if (this.row.status !== event.toSnapshot().fromStatus)
      throw new Error('unexpected concurrent transition');
    await this.save(invoice);
    this.statuses.push(invoice.status);
    return true;
  };
  saveDpsInfo = (invoice: Invoice) => {
    const { dpsId, dpsSeries, dpsNumber } = invoice.toSnapshot();
    this.row = { ...this.row, dpsId, dpsSeries, dpsNumber };
    return Promise.resolve();
  };
  reserveNext = () =>
    Promise.resolve({ series: '1', number: ++this.lastNumber });

  /** The two queries the provider's own store runs on the invoice row. */
  dataSource = {
    getRepository: () => ({
      createQueryBuilder: () => {
        let value: string | null = null;
        const builder = {
          update: () => builder,
          set: () => builder,
          where: () => builder,
          addSelect: () => builder,
          setParameter: (_name: string, pending: string) => {
            value = pending;
            return builder;
          },
          execute: () => {
            this.pending = value;
            return Promise.resolve();
          },
          getOneOrFail: () =>
            Promise.resolve({
              pendingEmission: this.pending
                ? (JSON.parse(this.pending) as unknown)
                : null,
            }),
        };
        return builder;
      },
    }),
  };
}

describe('NfseWorkflowService with the real provider: the government says the DPS number is used', () => {
  const password = 'senha-ficticia';
  let pfx: Buffer;
  let portal: SimulatedPortal;
  let db: Database;
  let service: NfseWorkflowService;

  beforeAll(() => {
    pfx = testCertificate(password);
  });

  beforeEach(() => {
    portal = new SimulatedPortal();
    db = new Database();
    const invoice = Invoice.create(
      {
        companyId: company.id,
        customer: null,
        service: {
          description: 'Serviço',
          code: '010601',
          municipalityCode: '3550308',
        },
        amount: 100,
        competenceDate: new Date('2026-11-01'),
        environment: 'live',
      },
      tenantId,
    );
    db.row = invoice.toSnapshot();
    service = startProcess();
  });

  afterEach(async () => {
    await portal.agent.close();
  });

  /** A new worker process: nothing in memory, same database and portal. */
  function startProcess(): NfseWorkflowService {
    const config = {
      get: () => undefined,
      getOrThrow: () => ({ dpsLayout: 'rtc-v1.01' }),
    };
    const provider = new OpenNfseProvider(
      db.dataSource as never,
      config as never,
      {
        useProxy: () => Promise.resolve(true),
        dispatcherFor: () =>
          Promise.resolve(portal.agent as unknown as Dispatcher),
      } as never,
    );
    const invoices = {
      findByIdAndTenantId: db.load,
      save: db.save,
      saveDpsInfo: db.saveDpsInfo,
    };
    const sequences = {
      reserveNext: db.reserveNext,
      current: () =>
        Promise.resolve({ series: '1', lastNumber: db.lastNumber }),
      raiseTo: (_c: string, _t: string, _e: string, last: number) => {
        db.lastNumber = Math.max(db.lastNumber, last);
        return Promise.resolve();
      },
      markNumberingChecked: () => Promise.resolve(),
      numberingCheckedAt: () => Promise.resolve(new Date()),
    };
    const companies = { findById: () => Promise.resolve(company) };
    const certificates = {
      forCompany: () => Promise.resolve({ pfxBuffer: pfx, password }),
    };
    const providers = { resolve: () => provider, isSimulated: () => false };
    return new NfseWorkflowService(
      invoices as never,
      sequences as never,
      companies as never,
      certificates as never,
      providers as never,
      { transition: db.transition } as never,
      {
        add: (_queue: string, name: string, data: FiscalJobData) => {
          if (name === 'reconcile' && data.attemptCount !== undefined)
            db.jobs.push(data);
          return Promise.resolve();
        },
      } as never,
      new InvoiceWebhookPublisher(
        { findByTenantIdAndEvent: () => Promise.resolve([]) } as never,
        { enqueue: () => Promise.resolve() } as never,
      ),
      { saveXml: () => Promise.resolve() } as never,
      {
        findEffective: () =>
          Promise.resolve({
            taxRegime: 'LUCRO_PRESUMIDO',
            specialTaxRegime: null,
          }),
      } as never,
      {
        findByInvoiceId: (id: string, t: string) =>
          Promise.resolve(fiscalSnapshotFor(id, t, company.id)),
      } as never,
      new DpsBuilder(),
      config as unknown as ConfigService,
      undefined,
      new DpsNumberingService(
        sequences as never,
        invoices as never,
        companies as never,
        certificates as never,
        providers as never,
      ),
    );
  }

  const run = (extra: Partial<FiscalJobData> = {}) =>
    service.process({
      invoiceId: db.row.id,
      tenantId,
      companyId: company.id,
      ...extra,
    });
  /** The portal asked for a pause (503): the stored DPS may be sent again only after it. */
  const passRetryWindow = () => {
    const pending = JSON.parse(db.pending!) as Record<string, unknown>;
    delete pending.notBefore;
    db.pending = JSON.stringify(pending);
  };
  const runNextJob = async () => {
    const job = db.jobs.shift();
    if (!job) throw new Error('no job was scheduled');
    if (db.pending) passRetryWindow();
    await service.process(job);
  };

  it('first send: the number is of another note, so the invoice goes out once with the next free number', async () => {
    portal.register(7, '49.90');
    portal.register(8, '49.90');

    await run();

    expect(portal.sent).toEqual([7, 9]);
    expect(db.row).toMatchObject({
      status: 'authorized',
      dpsNumber: 9,
      nfseNumber: expect.any(Number) as number,
      lastErrorCode: null,
    });
    expect(db.statuses).toEqual(['processing', 'authorized']);
  });

  it('send repeated after a lost answer: the note found by the new lookup is authorized, never rejected', async () => {
    portal.nextSends.push('lose-answer');
    portal.lookup = 'behind';
    await run();
    expect(db.row.status).toBe('reconciliation_required');

    await runNextJob();
    // The lookup is still behind: the number stays and nothing is refused.
    expect(db.row).toMatchObject({
      status: 'reconciliation_required',
      lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      dpsNumber: 7,
    });
    portal.lookup = 'current';
    await runNextJob();

    expect(portal.sent).toEqual([7, 7]);
    expect(portal.notes.size).toBe(1);
    expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
    expect(db.statuses).not.toContain('rejected');
  });

  it.each(['behind', 'down'] as const)(
    'send repeated after a lost answer and lookup %s: ends in manual review, with no new send, number or rejection',
    async (lookup) => {
      portal.nextSends.push('lose-answer');
      portal.lookup = 'behind';
      await run();
      await runNextJob();
      portal.lookup = lookup;
      while (db.jobs.length > 0) await runNextJob();

      expect(portal.sent).toEqual([7, 7]);
      expect(db.lastNumber).toBe(7);
      expect(db.row).toMatchObject({
        status: 'manual_review',
        lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
        dpsNumber: 7,
      });
      expect(db.statuses).not.toContain('rejected');

      // Neither the sweep nor a discard gives the sale back while the lookup shows nothing.
      await run({ review: 'sweep', autoDiscard: true });
      await run({ review: 'discard' });
      expect(db.row).toMatchObject({
        status: 'manual_review',
        lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      });

      // Once the lookup shows the note, the same sweep authorizes it.
      portal.lookup = 'current';
      await run({ review: 'sweep', autoDiscard: true });
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
      expect(portal.notes.size).toBe(1);
    },
  );

  it('process stopped after the send and before recording it: the same note is recovered', async () => {
    db.stopBefore = 'authorized';
    await expect(run()).rejects.toThrow('process stopped');
    expect(portal.notes.size).toBe(1);
    expect(db.row.status).toBe('processing');

    service = startProcess();
    portal.lookup = 'behind';
    await run();
    expect(db.row).toMatchObject({
      status: 'reconciliation_required',
      lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      dpsNumber: 7,
    });

    service = startProcess();
    portal.lookup = 'current';
    await runNextJob();
    expect(portal.sent).toEqual([7, 7]);
    expect(portal.notes.size).toBe(1);
    expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
  });

  it('after any earlier send, a number of another note goes to manual review instead of being changed alone', async () => {
    portal.nextSends.push('lose-request');
    await run();
    portal.register(7, '49.90');

    await runNextJob();

    expect(portal.sent).toEqual([7]);
    expect(db.lastNumber).toBe(7);
    expect(db.row).toMatchObject({
      status: 'manual_review',
      lastErrorCode: 'DPS_NUMBER_USED_BY_OTHER_NFSE',
      dpsNumber: 7,
    });

    // A person asks to try again: the portal confirms it is another note and the new number is sent.
    await run({ review: 'renumber' });
    expect(portal.sent).toEqual([7, 8]);
    expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 8 });
  });

  it('process stopped after taking a new number: goes on with it, never with the DPS of the old one', async () => {
    portal.register(7, '49.90');
    const { saveDpsInfo } = db;
    db.saveDpsInfo = async (invoice) => {
      await saveDpsInfo(invoice);
      if (invoice.dpsNumber === 8) throw new Error('process stopped');
    };
    service = startProcess();
    await expect(run()).rejects.toThrow('process stopped');
    expect(db.row).toMatchObject({ status: 'processing', dpsNumber: 8 });

    db.saveDpsInfo = saveDpsInfo;
    service = startProcess();
    await run();

    expect(portal.sent).toEqual([7, 8]);
    expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 8 });
  });
});
