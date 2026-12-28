import { Module } from '@nestjs/common';
import { AuthModule } from '@/modules/auth/auth.module';
import { IS_SELF_HOSTED } from '@/shared/deployment-mode';
import { PanelOfficesService } from './panel-offices.service';
import { PanelPlanLinkService } from './panel-plan-link.service';
import { PanelQuotaController } from './panel-quota.controller';
import { PanelQuotaModule } from './panel-quota.module';
import { PanelController } from './panel.controller';

/** API only. In cloud mode Corvo has its own billing, so none of these routes exist. */
@Module({
  imports: [AuthModule, PanelQuotaModule],
  controllers: IS_SELF_HOSTED ? [PanelController, PanelQuotaController] : [],
  providers: [PanelOfficesService, PanelPlanLinkService],
})
export class PanelModule {}
