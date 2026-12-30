/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { gzipSync } from 'node:zlib';
import forge from 'node-forge';
import type { Dispatcher } from 'undici';
import { OpenNfseProvider } from '@/infra/external/nfse/open-nfse.provider';
import { CANCELLATION_XML } from '@/modules/portal-sync/__fixtures__/portal-events';
import { cancellationReason } from '../domain/cancellation-reason';
import { Invoice } from '../domain/invoice';
import type { InvoiceEvent } from '../domain/invoice-event';
import type { FiscalJobData } from './nfse-workflow.service';
import { NfseCancellationService } from './nfse-cancellation.service';

// The real SDK (not the suite's stub): only the network is simulated.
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
const taxId = '11222333000181';
const accessKey = synthChaveAcesso(7, taxId);
const HOUR_MS = 3_600_000;

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  data: JSON.stringify(body),
});
const refusal = (codigo: string) =>
  json(400, { erro: [{ codigo, descricao: `Recusa ${codigo}` }] });

function testCertificate(password: string): Buffer {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 86_400_000);
  certificate.setSubject([{ name: 'commonName', value: `Empresa ${taxId}` }]);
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

type Send =
  /** The event is registered and the answer arrives. */
  | 'answer'
  /** The event is registered and the answer does not arrive. */
  | 'lose-answer'
  /** Nothing is registered and no answer arrives. */
  | 'lose-request'
  | ReturnType<typeof json>;

/** The national portal in memory: at most one cancellation event for the note. */
class SimulatedPortal {
  readonly agent = new MockAgent();
  registered = false;
  sends = 0;
  lookup: 'current' | 'down' | 'gateway-404' = 'current';
  readonly nextSends: Send[] = [];

  constructor(connectionError?: Error) {
    this.agent.disableNetConnect();
    const portal = this.agent.get('https://sefin.nfse.gov.br');
    const events = `/SefinNacional/nfse/${accessKey}/eventos`;
    const event = {
      tipoAmbiente: 1,
      versaoAplicativo: 'simulado',
      dataHoraProcessamento: '2026-12-01T12:00:00.000Z',
      eventoXmlGZipB64: gzipSync(Buffer.from(CANCELLATION_XML)).toString(
        'base64',
      ),
    };
    if (connectionError)
      portal
        .intercept({ method: 'POST', path: events })
        .replyWithError(connectionError);
    portal
      .intercept({ method: 'POST', path: events })
      .reply(() => {
        this.sends += 1;
        const outcome = this.nextSends.shift() ?? 'answer';
        if (typeof outcome === 'object') return outcome;
        if (outcome === 'lose-request') return json(503, {});
        if (this.registered) return refusal('E0802');
        this.registered = true;
        return outcome === 'answer' ? json(201, event) : json(503, {});
      })
      .persist();
    portal
      .intercept({ method: 'GET', path: `${events}/101101/1` })
      .reply(() => {
        if (this.lookup === 'down') return json(503, {});
        if (this.lookup === 'gateway-404')
          return { statusCode: 404, data: '<html>not found</html>' };
        return this.registered
          ? json(200, event)
          : { ...refusal('E1'), statusCode: 404 };
      })
      .persist();
  }
}

/** What survives a process restart: the invoice row, with the cancellation event stored on it. */
class Database {
  pending: Record<string, unknown> | null = null;
  /** The process stops when it tries to record the next status. */
  stopOnce = false;
  constructor(public row: ReturnType<Invoice['toSnapshot']>) {}

  load = () => Promise.resolve(Invoice.reconstitute({ ...this.row }));
  save = (invoice: Invoice) => {
    this.row = invoice.toSnapshot();
    if (this.row.status !== 'cancelling') this.pending = null;
    return Promise.resolve(invoice);
  };
  transition = async (invoice: Invoice, _event: InvoiceEvent) => {
    if (this.stopOnce) {
      this.stopOnce = false;
      throw new Error('process stopped');
    }
    await this.save(invoice);
    return true;
  };
  /** Moves the stored event `ms` into the past, as if that time had gone by. */
  age(ms: number): void {
    if (!this.pending) return;
    delete this.pending.notBefore;
    this.pending.lastAttemptAt = new Date(
      new Date(this.pending.lastAttemptAt as string).getTime() - ms,
    ).toISOString();
  }
  /** The two queries the provider's own store runs on the invoice row. */
  dataSource = {
    getRepository: () => ({
      createQueryBuilder: () => {
        let value = 'null';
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
            if (this.row.status !== 'cancelling')
              return Promise.resolve({ affected: 0 });
            this.pending = JSON.parse(value) as Record<string, unknown>;
            return Promise.resolve({ affected: 1 });
          },
          getOneOrFail: () =>
            Promise.resolve({
              pendingEmission: this.pending && { ...this.pending },
            }),
        };
        return builder;
      },
    }),
  };
}

describe('NfseCancellationService with the real provider: confirmation at the portal', () => {
  const password = 'senha-ficticia';
  let pfx: Buffer;
  let portal: SimulatedPortal;
  let db: Database;
  let service: NfseCancellationService;
  let publish: jest.Mock;
  let forCompany: jest.Mock;
  let job: FiscalJobData;

  beforeAll(() => {
    pfx = testCertificate(password);
  });

  const setup = (connectionError?: Error) => {
    portal = new SimulatedPortal(connectionError);
    const created = Invoice.create(
      {
        companyId: 'company-1',
        environment: 'live',
        customer: null,
        service: {
          description: 'Serviço',
          code: '010101',
          municipalityCode: '3550308',
        },
        amount: 100,
        competenceDate: new Date('2026-10-14'),
      } as never,
      tenantId,
    );
    const invoice = Invoice.reconstitute({
      ...created.toSnapshot(),
      status: 'authorized',
      authorizedAt: new Date(),
      accessKey,
    });
    invoice.requestCancellation(
      cancellationReason('issue_error', 'Valor informado incorretamente'),
    );
    db = new Database(invoice.toSnapshot());
    job = { invoiceId: invoice.id, tenantId, companyId: 'company-1' };
    publish = jest.fn().mockResolvedValue(undefined);
    forCompany = jest.fn().mockResolvedValue({
      pfxBuffer: pfx,
      password,
      source: 'own',
      holder: { taxId, kind: 'cnpj', name: 'Empresa Teste' },
      eventAuthor: { cnpj: taxId },
    });
    const provider = new OpenNfseProvider(
      db.dataSource as never,
      { get: () => undefined } as never,
      {
        useProxy: () => Promise.resolve(true),
        dispatcherFor: () =>
          Promise.resolve(portal.agent as unknown as Dispatcher),
      } as never,
    );
    service = new NfseCancellationService(
      { findByIdAndTenantId: db.load, save: db.save } as never,
      {
        findById: () =>
          Promise.resolve({
            id: 'company-1',
            taxId,
            legalName: 'Empresa Teste',
          }),
      } as never,
      { forCompany } as never,
      { resolve: () => provider, isSimulated: () => false } as never,
      { transition: db.transition } as never,
      { publish } as never,
    );
  };

  beforeEach(() => setup());

  /** One delivery of the job; false when it failed and the queue would try again. */
  const attempt = () =>
    service.process(job).then(
      () => true,
      () => false,
    );
  /** The queue ran out of attempts; each send of the round has the same outcome. */
  const exhaust = async (attempts = 3) => {
    for (let i = 0; i < attempts; i += 1) {
      if (await attempt()) return;
      db.age(0);
    }
    await service.handleExhausted(job, new Error('timeout'));
  };
  const events = () => publish.mock.calls.map((call: unknown[]) => call[1]);

  it('keeps the invoice cancelling, with the reason, while no answer came', async () => {
    portal.nextSends.push('lose-answer', 'lose-request', 'lose-request');
    await exhaust();
    expect(db.row.status).toBe('cancelling');
    expect(db.row.lastErrorCode).toBe('CANCELLATION_UNCONFIRMED');
    expect(events()).toEqual([]);
  });

  it('a later check finds the event registered and cancels the invoice', async () => {
    portal.nextSends.push('lose-answer', 'lose-request', 'lose-request');
    await exhaust();
    db.age(HOUR_MS);
    expect(await attempt()).toBe(true);
    expect(db.row.status).toBe('cancelled');
    expect(db.row.lastErrorCode).toBeNull();
    expect(events()).toEqual(['nfse.invoice.cancelled']);
  });

  it('a later check registers the event when no send had arrived', async () => {
    portal.nextSends.push('lose-request', 'lose-request', 'lose-request');
    await exhaust();
    expect(db.row.status).toBe('cancelling');
    db.age(HOUR_MS);
    expect(await attempt()).toBe(true);
    expect(portal.registered).toBe(true);
    expect(db.row.status).toBe('cancelled');
  });

  it('keeps the invoice cancelling when the process stopped after the send', async () => {
    db.stopOnce = true;
    expect(await attempt()).toBe(false);
    await service.handleExhausted(job, new Error('stalled'));
    expect(db.row.status).toBe('cancelling');
    expect(await attempt()).toBe(true);
    expect(db.row.status).toBe('cancelled');
  });

  it.each([
    ['an answer without the event', json(201, { ok: true })],
    ['an answer without a known error', json(400, { detalhe: 'erro' })],
    [
      'an event that cannot be read',
      json(201, { eventoXmlGZipB64: gzipSync('<x/>').toString('base64') }),
    ],
  ])('keeps the invoice cancelling after %s', async (_case, answer) => {
    portal.nextSends.push(answer);
    await exhaust(1);
    expect(db.row.status).toBe('cancelling');
    expect(events()).toEqual([]);
  });

  describe('a refusal that comes after a send without answer', () => {
    it('is not the end when the portal has the event', async () => {
      portal.nextSends.push('lose-answer', refusal('E0822'));
      await attempt();
      db.age(0);
      expect(await attempt()).toBe(true);
      expect(db.row.status).toBe('cancelled');
    });

    it('ends the request when the portal has no event, some time after that send', async () => {
      portal.nextSends.push('lose-request', refusal('E0822'), refusal('E0822'));
      await attempt();
      db.age(0);
      expect(await attempt()).toBe(false);
      expect(db.row.status).toBe('cancelling');
      db.age(HOUR_MS);
      expect(await attempt()).toBe(true);
      expect(db.row.status).toBe('authorized');
      expect(db.row.lastErrorCode).toBe('E0822');
      expect(events()).toEqual(['nfse.invoice.cancellation_rejected']);
    });

    it.each(['down', 'gateway-404'] as const)(
      'waits while the lookup is not conclusive (%s)',
      async (lookup) => {
        portal.lookup = lookup;
        portal.nextSends.push('lose-answer', refusal('E0822'));
        await attempt();
        db.age(HOUR_MS);
        expect(await attempt()).toBe(false);
        await service.handleExhausted(job, new Error('recusa'));
        expect(db.row.status).toBe('cancelling');
      },
    );

    it('waits when the refusal says the note has another event', async () => {
      portal.nextSends.push('lose-request', refusal('E0840'));
      await attempt();
      db.age(HOUR_MS);
      expect(await attempt()).toBe(false);
      expect(db.row.status).toBe('cancelling');
    });

    it('waits when that send came after one that was only throttled', async () => {
      portal.nextSends.push(json(429, {}), 'lose-answer', json(429, {}));
      for (let i = 0; i < 3; i += 1) {
        expect(await attempt()).toBe(false);
        db.age(0);
      }
      await service.handleExhausted(job, new Error('429'));
      expect(db.row.status).toBe('cancelling');
    });
  });

  describe('keeps the normal end', () => {
    const backToOwner = (code: string) => {
      expect(db.row.status).toBe('authorized');
      expect(db.row.lastErrorCode).toBe(code);
      expect(events()).toEqual(['nfse.invoice.cancellation_rejected']);
    };

    it('of a clear refusal of the first send', async () => {
      portal.nextSends.push(refusal('E0822'));
      expect(await attempt()).toBe(true);
      expect(portal.sends).toBe(1);
      backToOwner('E0822');
    });

    it('of a clear refusal after sends that were only throttled', async () => {
      portal.nextSends.push(json(429, {}), refusal('E0822'));
      await attempt();
      db.age(0);
      expect(await attempt()).toBe(true);
      backToOwner('E0822');
    });

    it('when nothing was sent because the certificate could not be used', async () => {
      forCompany.mockRejectedValue(new Error('certificate not found'));
      await exhaust();
      expect(portal.sends).toBe(0);
      backToOwner('CANCELLATION_PROCESSING_FAILED');
    });

    it('when the certificate stopped opening after a send that was only throttled', async () => {
      portal.nextSends.push(json(429, {}));
      await attempt();
      db.age(0);
      const readable = (await forCompany()) as object;
      forCompany.mockResolvedValue({
        ...readable,
        pfxBuffer: Buffer.from('ilegível'),
      });
      await exhaust(1);
      expect(portal.sends).toBe(1);
      backToOwner('CANCELLATION_PROCESSING_FAILED');
    });

    it('when the connection was never opened', async () => {
      setup(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      );
      await exhaust(1);
      expect(portal.sends).toBe(0);
      backToOwner('CANCELLATION_PROCESSING_FAILED');
    });

    it('when every send was throttled or blocked before the portal read it', async () => {
      portal.nextSends.push(
        json(429, {}),
        { statusCode: 403, data: '<html>blocked</html>' },
        json(429, {}),
      );
      await exhaust();
      expect(portal.sends).toBe(3);
      backToOwner('CANCELLATION_PROCESSING_FAILED');
    });

    it('and a new request after it starts over', async () => {
      portal.nextSends.push(refusal('E0822'));
      await attempt();
      const invoice = await db.load();
      invoice.requestCancellation(
        cancellationReason('other', 'Pedido refeito com outro motivo'),
      );
      await db.save(invoice);
      expect(await attempt()).toBe(true);
      expect(db.row.status).toBe('cancelled');
    });
  });

  it('a cut connection is not proof that nothing was sent', async () => {
    setup(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await exhaust(1);
    expect(db.row.status).toBe('cancelling');
  });
});
