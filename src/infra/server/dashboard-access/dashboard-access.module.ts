import { HostingRevocations } from './hosting-revocations';
import { Global, Module } from '@nestjs/common';
import { DashboardAccessService } from './dashboard-access.service';
import { DashboardAccountsService } from './dashboard-accounts.service';
import { DashboardAccountsController } from './dashboard-accounts.controller';

@Global()
@Module({
  controllers: [DashboardAccountsController],
  providers: [HostingRevocations, DashboardAccessService, DashboardAccountsService],
  exports: [HostingRevocations, DashboardAccessService],
})
export class DashboardAccessModule {}
