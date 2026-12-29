import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { createErrorResponse } from '../dto/response.dto';
import { AlertLevel } from '@enums/alert.enum';
import { IncidentReporterService } from '@observability/incidents/incident-reporter.service';

/**
 * HTTP 异常过滤器
 * 统一处理所有 HTTP 异常，返回标准错误响应格式
 *
 * 使用方式：
 * 1. 在 main.ts 中全局注册，须走 DI 才能注入 IncidentReporterService：
 *    app.useGlobalFilters(app.get(HttpExceptionFilter))，并在模块 providers 中登记本类。
 *    直接 new 会让告警依赖恒为 undefined，静默关掉 5xx 告警。
 * 2. 或者在 controller/method 上使用 @UseFilters(HttpExceptionFilter)
 *
 * 处理的异常类型：
 * - HttpException：NestJS 内置异常
 * - 其他未捕获异常：统一返回 500 Internal Server Error
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  constructor(
    @Optional()
    private readonly exceptionNotifier?: IncidentReporterService,
  ) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // 默认状态码和错误信息
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'Internal server error';
    let details: unknown = undefined;

    // 处理 HttpException
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const responseObj = exceptionResponse as Record<string, unknown>;
        const responseMessage = responseObj.message;

        // 提取错误信息
        message =
          typeof responseMessage === 'string' && responseMessage
            ? responseMessage
            : exception.message;
        code =
          typeof responseObj.code === 'string' && responseObj.code
            ? responseObj.code
            : this.getErrorCodeFromStatus(status);
        details = responseObj.details || responseObj.error;

        // 处理 class-validator 的验证错误
        if (Array.isArray(responseMessage)) {
          details = { validationErrors: responseMessage };
          message = 'Validation failed';
        }
      } else {
        message = String(exceptionResponse);
        code = this.getErrorCodeFromStatus(status);
      }
    } else if (exception instanceof Error) {
      // 处理其他 Error 类型
      message = exception.message || message;
      details = {
        name: exception.name,
        stack: process.env.NODE_ENV === 'development' ? exception.stack : undefined,
      };
    }

    // 存档回调 URL 带签名与加密回显，避免进入日志、告警或错误响应。
    const safeUrl = request.url?.includes('/channels/wecom-peashot/archive/')
      ? request.url.split('?')[0]
      : request.url;
    // 记录错误日志
    let stack: string | undefined;
    if (exception instanceof Error) {
      stack = exception.stack;
    }
    this.logger.error(`[${request.method}] ${safeUrl} - ${status} ${code}: ${message}`, stack);

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.exceptionNotifier?.notifyAsync({
        source: {
          subsystem: 'server',
          component: 'HttpExceptionFilter',
          action: `${request.method} ${safeUrl}`,
          trigger: 'http',
        },
        code: 'server.http_exception',
        summary: `HTTP ${status} 异常`,
        error: exception,
        severity: AlertLevel.ERROR,
        diagnostics: {
          payload: {
            status,
            code,
            method: request.method,
            url: safeUrl,
          },
        },
      });
    }

    // 返回标准错误响应
    const errorResponse = createErrorResponse(code, message, details, safeUrl);

    response.status(status).json(errorResponse);
  }

  /**
   * 根据 HTTP 状态码生成错误代码
   * @param status HTTP 状态码
   * @returns 错误代码字符串
   */
  private getErrorCodeFromStatus(status: number): string {
    const codeMap: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      422: 'UNPROCESSABLE_ENTITY',
      429: 'TOO_MANY_REQUESTS',
      500: 'INTERNAL_SERVER_ERROR',
      502: 'BAD_GATEWAY',
      503: 'SERVICE_UNAVAILABLE',
      504: 'GATEWAY_TIMEOUT',
    };

    return codeMap[status] || 'UNKNOWN_ERROR';
  }
}
