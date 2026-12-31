import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { from, Observable, map, mergeMap, tap } from 'rxjs';
import { createSuccessResponse } from '@infra/server/response/dto/response.dto';
import type { Request, Response } from 'express';
import { DashboardAccessService } from '@infra/server/dashboard-access/dashboard-access.service';
import { centerRoute, requiresTenantScope } from '@infra/server/dashboard-access/center-routes';
import { CenterDashboardService } from './center-dashboard.service';
import { DashboardReplySenders } from './dashboard-reply-senders.repository';

/** 总部跨组织查看，各组织员工的小组操作均按本组织处理。 */
@Injectable()
export class CenterDashboardInterceptor implements NestInterceptor {
  private readonly logger = new Logger(CenterDashboardInterceptor.name);
  constructor(
    private readonly access: DashboardAccessService,
    private readonly center: CenterDashboardService,
    private readonly senders: DashboardReplySenders,
  ) {}
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    const route = centerRoute(request);
    // Nest 在订阅事件流前已发送含 no-store 的 SSE 响应头，再写响应头会中断连接。
    if (route === 'events') return next.handle();
    const actor = this.access.current(request);
    if (route || actor)
      context.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');
    const scoped = actor && route && requiresTenantScope(actor, route);
    const result =
      scoped &&
      route !== 'access' &&
      route !== 'user-switch' &&
      // 取票、核验、退出必须到达 DesktopController，由本人绑定逐次授权。
      route !== 'desktop-self'
        ? from(this.center.handle(route, request, actor.organization)).pipe(
            map((data) => createSuccessResponse(data)),
          )
        : next.handle();
    // 两条查询路径都先完成权限过滤，只为已返回的消息补充展示标签。
    if (actor && route === 'messages') {
      return result.pipe(
        mergeMap((response) => this.senders.annotate(response, scoped ? actor.organization : null)),
      );
    }
    if (!actor || route !== 'group-switch' || request.body?.type !== 'groupId') return result;
    return result.pipe(
      tap(() =>
        this.logger.log(
          `小组托管开关 actor=${actor.userId} organization=${actor.organization} group=${JSON.stringify(request.body.id)} method=${request.method}`,
        ),
      ),
    );
  }
}
