import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from '@/modules/nfe/testing/postgres-harness';
import { TenantWorkDiscovery } from '@/infra/persistence/typeorm/tenant-work-discovery';
import { BillingUsageService } from '@/modules/billing/application/billing-usage.service';
import { TypeOrmBillingRepository } from '@/modules/billing/infra/typeorm-billing.repository';
import { TypeOrmCreditTransactionRepository } from '@/modules/credits/infra/typeorm-credit-transaction.repository';
import { InvoiceLifecycleService } from './application/invoice-lifecycle.service';
import { OutboxService } from './application/outbox.service';
import { ConcurrentInvoiceTransitionError } from './domain/errors';
import { Invoice } from './domain/invoice';
import { InvoiceEvent } from './domain/invoice-event';
import {
  CLOSED_WITHOUT_CONFIRMATION,
  DPS_REGISTRATION_UNCONFIRMED,
} from './domain/unconfirmed-registration';
import { TypeOrmInvoiceEventRepository } from './infra/typeorm-invoice-event.repository';
import { TypeOrmInvoiceRepository } from './infra/typeorm-invoice.repository';
import { TypeOrmOutboxRepository } from './infra/typeorm-outbox.repository';

const ACCESS_KEY = '35503082211222333000181000000000000126120000000017';

describePostgres('invoice closed without the portal confirmation', () => {
  let h: PostgresHarness;
  let invoices: TypeOrmInvoiceRepository;
  let lifecycle: InvoiceLifecycleService;
  let next = 1;
  const notices = { publishBestEffort: jest.fn() };
  jest.setTimeout(120_000);

  beforeAll(async () => {
    h = await createPostgresHarness('closed_invoice');
    invoices = new TypeOrmInvoiceRepository(h.helper);
    const billing = new TypeOrmBillingRepository(h.runtime, h.transactions);
    lifecycle = new InvoiceLifecycleService(
      h.unitOfWork,
      { delete: () => Promise.resolve() } as never,
      new BillingUsageService(billing),
      billing,
      new OutboxService(new TypeOrmOutboxRepository(h.runtime, h.transactions)),
      invoices,
      new TypeOrmInvoiceEventRepository(h.helper),
      new TypeOrmCreditTransactionRepository(h.helper),
      notices as never,
    );
  });
  afterAll(() => h?.close());
  beforeEach(() => notices.publishBestEffort.mockClear());

  const load = async (id: string) =>
    (await invoices.findByIdAndTenantId(id, h.tenantId))!;
  /** A live invoice with its credit reserved, in review because its number is used. */
  const inReview = async () => {
    const invoice = Invoice.create(
      {
        companyId: h.liveCompanyId,
        environment: 'live',
        customer: null,
        service: {
          description: 'Serviço',
          code: '010601',
          municipalityCode: '3550308',
        },
        amount: 100,
        competenceDate: new Date('2026-11-01'),
      },
      h.tenantId,
    );
    await lifecycle.submit(
      invoice,
      InvoiceEvent.create(invoice.id, null, 'queued'),
      null,
    );
    const number = next++;
    await h.admin.query(
      `UPDATE "${h.schema}".nfse_invoices SET status = 'manual_review', dps_series = '1', dps_number = $2, last_error_code = $3 WHERE id = $1`,
      [invoice.id, number, DPS_REGISTRATION_UNCONFIRMED],
    );
    return { id: invoice.id, number };
  };
  const close = async (id: string) => {
    const invoice = await load(id);
    invoice.setRejected(CLOSED_WITHOUT_CONFIRMATION, 'motivo');
    return lifecycle.transition(
      invoice,
      invoice.transitionTo('rejected', 'motivo'),
    );
  };
  const revive = async (id: string) => {
    const invoice = await load(id);
    invoice.setAuthorized(ACCESS_KEY, 1);
    return lifecycle.transition(invoice, invoice.reviveAfterClosing('achada'));
  };
  const usage = async () => {
    const [row] = await h.admin.query<
      Array<{ reserved: number; authorized: number }>
    >(
      `SELECT coalesce(sum(reserved), 0)::int AS reserved, coalesce(sum(authorized), 0)::int AS authorized FROM "${h.schema}".billing_usage_periods`,
    );
    return row;
  };
  const credits = (id: string) =>
    h.admin.query<Array<{ type: string; amount: string }>>(
      `SELECT c.type, c.amount FROM "${h.schema}".credit_transactions c
        WHERE c.reserved_invoice_id = $1 OR c.related_transaction_id IN
          (SELECT r.id FROM "${h.schema}".credit_transactions r WHERE r.reserved_invoice_id = $1)
        ORDER BY c.created_at`,
      [id],
    );

  it('gives the credit back once, even when closed twice at the same time', async () => {
    const before = await usage();
    const { id } = await inReview();
    expect((await usage()).reserved).toBe(before.reserved + 1);

    const results = await Promise.allSettled([close(id), close(id)]);

    expect(
      results.filter((r) => r.status === 'fulfilled' && r.value),
    ).toHaveLength(1);
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(ConcurrentInvoiceTransitionError);
    expect(await usage()).toEqual(before);
    expect((await credits(id)).map((c) => c.type)).toEqual([
      'invoice_authorized',
      'invoice_rejected',
    ]);
  });

  it('found later: valid again, the owner is told and the credit does not move', async () => {
    const { id } = await inReview();
    await close(id);
    const [usageBefore, creditsBefore] = [await usage(), await credits(id)];
    notices.publishBestEffort.mockClear();

    expect(await revive(id)).toBe(true);

    expect((await load(id)).toSnapshot()).toMatchObject({
      status: 'authorized',
      accessKey: ACCESS_KEY,
      lastErrorCode: null,
      emailSnapshot: { send: false },
    });
    expect(await usage()).toEqual(usageBefore);
    expect(await credits(id)).toEqual(creditsBefore);
    expect(notices.publishBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        notice: expect.objectContaining({
          kind: 'invoice-found-after-closing',
          invoiceId: id,
        }) as unknown,
      }),
    );
  });

  it('finds what is still unsettled, by number and by day, inside its workspace only', async () => {
    const review = await inReview();
    const closed = await inReview();
    await close(closed.id);
    const other = await inReview();
    await h.admin.query(
      `UPDATE "${h.schema}".nfse_invoices SET status = 'rejected', last_error_code = 'FISCAL_REJECTED' WHERE id = $1`,
      [other.id],
    );
    const byNumber = (number: number, series = '1', tenant = h.tenantId) =>
      invoices.findUnsettledByDps(tenant, {
        companyId: h.liveCompanyId,
        environment: 'live',
        series,
        number,
      });
    expect((await byNumber(review.number))?.id).toBe(review.id);
    expect((await byNumber(closed.number))?.id).toBe(closed.id);
    expect(await byNumber(other.number)).toBeNull();
    expect(await byNumber(review.number, '2')).toBeNull();
    expect(
      await byNumber(
        review.number,
        '1',
        '00000000-0000-4000-8000-000000000001',
      ),
    ).toBeNull();

    const since = new Date(Date.now() - 60_000);
    const found = await invoices.findClosedWithoutConfirmation(
      h.tenantId,
      since,
      50,
    );
    expect(found.map((i) => i.id)).toContain(closed.id);
    expect(found.map((i) => i.id)).not.toContain(review.id);
    expect(found.map((i) => i.id)).not.toContain(other.id);
    expect(
      await invoices.findClosedWithoutConfirmation(
        h.tenantId,
        new Date(Date.now() + 60_000),
        50,
      ),
    ).toEqual([]);

    const tenants: string[] = [];
    await new TenantWorkDiscovery(h.runtime).visit(
      'closed-without-confirmation',
      (tenantId) => {
        tenants.push(tenantId);
        return Promise.resolve();
      },
    );
    expect(tenants).toEqual([h.tenantId]);
  });
});
