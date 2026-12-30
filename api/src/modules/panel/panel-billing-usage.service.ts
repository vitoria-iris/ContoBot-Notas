import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, Optional } from '@nestjs/common';
import { NoopBillingUsageService } from '@/modules/billing/application/noop-billing-usage.service';
import { BillingRuleError } from '@/modules/billing/domain/billing-period';
import { ApplicationEventBus } from '@/shared/events/application-event-bus';
import { panelQuotaUsed } from './panel-quota.events';
import { panelMonth, warningFor } from './panel-quota';
import { PanelQuotaService } from './panel-quota.service';

const WARNING_DELAY_MS = 3_000;

/**
 * Usage for `self_hosted` with the limit an external panel may have sent. Every live NFS-e, NF-e
 * and NFC-e passes `reserve` before it is accepted, inside the workspace's lock, so two notes at
 * once cannot both take the last place. Nothing else asks: reading, downloading and cancelling
 * never stop. A workspace no panel manages is unlimited, as before.
 *
 * A note scheduled for a later month takes a place in that month, not in this one. It is asked only
 * once, when accepted: a note already scheduled is never refused later because of the limit.
 */
@Injectable()
export class PanelBillingUsageService extends NoopBillingUsageService {
  /** Leaves the caller's transaction and tenant behind: the warning reads what was really saved. */
  private readonly outside = AsyncLocalStorage.snapshot();
  private readonly waiting = new Set<string>();

  constructor(
    private readonly quota: PanelQuotaService,
    @Optional() private readonly bus?: ApplicationEventBus,
  ) {
    super();
  }

  override async reserve(
    tenantId?: string,
    scheduledFor?: Date | null,
  ): Promise<string | null> {
    if (!tenantId) throw new Error('reserve needs the tenant');
    const thisMonth = panelMonth();
    const month = scheduledFor ? panelMonth(scheduledFor) : thisMonth;
    const ahead = month > thisMonth;
    const status = await this.quota.status(tenantId, ahead ? month : thisMonth);
    if (status.limit === null) return null;
    if (status.access === 'paused')
      throw new BillingRuleError(
        'plan_blocked',
        'A emissão de notas novas está pausada. Regularize o plano para voltar a emitir.',
      );
    if (status.access === 'no_plan')
      throw new BillingRuleError(
        'plan_blocked',
        'Esta conta está sem plano para emitir notas reais.',
      );
    const used = status.authorized + status.pending;
    if (used >= status.limit)
      throw new BillingRuleError(
        'monthly_limit_exceeded',
        ahead
          ? `As ${status.limit} notas de ${month.slice(5)}/${month.slice(0, 4)} já foram agendadas.`
          : `As ${status.limit} notas do mês já foram usadas.`,
      );
    // The warning is about the month under way.
    if (!ahead && warningFor(status, used + 1)) this.warnLater(tenantId);
    return null;
  }

  private warnLater(tenantId: string): void {
    if (!this.bus || this.waiting.has(tenantId)) return;
    this.waiting.add(tenantId);
    this.outside(() =>
      setTimeout(() => {
        this.waiting.delete(tenantId);
        this.bus?.publishBestEffort(panelQuotaUsed(tenantId));
      }, WARNING_DELAY_MS).unref(),
    );
  }
}
