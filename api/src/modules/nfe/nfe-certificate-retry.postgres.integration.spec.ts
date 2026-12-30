import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import { CertificateLoadError } from '@/infra/external/nfe/sefaz/certificate-loader';
import type { OutboxMessage } from '@/modules/invoice/domain/outbox-message';
import { MAX_EVENT_LOOKS } from './application/nfe-event-reconcile';
import { MAX_INUTILIZATION_ATTEMPTS } from './application/nfe-inutilize.handler';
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
    const inutilize = (series: number) =>
      s.inutilizeService.create(h.tenantId, 'test', {
        companyId: h.companyId,
        series,
        start: 1,
        end: 1,
        justification: 'Numeração pulada por falha do sistema emissor',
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

    it('tries a cancellation again, and on the last try gives the note back as authorized', async () => {
      const id = await askToCancel();
      unavailable();
      await expect(
        s.cancelHandler.handle(await newest('nfe.cancel', id)),
      ).rejects.toBeInstanceOf(CertificateReadUnavailableError);
      expect((await s.row(id)).status).toBe('cancelling');

      await s.cancelHandler.handle(
        await newest('nfe.cancel', id, MAX_ATTEMPTS),
      );
      expect((await s.row(id)).status).toBe('authorized');
      expect(await eventOf(id)).toMatchObject({
        status: 'rejected',
        c_stat: null,
        x_motivo: expect.stringContaining('peça de novo') as string,
      });
      expect(s.deliveries.at(-1)).toMatchObject({
        eventType: 'nfe.document.cancellation_rejected',
        data: { documentId: id, cStat: 'CERTIFICATE_NOT_OPENED' },
      });

      certificate.mockRestore();
      await s.cancelService.cancel(id, h.tenantId, 'test', REASON);
      await s.cancelHandler.handle(await newest('nfe.cancel', id));
      expect((await s.row(id)).status).toBe('cancelled');
    });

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

    it('never refuses an event whose answer was lost: it looks again, up to the limit', async () => {
      const id = await askToCancel(`${REASON} FAKE-EVT-TIMEOUT`);
      await s.cancelHandler.handle(await newest('nfe.cancel', id));
      expect((await eventOf(id)).status).toBe('pending_check');
      unavailable();
      for (let look = 1; look <= MAX_EVENT_LOOKS; look++)
        await s.reconcile.handle(await newest('nfe.reconcile', id));
      expect(await s.messages('nfe.reconcile', id)).toHaveLength(
        MAX_EVENT_LOOKS,
      );
      expect((await eventOf(id)).status).toBe('pending_check');
      expect((await s.row(id)).status).toBe('cancelling');
    });

    it('tries an inutilization again a limited number of times, without refusing it', async () => {
      const { inutilization } = await inutilize(900);
      const { id } = inutilization;
      unavailable();
      for (let i = 0; i < MAX_INUTILIZATION_ATTEMPTS; i++)
        await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      expect(await s.messages('nfe.inutilize', id)).toHaveLength(
        MAX_INUTILIZATION_ATTEMPTS,
      );
      certificate.mockRestore();
      await s.inutilizeHandler.handle(await newest('nfe.inutilize', id));
      expect((await inutilizationOf(id)).status).toBe('homologada');
    });
  });
});
