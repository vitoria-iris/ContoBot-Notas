import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import { CertificateLoadError } from '@/infra/external/nfe/sefaz/certificate-loader';
import { CertificateNotFoundError } from '@/modules/certificate/domain/errors';
import { certificateUploaded } from '@/shared/events/certificate-uploaded.events';
import type { OutboxMessage } from '@/modules/invoice/domain/outbox-message';
import { makeTestA1 } from '../../../test/fixtures/nfe/test-a1';
import { MAX_EVENT_LOOKS } from './application/nfe-event-reconcile';
import { NfeSefazAccess } from './application/nfe-sefaz-access';
import {
  createPostgresHarness,
  describePostgres,
  type PostgresHarness,
} from './testing/postgres-harness';
import { createNfeStack, type NfeStack } from './testing/nfe-stack';

const REASON = 'Cancelamento por erro na digitação do pedido';
/** The `outbox.maxAttempts` of the stack: the relay does not deliver a message again after it. */
const MAX_ATTEMPTS = 10;

/** Only the clock is replaced: PostgreSQL needs the real timers. */
const REAL_TIMERS = [
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'setImmediate',
  'clearImmediate',
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
] as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describePostgres('NF-e and NFC-e when a certificate cannot be opened', () => {
  let h: PostgresHarness;
  let s: NfeStack;
  let certificate: jest.SpyInstance;

  beforeAll(async () => {
    h = await createPostgresHarness('nfecertretry');
    s = createNfeStack(h);
  }, 120000);
  afterAll(async () => h?.close());
  beforeEach(() => {
    s.redis.values.clear();
    s.redis.sets.clear();
    s.hooks.beforeIssue = undefined;
    certificate = jest.spyOn(NfeSefazAccess.prototype, 'certificate');
  });
  afterEach(() => jest.restoreAllMocks());

  const unavailable = () =>
    certificate.mockRejectedValue(new CertificateReadUnavailableError());
  const accept = async (scenario = 'FAKE-100') =>
    (
      await s.intake.submit(
        h.tenantId,
        'test',
        s.input(scenario),
        `cert-${Math.random()}`,
      )
    ).id;
  /** The newest message of this type, as the relay would deliver it for the n-th time. */
  const newest = async (
    type: string,
    id: string,
    attempts = 1,
  ): Promise<OutboxMessage> => ({
    ...(await s.messages(type, id)).at(-1)!,
    attempts,
  });

  describe('sending', () => {
    it('keeps the note in line while there are tries left, and sends it when the certificate opens', async () => {
      const id = await accept();
      unavailable();
      await expect(
        s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS - 1)),
      ).rejects.toBeInstanceOf(CertificateReadUnavailableError);
      expect((await s.row(id)).status).toBe('queued');

      certificate.mockRestore();
      await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      expect((await s.row(id)).status).toBe('authorized');
    });

    it('ends on the last try, without blaming the certificate, and the note can be sent again', async () => {
      const id = await accept();
      unavailable();
      await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      expect(await s.row(id)).toMatchObject({
        status: 'rejected',
        last_error_type: 'communication',
        last_error_code: 'CERTIFICATE_NOT_OPENED',
      });
    });

    it('looks up by the key, instead of refusing, a note that may have reached the SEFAZ', async () => {
      const id = await s.issue('FAKE-108');
      expect((await s.row(id)).status).toBe('retry_pending');
      unavailable();
      await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      expect((await s.row(id)).status).toBe('reconciliation_required');
      expect(await s.messages('nfe.reconcile', id)).toHaveLength(1);
    });

    it('still refuses at once a certificate that is really unusable', async () => {
      const id = await accept();
      certificate.mockRejectedValue(new CertificateLoadError('invalid PFX'));
      await s.emit.handle(await newest('nfe.emit', id));
      expect(await s.row(id)).toMatchObject({
        status: 'rejected',
        last_error_type: 'configuration',
        last_error_code: 'CERTIFICATE_UNUSABLE',
      });
    });

    it('looks up by the key a note that may have reached the SEFAZ, even with an unusable certificate', async () => {
      const id = await s.issue('FAKE-108');
      certificate.mockRejectedValue(new CertificateLoadError('expired'));
      await s.emit.handle(await newest('nfe.emit', id));
      expect(await s.row(id)).toMatchObject({
        status: 'reconciliation_required',
        last_error_code: 'CERTIFICATE_UNUSABLE',
      });
      while ((await s.row(id)).status === 'reconciliation_required')
        await s.reconcile.handle(await newest('nfe.reconcile', id));
      expect((await s.row(id)).status).toBe('manual_review');
    });

    it.each([
      ['cannot be opened', new CertificateReadUnavailableError()],
      ['is unusable', new CertificateLoadError('expired')],
    ])(
      'leaves the note to another delivery that is sending it when the certificate %s',
      async (_, error) => {
        const id = await accept();
        const message = await newest('nfe.emit', id, MAX_ATTEMPTS);
        certificate.mockRestore();
        const opened = await s.access.certificate(
          h.companyId,
          h.tenantId,
          'test',
        );
        const slow = deferred<typeof opened>();
        const asked = deferred<void>();
        certificate = jest
          .spyOn(NfeSefazAccess.prototype, 'certificate')
          .mockImplementationOnce(() => {
            asked.resolve();
            return slow.promise;
          })
          .mockResolvedValue(opened);
        const sending = deferred<void>();
        const answer = deferred<void>();
        s.hooks.beforeIssue = () => {
          sending.resolve();
          return answer.promise;
        };
        const first = s.emit.handle(message);
        await asked.promise;
        const second = s.emit.handle(message);
        await sending.promise;
        slow.reject(error);
        await first;
        expect((await s.row(id)).status).toBe('processing');
        answer.resolve();
        await second;
        expect((await s.row(id)).status).toBe('authorized');
      },
    );

    it('does not refuse a note that another delivery sent and put back in line meanwhile', async () => {
      const id = await accept('FAKE-108');
      const message = await newest('nfe.emit', id, MAX_ATTEMPTS);
      const slow = deferred<never>();
      const asked = deferred<void>();
      certificate.mockImplementationOnce(() => {
        asked.resolve();
        return slow.promise;
      });
      const first = s.emit.handle(message);
      await asked.promise;
      await s.emit.handle(message);
      expect((await s.row(id)).status).toBe('retry_pending');
      slow.reject(new CertificateReadUnavailableError());
      await first;
      expect((await s.row(id)).status).toBe('retry_pending');
    });
  });

  describe('off-line NFC-e, already with the consumer', () => {
    const HOUR = 3_600_000;
    const offline = (hoursAgo = 0) =>
      s.issueNfceOffline(
        'FAKE-100',
        'test',
        `cert-${Math.random()}`,
        new Date(Date.now() - hoursAgo * HOUR),
      );

    it.each([
      [
        'the certificate cannot be opened',
        new CertificateReadUnavailableError(),
      ],
      ['the server fails in another way', new Error('connection lost')],
    ])('stays in line and is sent later when %s', async (_, error) => {
      const id = await offline();
      certificate.mockRejectedValue(error);
      await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      expect((await s.row(id)).status).toBe('contingency_pending');
      const again = await newest('nfe.emit', id);
      expect(again.availableAt.getTime()).toBeGreaterThan(Date.now());

      certificate.mockRestore();
      await s.emit.handle(again);
      expect((await s.row(id)).status).toBe('authorized');
    });

    it('still warns about the deadline', async () => {
      const id = await offline(21);
      unavailable();
      await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      await s.alertHandler.process(id, h.tenantId, 'test');
      expect(
        s.deliveries.filter(
          (d) =>
            d.eventType === 'nfce.contingency.deadline_near' &&
            d.data.documentId === id,
        ),
      ).toHaveLength(1);
    });

    it('goes to a person after the deadline, never refused, and can still be sent', async () => {
      const id = await offline(25);
      const { access_key: key } = await s.row(id);
      unavailable();
      let rounds = 0;
      while ((await s.row(id)).status === 'contingency_pending') {
        expect(++rounds).toBeLessThan(20);
        await s.emit.handle(await newest('nfe.emit', id, MAX_ATTEMPTS));
      }
      expect(rounds).toBeGreaterThan(1);
      expect((await s.row(id)).status).toBe('manual_review');
      expect(s.deliveries.at(-1)).toMatchObject({
        eventType: 'nfce.document.manual_review',
        data: { documentId: id },
      });

      certificate.mockRestore();
      await s.consult.sync(id, h.tenantId, 'test');
      expect(await s.row(id)).toMatchObject({
        status: 'authorized',
        access_key: key,
      });
    });

    it('is not put back in line when another delivery already sent it', async () => {
      const id = await offline();
      const message = await newest('nfe.emit', id, MAX_ATTEMPTS);
      const slow = deferred<never>();
      const asked = deferred<void>();
      certificate.mockImplementationOnce(() => {
        asked.resolve();
        return slow.promise;
      });
      const first = s.emit.handle(message);
      await asked.promise;
      await s.emit.handle(message);
      slow.reject(new CertificateReadUnavailableError());
      await first;
      expect((await s.row(id)).status).toBe('authorized');
      expect(await s.messages('nfe.emit', id)).toHaveLength(1);
    });

    describe('without a valid certificate', () => {
      const uploaded = () =>
        s.certificateResume.handle(
          certificateUploaded(h.tenantId, h.companyId, 'test'),
        );
      const toAuthorized = () =>
        s.deliveries.filter((d) => d.eventType === 'nfce.document.authorized');

      it.each([
        ['is expired', new CertificateLoadError('expired'), 'UNUSABLE'],
        ['is missing', new CertificateNotFoundError('none'), 'NOT_FOUND'],
      ])(
        'waits when the certificate %s, says why, and sends the same note when a new one arrives',
        async (_, error, code) => {
          const id = await offline();
          const { access_key: key, signed_xml: xml } = await s.row(id);
          certificate.mockRejectedValue(error);
          await s.emit.handle(await newest('nfe.emit', id));
          expect(await s.row(id)).toMatchObject({
            status: 'contingency_pending',
            last_error_type: 'configuration',
            last_error_code: `CERTIFICATE_${code}`,
          });

          certificate.mockRestore();
          await uploaded();
          const resumed = await newest('nfe.emit', id);
          expect(resumed.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
          const sent: string[] = [];
          s.hooks.beforeIssue = (d) => void sent.push(d.signedXml);
          const before = toAuthorized().length;
          await s.dispatch('nfe.emit', id);
          expect(sent).toEqual([xml]);
          expect(await s.row(id)).toMatchObject({
            status: 'authorized',
            access_key: key,
            last_error_code: null,
          });
          expect(toAuthorized()).toHaveLength(before + 1);
        },
      );

      it('looks again by itself, in a single line, and never gives the note up', async () => {
        const start = Date.now();
        const id = await offline();
        certificate.mockRejectedValue(new CertificateLoadError('expired'));
        const first = await newest('nfe.emit', id);
        jest.useFakeTimers({ now: start, doNotFake: [...REAL_TIMERS] });
        try {
          await s.emit.handle(first);
          for (let look = 2; Date.now() - start < 9 * 24 * HOUR; look++) {
            // Delivered again, or resumed too early: no second line of looks.
            await s.emit.handle(first);
            expect(await s.messages('nfe.emit', id)).toHaveLength(look);
            const next = await newest('nfe.emit', id);
            expect(next.availableAt.getTime()).toBeGreaterThan(Date.now());
            jest.setSystemTime(next.availableAt);
            await s.emit.handle(next);
          }
          expect((await s.row(id)).status).toBe('contingency_pending');
          expect((await s.messages('nfe.emit', id)).length).toBeLessThan(150);
          certificate.mockRestore();
          const last = await newest('nfe.emit', id);
          jest.setSystemTime(last.availableAt);
          await s.emit.handle(last);
          expect((await s.row(id)).status).toBe('authorized');
        } finally {
          jest.useRealTimers();
        }
      }, 60_000);

      it('still warns about the deadline', async () => {
        const id = await offline(21);
        certificate.mockRejectedValue(new CertificateLoadError('expired'));
        await s.emit.handle(await newest('nfe.emit', id));
        await s.alertHandler.process(id, h.tenantId, 'test');
        expect(
          s.deliveries.filter(
            (d) =>
              d.eventType === 'nfce.contingency.deadline_near' &&
              d.data.documentId === id,
          ),
        ).toHaveLength(1);
      });

      it('asks the account for the certificate, for a live note', async () => {
        const live = createNfeStack(h, {
          production: true,
          certificate: makeTestA1({
            cnpj: '11222333000181',
            password: 'senha-ficticia',
          }),
        });
        const id = await live.issueNfceOffline('FAKE-100', 'live');
        certificate.mockRejectedValue(new CertificateLoadError('expired'));
        await live.emit.process(id, h.tenantId, 'live');
        expect((await live.row(id)).status).toBe('contingency_pending');
        expect(live.noticeSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: h.tenantId,
            notice: {
              kind: 'certificate-needed',
              companyId: h.liveCompanyId,
              companyName: 'Empresa Teste',
            },
          }),
        );
        expect(s.noticeSpy).not.toHaveBeenCalled();
      });

      it('resumes only what waits for a certificate, of that company and environment', async () => {
        const other = await offline();
        const id = await offline();
        certificate.mockRejectedValue(new CertificateLoadError('expired'));
        await s.emit.handle(await newest('nfe.emit', id));
        await s.certificateResume.handle(
          certificateUploaded(h.tenantId, h.liveCompanyId, 'live'),
        );
        expect(await s.messages('nfe.emit', id)).toHaveLength(2);
        await uploaded();
        expect(await s.messages('nfe.emit', id)).toHaveLength(3);
        expect(await s.messages('nfe.emit', other)).toHaveLength(1);
      });
    });
  });

  it('looks for a lost answer a limited number of times, then leaves it to a person', async () => {
    const id = await s.issue('FAKE-TIMEOUT');
    unavailable();
    let looks = 0;
    while ((await s.row(id)).status === 'reconciliation_required') {
      expect(++looks).toBeLessThan(30);
      await s.reconcile.handle(await newest('nfe.reconcile', id));
    }
    expect((await s.row(id)).status).toBe('manual_review');
  });

  describe('events', () => {
    const eventOf = async (id: string) => {
      const [row] = await h.admin.query<Array<Record<string, unknown>>>(
        `SELECT * FROM "${h.schema}".nfe_document_events WHERE document_id = $1`,
        [id],
      );
      return row;
    };
    const inutilize = (
      series: number,
      justification = 'Numeração pulada por falha do sistema emissor',
    ) =>
      s.inutilizeService.create(h.tenantId, 'test', {
        companyId: h.companyId,
        series,
        start: 1,
        end: 1,
        justification,
      });
    const inutilizationOf = async (id: string) => {
      const [row] = await h.admin.query<Array<Record<string, unknown>>>(
        `SELECT * FROM "${h.schema}".nfe_inutilizations WHERE id = $1`,
        [id],
      );
      return row;
    };
    const askToCancel = async (reason = REASON) => {
      const id = await s.issue('FAKE-100');
      await s.cancelService.cancel(id, h.tenantId, 'test', reason);
      return id;
    };

    /** The SEFAZ got the stored request, and the worker died before keeping the answer. */
    const arriveWithoutAnswer = async (id: string) =>
      s.fake.cancel.cancel(
        {
          accessKey: String((await s.row(id)).access_key),
          reason: REASON,
          justification: REASON,
          signedXml: String((await eventOf(id)).request_xml),
        },
        {} as never,
      );
    /** As if the event or the inutilization had been waiting for more than a week. */
    const age = (table: string, column: string, id: string) =>
      h.admin.query(
        `UPDATE "${h.schema}".${table} SET created_at = now() - interval '8 days', updated_at = now() - interval '8 days' WHERE ${column} = $1`,
        [id],
      );

    it('tries a cancellation again, then waits for the certificate and sends the same request', async () => {
      const id = await askToCancel();
      unavailable();
      await expect(
        s.cancelHandler.handle(await newest('nfe.cancel', id)),
      ).rejects.toBeInstanceOf(CertificateReadUnavailableError);
      await s.cancelHandler.handle(
        await newest('nfe.cancel', id, MAX_ATTEMPTS),
      );
      expect((await s.row(id)).status).toBe('cancelling');
      expect((await eventOf(id)).status).toBe('pending_check');

      certificate.mockRestore();
      await s.reconcile.handle(await newest('nfe.reconcile', id));
      await s.cancelHandler.handle(await newest('nfe.cancel', id));
      expect((await s.row(id)).status).toBe('cancelled');
    });

    it.each([
      ['cannot be opened', new CertificateReadUnavailableError(), MAX_ATTEMPTS],
      ['is unusable', new CertificateLoadError('expired'), 2],
    ])(
      'finds a cancellation the SEFAZ already has when the certificate %s after a lost worker',
      async (_, error, attempts) => {
        const id = await askToCancel();
        await arriveWithoutAnswer(id);
        certificate.mockRejectedValue(error);
        await s.cancelHandler.handle(await newest('nfe.cancel', id, attempts));
        expect((await s.row(id)).status).toBe('cancelling');

        certificate.mockRestore();
        await s.reconcile.handle(await newest('nfe.reconcile', id));
        expect((await s.row(id)).status).toBe('cancelled');
      },
    );

    it('still refuses at once an event or an inutilization with a certificate that is really unusable', async () => {
      const id = await askToCancel();
      const { inutilization } = await inutilize(901);
      certificate.mockRejectedValue(new CertificateLoadError('invalid PFX'));
      await s.cancelHandler.handle(await newest('nfe.cancel', id));
      expect((await s.row(id)).status).toBe('authorized');
      expect(await eventOf(id)).toMatchObject({
        status: 'rejected',
        x_motivo: expect.stringContaining('vencido ou inválido') as string,
      });
      await s.inutilizeHandler.handle(
        await newest('nfe.inutilize', inutilization.id),
      );
      expect(await inutilizationOf(inutilization.id)).toMatchObject({
        status: 'rejected',
        x_motivo: expect.stringContaining('vencido ou inválido') as string,
      });
    });

    it.each([
      ['cannot be opened', new CertificateReadUnavailableError()],
      ['is unusable', new CertificateLoadError('expired')],
    ])(
      'never refuses an event whose answer was lost when the certificate %s',
      async (_, error) => {
        const id = await askToCancel(`${REASON} FAKE-EVT-TIMEOUT`);
        await s.cancelHandler.handle(await newest('nfe.cancel', id));
        certificate.mockRejectedValue(error);
        for (let i = 0; i <= MAX_EVENT_LOOKS; i++)
          await s.reconcile.handle(await newest('nfe.reconcile', id));
        expect((await eventOf(id)).status).toBe('pending_check');
        expect((await s.row(id)).status).toBe('cancelling');

        certificate.mockRestore();
        await s.reconcile.handle(await newest('nfe.reconcile', id));
        expect((await s.row(id)).status).toBe('cancelled');
      },
    );

    it('stops looking for an event after some days, and leaves it pending', async () => {
      const id = await askToCancel(`${REASON} FAKE-EVT-TIMEOUT`);
      await s.cancelHandler.handle(await newest('nfe.cancel', id));
      unavailable();
      await age('nfe_document_events', 'document_id', id);
      const before = await s.messages('nfe.reconcile', id);
      await s.reconcile.handle(before.at(-1)!);
      expect(await s.messages('nfe.reconcile', id)).toHaveLength(before.length);
      expect((await eventOf(id)).status).toBe('pending_check');
    });

    it('tries an inutilization again when a certificate opens, and stops after some days', async () => {
      const { id } = (await inutilize(900)).inutilization;
      unavailable();
      await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      expect(await s.messages('nfe.inutilize', id)).toHaveLength(3);
      expect((await inutilizationOf(id)).status).toBe('pending');

      await age('nfe_inutilizations', 'id', id);
      await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      expect(await s.messages('nfe.inutilize', id)).toHaveLength(3);
      expect((await inutilizationOf(id)).status).toBe('pending');

      certificate.mockRestore();
      await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      expect((await inutilizationOf(id)).status).toBe('homologada');
    });

    it.each([
      ['the answer was lost', 'Numeração pulada FAKE-EVT-TIMEOUT', 1],
      ['the worker was lost', 'Numeração pulada por falha do emissor', 2],
    ])(
      'keeps pending, with an unusable certificate, an inutilization when %s',
      async (_, justification, attempts) => {
        const { id } = (await inutilize(902 + attempts, justification))
          .inutilization;
        if (attempts === 1)
          await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
        certificate.mockRejectedValue(new CertificateLoadError('expired'));
        await s.inutilizeHandler.handle(
          await newest('nfe.inutilize', id, attempts),
        );
        // The next one is a first delivery: what the earlier one may have sent is not forgotten.
        await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
        expect((await inutilizationOf(id)).status).toBe('pending');

        certificate.mockRestore();
        await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
        expect((await inutilizationOf(id)).status).toBe('homologada');
      },
    );
  });
});
