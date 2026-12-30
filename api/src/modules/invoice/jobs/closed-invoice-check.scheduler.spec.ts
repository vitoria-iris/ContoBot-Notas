import { ClosedInvoiceCheckScheduler } from './closed-invoice-check.scheduler';

describe('ClosedInvoiceCheckScheduler', () => {
  const now = new Date('2026-12-10T06:50:00Z');
  const build = (rows: Record<string, number>) => {
    const find = jest.fn((tenantId: string, _since: Date, limit: number) =>
      Promise.resolve(
        Array.from({ length: Math.min(limit, rows[tenantId]) }, (_, i) => ({
          id: `${tenantId}-${i}`,
          tenantId,
          companyId: 'c',
          environment: i === 0 ? 'test' : 'live',
        })),
      ),
    );
    const add = jest.fn().mockResolvedValue({});
    const visit = jest.fn(
      async (_kind: string, work: (tenantId: string) => Promise<void>) => {
        for (const tenantId of Object.keys(rows)) await work(tenantId);
      },
    );
    const scheduler = new ClosedInvoiceCheckScheduler(
      { visit } as never,
      { findClosedWithoutConfirmation: find } as never,
      { add } as never,
    );
    return { scheduler, find, add, visit };
  };

  it('queues one query-only check a day per closed invoice, in the queue of its environment', async () => {
    const { scheduler, find, add, visit } = build({ a: 2 });
    await scheduler.run(now);
    expect(visit).toHaveBeenCalledWith(
      'closed-without-confirmation',
      expect.any(Function),
    );
    expect(find).toHaveBeenCalledWith(
      'a',
      new Date('2026-06-13T06:50:00Z'),
      50,
    );
    const calls = add.mock.calls as Array<
      [string, string, { review: string }, { idempotencyKey: string }]
    >;
    expect(calls.map(([queue]) => queue)).toEqual([
      'nfse-reconciliation-test',
      'nfse-reconciliation',
    ]);
    for (const [, , data] of calls) expect(data.review).toBe('closed-check');
    const day = Math.floor(now.getTime() / 86_400_000);
    expect(calls[1][3].idempotencyKey).toBe(`closed-check:a-1:${day}`);
  });

  it('shares the run between workspaces, and one failure does not stop the rest', async () => {
    const { scheduler, add } = build({ a: 500, b: 3 });
    add.mockRejectedValueOnce(new Error('redis down'));
    await scheduler.run(now);
    expect(add).toHaveBeenCalledTimes(53);
  });
});
