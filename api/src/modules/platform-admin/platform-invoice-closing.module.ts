import { Module } from '@nestjs/common';
import { InvoiceModule } from '@/modules/invoice/invoice.module';
import { PlatformInvoiceClosingService } from './application/platform-invoice-closing.service';
import { PlatformInvoiceClosingController } from './http/platform-invoice-closing.controller';
import { PlatformAdminCoreModule } from './platform-admin-core.module';

@Module({
  imports: [PlatformAdminCoreModule, InvoiceModule],
  controllers: [PlatformInvoiceClosingController],
  providers: [PlatformInvoiceClosingService],
})
export class PlatformInvoiceClosingModule {}
