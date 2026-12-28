export const PANEL_QUOTA_USED = 'panel.quota-used';

export interface PanelQuotaUsedEvent {
  name: typeof PANEL_QUOTA_USED;
  tenantId: string;
}

export const panelQuotaUsed = (tenantId: string): PanelQuotaUsedEvent => ({
  name: PANEL_QUOTA_USED,
  tenantId,
});
