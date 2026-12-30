import type { NfeConsultResult } from '@/infra/external/nfe/sefaz/signed-nfe';
import type { OutboxMessage } from '@/modules/invoice/domain/outbox-message';
import { makeTestA1 } from '../../../test/fixtures/nfe/test-a1';
import { MAX_EVENT_LOOKS } from './application/nfe-event-reconcile';
import { NfeSefazAccess } from './application/nfe-sefaz-access';
import { createNfeStack, type NfeStack } from './testing/nfe-stack';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from './testing/postgres-harness';

const TEXT = 'Corrigir o endereço de entrega para a Rua das Flores, 20';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lost = () => ({ kind: 'uncertain', reason: 'timeout' }) as const;

type Kind = 'cancellation' | 'letter';
type Type = 'nfe.cancel' | 'nfe.correct' | 'nfe.reconcile';

describePostgres('NF-e events the SEFAZ does not confirm', () => {
  let h: PostgresHarness;
  let s: NfeStack;
  let handled: Set<string>;

  beforeAll(async () => {
    h = await createPostgresHarness('nfeunconfirmed');
    s = createNfeStack(h);
  }, 120_000);
  afterAll(() => h?.close());
  beforeEach(() => {
    handled = new Set();
    closeBreaker();
  });
  afterEach(() => {
    s.hooks.beforeEvent = undefined;
    s.hooks.consult = undefined;
    jest.restoreAllMocks();
  });

  const closeBreaker = () => {
    s.redis.values.clear();
    s.redis.sets.clear();
  };
  const waiting = async (type: Type, id: string): Promise<OutboxMessage[]> =>
    (await s.messages(type, id)).filter((m) => !handled.has(m.id));
  /** Hands over what waits now, each message once; what it queues is left for the next call. */
  const step = async (type: Type, id: string, stack = s) => {
    const handler = {
      'nfe.cancel': stack.cancelHandler,
      'nfe.correct': stack.correctHandler,
      'nfe.reconcile': stack.reconcile,
    }[type];
    for (const message of await waiting(type, id)) {
      handled.add(message.id);
      closeBreaker();
      await handler.handle({ ...message, attempts: 1 });
    }
  };
  const eventOf = async (id: string) =>
    (
      await h.admin.query<
        Array<{ status: string; tracked_at: Date | null; updated_at: Date }>
      >(
        `SELECT * FROM "${h.schema}".nfe_document_events WHERE document_id = $1`,
        [id],
      )
    )[0];
  const trackedSince = (id: string, ago: number | null) =>
    h.admin.query(
      `UPDATE "${h.schema}".nfe_document_events SET tracked_at = $2 WHERE document_id = $1`,
      [id, ago === null ? null : new Date(Date.now() - ago)],
    );
  const sendType = (kind: Kind): Type =>
    kind === 'letter' ? 'nfe.correct' : 'nfe.cancel';
  const consulted = async (id: string) =>
    (
      (await s.fake.consult.consultByKey(
        String((await s.row(id)).access_key),
        {} as never,
      )) as unknown as { value: NfeConsultResult }
    ).value;
  /** The SEFAZ has it (or not), the answer was lost, and no look gets an answer either. */
  const unanswered = async (kind: Kind, arrived = true) => {
    const id = await s.issue('FAKE-100');
    const text = arrived ? `${TEXT} FAKE-EVT-TIMEOUT` : TEXT;
    if (kind === 'letter')
      await s.correctService.correct(id, h.tenantId, 'test', text);
    else await s.cancelService.cancel(id, h.tenantId, 'test', text);
    if (!arrived) s.hooks.beforeEvent = lost;
    await step(sendType(kind), id);
    s.hooks.beforeEvent = undefined;
    s.hooks.consult = lost;
    return id;
  };
  const firstLooks = async (id: string) => {
    for (let look = 1; look <= MAX_EVENT_LOOKS; look += 1)
      await step('nfe.reconcile', id);
  };
  const pauseOf = (message: OutboxMessage) =>
    message.availableAt.getTime() - Date.now();
  const settled = { cancellation: 'cancelled', letter: 'authorized' };

  describe.each<Kind>(['cancellation', 'letter'])('%s', (kind) => {
    it('goes on being looked at, farther apart, and ends when the SEFAZ shows it', async () => {
      const id = await unanswered(kind);
      await firstLooks(id);
      const [next, ...others] = await waiting('nfe.reconcile', id);
      expect(others).toHaveLength(0);
      expect(pauseOf(next)).toBeGreaterThan(2.9 * HOUR);
      expect(pauseOf(next)).toBeLessThanOrEqual(3 * HOUR);

      await trackedSince(id, 2 * DAY);
      await step('nfe.reconcile', id);
      const [daily] = await waiting('nfe.reconcile', id);
      expect(pauseOf(daily)).toBeGreaterThan(23.9 * HOUR);
      expect((await eventOf(id)).status).toBe('pending_check');
      // Nothing is sent again without a clear answer.
      expect(await s.messages(sendType(kind), id)).toHaveLength(1);

      s.hooks.consult = undefined;
      await step('nfe.reconcile', id);
      expect((await eventOf(id)).status).toBe('registered');
      expect((await s.row(id)).status).toBe(settled[kind]);
    });

    it('stops by itself after a long time, and a person can still ask', async () => {
      const id = await unanswered(kind);
      await firstLooks(id);
      await trackedSince(id, 31 * DAY);
      await step('nfe.reconcile', id);
      expect(await waiting('nfe.reconcile', id)).toHaveLength(0);
      expect((await eventOf(id)).status).toBe('pending_check');

      s.hooks.consult = undefined;
      const doc = await s.consult.sync(id, h.tenantId, 'test');
      expect(doc.status).toBe(settled[kind]);
      expect((await eventOf(id)).status).toBe('registered');
    });

    it('asked by a person, changes nothing without a clear answer', async () => {
      const id = await unanswered(kind);
      const before = await eventOf(id);
      const looks = await s.messages('nfe.reconcile', id);
      await s.consult.sync(id, h.tenantId, 'test');
      expect(await eventOf(id)).toEqual(before);
      expect(await s.messages('nfe.reconcile', id)).toHaveLength(looks.length);
      expect(await s.messages(sendType(kind), id)).toHaveLength(1);
    });

    it('asked by a person, sends the same request once when the SEFAZ says it has no such event', async () => {
      const id = await unanswered(kind, false);
      s.hooks.consult = undefined;
      await Promise.all([
        s.consult.sync(id, h.tenantId, 'test'),
        s.consult.sync(id, h.tenantId, 'test'),
      ]);
      expect(await s.messages(sendType(kind), id)).toHaveLength(2);
      await step(sendType(kind), id);
      expect((await eventOf(id)).status).toBe('registered');
    });

    it('that had already stopped before the mark existed is left alone', async () => {
      const id = await unanswered(kind);
      for (const { id: message } of await waiting('nfe.reconcile', id))
        handled.add(message);
      await trackedSince(id, null);
      const before = await eventOf(id);
      const sent = (await s.messages(undefined, id)).length;

      // The SEFAZ would show it now.
      s.hooks.consult = undefined;
      await s.consult.sync(id, h.tenantId, 'test');
      expect(await eventOf(id)).toEqual(before);
      expect(await s.messages(undefined, id)).toHaveLength(sent);
      expect((await s.row(id)).status).toBe(
        kind === 'letter' ? 'authorized' : 'cancelling',
      );
      const timeline = await s.timeline.timeline(id, h.tenantId, 'test');
      expect(timeline.some((entry) => entry.canSync)).toBe(false);
    });

    it('that still had a look in line when the mark was created goes on', async () => {
      const id = await unanswered(kind);
      await trackedSince(id, null);
      const { updated_at: sentAt } = await eventOf(id);
      await step('nfe.reconcile', id);
      const event = await eventOf(id);
      expect(event.tracked_at).not.toBeNull();
      // The same send: its looks keep their keys.
      expect(event.updated_at).toEqual(sentAt);
      expect(await waiting('nfe.reconcile', id)).toHaveLength(1);
      const timeline = await s.timeline.timeline(id, h.tenantId, 'test');
      expect(timeline.filter((entry) => entry.canSync)).toHaveLength(1);
    });
  });

  it('a letter the SEFAZ calls a duplicate and does not show is not sent again by a person', async () => {
    const id = await unanswered('letter');
    s.hooks.consult = undefined;
    const value = await consulted(id);
    await h.admin.query(
      `UPDATE "${h.schema}".nfe_document_events SET c_stat = '573' WHERE document_id = $1`,
      [id],
    );
    s.hooks.consult = () => ({ kind: 'ok', value: { ...value, events: [] } });
    await s.consult.sync(id, h.tenantId, 'test');
    expect((await eventOf(id)).status).toBe('pending_check');
    expect(await s.messages('nfe.correct', id)).toHaveLength(1);
  });

  it('keeps looking when the certificate does not open for a long time', async () => {
    const id = await unanswered('cancellation');
    await h.admin.query(
      `UPDATE "${h.schema}".nfe_document_events SET updated_at = now() - interval '8 days', tracked_at = now() - interval '8 days' WHERE document_id = $1`,
      [id],
    );
    jest
      .spyOn(NfeSefazAccess.prototype, 'certificate')
      .mockRejectedValue(new Error('no certificate'));
    await step('nfe.reconcile', id);
    const [next] = await waiting('nfe.reconcile', id);
    expect(pauseOf(next)).toBeGreaterThan(23.9 * HOUR);
  });

  it('a send that ends after a later one took its place leaves the event moving', async () => {
    const id = await s.issue('FAKE-100');
    await s.cancelService.cancel(id, h.tenantId, 'test', TEXT);
    const [message] = await s.messages('nfe.cancel', id);
    let answer!: () => void;
    const slow = new Promise<ReturnType<typeof lost>>((resolve) => {
      answer = () => resolve(lost());
    });
    let entered!: () => void;
    const sending = new Promise<void>((resolve) => (entered = resolve));
    s.hooks.beforeEvent = () => {
      entered();
      return slow as never;
    };
    const first = s.cancelHandler.handle({ ...message, attempts: 1 });
    await sending;
    s.hooks.beforeEvent = lost;
    await step('nfe.cancel', id);
    await step('nfe.reconcile', id);
    expect((await eventOf(id)).status).toBe('pending');
    answer();
    await first;
    expect((await eventOf(id)).status).toBe('pending');
    s.hooks.beforeEvent = undefined;
    await step('nfe.cancel', id);
    expect((await s.row(id)).status).toBe('cancelled');
  });

  it('tells the account, for a live note, only after a day', async () => {
    const live = createNfeStack(h, {
      production: true,
      certificate: makeTestA1({
        cnpj: '11222333000181',
        password: 'senha-ficticia',
      }),
    });
    const id = await live.issue('FAKE-100', 'live');
    await live.cancelService.cancel(
      id,
      h.tenantId,
      'live',
      `${TEXT} FAKE-EVT-TIMEOUT`,
    );
    await step('nfe.cancel', id, live);
    live.hooks.consult = lost;
    live.noticeSpy.mockClear();
    await step('nfe.reconcile', id, live);
    expect(live.noticeSpy).not.toHaveBeenCalled();
    await trackedSince(id, DAY + HOUR);
    await step('nfe.reconcile', id, live);
    expect(live.noticeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: h.tenantId,
        notice: expect.objectContaining({
          kind: 'nfe-event-unconfirmed',
          documentId: id,
          model: 55,
          request: 'cancellation',
        }) as unknown,
      }),
    );
  });
});
