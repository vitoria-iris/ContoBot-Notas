import { createHmac, randomUUID } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthUserService } from '@/modules/auth/application/auth-user.service';
import { PanelOfficesRepository } from './panel-offices.repository';

const LIFETIME_SECONDS = 300;

/** Derived from the shared token, so the token itself never signs anything a browser sees. */
export const planLinkSecret = (token: string) =>
  createHmac('sha256', token).update('notas-cobranca-v1').digest('hex');

/** Signed, short-lived link to the panel's plan page. The panel accepts each one once. */
@Injectable()
export class PanelPlanLinkService {
  constructor(
    private readonly config: ConfigService,
    private readonly users: AuthUserService,
    private readonly offices: PanelOfficesRepository,
  ) {}

  available(): boolean {
    return Boolean(
      this.config.get<string>('PANEL_TOKEN') &&
      this.config.get<string>('PANEL_URL'),
    );
  }

  async create(tenantId: string, authUserId: string): Promise<string> {
    const token = this.config.get<string>('PANEL_TOKEN');
    const panelUrl = this.config.get<string>('PANEL_URL');
    const user = await this.users.findById(authUserId);
    if (!token || !panelUrl || !user) throw new NotFoundException();
    const office = await this.offices.find(tenantId);
    const iat = Math.floor(Date.now() / 1000);
    const claims = {
      aud: 'notas-cobranca',
      iat,
      exp: iat + LIFETIME_SECONDS,
      jti: randomUUID(),
      orgId: tenantId,
      orgName: office?.name || user.name || user.email,
      userId: user.id,
      email: user.email,
      name: user.name || user.email,
      role: 'admin',
      return: new URL(
        '/app',
        this.config.get<string>('APP_URL') ?? 'http://localhost:3000/app',
      ).toString(),
    };
    const payload = `v1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    const signature = createHmac('sha256', planLinkSecret(token))
      .update(payload)
      .digest('base64url');
    const url = new URL('/link', panelUrl);
    url.searchParams.set('t', `${payload}.${signature}`);
    return url.toString();
  }
}
