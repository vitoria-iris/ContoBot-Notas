import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import type { LockPort } from '@/infra/redis/lock.port';
import { LOCK_PORT } from '@/infra/redis/redis.constants';
import {
  button,
  emailLayout,
  paragraph,
} from '@/infra/external/email/email-templates';
import { runWithTenant } from '@/infra/persistence/typeorm/tenant-context.storage';
import { TenantRecipientsService } from '@/modules/credits-alerts/tenant-recipients.service';
import { EmailService } from '@/modules/email/application/email.service';
import { panelMonth } from './panel-quota';
import {
  PANEL_QUOTA_USED,
  type PanelQuotaUsedEvent,
} from './panel-quota.events';
import { PanelQuotaService } from './panel-quota.service';

const MONTH_MS = 32 * 86_400_000;

/** One e-mail at 80% and one at 100% of the month's notes. A failure never affects the emission. */
@Injectable()
export class PanelQuotaListener {
  private readonly logger = new Logger(PanelQuotaListener.name);

  constructor(
    private readonly quota: PanelQuotaService,
    private readonly recipients: TenantRecipientsService,
    private readonly email: EmailService,
    @Inject(LOCK_PORT) private readonly locks: LockPort,
    private readonly config: ConfigService,
  ) {}

  @OnEvent(PANEL_QUOTA_USED)
  async onUsed({ tenantId }: PanelQuotaUsedEvent): Promise<void> {
    try {
      await runWithTenant(tenantId, () => this.warn(tenantId));
    } catch (error) {
      this.logger.warn({
        event: 'panel_quota_warning_failed',
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async warn(tenantId: string): Promise<void> {
    const { warning, limit, authorized, pending } =
      await this.quota.status(tenantId);
    if (!warning || limit === null) return;
    // The limit is in the key: a bigger plan in the same month is warned about again.
    const marker = await this.locks.acquire(
      `panel-quota:${tenantId}:${panelMonth()}:${limit}:${warning}`,
      { ttlMs: MONTH_MS },
    );
    if (!marker) return;
    try {
      const url = (
        this.config.get<string>('APP_URL') ?? 'http://localhost:3000/app'
      ).replace(/\/+$/, '');
      const message =
        warning === 'full'
          ? emailLayout('As notas do mês acabaram', [
              paragraph(
                `Vocês usaram as ${limit} notas deste mês. Notas novas voltam no dia 1º ou com um plano maior.`,
              ),
              paragraph(
                'Consultar, baixar e cancelar notas continua funcionando.',
              ),
              button(url, 'Abrir o ContoBot Notas'),
            ])
          : emailLayout('As notas do mês estão acabando', [
              paragraph(
                `Vocês usaram ${authorized + pending} das ${limit} notas deste mês. Quando chegar a ${limit}, notas novas param até o dia 1º ou até a troca de plano.`,
              ),
              button(url, 'Abrir o ContoBot Notas'),
            ]);
      for (const to of await this.recipients.emailsFor(tenantId))
        await this.email.enqueueNotice(to, message);
    } catch (error) {
      await this.locks.release(marker);
      throw error;
    }
  }
}
