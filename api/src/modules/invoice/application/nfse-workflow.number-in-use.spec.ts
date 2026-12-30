/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { gunzipSync, gzipSync } from 'node:zlib';
import forge from 'node-forge';
import type { ConfigService } from '@nestjs/config';
import type { Dispatcher } from 'undici';
import { OpenNfseProvider } from '@/infra/external/nfse/open-nfse.provider';
import { Invoice } from '../domain/invoice';
import type { InvoiceEvent } from '../domain/invoice-event';
import { ConcurrentInvoiceTransitionError } from '../domain/errors';
import { fiscalSnapshotFor } from '../domain/fiscal/__fixtures__/fiscal-snapshot';
import { portalNfseXml } from '../domain/fiscal/__fixtures__/portal-nfse-xml';
import { DpsBuilder } from '../domain/fiscal/dps/dps-builder';
import { CLOSED_WITHOUT_CONFIRMATION } from '../domain/unconfirmed-registration';
import { DpsNumberingService } from './dps-numbering.service';
import { TypeOrmInvoiceRepository } from '../infra/typeorm-invoice.repository';
import { InvoiceWebhookPublisher } from './invoice-webhook.publisher';
import {
  DPS_REGISTRATION_UNCONFIRMED,
  NfseWorkflowService,
  NOT_FOUND_PROOF_DELAY_MS,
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

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  data: JSON.stringify(body),
});

/** A national portal in memory: one note per DPS number, and a lookup that may lag or fail. */
class SimulatedPortal {
  readonly agent = new MockAgent();
  /** DPS numbers in the order they were sent. */
  readonly sent: number[] = [];
  readonly notes = new Map<
    number,
    { accessKey: string; xml: string; idDps?: string }
  >();
  /** `unreadable`: the note comes without its DPS, so nobody can tell whose it is. */
  lookup: 'current' | 'behind' | 'down' | 'unreadable' = 'current';
  /** What happens to the next sends, one per send; `answer` when empty. */
  readonly nextSends: Array<
    'answer' | 'lose-answer' | 'lose-request' | ReturnType<typeof json>
  > = [];

  constructor() {
    this.agent.disableNetConnect();
    const portal = this.agent.get(ORIGIN);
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
        if (typeof outcome === 'object') return outcome;
        if (this.notes.has(number))
          return json(400, {
            ...head,
            erros: [
              { codigo: 'E0014', descricao: 'DPS já utilizada em uma NFS-e' },
            ],
          });
        const note = this.register(
          number,
          '100.00',
          /Id="(DPS[^"]+)"/.exec(xml)![1],
        );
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
        const asked = path.split('/').pop();
        if (
          !note ||
          this.lookup === 'behind' ||
          (note.idDps && note.idDps !== asked)
        )
          return json(404, {});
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
          nfseXmlGZipB64: gzipB64(
            this.lookup === 'unreadable'
              ? note.xml.replace(/<DPS[ >].*<\/DPS>/s, '')
              : note.xml,
          ),
        });
      })
      .persist();
  }

  register(number: number, amount: string, idDps?: string) {
    const note = {
      idDps,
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
  /** Hold an attempt right before it stores the DPS, right after, or right before it sends it. */
  beforeStore?: () => Promise<void>;
  afterStore?: () => Promise<void>;
  beforeSend?: () => Promise<void>;
  private stored = false;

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
      throw new ConcurrentInvoiceTransitionError(invoice.id);
    await this.save(invoice);
    this.statuses.push(invoice.status);
    return true;
  };
  /** The real repository writes the columns; only its WHERE is evaluated here. */
  saveDpsInfo = (invoice: Invoice, replaces: number | null) => {
    let columns = {};
    const builder = {
      update: () => builder,
      set: (values: object) => {
        columns = values;
        return builder;
      },
      where: () => builder,
      execute: () => {
        if (this.settled() || this.row.dpsNumber !== replaces)
          return Promise.resolve({ affected: 0 });
        this.row = { ...this.row, ...columns };
        return Promise.resolve({ affected: 1 });
      },
    };
    return new TypeOrmInvoiceRepository({
      repository: () => ({ createQueryBuilder: () => builder }),
    } as never).saveDpsInfo(invoice, replaces);
  };
  private settled = () => ['authorized', 'rejected'].includes(this.row.status);
  /** The condition of the provider's UPDATE; the real one runs in the fiscal PostgreSQL test. */
  private takes = (params: Record<string, unknown>): boolean => {
    const stored = JSON.parse(this.pending ?? 'null') as Record<
      string,
      unknown
    > | null;
    if (this.settled() || this.row.dpsNumber !== params.number) return false;
    return 'pendingId' in params
      ? stored?.id === params.pendingId
      : !stored || stored.nDPS !== params.nDPS || stored.serie !== params.serie;
  };
  reserveNext = () =>
    Promise.resolve({ series: '1', number: ++this.lastNumber });

  /** The two queries the provider's own store runs on the invoice row. */
  dataSource = {
    getRepository: () => ({
      createQueryBuilder: () => {
        let value: string | null = null;
        let params: Record<string, unknown> = {};
        const builder = {
          update: () => builder,
          set: () => builder,
          where: (_sql: unknown, values: Record<string, unknown>) => {
            params = values;
            return builder;
          },
          addSelect: () => builder,
          setParameter: (_name: string, pending: string) => {
            value = pending;
            return builder;
          },
          execute: async () => {
            await this.beforeStore?.();
            if (!this.takes(params)) return { affected: 0 };
            this.pending = value;
            this.stored = true;
            await this.afterStore?.();
            return { affected: 1 };
          },
          getOneOrFail: async () => {
            const read = {
              pendingEmission: this.pending
                ? (JSON.parse(this.pending) as unknown)
                : null,
            };
            // The library reads the stored DPS and then sends what it read.
            if (this.stored) await this.beforeSend?.();
            return read;
          },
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
  let currentCompany: typeof company;

  beforeAll(() => {
    pfx = testCertificate(password);
  });

  beforeEach(() => {
    currentCompany = { ...company };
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
    const companies = { findById: () => Promise.resolve(currentCompany) };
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

  describe('new number asked in manual review, and the send does not reach the portal', () => {
    beforeEach(async () => {
      portal.nextSends.push('lose-request');
      await run();
      portal.register(7, '49.90');
      await runNextJob();
      expect(db.row.lastErrorCode).toBe('DPS_NUMBER_USED_BY_OTHER_NFSE');
      portal.nextSends.push('lose-request');
      await run({ review: 'renumber' });
      expect(db.row).toMatchObject({ dpsNumber: 8, lastErrorCode: null });
    });

    it('is sent again with the new number', async () => {
      await runNextJob();

      expect(portal.sent).toEqual([7, 8, 8]);
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 8 });
    });

    it('can be discarded 1 hour after the last send', async () => {
      portal.nextSends.push(...Array<'lose-request'>(5).fill('lose-request'));
      await drain();
      expect(db.row).toMatchObject({ status: 'manual_review', dpsNumber: 8 });

      ageLastSend(NOT_FOUND_PROOF_DELAY_MS);
      await run({ review: 'discard' });
      expect(db.row.status).toBe('rejected');
    });
  });

  it('first send: another number is taken and its send does not reach the portal, so it is sent again', async () => {
    portal.register(7, '49.90');
    portal.nextSends.push('answer', 'lose-request');
    await run();
    expect(db.row).toMatchObject({
      status: 'reconciliation_required',
      dpsNumber: 8,
      lastErrorCode: null,
    });
    await runNextJob();

    expect(portal.sent).toEqual([7, 8, 8]);
    expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 8 });
  });

  it('process stopped after taking a new number: goes on with it, never with the DPS of the old one', async () => {
    portal.register(7, '49.90');
    const { saveDpsInfo } = db;
    db.saveDpsInfo = async (invoice, replaces) => {
      const taken = await saveDpsInfo(invoice, replaces);
      if (invoice.dpsNumber === 8) throw new Error('process stopped');
      return taken;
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

  /** The last send happened `ms` ago. */
  const ageLastSend = (ms: number) => {
    const pending = JSON.parse(db.pending!) as Record<string, unknown>;
    pending.lastAttemptAt = new Date(Date.now() - ms).toISOString();
    db.pending = JSON.stringify(pending);
  };
  /** The government has the note, but neither the send nor the lookup said so. */
  const emitWithLostAnswer = async () => {
    portal.nextSends.push('lose-answer');
    portal.lookup = 'behind';
    await run();
    expect(portal.notes.size).toBe(1);
    expect(db.row.status).toBe('reconciliation_required');
  };
  const drain = async () => {
    while (db.jobs.length > 0) await runNextJob();
  };
  const blocked = json(403, {});
  const otherRule = json(400, {
    erros: [{ codigo: 'E9999', descricao: 'Regra fictícia' }],
  });

  describe('two attempts of the same invoice at the same time', () => {
    /** The first attempt stops at `point` while a second one runs to the end. */
    const overlap = async (
      point: 'beforeStore' | 'afterStore' | 'beforeSend',
    ) => {
      let open!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      db[point] = () => {
        db[point] = undefined;
        reached();
        return gate;
      };
      const first = run().then(
        () => 'done',
        (error: unknown) => error,
      );
      await waiting;
      await startProcess().process({
        invoiceId: db.row.id,
        tenantId,
        companyId: company.id,
      });
      open();
      return first;
    };

    it('the one that finds the DPS already taken sends nothing', async () => {
      const first = await overlap('beforeStore');

      expect(first).toBeInstanceOf(ConcurrentInvoiceTransitionError);
      expect(portal.sent).toEqual([7]);
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
    });

    it('the one that stored the DPS sends nothing after the other one settled it', async () => {
      await overlap('afterStore');

      expect(portal.sent).toEqual([7]);
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
    });

    it.each(['current', 'behind'] as const)(
      'both send the same DPS and the lookup is %s: one note, same number',
      async (lookup) => {
        portal.lookup = lookup;
        await overlap('beforeSend');

        expect(portal.sent).toEqual([7, 7]);
        expect(portal.notes.size).toBe(1);
        expect(db.lastNumber).toBe(7);
        expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
      },
    );

    it.each([
      ['HTTP 403', blocked],
      ['another rule', otherRule],
    ])(
      'the first sender is refused (%s) after the other one lost the answer: only the portal decides',
      async (_case, refusal) => {
        portal.lookup = 'behind';
        portal.nextSends.push('lose-answer', refusal);
        await overlap('beforeSend');

        expect(portal.sent).toEqual([7, 7]);
        expect(db.statuses).not.toContain('rejected');
        portal.lookup = 'current';
        await drain();
        expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
      },
    );
  });

  it.each(['behind', 'down', 'unreadable'] as const)(
    'first send, number used and lookup %s: keeps the number and never sends again',
    async (lookup) => {
      portal.register(7, '49.90');
      portal.lookup = lookup;
      await run();
      await drain();

      expect(portal.sent).toEqual([7]);
      expect(db.lastNumber).toBe(7);
      expect(db.row).toMatchObject({ status: 'manual_review', dpsNumber: 7 });
    },
  );

  describe('company data edited while the result is unknown', () => {
    it('the next lookups ask for the DPS as it was sent', async () => {
      await emitWithLostAnswer();
      currentCompany.municipalityCode = '3304557';
      await runNextJob();
      portal.lookup = 'current';
      await drain();

      expect(portal.sent).toEqual([7, 7]);
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
      expect(db.row.dpsId).toContain('DPS3550308');
    });

    it.each(['sweep', 'discard'] as const)(
      '%s in manual review finds the note',
      async (review) => {
        await emitWithLostAnswer();
        currentCompany.municipalityCode = '3304557';
        portal.nextSends.push(...Array<'lose-request'>(5).fill('lose-request'));
        await drain();
        expect(db.row.status).toBe('manual_review');

        portal.lookup = 'current';
        ageLastSend(NOT_FOUND_PROOF_DELAY_MS);
        await run({ review, autoDiscard: true });
        expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
      },
    );
  });

  describe('refusals', () => {
    it.each([
      ['HTTP 403', blocked],
      ['another rule', otherRule],
      [
        'another rule, in `mensagens`',
        json(400, {
          mensagens: [{ codigo: 'E9999', descricao: 'Regra fictícia' }],
        }),
      ],
    ])(
      'a clear one on the first send (%s) rejects at once',
      async (_case, refusal) => {
        portal.nextSends.push(refusal);
        await run();

        expect(portal.sent).toEqual([7]);
        expect(db.row.status).toBe('rejected');
        expect(db.jobs).toEqual([]);
      },
    );

    it.each([
      ['HTTP 403', blocked],
      ['another rule', otherRule],
    ])(
      'one after an unknown result (%s) waits for the portal',
      async (_case, refusal) => {
        await emitWithLostAnswer();
        portal.nextSends.push(refusal);
        await runNextJob();
        expect(db.row.status).toBe('reconciliation_required');

        portal.lookup = 'current';
        await drain();
        expect(portal.notes.size).toBe(1);
        expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
        expect(db.statuses).not.toContain('rejected');
      },
    );

    it.each([
      ['no error code', json(400, {})],
      [
        'an access key next to a message',
        json(400, {
          chaveAcesso: '1'.repeat(50),
          mensagens: [{ codigo: 'E9999', descricao: 'Aviso' }],
        }),
      ],
      ['HTTP 409', json(409, {})],
    ])(
      'an unclear answer to the first send (%s) waits for the portal',
      async (_case, answer) => {
        portal.nextSends.push(answer);
        await run();
        expect(db.row.status).toBe('reconciliation_required');
      },
    );
  });

  it('a note the portal showed but could not be read stays in review when it is no longer found', async () => {
    await emitWithLostAnswer();
    await drain();
    portal.lookup = 'unreadable';
    await run({ review: 'sweep', autoDiscard: true });
    portal.lookup = 'behind';
    ageLastSend(NOT_FOUND_PROOF_DELAY_MS);
    await run({ review: 'sweep', autoDiscard: true });
    await run({ review: 'discard' });

    expect(db.row.status).toBe('manual_review');
  });

  it.each(['sweep', 'discard'] as const)(
    '%s: "not found" only gives the sale back 1 hour after the last send',
    async (review) => {
      portal.nextSends.push(...Array<'lose-request'>(6).fill('lose-request'));
      await run();
      await drain();
      expect(db.row.status).toBe('manual_review');

      ageLastSend(NOT_FOUND_PROOF_DELAY_MS - 60_000);
      await run({ review, autoDiscard: true });
      expect(db.row.status).toBe('manual_review');

      ageLastSend(NOT_FOUND_PROOF_DELAY_MS);
      await run({ review, autoDiscard: true });
      expect(db.row.status).toBe('rejected');
      expect(portal.notes.size).toBe(0);
    },
  );

  describe('closing an invoice the portal never settled', () => {
    const DAY = 24 * 3_600_000;
    const close = () =>
      run({ review: 'close', closeReason: 'Conferi no portal: sem a nota' });
    /** In review: the government says the number is used, and the lookup shows nothing. */
    const stuck = async () => {
      portal.register(7, '100.00');
      portal.lookup = 'behind';
      await run();
      await drain();
      expect(db.row).toMatchObject({
        status: 'manual_review',
        lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      });
      ageLastSend(DAY);
    };

    it('ends it rejected, with the reason, the same number and nothing sent', async () => {
      await stuck();
      await close();

      expect(db.row).toMatchObject({
        status: 'rejected',
        lastErrorCode: CLOSED_WITHOUT_CONFIRMATION,
        dpsNumber: 7,
      });
      expect(db.row.lastErrorMessage).toContain('Conferi no portal');
      expect(db.lastNumber).toBe(7);
      expect(portal.sent).toEqual([7]);
      // A second request finds it closed and changes nothing.
      const statuses = [...db.statuses];
      await close();
      expect(db.statuses).toEqual(statuses);
    });

    it('the last lookup shows the note: the invoice is authorized instead', async () => {
      await stuck();
      portal.lookup = 'current';
      await close();
      expect(db.row).toMatchObject({ status: 'authorized', dpsNumber: 7 });
    });

    it('the last lookup shows a note of another sale: rejected as such', async () => {
      await stuck();
      portal.register(7, '49.90');
      portal.lookup = 'current';
      await close();
      expect(db.row).toMatchObject({
        status: 'rejected',
        lastErrorCode: 'DPS_NUMBER_USED_BY_OTHER_NFSE',
      });
    });

    it.each(['down', 'unreadable'] as const)(
      'the last lookup is %s: stays in review',
      async (lookup) => {
        await stuck();
        portal.lookup = lookup;
        await close();
        expect(db.row.status).toBe('manual_review');
      },
    );

    it('stays in review while the last send is recent, and can be closed later', async () => {
      await stuck();
      ageLastSend(DAY - 60_000);
      await close();
      expect(db.row).toMatchObject({
        status: 'manual_review',
        lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      });
      ageLastSend(DAY);
      await close();
      expect(db.row.status).toBe('rejected');
    });

    it('needs a reason, and does not take an invoice in review for something else', async () => {
      await stuck();
      await run({ review: 'close' });
      expect(db.row.status).toBe('manual_review');
      db.row = { ...db.row, lastErrorCode: 'PORTAL_NFSE_UNVERIFIED' };
      await close();
      expect(db.row.status).toBe('manual_review');
    });

    describe('after it was closed', () => {
      beforeEach(async () => {
        await stuck();
        db.row = { ...db.row, emailSnapshot: { send: true } };
        await close();
        expect(db.row.status).toBe('rejected');
        // Changed after the send: the note is still looked for by the Id it was sent with.
        currentCompany.municipalityCode = '3304557';
      });

      it('the daily check changes nothing while the portal shows nothing', async () => {
        await run({ review: 'closed-check' });
        portal.lookup = 'down';
        await run({ review: 'closed-check' });
        expect(db.row).toMatchObject({
          status: 'rejected',
          lastErrorCode: CLOSED_WITHOUT_CONFIRMATION,
        });
      });

      it('the note shows up in the daily check: valid again, without e-mail to the customer', async () => {
        portal.notes.get(7)!.idDps = db.row.dpsId!;
        portal.lookup = 'current';
        await run({ review: 'closed-check' });
        await run({ review: 'closed-check' });
        expect(db.row).toMatchObject({
          status: 'authorized',
          accessKey: portal.notes.get(7)!.accessKey,
          emailSnapshot: { send: false },
          lastErrorCode: null,
        });
        expect(db.statuses.filter((s) => s === 'authorized')).toHaveLength(1);
        expect(portal.sent).toEqual([7]);
      });

      it('the number is of another sale: stays rejected and is no longer looked for', async () => {
        portal.register(7, '49.90');
        portal.lookup = 'current';
        await run({ review: 'closed-check' });
        expect(db.row).toMatchObject({
          status: 'rejected',
          lastErrorCode: 'DPS_NUMBER_USED_BY_OTHER_NFSE',
        });
      });

      it('the note shows up in the feed while the lookup by number still shows nothing', async () => {
        const { accessKey } = portal.notes.get(7)!;
        await run({ review: 'found', accessKey });
        expect(db.row).toMatchObject({ status: 'authorized', accessKey });
      });
    });

    it('a note of the feed settles an invoice still in review, only when it is of this sale', async () => {
      await stuck();
      const mine = portal.notes.get(7)!;
      const other = portal.register(7, '49.90');
      await run({ review: 'found', accessKey: other.accessKey });
      expect(db.row).toMatchObject({
        status: 'manual_review',
        lastErrorCode: DPS_REGISTRATION_UNCONFIRMED,
      });
      portal.notes.set(7, mine);
      await run({ review: 'found', accessKey: mine.accessKey });
      expect(db.row.status).toBe('authorized');
    });

    it('no other rejected invoice comes back', async () => {
      portal.nextSends.push(otherRule);
      await run();
      expect(db.row.status).toBe('rejected');
      const { accessKey } = portal.register(7, '100.00');
      await run({ review: 'closed-check' });
      await run({ review: 'found', accessKey });
      expect(db.row.status).toBe('rejected');
    });
  });
});
