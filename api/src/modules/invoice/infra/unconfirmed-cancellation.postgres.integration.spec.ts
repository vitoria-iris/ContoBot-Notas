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
import { UnconfirmedCancellationScheduler } from '../jobs/unconfirmed-cancellation.scheduler';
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

  it('finds a recent cancellation only when it is marked as unconfirmed', async () => {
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
        checkedAt: expect.any(Date) as Date,
      },
    ]);
    await expect(
      invoices.findUnconfirmedCancellations(randomUUID(), 10),
    ).resolves.toEqual([]);
  });

  it('finds a cancellation with no news for hours, and the one checked longest ago first', async () => {
    const settle = `UPDATE "${db.schema}".nfse_invoices SET status = 'authorized' WHERE status = 'cancelling'`;
    await db.admin.query(settle);
    const age = (invoice: Invoice, hours: number) =>
      db.admin.query(
        `UPDATE "${db.schema}".nfse_invoices SET updated_at = now() - make_interval(hours => $2) WHERE id = $1`,
        [invoice.id, hours],
      );
    const marked = await insert('cancelling');
    marked.recordUnconfirmedCancellation('Sem confirmação');
    await invoices.save(marked, db.tenantId, { lastErrorOnly: true });
    const running = await insert('cancelling');
    const quiet = await insert('cancelling');
    const settled = await insert('authorized');
    await age(marked, 1);
    await age(running, 5);
    await age(quiet, 7);
    await age(settled, 7);
    const found = async (limit = 10) =>
      (await invoices.findUnconfirmedCancellations(db.tenantId, limit)).map(
        ({ id }) => id,
      );
    await expect(found()).resolves.toEqual([quiet.id, marked.id]);

    // A check that ends without an answer sends the invoice to the end of the line.
    quiet.recordUnconfirmedCancellation('Sem confirmação');
    await invoices.save(quiet, db.tenantId, { lastErrorOnly: true });
    await expect(found()).resolves.toEqual([marked.id, quiet.id]);
    await expect(found(1)).resolves.toEqual([marked.id]);

    await db.admin.query(settle);
    const silent = await insert('cancelling');
    const visit = async () => {
      const owners: string[] = [];
      await new TenantWorkDiscovery(db.runtime).visit(
        'unconfirmed-cancellation',
        (tenantId) => {
          owners.push(tenantId);
          return Promise.resolve();
        },
      );
      return owners;
    };
    await expect(visit()).resolves.toEqual([]);
    await age(silent, 7);
    await expect(visit()).resolves.toEqual([db.tenantId]);
  });

  it('never picks up by itself a request made before requests were tracked', async () => {
    await db.admin.query(
      `UPDATE "${db.schema}".nfse_invoices SET status = 'authorized' WHERE status = 'cancelling'`,
    );
    const table = `"${db.schema}".nfse_invoices`;
    const untracked = await insert('cancelling');
    await db.admin.query(
      `UPDATE ${table} SET cancellation_tracked_at = NULL WHERE id = $1`,
      [untracked.id],
    );
    // The process of the version before this one asked again: it only writes the request time.
    const other = await insert('cancelling');
    await db.admin.query(
      `UPDATE ${table} SET cancellation_requested_at = cancellation_requested_at + interval '1 second' WHERE id = $1`,
      [other.id],
    );
    // An untracked request saved again by this version stays untracked.
    const stored = await invoices.findByIdAndTenantId(
      untracked.id,
      db.tenantId,
    );
    await invoices.save(stored!, db.tenantId);
    await db.admin.query(
      `UPDATE ${table} SET updated_at = now() - interval '90 days' WHERE status = 'cancelling'`,
    );

    const queued: string[] = [];
    const run = () =>
      new UnconfirmedCancellationScheduler(
        new TenantWorkDiscovery(db.runtime),
        invoices,
        {
          add: (_queue: string, _name: string, job: { invoiceId: string }) => {
            queued.push(job.invoiceId);
            return Promise.resolve({});
          },
        } as never,
      ).handle();
    await run();
    expect(queued).toEqual([]);

    const tracked = await insert('cancelling');
    await db.admin.query(
      `UPDATE ${table} SET updated_at = now() - interval '7 hours' WHERE id = $1`,
      [tracked.id],
    );
    await run();
    expect(queued).toEqual([tracked.id]);
  });

  it('a request registered during the issuance is tracked only when this version registered it', async () => {
    const issuing = async () => {
      const invoice = await insert('authorized');
      await db.admin.query(
        `UPDATE "${db.schema}".nfse_invoices SET status = 'processing' WHERE id = $1`,
        [invoice.id],
      );
      return invoice;
    };
    const applied = async (invoice: Invoice) => {
      const copy = Invoice.reconstitute({
        ...invoice.toSnapshot(),
        status: 'authorized',
      });
      copy.requestCancellation(
        cancellationReason('issue_error', 'Valor informado incorretamente'),
      );
      await invoices.save(copy, db.tenantId, {
        preserveCancellationRequest: true,
      });
      const [row] = await db.admin.query<{ tracked: boolean | null }[]>(
        `SELECT cancellation_tracked_at = cancellation_requested_at AS tracked FROM "${db.schema}".nfse_invoices WHERE id = $1 AND status = 'cancelling'`,
        [invoice.id],
      );
      return row.tracked;
    };
    const intent = {
      code: 'issue_error' as const,
      description: 'Valor informado incorretamente',
      requestedAt: new Date('2026-10-14T12:00:00.123Z'),
    };
    const now = await issuing();
    await invoices.registerCancellationIntent(now.id, db.tenantId, intent);
    await expect(applied(now)).resolves.toBe(true);
    const before = await issuing();
    await db.admin.query(
      `UPDATE "${db.schema}".nfse_invoices SET cancellation_requested_at = now() WHERE id = $1`,
      [before.id],
    );
    await expect(applied(before)).resolves.toBeNull();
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
