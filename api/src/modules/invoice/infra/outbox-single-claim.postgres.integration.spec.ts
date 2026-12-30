import { randomUUID } from 'node:crypto';
import {
  runAsSystem,
  runWithTenant,
} from '@/infra/persistence/typeorm/tenant-context.storage';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from '@/modules/nfe/testing/postgres-harness';
import type { OutboxMessage } from '../domain/outbox-message';
import { TypeOrmOutboxRepository } from './typeorm-outbox.repository';

const GATE = 7_301;
const LEASE_MS = 600_000;

describePostgres('outbox: one claim per message', () => {
  let h: PostgresHarness;
  let repo: TypeOrmOutboxRepository;
  /** The other process: the migration role, so the gate below never holds it. */
  let other: TypeOrmOutboxRepository;
  jest.setTimeout(120_000);

  beforeAll(async () => {
    h = await createPostgresHarness('outbox_claim');
    repo = new TypeOrmOutboxRepository(h.runtime, h.transactions);
    other = new TypeOrmOutboxRepository(h.admin, h.transactions);
  });
  afterAll(() => h?.close());

  const table = () => `"${h.schema}".outbox_messages`;
  beforeEach(() => h.admin.query(`DELETE FROM ${table()}`));

  const insert = (count: number) =>
    runWithTenant(h.tenantId, async () => {
      for (let i = 0; i < count; i += 1)
        await repo.insert({
          tenantId: h.tenantId,
          environment: 'live',
          type: 'invoice.emit',
          aggregateId: randomUUID(),
          payload: {},
          dedupeKey: randomUUID(),
        });
    });
  /** All ids, in the order they should run. */
  const ids = async () =>
    (
      await h.admin.query<{ id: string }[]>(
        `SELECT id FROM ${table()} ORDER BY available_at`,
      )
    ).map((row) => row.id);
  const claim = (
    from: TypeOrmOutboxRepository,
    limit: number,
    now: Date,
  ): Promise<OutboxMessage[]> =>
    runAsSystem('outbox-relay', () =>
      from.claimBatch(now, limit, new Date(now.getTime() + LEASE_MS)),
    );

  /**
   * Runs `meanwhile` after `repo` has read which messages are due and before it locks them: a
   * policy on the table makes that read wait for the gate.
   */
  const claimWhile = async (
    limit: number,
    now: Date,
    meanwhile: () => Promise<unknown>,
  ): Promise<OutboxMessage[]> => {
    await h.admin.query(
      `CREATE FUNCTION "${h.schema}".gate() RETURNS boolean LANGUAGE plpgsql VOLATILE AS
       $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE}); RETURN true; END $$`,
    );
    await h.admin.query(
      `CREATE POLICY gate ON ${table()} AS RESTRICTIVE FOR SELECT USING ("${h.schema}".gate())`,
    );
    const gate = h.admin.createQueryRunner();
    try {
      await gate.query('SELECT pg_advisory_lock($1)', [GATE]);
      const claimed = claim(repo, limit, now);
      try {
        for (;;) {
          const waiting = await h.admin.query<unknown[]>(
            `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND NOT granted
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            [GATE],
          );
          if (waiting.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await meanwhile();
      } finally {
        await gate.query('SELECT pg_advisory_unlock($1)', [GATE]);
      }
      return await claimed;
    } finally {
      await gate.release();
      await h.admin.query(`DROP POLICY gate ON ${table()}`);
      await h.admin.query(`DROP FUNCTION "${h.schema}".gate()`);
    }
  };

  it('leaves out what another process took after the read, and still fills the batch in order', async () => {
    await insert(5);
    const order = await ids();
    const now = new Date(Date.now() + 1_000);
    let first: OutboxMessage[] = [];
    const second = await claimWhile(2, now, async () => {
      first = await claim(other, 2, now);
    });
    expect(first.map((m) => m.id).sort()).toEqual(order.slice(0, 2).sort());
    expect(second.map((m) => m.id).sort()).toEqual(order.slice(2, 4).sort());
    expect([...first, ...second].map((m) => m.attempts)).toEqual([1, 1, 1, 1]);
  });

  it('takes back a message past its lease only once', async () => {
    await insert(1);
    const start = new Date(Date.now() + 1_000);
    await claim(repo, 1, start);
    const later = new Date(start.getTime() + LEASE_MS + 1_000);
    let first: OutboxMessage[] = [];
    const second = await claimWhile(1, later, async () => {
      first = await claim(other, 1, later);
    });
    expect(first.map((m) => m.attempts)).toEqual([2]);
    expect(second).toEqual([]);
  });

  it('leaves out a message completed after the read', async () => {
    await insert(1);
    const now = new Date(Date.now() + 1_000);
    const second = await claimWhile(1, now, () =>
      h.admin.query(
        `UPDATE ${table()} SET status = 'completed', completed_at = now()`,
      ),
    );
    expect(second).toEqual([]);
  });

  it('several processes at once never share a message, over many rounds', async () => {
    const claims = new Map<string, number>();
    const rounds = 60;
    for (let round = 0; round < rounds; round += 1) {
      await insert(20);
      const now = new Date(Date.now() + 1_000);
      const batches = await Promise.all(
        [1, 2, 3].map(() => claim(repo, 20, now)),
      );
      for (const { id } of batches.flat())
        claims.set(id, (claims.get(id) ?? 0) + 1);
    }
    expect([...claims.values()].filter((times) => times > 1)).toEqual([]);
    // Nothing is lost either: one more round takes whatever was locked by a neighbour.
    for (const { id } of await claim(repo, 2_000, new Date(Date.now() + 1_000)))
      claims.set(id, (claims.get(id) ?? 0) + 1);
    expect(claims.size).toBe(rounds * 20);
  });
});
