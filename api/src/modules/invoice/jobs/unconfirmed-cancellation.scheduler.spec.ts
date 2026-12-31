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
        { invoiceId: 'a-0', companyId: 'c', tenantId: 'a' },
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
        { invoiceId: 'b-0', companyId: 'c', tenantId: 'b' },
        expect.anything(),
      ],
    ]);
  });

  it('gives each workspace a share and stops at the limit of the run', async () => {
    find.mockImplementation((tenant: string, limit: number) =>
      Promise.resolve(rows(tenant, limit)),
    );
    await build(['a', 'b', 'c', 'd', 'e', 'f']).handle();
    expect(add).toHaveBeenCalledTimes(50);
    const perTenant = new Map<string, number>();
    for (const [, , { tenantId }] of add.mock.calls as [
      string,
      string,
      { tenantId: string },
    ][])
      perTenant.set(tenantId, (perTenant.get(tenantId) ?? 0) + 1);
    expect(Object.fromEntries(perTenant)).toEqual({
      a: 9,
      b: 9,
      c: 8,
      d: 8,
      e: 8,
      f: 8,
    });
  });

  it('with more workspaces than places, the ones checked longest ago come first', async () => {
    const tenants = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const checkedAt = new Map(tenants.map((t, i) => [t, new Date(i)]));
    find.mockImplementation((tenant: string) =>
      Promise.resolve([
        { ...rows(tenant, 1)[0], checkedAt: checkedAt.get(tenant) },
      ]),
    );
    const run = async () => {
      add.mockClear();
      await build(tenants).handle();
      return (add.mock.calls as [string, string, { tenantId: string }][]).map(
        ([, , { tenantId }]) => tenantId,
      );
    };
    const first = await run();
    expect(first).toEqual(tenants.slice(0, 50));
    for (const tenant of first) checkedAt.set(tenant, new Date(1000));
    expect((await run()).slice(0, 10)).toEqual(tenants.slice(50));
  });

  it('one invoice that cannot be queued does not stop the others', async () => {
    find.mockResolvedValue(rows('a', 2));
    add.mockRejectedValueOnce(new Error('redis'));
    await build(['a']).handle();
    expect(add).toHaveBeenCalledTimes(2);
  });
});
