import { randomUUID } from 'node:crypto';
import { OpenNfseProvider } from '@/infra/external/nfse/open-nfse.provider';
import { TenantWorkDiscovery } from '@/infra/persistence/typeorm/tenant-work-discovery';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from '@/modules/nfe/testing/postgres-harness';
import { cancellationReason } from '../domain/cancellation-reason';
import { ConcurrentInvoiceTransitionError } from '../domain/errors';
import { Invoice } from '../domain/invoice';
import { TypeOrmInvoiceRepository } from './typeorm-invoice.repository';

describePostgres('unconfirmed cancellations on PostgreSQL', () => {
  let db: PostgresHarness;
  let invoices: TypeOrmInvoiceRepository;
  let provider: OpenNfseProvider;
  jest.setTimeout(120_000);

  beforeAll(async () => {
    db = await createPostgresHarness('cancelunconf');
    invoices = new TypeOrmInvoiceRepository(db.helper);
    provider = new OpenNfseProvider(db.runtime, {
      get: () => undefined,
    } as never);
  });
  afterAll(() => db?.close());

  const insert = async (status: 'authorized' | 'cancelling') => {
    const created = Invoice.create(
      {
        companyId: db.liveCompanyId,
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
      db.tenantId,
    );
    const invoice = Invoice.reconstitute({
      ...created.toSnapshot(),
      status: 'authorized',
      authorizedAt: new Date(),
      accessKey: randomUUID().replaceAll('-', '').padEnd(50, '0'),
    });
    if (status === 'cancelling')
      invoice.requestCancellation(
        cancellationReason('issue_error', 'Valor informado incorretamente'),
      );
    await invoices.insert(invoice, db.tenantId);
    return invoice;
  };
  const identity = (invoice: Invoice) => ({
    invoiceId: invoice.id,
    tenantId: db.tenantId,
    environment: 'live' as const,
  });
  const event = (over: object = {}) =>
    ({
      kind: 'cancelamento_simples',
      id: 'evento',
      firstAttemptAt: new Date(),
      lastAttemptAt: new Date(),
      ...over,
    }) as never;
  const store = (invoice: Invoice) =>
    (
      provider as unknown as {
        store(p: unknown): { save(entry: unknown): Promise<void> };
      }
    ).store(identity(invoice));

  it('finds only the cancellations marked as unconfirmed', async () => {
    const waiting = await insert('cancelling');
    await insert('cancelling');
    await insert('authorized');
    const discovery = new TenantWorkDiscovery(db.runtime);
    const owners: string[] = [];
    const visit = () =>
      discovery.visit('unconfirmed-cancellation', (tenantId) => {
        owners.push(tenantId);
        return Promise.resolve();
      });
    await visit();
    expect(owners).toEqual([]);

    waiting.recordUnconfirmedCancellation('Sem confirmação');
    await invoices.save(waiting, db.tenantId, { lastErrorOnly: true });
    await visit();
    expect(owners).toEqual([db.tenantId]);
    await expect(
      invoices.findUnconfirmedCancellations(db.tenantId, 10),
    ).resolves.toEqual([
      {
        id: waiting.id,
        tenantId: db.tenantId,
        companyId: db.liveCompanyId,
        environment: 'live',
      },
    ]);
    await expect(
      invoices.findUnconfirmedCancellations(randomUUID(), 10),
    ).resolves.toEqual([]);
  });

  it('a stored event may be registered unless every send is known not to have been', async () => {
    const invoice = await insert('cancelling');
    const mayBe = () => provider.cancellationMayBeRegistered(identity(invoice));
    await expect(mayBe()).resolves.toBe(false);
    await store(invoice).save(event());
    await expect(mayBe()).resolves.toBe(true);
    await store(invoice).save(event({ notRegistered: true }));
    await expect(mayBe()).resolves.toBe(false);
  });

  it('stores no cancellation event on an invoice that is not being cancelled', async () => {
    const invoice = await insert('authorized');
    await expect(store(invoice).save(event())).rejects.toBeInstanceOf(
      ConcurrentInvoiceTransitionError,
    );
  });
});
