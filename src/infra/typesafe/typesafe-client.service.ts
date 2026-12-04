import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { FetchTimeoutError, fetchWithTimeout } from '@infra/utils/fetch-timeout.util';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type SystemOneRequest,
  type SystemOneResult,
} from './typesafe.types';

const SYSTEM_ONE_URL = 'https://api.typesafe.ai/v1/systemone';

const responseSchema = z.object({
  model: z.string(),
  answers: z.record(
    z.string(),
    z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
  ),
  usage: z.object({ input_tokens: z.number().optional() }).optional(),
});

/**
 * TypeSafe System One 客户端（只发请求、校验响应，不含业务判定）。
 *
 * 不做内部重试：调用方都在候选人回合的同步预算内（入站判定约 1.5s），超时/失败
 * 直接抛 `TypesafeRequestError`，由调用方走各自的确定性兜底。超时覆盖到响应体读完。
 */
@Injectable()
export class TypesafeClientService {
  private readonly apiKey: string;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('TYPESAFE_API_KEY', '').trim();
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async systemOne(request: SystemOneRequest, timeoutMs: number): Promise<SystemOneResult> {
    if (!this.isConfigured()) {
      throw new TypesafeRequestError(TYPESAFE_ERROR_KIND.UNCONFIGURED, 'TYPESAFE_API_KEY 未配置');
    }

    const startedAt = Date.now();
    // 一个信号同时约束连接、响应头与响应体；fetchWithTimeout 自身只覆盖到响应头。
    const deadline = AbortSignal.timeout(timeoutMs);
    let body: string;
    try {
      const response = await fetchWithTimeout(SYSTEM_ONE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
        timeoutMs,
        signal: deadline,
      });
      if (!response.ok) {
        // 错误正文可能回显候选人输入，只保留 HTTP 状态。
        void response.body?.cancel().catch(() => undefined);
        throw new TypesafeRequestError(
          TYPESAFE_ERROR_KIND.HTTP,
          `TypeSafe 返回 HTTP ${response.status}`,
          response.status,
        );
      }
      body = await response.text();
    } catch (error) {
      if (error instanceof TypesafeRequestError) throw error;
      if (error instanceof FetchTimeoutError || deadline.aborted) {
        throw new TypesafeRequestError(
          TYPESAFE_ERROR_KIND.TIMEOUT,
          `TypeSafe 请求超时（${timeoutMs}ms）`,
        );
      }
      throw new TypesafeRequestError(TYPESAFE_ERROR_KIND.NETWORK, 'TypeSafe 网络请求失败');
    }

    return { ...this.parse(request, body), latencyMs: Date.now() - startedAt };
  }

  private parse(request: SystemOneRequest, rawBody: string): Omit<SystemOneResult, 'latencyMs'> {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new TypesafeRequestError(
        TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
        'TypeSafe 响应不是有效 JSON',
      );
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) {
      throw new TypesafeRequestError(TYPESAFE_ERROR_KIND.INVALID_RESPONSE, 'TypeSafe 响应结构不符');
    }

    const nouls: Record<string, number> = {};
    for (const questionId of Object.keys(request.questions)) {
      const answer = parsed.data.answers[questionId];
      if (!answer) {
        throw new TypesafeRequestError(
          TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
          `TypeSafe 响应缺少问题 ${questionId} 的有效概率`,
        );
      }
      nouls[questionId] = answer.noul;
    }

    return {
      model: parsed.data.model,
      nouls,
      inputTokens: parsed.data.usage?.input_tokens,
    };
  }
}
