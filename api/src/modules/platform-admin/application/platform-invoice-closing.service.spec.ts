import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { getDatabaseScope } from '@/infra/persistence/typeorm/tenant-context.storage';
import { PlatformInvoiceClosingDto } from '../http/platform-invoice-closing.controller';
import { PlatformInvoiceClosingService } from './platform-invoice-closing.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INVOICE = '22222222-2222-4222-8222-222222222222';
const actor = { authUserId: 'u', email: 'admin@corvo.tech', ipHash: 'h' };
const HOUR = 3_600_000;
const now = new Date('2026-12-10T12:00:00Z');
const REASON = 'Conferi no portal do governo';

function build(
  over: {
    status?: string;
    lastErrorCode?: string;
    missing?: boolean;
    reviewedHours?: number[];
  } = {},
) {
  const order: string[] = [];
  const createdAt = new Date(now.getTime() - 100 * HOUR);
  const status = over.status ?? 'manual_review';
  const invoice = {
    id: INVOICE,
    companyId: 'c',
    environment: 'live',
    status,
    toSnapshot: () => ({
      status,
      createdAt,
      dpsSeries: '1',
      dpsNumber: 7,
      lastErrorCode: over.lastErrorCode ?? 'DPS_REGISTRATION_UNCONFIRMED',
    }),
  };
  const invoices = {
    findByIdAndTenantId: jest.fn(() => {
      expect(getDatabaseScope()).toMatchObject({ tenantId: TENANT });
      return Promise.resolve(over.missing ? null : invoice);
    }),
  };
  const events = {
    findByInvoiceId: jest.fn().mockResolvedValue(
      (over.reviewedHours ?? [24]).map((hours) => ({
        toStatus: 'manual_review',
        createdAt: new Date(now.getTime() - hours * HOUR),
      })),
    ),
  };
  const queues = {
    add: jest.fn(() => {
      order.push('queue');
      return Promise.resolve({});
    }),
  };
  const audit = {
    insert: jest.fn(() => {
      order.push('audit');
      return Promise.resolve({});
    }),
  };
  const service = new PlatformInvoiceClosingService(
    invoices as never,
    events as never,
    queues as never,
    audit as never,
  );
  return { service, queues, audit, order };
}

describe('PlatformInvoiceClosingService', () => {
  it('records who, why and which invoice before asking the worker to close it', async () => {
    const { service, queues, audit, order } = build();
    await expect(
      service.request(actor, TENANT, INVOICE, REASON, now),
    ).resolves.toEqual({ invoiceId: INVOICE, accepted: true });
    expect(order).toEqual(['audit', 'queue']);
    expect(audit.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'u',
        actorEmail: 'admin@corvo.tech',
        action: 'invoice_close_requested',
        targetTenantId: TENANT,
        reason: REASON,
        payload: {
          invoiceId: INVOICE,
          dpsSeries: '1',
          dpsNumber: 7,
          checkedOnPortal: true,
        },
      }),
    );
    expect(queues.add).toHaveBeenCalledWith(
      'nfse-reconciliation',
      'reconcile',
      {
        invoiceId: INVOICE,
        tenantId: TENANT,
        companyId: 'c',
        review: 'close',
        closeReason: REASON,
      },
      expect.objectContaining({ idempotencyKey: `review-close:${INVOICE}` }),
    );
  });

  it.each([
    ['unknown invoice', { missing: true }, 'RESOURCE_NOT_FOUND'],
    ['already settled', { status: 'authorized' }, 'INVOICE_NOT_CLOSABLE'],
    [
      'still being checked',
      { status: 'reconciliation_required' },
      'INVOICE_NOT_CLOSABLE',
    ],
    [
      'in review for another reason',
      { lastErrorCode: 'PORTAL_NFSE_UNVERIFIED' },
      'INVOICE_NOT_CLOSABLE',
    ],
    ['too recent', { reviewedHours: [23.9] }, 'INVOICE_CLOSE_TOO_SOON'],
    [
      'came back to review a short time ago',
      { reviewedHours: [90, 1] },
      'INVOICE_CLOSE_TOO_SOON',
    ],
  ])('%s: refused, nothing recorded or queued', async (_name, over, code) => {
    const { service, order } = build(over);
    await expect(
      service.request(actor, TENANT, INVOICE, REASON, now),
    ).rejects.toMatchObject({ response: { code } });
    expect(order).toEqual([]);
  });

  it('does not queue when the record of who asked cannot be written', async () => {
    const { service, audit, queues } = build();
    audit.insert.mockRejectedValue(new Error('db down'));
    await expect(
      service.request(actor, TENANT, INVOICE, REASON, now),
    ).rejects.toThrow('db down');
    expect(queues.add).not.toHaveBeenCalled();
  });

  it.each([
    [{ checkedOnPortal: true, reason: `  ${REASON}  ` }, []],
    [{ checkedOnPortal: false, reason: REASON }, ['checkedOnPortal']],
    [{ reason: REASON }, ['checkedOnPortal']],
    [{ checkedOnPortal: 'true', reason: REASON }, ['checkedOnPortal']],
    [{ checkedOnPortal: true, reason: '         curto' }, ['reason']],
    [{ checkedOnPortal: true, reason: 'x'.repeat(501) }, ['reason']],
    [{ checkedOnPortal: true }, ['reason']],
  ])('body %j: invalid fields %j', async (body, fields) => {
    const errors = await validate(
      plainToInstance(PlatformInvoiceClosingDto, body),
    );
    expect(errors.map((e) => e.property)).toEqual(fields);
  });
});
