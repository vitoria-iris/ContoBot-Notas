import {
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { Equals, IsString, MaxLength, MinLength } from 'class-validator';
import { data, type DataEnvelope } from '@/shared/http/response';
import { PlatformInvoiceClosingService } from '../application/platform-invoice-closing.service';
import {
  PlatformAdminRoute,
  type RequestWithPlatformAdmin,
} from '../platform-admin.guard';

export class PlatformInvoiceClosingDto {
  /** The person looked for the note on the government's portal and did not find it. */
  @Equals(true)
  checkedOnPortal!: boolean;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason!: string;
}

const uuid = () =>
  new ParseUUIDPipe({
    exceptionFactory: () =>
      new NotFoundException({
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      }),
  });

/** Closes an NFS-e the portal never settled. Behind the platform admin guard: everyone else gets 404. */
@PlatformAdminRoute()
@Controller('platform/tenants')
export class PlatformInvoiceClosingController {
  constructor(private readonly closing: PlatformInvoiceClosingService) {}

  @Post(':tenantId/invoices/:invoiceId/close-unconfirmed')
  @HttpCode(202)
  async close(
    @Req() req: RequestWithPlatformAdmin,
    @Param('tenantId', uuid()) tenantId: string,
    @Param('invoiceId', uuid()) invoiceId: string,
    @Body() body: PlatformInvoiceClosingDto,
  ): Promise<DataEnvelope<{ invoiceId: string; accepted: true }>> {
    return data(
      await this.closing.request(
        req.platformAdmin!,
        tenantId,
        invoiceId,
        body.reason,
      ),
    );
  }
}
