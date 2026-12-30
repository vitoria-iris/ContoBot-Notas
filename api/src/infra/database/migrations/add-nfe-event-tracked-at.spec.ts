import type { QueryRunner } from 'typeorm';
import { AddNfeEventTrackedAt1797300000000 } from './1797300000000-AddNfeEventTrackedAt';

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

describe('AddNfeEventTrackedAt', () => {
  it('up adds the nullable tracked_at timestamptz column', async () => {
    const { runner, queries } = fakeRunner();
    await new AddNfeEventTrackedAt1797300000000().up(runner);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(
      /"corvo"\.nfe_document_events\s+ADD COLUMN tracked_at timestamptz/,
    );
    expect(queries[0]).not.toMatch(/NOT NULL/i);
  });

  it('down drops the column', async () => {
    const { runner, queries } = fakeRunner();
    await new AddNfeEventTrackedAt1797300000000().down(runner);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(
      /"corvo"\.nfe_document_events\s+DROP COLUMN tracked_at/,
    );
  });
});
