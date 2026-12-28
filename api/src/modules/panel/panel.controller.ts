import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { PublicRoute } from '@/modules/auth/application/public-route.decorator';
import { data } from '@/shared/http/response';
import { PanelOfficesService } from './panel-offices.service';
import { PanelTokenGuard } from './panel-token.guard';
import {
  CreatePanelOfficeDto,
  PanelPlanDto,
  PanelWorkspaceAccessDto,
  PanelWorkspacesDto,
  UpdatePanelOfficeDto,
} from './panel.dto';

/** Server to server only: no session, just PANEL_TOKEN. */
@Controller('panel')
@PublicRoute()
@UseGuards(PanelTokenGuard)
@ApiExcludeController()
export class PanelController {
  constructor(private readonly offices: PanelOfficesService) {}

  @Get('offices')
  @Header('Cache-Control', 'no-store')
  async list() {
    return data(await this.offices.list());
  }

  @Post('offices')
  async create(@Body() dto: CreatePanelOfficeDto) {
    return data(await this.offices.create(dto));
  }

  @Patch('offices/:id')
  @HttpCode(204)
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdatePanelOfficeDto,
  ) {
    return this.offices.update(id, dto);
  }

  @Put('offices/:id/plan')
  @HttpCode(204)
  setPlan(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PanelPlanDto,
  ) {
    return this.offices.setPlan(id, dto);
  }

  @Delete('offices/:id/plan')
  @HttpCode(204)
  removePlan(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.offices.setPlan(id, null);
  }

  @Put('workspaces')
  @HttpCode(204)
  setWorkspaces(@Body() dto: PanelWorkspacesDto) {
    return this.offices.setWorkspaces(dto.workspaces);
  }

  @Post('workspaces/:reference/access')
  @HttpCode(200)
  async access(
    @Param('reference', new ParseUUIDPipe()) reference: string,
    @Body() dto: PanelWorkspaceAccessDto,
  ) {
    return data(await this.offices.access(reference, dto));
  }
}
