import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  INPUT_SEMANTIC_GUARD_MODE,
  INPUT_SEMANTIC_GUARD_MODES,
  type InputRiskType,
  type InputSemanticGuardMode,
} from '@shared-types/guardrail.contract';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import { toErrorMessage } from '@infra/utils/error.util';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type TypesafeErrorKind,
} from '@infra/typesafe/typesafe.types';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import { stripQuotedBlocks } from '@resolution/signal/markers';
import { INPUT_RISK_RULE_ORDER } from './input-rule-catalog';
import { SEMANTIC_SCREEN_CONTEXT, SEMANTIC_SCREEN_QUESTIONS } from './semantic-risk-questions';

/** 2026-12-03 评测标定：jev-1.14.0 + 英文判据，0.7 在主评测集与留出集均 0 误拦 0 漏拦。 */
const DEFAULT_MODEL = 'jev-1.14.0';
const DEFAULT_THRESHOLD = 0.7;
/** 办公网直连 p99 约 1.2s；超出即退回关键词规则，不拖候选人回合。 */
const DEFAULT_TIMEOUT_MS = 1_500;
/** 防抖合并后的长消息只送前 1000 字，约束出境内容与 token。 */
const MAX_SCREEN_CHARS = 1_000;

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
 * 本方法不抛异常：未配置、超时、限流、响应异常都收敛为 `failed`，调用方据此退回关键词规则。
 */
@Injectable()
export class SemanticRiskScreenService {
  private readonly logger = new Logger(SemanticRiskScreenService.name);
  readonly mode: InputSemanticGuardMode;
  readonly model: string;
  readonly threshold: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly client?: TypesafeClientService,
  ) {
    this.model = this.configService.get<string>('INPUT_SEMANTIC_GUARD_MODEL', DEFAULT_MODEL);
    this.threshold = this.readNumber('INPUT_SEMANTIC_GUARD_THRESHOLD', DEFAULT_THRESHOLD);
    this.timeoutMs = this.readNumber('INPUT_SEMANTIC_GUARD_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
    this.mode = this.resolveMode();
  }

  async screen(input: SemanticScreenInput): Promise<SemanticScreenOutcome> {
    const text = this.prepareText(input);
    if (!text) return { status: 'skipped' };
    if (!this.client) {
      return { status: 'failed', errorKind: TYPESAFE_ERROR_KIND.UNCONFIGURED, latencyMs: 0 };
    }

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
      this.logger.warn(
        `入站语义判定失败，退回关键词规则: kind=${errorKind}, ${toErrorMessage(error)}`,
      );
      return { status: 'failed', errorKind, latencyMs: Date.now() - startedAt };
    }
  }

  /** 与关键词规则同口径只看候选人自己敲的字；出境前脱敏手机号与微信昵称并截断。 */
  private prepareText(input: SemanticScreenInput): string {
    let text = stripQuotedBlocks(input.scanContent ?? '', ' ').trim();
    if (!text) return '';
    text = redactCandidatePhones(text, '[手机号]');
    const name = input.contactName?.trim();
    if (name) text = text.split(name).join('[候选人]');
    return text.slice(0, MAX_SCREEN_CHARS);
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

  private resolveMode(): InputSemanticGuardMode {
    const raw = this.configService
      .get<string>('INPUT_SEMANTIC_GUARD_MODE', INPUT_SEMANTIC_GUARD_MODE.OFF)
      .trim()
      .toLowerCase();
    const mode = INPUT_SEMANTIC_GUARD_MODES.find((value) => value === raw);
    if (!mode) {
      this.logger.warn(`INPUT_SEMANTIC_GUARD_MODE=${raw} 无效，按 off 处理`);
      return INPUT_SEMANTIC_GUARD_MODE.OFF;
    }
    if (mode !== INPUT_SEMANTIC_GUARD_MODE.OFF && !this.client?.isConfigured()) {
      this.logger.warn(`INPUT_SEMANTIC_GUARD_MODE=${mode} 但 TYPESAFE_API_KEY 未配置，按 off 处理`);
      return INPUT_SEMANTIC_GUARD_MODE.OFF;
    }
    if (mode !== INPUT_SEMANTIC_GUARD_MODE.OFF) {
      this.logger.log(
        `入站语义判定已开启: mode=${mode}, model=${this.model}, threshold=${this.threshold}, timeoutMs=${this.timeoutMs}`,
      );
    }
    return mode;
  }

  private readNumber(key: string, fallback: number): number {
    const value = Number(this.configService.get<string | number>(key, fallback));
    return Number.isFinite(value) ? value : fallback;
  }
}
