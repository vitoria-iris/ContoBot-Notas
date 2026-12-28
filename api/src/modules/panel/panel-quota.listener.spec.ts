import type { ConfigService } from '@nestjs/config';
import type { LockPort } from '@/infra/redis/lock.port';
import type { TenantRecipientsService } from '@/modules/credits-alerts/tenant-recipients.service';
import type { EmailService } from '@/modules/email/application/email.service';
import { panelQuotaUsed } from './panel-quota.events';
import { PanelQuotaListener } from './panel-quota.listener';
import type { PanelQuotaService, PanelStatus } from './panel-quota.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

function setup(status: Partial<PanelStatus>, sending?: Error) {
  const taken = new Set<string>();
  const enqueueNotice = jest.fn(() =>
    sending ? Promise.reject(sending) : Promise.resolve(),
  );
  const locks = {
    acquire: jest.fn((key: string) => {
      if (taken.has(key)) return Promise.resolve(null);
      taken.add(key);
      return Promise.resolve({ key, token: 't' });
    }),
    release: jest.fn(({ key }: { key: string }) =>
      Promise.resolve(taken.delete(key)),
    ),
  };
  const listener = new PanelQuotaListener(
    {
      status: () =>
        Promise.resolve({
          access: 'plan',
          limit: 50,
          authorized: 40,
          pending: 0,
          ...status,
        }),
    } as unknown as PanelQuotaService,
    {
      emailsFor: () => Promise.resolve(['ana@example.com']),
    } as unknown as TenantRecipientsService,
    { enqueueNotice } as unknown as EmailService,
    locks as unknown as LockPort,
    { get: () => undefined } as unknown as ConfigService,
  );
  return { listener, enqueueNotice, taken };
}

describe('PanelQuotaListener', () => {
  it('sends one e-mail per warning and month', async () => {
    const { listener, enqueueNotice } = setup({ warning: 'near' });
    await listener.onUsed(panelQuotaUsed(TENANT));
    await listener.onUsed(panelQuotaUsed(TENANT));
    expect(enqueueNotice).toHaveBeenCalledTimes(1);
    expect(enqueueNotice).toHaveBeenCalledWith(
      'ana@example.com',
      expect.objectContaining({
        text: expect.stringContaining('40 das 50 notas') as string,
      }),
    );
  });

  it('sends nothing when there is no warning', async () => {
    const { listener, enqueueNotice } = setup({ warning: null });
    await listener.onUsed(panelQuotaUsed(TENANT));
    expect(enqueueNotice).not.toHaveBeenCalled();
  });

  it('never throws, and tries again later when the e-mail fails', async () => {
    const { listener, taken } = setup({ warning: 'full' }, new Error('smtp'));
    await expect(
      listener.onUsed(panelQuotaUsed(TENANT)),
    ).resolves.toBeUndefined();
    expect(taken.size).toBe(0);
  });
});
