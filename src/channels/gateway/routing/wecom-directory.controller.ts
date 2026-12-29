import { Body, Controller, ForbiddenException, Post, Req } from '@nestjs/common';
import { DashboardAdminOnly } from '@infra/server/guards/api-token.guard';
import { DashboardAccessService } from '@infra/server/dashboard-access/dashboard-access.service';
import { isDashboardAdministrator } from '@/types/dashboard-account';
import type { Request } from 'express';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { DesktopVerification } from '../contracts/channel-capabilities';

@Controller('config/wecom')
@DashboardAdminOnly()
export class WecomDirectoryController {
  constructor(
    private readonly directory: WecomDirectoryService,
    private readonly desktop: DesktopVerification,
    private readonly access: DashboardAccessService,
  ) {}
  private actor(req: Request): string {
    const a = this.access.requireAccount(req);
    if (a.disabled || !a.userId || !isDashboardAdministrator(a)) throw new ForbiddenException();
    return a.userId;
  }
  @Post('release-stride')
  async releaseStride(@Req() req: Request, @Body() body: unknown) {
    const id = await this.directory.releaseStride(this.actor(req), body);
    this.desktop.invalidate('account', id);
    return { released: true };
  }
  @Post('confirm-receipt')
  confirm(@Req() req: Request, @Body() body: unknown) {
    return this.directory.confirm(this.actor(req), body);
  }
}
