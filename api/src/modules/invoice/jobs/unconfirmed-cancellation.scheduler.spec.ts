import { UnconfirmedCancellationScheduler } from './unconfirmed-cancellation.scheduler';

describe('UnconfirmedCancellationScheduler', () => {
  const find = jest.fn();
  const add = jest.fn();
  const build = (tenants: string[]) =>
    new UnconfirmedCancellationScheduler(
      {
        visit: async (_kind: string, work: (t: string) => Promise<void>) => {
          for (const tenant of tenants) await work(tenant);
        },
      } as never,
      { findUnconfirmedCancellations: find } as never,
      { add } as never,
    );
  const rows = (tenantId: string, n: number, environment = 'live') =>
    Array.from({ length: n }, (_, i) => ({
      id: `${tenantId}-${i}`,
      tenantId,
      companyId: 'c',
      environment,
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    add.mockResolvedValue({});
  });

  it('queues one attempt per invoice, live and test apart', async () => {
    find.mockResolvedValue([...rows('a', 1), ...rows('b', 1, 'test')]);
    await build(['t']).handle();
    expect(add.mock.calls).toEqual([
      [
        'nfse-cancellation',
        'cancel',
        { invoiceId: 'a-0', companyId: 'c', tenantId: 't' },
        expect.objectContaining({
          attempts: 1,
          idempotencyKey: expect.stringMatching(
            /^cancellation-check:a-0:\d+$/,
          ) as string,
        }),
      ],
      [
        'nfse-cancellation-test',
        'cancel',
        { invoiceId: 'b-0', companyId: 'c', tenantId: 't' },
        expect.anything(),
      ],
    ]);
  });

  it('gives each workspace a share and stops at the limit of the run', async () => {
    find.mockImplementation((tenant: string, limit: number) =>
      Promise.resolve(rows(tenant, limit)),
    );
    await build(['a', 'b', 'c', 'd', 'e', 'f']).handle();
    expect(find).toHaveBeenCalledTimes(5);
    expect(add).toHaveBeenCalledTimes(50);
  });

  it('one invoice that cannot be queued does not stop the others', async () => {
    find.mockResolvedValue(rows('a', 2));
    add.mockRejectedValueOnce(new Error('redis'));
    await build(['a']).handle();
    expect(add).toHaveBeenCalledTimes(2);
  });
});
