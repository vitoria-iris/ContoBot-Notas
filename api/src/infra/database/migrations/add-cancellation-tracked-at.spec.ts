import type { QueryRunner } from 'typeorm';
import { AddCancellationTrackedAt1797200000000 } from './1797200000000-AddCancellationTrackedAt';

function fakeRunner() {
  const queries: string[] = [];
  const runner = {
    connection: {
      options: { schema: 'corvo' },
      driver: { escape: (v: string) => `"${v}"` },
    },
    query: jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve(undefined);
    }),
  } as unknown as QueryRunner;
  return { runner, queries };
}

describe('AddCancellationTrackedAt', () => {
  it('up adds the nullable cancellation_tracked_at timestamptz column', async () => {
    const { runner, queries } = fakeRunner();
    await new AddCancellationTrackedAt1797200000000().up(runner);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(
      /"corvo"\.nfse_invoices\s+ADD COLUMN cancellation_tracked_at timestamptz/,
    );
    expect(queries[0]).not.toMatch(/NOT NULL/i);
  });

  it('down drops the column', async () => {
    const { runner, queries } = fakeRunner();
    await new AddCancellationTrackedAt1797200000000().down(runner);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(
      /"corvo"\.nfse_invoices\s+DROP COLUMN cancellation_tracked_at/,
    );
  });
});
