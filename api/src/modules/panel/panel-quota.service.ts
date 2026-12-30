import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getDatabaseScope } from '@/infra/persistence/typeorm/tenant-context.storage';
import { parsePlatformAdminEmails } from '@/modules/auth/application/platform-admin.policy';
import { PanelOfficesRepository } from './panel-offices.repository';
import {
  panelMonth,
  panelQuota,
  warningFor,
  type PanelAccess,
} from './panel-quota';

export interface PanelStatus {
  access: PanelAccess;
  planName: string | null;
  limit: number | null;
  authorized: number;
  pending: number;
  warning: 'near' | 'full' | null;
}

/** Reads of the limits an external panel sends. Everything is local: the panel may be offline. */
@Injectable()
export class PanelQuotaService {
  constructor(
    private readonly offices: PanelOfficesRepository,
    private readonly config: ConfigService,
  ) {}

  /** A panel is connected to this install. The limits already received hold either way. */
  connected(): boolean {
    return (
      Boolean(this.config.get<string>('PANEL_TOKEN')) &&
      this.config.get<string>('DEPLOYMENT_MODE') === 'self_hosted'
    );
  }

  /**
   * The month under way, or a later one when `month` says so (both YYYY-MM). The clock is read once:
   * the limit and the count are always of the same month, even if it turns in between.
   */
  async status(
    tenantId: string,
    thisMonth = panelMonth(),
    month = thisMonth,
  ): Promise<PanelStatus> {
    const office = await this.offices.find(tenantId);
    const quota = panelQuota(office, month);
    if (quota.limit === null)
      return {
        ...quota,
        planName: null,
        authorized: 0,
        pending: 0,
        warning: null,
      };
    const used =
      month > thisMonth
        ? await this.offices.usedAhead(tenantId, month)
        : await this.offices.used(tenantId, thisMonth);
    return {
      ...quota,
      planName: office?.planName ?? null,
      ...used,
      warning: warningFor(quota, used.authorized + used.pending),
    };
  }

  isPlatformAdmin(email: string): boolean {
    return parsePlatformAdminEmails(
      this.config.get<string>('PLATFORM_ADMIN_EMAILS'),
    ).has(email.trim().toLowerCase());
  }

  /** Every new workspace starts without a plan while a panel is connected, except the platform's own. */
  async onWorkspaceCreated(tenantId: string, email: string): Promise<void> {
    if (this.connected() && !this.isPlatformAdmin(email))
      await this.offices.start(tenantId, { exempt: false });
  }

  /** The workspace of the current request is managed and in good standing: it may bring its own team. */
  async currentMayInvite(): Promise<boolean> {
    const tenantId = getDatabaseScope()?.tenantId;
    if (!tenantId) return false;
    const office = await this.offices.find(tenantId);
    if (!office) return false;
    const { access } = panelQuota(office, panelMonth());
    return access === 'free' || access === 'plan';
  }

  wasInvited(email: string): Promise<boolean> {
    return this.offices.hasInvitationFromManaged(email);
  }
}
