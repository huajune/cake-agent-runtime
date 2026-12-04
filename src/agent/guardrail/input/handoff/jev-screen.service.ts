import { Injectable, Logger } from '@nestjs/common';
import {
  INPUT_SEMANTIC_GUARD_MODE,
  type InputRiskType,
  type InputSemanticGuardMode,
} from '@shared-types/guardrail.contract';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type TypesafeErrorKind,
  type SystemOneNoulQuestion,
} from '@infra/typesafe/typesafe.types';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import { stripQuotedBlocks } from '@resolution/signal/markers';
import { INPUT_RISK_RULE_ORDER, SEMANTIC_RISK_QUESTIONS } from './risks';
import {
  SEMANTIC_PROMPT_INJECTION_QUESTION,
  SEMANTIC_PROMPT_INJECTION_QUESTION_ID,
} from '../prompt-injection/rules';
import { SemanticRiskConfig } from './config';

const SEMANTIC_SCREEN_CONTEXT =
  'A WeChat message written in Chinese by a job candidate to a recruiter in a hiring conversation.';

export const SEMANTIC_SCREEN_QUESTIONS: Record<string, SystemOneNoulQuestion> = {
  ...SEMANTIC_RISK_QUESTIONS,
  [SEMANTIC_PROMPT_INJECTION_QUESTION_ID]: SEMANTIC_PROMPT_INJECTION_QUESTION,
};

export interface SemanticScreenInput {
  scanContent: string;
  contactName?: string;
}

export type SemanticScreenOutcome =
  | {
      status: 'ok';
      model: string;
      latencyMs: number;
      /** 各问题“是”的概率，键为风险类型与 prompt_injection。 */
      scores: Record<string, number>;
      /** 达到阈值的最高分风险；同分按目录优先级。null 表示不转人工。 */
      riskType: InputRiskType | null;
      riskScore: number | null;
      inputTokens?: number;
    }
  | { status: 'skipped' }
  | { status: 'failed'; errorKind: TypesafeErrorKind; latencyMs: number };

/**
 * 入站语义判定：把本轮候选人原话（剥引用块、脱敏手机号与昵称）交给 TypeSafe Jev，
 * 对五类入站风险与注入各答一个是/否概率。
 *
 * 只负责“打分 + 按阈值选风险类型”；是否采纳由 InputGuardrailService 按档位决定。
 * 本方法不抛异常：未配置、超时、限流、响应异常都收敛为 `failed`，调用方放行至 Agent loop。
 */
@Injectable()
export class SemanticRiskScreenService {
  private readonly logger = new Logger(SemanticRiskScreenService.name);
  readonly mode: InputSemanticGuardMode;
  readonly model: string;
  readonly threshold: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly client: TypesafeClientService,
    settings: SemanticRiskConfig,
  ) {
    this.model = settings.model;
    this.threshold = settings.threshold;
    this.timeoutMs = settings.timeoutMs;
    this.mode = settings.mode;
    if (this.mode !== INPUT_SEMANTIC_GUARD_MODE.OFF && !client.isConfigured()) {
      this.logger.warn('TYPESAFE_API_KEY 未配置，入站风险交由 Agent loop 处理');
    }
  }

  async screen(input: SemanticScreenInput): Promise<SemanticScreenOutcome> {
    const text = this.prepareText(input);
    if (!text) return { status: 'skipped' };
    if (!this.client.isConfigured())
      return { status: 'failed', errorKind: TYPESAFE_ERROR_KIND.UNCONFIGURED, latencyMs: 0 };
    const startedAt = Date.now();
    try {
      const result = await this.client.systemOne(
        {
          model: this.model,
          state: { context: SEMANTIC_SCREEN_CONTEXT, candidate_message: text },
          questions: SEMANTIC_SCREEN_QUESTIONS,
        },
        this.timeoutMs,
      );
      if (result.model !== this.model) {
        throw new TypesafeRequestError(
          TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
          'Jev 返回的模型版本与请求不符',
        );
      }
      const picked = this.pickRisk(result.nouls);
      return {
        status: 'ok',
        model: result.model,
        latencyMs: result.latencyMs,
        scores: result.nouls,
        riskType: picked?.riskType ?? null,
        riskScore: picked?.score ?? null,
        inputTokens: result.inputTokens,
      };
    } catch (error) {
      const errorKind =
        error instanceof TypesafeRequestError ? error.kind : TYPESAFE_ERROR_KIND.NETWORK;
      this.logger.warn(`入站语义判定失败，进入 Agent loop: kind=${errorKind}`);
      return { status: 'failed', errorKind, latencyMs: Date.now() - startedAt };
    }
  }

  /** 只看候选人自己敲的字，出境前脱敏手机号与微信昵称。 */
  private prepareText(input: SemanticScreenInput): string {
    let text = stripQuotedBlocks(input.scanContent ?? '', ' ').trim();
    if (!text) return '';
    text = redactCandidatePhones(text, '[手机号]');
    const name = input.contactName?.trim();
    if (name) text = text.split(name).join('[候选人]');
    return text;
  }

  private pickRisk(
    scores: Record<string, number>,
  ): { riskType: InputRiskType; score: number } | null {
    let best: { riskType: InputRiskType; score: number } | null = null;
    for (const rule of INPUT_RISK_RULE_ORDER) {
      const score = scores[rule.riskType];
      if (typeof score !== 'number' || score < this.threshold) continue;
      if (!best || score > best.score) best = { riskType: rule.riskType, score };
    }
    return best;
  }
}
