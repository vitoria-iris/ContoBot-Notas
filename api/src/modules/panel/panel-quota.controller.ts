import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Req,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type {
  AuthContext,
  RequestWithAuthContext,
} from '@/modules/auth/auth-context';
import { data } from '@/shared/http/response';
import { PanelPlanLinkService } from './panel-plan-link.service';
import { PanelQuotaService } from './panel-quota.service';

const isWorkspaceAdmin = (auth: AuthContext) =>
  auth.role === 'admin' && auth.principalType !== 'api_key';

/** What the signed-in workspace sees about its own month. */
@Controller('panel-quota')
@ApiExcludeController()
export class PanelQuotaController {
  constructor(
    private readonly quota: PanelQuotaService,
    private readonly links: PanelPlanLinkService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Req() req: RequestWithAuthContext) {
    const auth = req.authContext!;
    return data({
      ...(await this.quota.status(auth.activeTenantId)),
      canManagePlan: isWorkspaceAdmin(auth) && this.links.available(),
    });
  }

  @Get('plan-link')
  @Header('Cache-Control', 'no-store')
  async planLink(@Req() req: RequestWithAuthContext) {
    const auth = req.authContext!;
    if (!isWorkspaceAdmin(auth))
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'Only a workspace admin can manage the plan',
      });
    return data({
      url: await this.links.create(auth.activeTenantId, auth.authUserId),
    });
  }
}
