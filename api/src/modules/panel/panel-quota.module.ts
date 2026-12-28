import { Global, Module } from '@nestjs/common';
import { PanelOfficesRepository } from './panel-offices.repository';
import { PanelQuotaService } from './panel-quota.service';

/** Global so the few upstream modules that ask for the limit need no import of their own. */
@Global()
@Module({
  providers: [PanelOfficesRepository, PanelQuotaService],
  exports: [PanelOfficesRepository, PanelQuotaService],
})
export class PanelQuotaModule {}
