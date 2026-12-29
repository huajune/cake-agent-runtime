import { Get, Body, Controller, Header, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { DashboardAccessService } from '@infra/server/dashboard-access/dashboard-access.service';
import { DesktopHost } from './desktop-host.service';
@Controller('channels/wecom-peashot')
export class DesktopController {
  constructor(
    private readonly access: DashboardAccessService,
    private readonly host: DesktopHost,
  ) {}
  @Get('me')
  @Header('Cache-Control', 'no-store')
  me(@Req() req: Request) {
    return this.host.me(this.access.requireAccount(req));
  }
  @Post('hosting')
  @Header('Cache-Control', 'no-store')
  hosting(@Req() req: Request, @Body() body: unknown) {
    return this.host.hosting(this.access.requireAccount(req), body);
  }
  @Post('ticket')
  @Header('Cache-Control', 'no-store')
  issue(@Req() req: Request, @Body() body: unknown) {
    return this.host.issue(this.access.requireAccount(req), body);
  }
  @Post('probe')
  @Header('Cache-Control', 'no-store')
  probe(@Req() req: Request, @Body() body: unknown) {
    return this.host.probe(this.access.requireAccount(req), body);
  }
  @Post('revoke')
  @Header('Cache-Control', 'no-store')
  revoke(@Req() req: Request) {
    return this.host.revoke(this.access.requireAccount(req));
  }
}
