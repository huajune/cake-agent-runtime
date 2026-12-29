import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { DashboardAdminOnly } from '@infra/server/guards/api-token.guard';
import { DashboardAccessService } from '@infra/server/dashboard-access/dashboard-access.service';
import {
  hostingSelection,
  personalEdit,
  hostingGroupId,
} from '@infra/server/dashboard-access/hosting-binding.schema';
import { HostingBindingsService } from './hosting-bindings.service';
import { HostingBindingsRepository } from './hosting-bindings.repository';

const bindingRequest = hostingSelection.extend({
  organization: z.string().trim().min(1),
  groupId: hostingGroupId.nullable(),
  peaShotBinding: personalEdit.optional(),
});
@Controller('dashboard/hosting-bindings')
@DashboardAdminOnly()
export class HostingBindingsController {
  constructor(
    private readonly service: HostingBindingsService,
    private readonly repository: HostingBindingsRepository,
    private readonly access: DashboardAccessService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  directory() {
    return this.repository.directory();
  }

  @Post('sync')
  async sync() {
    await this.service.sync();
    return this.repository.directory();
  }

  @Post('members/:id')
  async bind(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const parsed = bindingRequest.safeParse(body);
    if (!parsed.success) throw new BadRequestException('请选择成员所属组织和托管小组');
    const { organization, peaShotBinding, ...stride } = parsed.data;
    await this.service.save(
      id,
      organization,
      this.access.requireAccount(req).userId,
      stride,
      peaShotBinding,
    );
    return { message: '托管绑定已保存' };
  }

  @Post('members/:id/peashot')
  async bindPersonal(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    const parsed = z.strictObject({ organization: z.string().trim().min(1) });
    if (!body || typeof body !== 'object') throw new BadRequestException('请核对个人企微');
    const { organization, ...fields } = body as Record<string, unknown>;
    const value = personalEdit.safeParse(fields);
    const tenant = parsed.safeParse({ organization });
    if (!tenant.success || !value.success)
      throw new BadRequestException('请同时填写或清空企业和员工 ID');
    await this.service.save(
      id,
      tenant.data.organization,
      this.access.requireAccount(req).userId,
      undefined,
      value.data,
    );
    return { message: '个人企微绑定已保存' };
  }
}
