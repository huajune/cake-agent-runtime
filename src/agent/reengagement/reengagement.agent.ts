// business-rules: HO-01, IB-13
import { supportedModelId } from '@providers/models';
import { toErrorMessage } from '@infra/utils/error.util';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { ROLE_MODEL_OVERRIDES, type RoleModelOverridesProvider } from '@/llm/role-model-overrides';
import { ModelRole } from '@/llm/llm.types';
import { MemoryService } from '@memory/memory.service';
import { z } from 'zod';
import type { ReengagementSessionState, CandidateFieldKey } from '@memory/recall.types';
import type { TurnOutcome } from '../runner/agent-runner.types';
import type { AgentStepDetail } from '@shared-types/agent-telemetry.types';
import { HUMAN_AGENT_MESSAGE_MARKER } from '@shared-types/corpus.types';
import { isHumanAgentTextMessage } from '@biz/message/utils/message-provenance.util';
import type { FollowUpJob } from './follow-up-scheduler.service';
import { parseInterviewTimestamp, type FollowUpScenario } from './scenario-registry';
import type { ReengagementBookingContext } from './booking-context';
import { parseInterviewMethod, requiresStoreVisit } from '@sponge/interview-method';
import { parseTimeContextAt, stripTimeContext } from '@resolution/signal/markers';
import { hasAttestedAiDeadline } from './ai-interview-deadline';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import {
  formatRelativeShanghaiDate,
  formatShanghaiClock,
  formatShanghaiDateWithWeekday,
  formatShanghaiTime,
  shanghaiDayNumber,
} from './reengagement-datetime.util';

// 复聊记忆用主动复聊专用 recall：结构化事实已过 formatExtractionFactLines（含陈旧告警），
// 短期消息直接复用 Generator 的窗口和时间格式，不再二次裁剪或改写。
export type ReengagementMemorySnapshot = Awaited<
  ReturnType<MemoryService['recallForProactiveFollowUp']>
>;

// 一次复聊的触发上下文：谁、哪个场景、什么状态、灰度/shadow 开关。
export interface ReengagementComposeContext {
  sessionRef: FollowUpJob['sessionRef'];
  scenario: FollowUpScenario;
  jobData: FollowUpJob;
  state: ReengagementSessionState;
  messageId?: string;
  rolloutEnabled?: boolean;
  shadow?: boolean;
  /** 本次触达前从海绵实时工单及其岗位详情解析，不允许任务快照兜底。 */
  bookingContext?: ReengagementBookingContext;
}

// 复聊 agent 一次执行的完整输入：用于整体落库观测。
// system prompt 只读取其中的场景字段、最小状态摘要和脱敏后的 memory 投影，绝不序列化整包输入。
export interface ReengagementAgentInput {
  // 触发溯源元数据（复用 compose 上下文）：仅写入 agentRequest 供排障 join。
  trigger: ReengagementComposeContext;
  // 原始记忆观测；进入 prompt 前会做字段最小化与姓名/联系方式脱敏。
  memory: ReengagementMemorySnapshot;
}

/**
 * 聊天约定时间与工单面试时间不一致的确定性证据（面试提醒/回访）。
 * processor 据此不发、给运营发「请改工单」提醒，并写进触达记录的 stop_context。
 */
export interface ChatInterviewTimeMismatch {
  workOrderId: number;
  workOrderInterviewAt: number;
  chatAgreedInterviewTime: string;
  chatAgreedInterviewAt: number;
  evidence: string;
}

export interface ReengagementAgentExecution {
  outcome: TurnOutcome;
  agentRequest?: Record<string, unknown>;
  aiStartAt: number;
  aiEndAt: number;
  validationReason?: string;
  chatInterviewTimeMismatch?: ChatInterviewTimeMismatch;
}

export const REENGAGEMENT_BLOCK_REASONS = [
  'none',
  'candidate_declined_interview',
  'manager_cancelled_interview',
  'interview_result_known',
  'interview_done_reported',
  'result_inquiry_already_sent',
  'interview_reminder_already_sent',
  'ai_interview_already_completed',
  'confirmation_already_sent',
  'interview_not_started_per_chat',
  'chat_interview_time_mismatch',
  'candidate_abandoned_onboarding',
  'candidate_reported_onboarded',
  'candidate_message_unanswered',
] as const;

export type ReengagementBlockReason = (typeof REENGAGEMENT_BLOCK_REASONS)[number];

/** 聊天约定时间与工单时间差异小于该值按同一时间处理（工单精确到分钟）。 */
const INTERVIEW_TIME_MATCH_TOLERANCE_MS = 60_000;

// 字段顺序即模型生成顺序：判定依据（reason）必须先于 decision 产出，
// 强制“先摆证据再下结论”。曾有判例：模型推理已识别到候选人放弃岗位，
// 但 decision 排在最前导致先写了 send，随后的分析未能修正结论。
const REENGAGEMENT_OUTPUT_SCHEMA = z.object({
  reason: z
    .string()
    .describe(
      '判定依据：引用近期对话里决定发送或跳过的关键证据（谁在何时说了什么）；只引用输入证据，不得补写未提供的阅读状态或当前活动',
    ),
  aiDeadlineQuote: z
    .string()
    .default('')
    .describe(
      '仅在 AI 面试提醒回复中转述具体截止时，逐字引用本岗位公开流程或本场通知中含截止时间的原句。没有明确时限时留空并省略具体时间。',
    ),
  chatAgreedInterviewTime: z
    .string()
    .default('')
    .describe(
      '近期对话中招募经理（assistant）或候选人（user）明确约定、确认或更正的本次面试（同一岗位、同一工单）实际时间，格式 YYYY-MM-DD HH:mm；对话无明确约定、或拿不准是否指本工单本次面试时留空',
    ),
  interviewTimeMismatch: z
    .boolean()
    .default(false)
    .describe(
      'chatAgreedInterviewTime 非空且与状态摘要里的工单面试时间不同（日期或钟点任一不同）时为 true，否则 false',
    ),
  blockReason: z
    .enum(REENGAGEMENT_BLOCK_REASONS)
    .default('none')
    .describe(
      '根据判定依据得出的发送前语义停止原因；未命中为 none。interviewTimeMismatch=true 时必须为 chat_interview_time_mismatch',
    ),
  decision: z
    .enum(['send', 'skip'])
    .describe('是否发送本次复聊。blockReason 命中任一停止原因时必须为 skip，否则为 send'),
  message: z.string().describe('候选人可见的复聊消息；不得用候选人的姓名、昵称或企微显示名作称呼'),
});

type ReengagementOutput = z.infer<typeof REENGAGEMENT_OUTPUT_SCHEMA>;

class ReengagementOutputContractError extends Error {
  constructor(readonly issue: string) {
    super(`Reengagement output contract violation: ${issue}`);
    this.name = 'ReengagementOutputContractError';
  }
}

const COLLECTED_FIELD_LABELS: Record<CandidateFieldKey, string> = {
  name: '姓名',
  phone: '手机号',
  age: '年龄',
  gender: '性别',
  education: '学历',
  healthCert: '健康证',
  householdProvince: '户籍',
  height: '身高',
  weight: '体重',
  supplementAnswers: '补充问题',
};

const NEVER_EXPOSED_REENGAGEMENT_FACT_LABELS = new Set([
  '姓名',
  '联系方式',
  '手机号',
  '意向品牌ID',
]);

@Injectable()
export class ReengagementAgent {
  /** 归一化后短于该长度的文案不做复读判定，避免误伤“你看哪天方便”这类必然重叠的短句。 */
  private static readonly DUPLICATE_REPLY_MIN_LENGTH = 10;

  private readonly logger = new Logger(ReengagementAgent.name);

  /**
   * 复聊语义判定/生成专用模型（AGENT_REENGAGEMENT_MODEL，可选）。
   * 语义停止条件（放弃岗位识别、"已提醒过"口径）对模型能力敏感，与主链路 Chat
   * 角色解耦独立灰度；缺省时回退 Chat 角色路由，行为与历史一致。
   */
  private readonly reengagementModelId?: string;

  constructor(
    private readonly llm: LlmExecutorService,
    private readonly memory: MemoryService,
    config: ConfigService,
    @Optional()
    @Inject(ROLE_MODEL_OVERRIDES)
    private readonly roleModelOverrides?: RoleModelOverridesProvider,
  ) {
    this.reengagementModelId =
      supportedModelId(config.get<string>('AGENT_REENGAGEMENT_MODEL')) || undefined;
  }

  /** 复聊模型解析：Dashboard 运行时覆盖 > 环境变量 > Chat 角色路由；覆盖读取失败回退，不阻塞触达。 */
  private async resolveModelOverride(): Promise<string | undefined> {
    try {
      const dashboard = await this.roleModelOverrides?.getRoleModelOverride('reengagement');
      if (dashboard) return dashboard;
    } catch (error) {
      this.logger.warn(
        `[reengagement] 读取复聊模型运行时覆盖失败，回退环境变量路由: ${toErrorMessage(error)}`,
      );
    }
    return this.reengagementModelId;
  }

  async compose(ctx: ReengagementComposeContext): Promise<ReengagementAgentExecution> {
    // 走主动复聊专用 recall：拿到已渲染的 factLines（含陈旧告警）和 Generator 同源的
    // 短期消息窗口，而不是裸记忆快照。
    const botUserId = ctx.jobData.channelIdentity?.managerName?.trim();
    const memory = await this.memory.recallForProactiveFollowUp(
      ctx.sessionRef.corpId,
      ctx.sessionRef.userId,
      ctx.sessionRef.sessionId,
      ...(botUserId ? [{ botUserId }] : []),
    );
    const agentInput: ReengagementAgentInput = { trigger: ctx, memory };

    // 只投影场景字段、最小状态和脱敏记忆，不把 trigger / memory 整包序列化进 prompt。
    const composeNow = Date.now();
    const systemPrompt = this.buildSystemPrompt(ctx, memory, composeNow);
    const messages = this.buildConversationMessages(ctx, memory);
    const modelOverride = await this.resolveModelOverride();

    const aiStartAt = Date.now();
    let agentRequest: Record<string, unknown> | undefined;
    let outputCorrection:
      | { issue: string; firstOutput: ReengagementOutput; retryOutput?: ReengagementOutput }
      | undefined;

    try {
      const generate = (system: string) =>
        this.llm.generateStructured({
          role: ModelRole.Chat,
          ...(modelOverride ? { modelId: modelOverride } : {}),
          schema: REENGAGEMENT_OUTPUT_SCHEMA,
          outputName: 'ReengagementMessage',
          system,
          // 与 Generator 一致，直接传模型原生 user/assistant 历史；system 已包含本次主动
          // 复聊任务，不追加虚构的 user 指令，也不把历史重新文本化进 system。
          messages,
          temperature: 0.3,
          onPreparedRequest: (request) => {
            agentRequest = request;
          },
        });

      let result = await generate(systemPrompt);
      let contractIssue = this.getOutputContractIssue(ctx, memory, result.output);
      if (contractIssue) {
        outputCorrection = { issue: contractIssue, firstOutput: result.output };
        this.logger.warn(
          `[reengagement] 结构化决策不一致，纠正重试 scenario=${ctx.scenario.code} issue=${contractIssue}`,
        );
        result = await generate(
          [
            systemPrompt,
            '',
            '# 上次输出纠正',
            `上次结构化输出违反协议（${contractIssue}），请重新决策。`,
            'decision=send 时 blockReason 必须为 none 且 message 非空；decision=skip 时必须命中明确的 blockReason 且 message 为空。',
            'interviewTimeMismatch=true 时 chatAgreedInterviewTime 必须是对话中明确约定的、与工单面试时间确实不同的时间（YYYY-MM-DD HH:mm）；对话没有明确约定不同时间的，interviewTimeMismatch 必须为 false 且 chatAgreedInterviewTime 留空。',
            'interview_time_mismatch_not_applicable：本场景或本面试形式（入职跟进、AI/电话/视频等不到店面试）不适用时间不一致判定；AI/线上面试的「X 点前完成」是完成时限不是面试时间，interviewTimeMismatch 必须为 false、chatAgreedInterviewTime 留空、blockReason 不得为 chat_interview_time_mismatch。',
            'candidate_message_unanswered 只适用于近期对话以候选人（user）消息结尾的情况；最后一条是 assistant 时，候选人的消息已有人回应。',
            'ai_completion_outside_ai_reminder：ai_interview_already_completed 只适用于本次 AI 面试提醒。其他面试形式或任务请按本场景的有效停止原因重新判断。',
            '不得以对话正常或主观认为无需跟进等模糊判断，跳过已到点且通过预检的复聊任务。',
          ].join('\n'),
        );
        outputCorrection.retryOutput = result.output;
        contractIssue = this.getOutputContractIssue(ctx, memory, result.output);
        if (contractIssue) {
          throw new ReengagementOutputContractError(contractIssue);
        }
      }
      const aiEndAt = Date.now();
      const agentSteps = this.extractAgentSteps(result.steps);

      const output = result.output;
      // 聊天约定时间≠工单时间：确定性证据优先于模型给出的 blockReason，不能按聊天时间发。
      const chatInterviewTimeMismatch = this.resolveChatInterviewTimeMismatch(ctx, output);
      const blockReason: ReengagementBlockReason = chatInterviewTimeMismatch
        ? 'chat_interview_time_mismatch'
        : (output.blockReason ?? 'none');
      const temporalCorrection: { text: string; reason?: string } =
        output.decision === 'send' && blockReason === 'none'
          ? this.correctInterviewTemporalFacts(ctx, output, memory, composeNow)
          : { text: output.message };
      const text = temporalCorrection.text;
      const usage = this.normalizeUsage(result.usage);
      const responseMessages = this.normalizeResponseMessages(result.response?.messages);

      const agentRequestWithInput = {
        ...(agentRequest ?? {}),
        reengagementInput: agentInput,
        reengagementOutput: { ...output, message: text },
        ...(outputCorrection ? { outputCorrection } : {}),
        ...(temporalCorrection.reason
          ? {
              temporalCorrection: {
                originalMessage: output.message,
                reason: temporalCorrection.reason,
              },
            }
          : {}),
        ...(chatInterviewTimeMismatch ? { chatInterviewTimeMismatch } : {}),
      };

      if (output.decision === 'skip' || blockReason !== 'none') {
        const validationReason = this.resolveSkipValidationReason(ctx, memory, blockReason);
        return {
          outcome: {
            kind: 'skipped',
            generatedText: text || undefined,
            scenarioCode: ctx.scenario.code,
            usage,
            responseMessages,
            toolCalls: [],
            agentSteps,
          },
          agentRequest: {
            ...agentRequestWithInput,
            validationReason,
          },
          aiStartAt,
          aiEndAt,
          validationReason,
          ...(chatInterviewTimeMismatch ? { chatInterviewTimeMismatch } : {}),
        };
      }

      if (this.isDuplicateOfRecentAssistantReply(text, memory)) {
        return {
          outcome: {
            kind: 'skipped',
            generatedText: text,
            scenarioCode: ctx.scenario.code,
            usage,
            responseMessages,
            toolCalls: [],
            agentSteps,
          },
          agentRequest: {
            ...agentRequestWithInput,
            validationReason: 'duplicate_of_recent_assistant_reply',
          },
          aiStartAt,
          aiEndAt,
          validationReason: 'duplicate_of_recent_assistant_reply',
        };
      }

      const addressedCandidateName = this.collectCandidateNames(ctx, memory)
        .filter((name) => Array.from(name).length >= 2)
        .find((name) => text.includes(name));
      if (addressedCandidateName) {
        return {
          outcome: {
            kind: 'skipped',
            generatedText: text,
            scenarioCode: ctx.scenario.code,
            usage,
            responseMessages,
            toolCalls: [],
            agentSteps,
          },
          agentRequest: {
            ...agentRequestWithInput,
            validationReason: 'candidate_name_in_reply',
          },
          aiStartAt,
          aiEndAt,
          validationReason: 'candidate_name_in_reply',
        };
      }

      const outcome: TurnOutcome = {
        kind: 'reply',
        reply: { text },
        generatedText: text,
        scenarioCode: ctx.scenario.code,
        usage,
        responseMessages,
        toolCalls: [],
        agentSteps,
      };

      return {
        outcome,
        agentRequest: agentRequestWithInput,
        aiStartAt,
        aiEndAt,
      };
    } catch (error) {
      this.logger.warn(
        `[reengagement] reengagement agent LLM 生成失败 scenario=${ctx.scenario.code}: ${toErrorMessage(
          error,
        )}`,
      );
      const decisionContractInvalid = error instanceof ReengagementOutputContractError;
      const validationReason = decisionContractInvalid
        ? 'reengagement_decision_invalid'
        : 'reengagement_agent_error';
      let errorName = 'UnknownError';
      if (error instanceof Error) {
        errorName = error.name;
      }
      const errorMessage = toErrorMessage(error);
      return {
        outcome: {
          kind: 'skipped',
          toolCalls: [],
          scenarioCode: ctx.scenario.code,
          agentSteps: [],
        },
        agentRequest: {
          ...(agentRequest ?? {}),
          type: 'reengagement_agent',
          scenarioCode: ctx.scenario.code,
          validationReason,
          ...(outputCorrection ? { outputCorrection } : {}),
          generationError: {
            name: errorName,
            message: errorMessage,
          },
        },
        aiStartAt,
        aiEndAt: Date.now(),
        validationReason,
      };
    }
  }

  private getOutputContractIssue(
    ctx: ReengagementComposeContext,
    memory: ReengagementMemorySnapshot,
    output: ReengagementOutput,
  ): string | null {
    const blockReason = output.blockReason ?? 'none';
    const hasMessage = !!output.message?.trim();

    if (blockReason === 'ai_interview_already_completed' && !this.isAiInterviewReminder(ctx)) {
      return 'ai_completion_outside_ai_reminder';
    }

    // 「候选人还在等回复」的确定性前提：对话以候选人消息结尾。最后一条已是 assistant
    // （Agent 或真人）时不成立，纠正重试，避免模型拿更早的问题跳过到点任务。
    if (
      blockReason === 'candidate_message_unanswered' &&
      memory.recentMessages.at(-1)?.role !== 'user'
    ) {
      return 'unanswered_without_trailing_candidate_message';
    }

    // 时间不一致必须给出可解析且确实不同于工单的聊天时间：运营提醒要带两个时间，
    // 拿不到就纠正重试；仍拿不到按协议违规 fail-closed（不发、不伪造）。
    if (this.isInterviewTimeMismatchFlagged(output)) {
      if (!this.isInterviewTimeMismatchScenario(ctx))
        return 'interview_time_mismatch_not_applicable';
      const chatAgreedInterviewAt = parseInterviewTimestamp(output.chatAgreedInterviewTime?.trim());
      if (chatAgreedInterviewAt == null) return 'interview_time_mismatch_without_time';
      const workOrderInterviewAt = ctx.bookingContext?.interviewAt;
      if (
        workOrderInterviewAt != null &&
        Math.abs(chatAgreedInterviewAt - workOrderInterviewAt) < INTERVIEW_TIME_MATCH_TOLERANCE_MS
      ) {
        return 'interview_time_mismatch_same_as_work_order';
      }
      return null;
    }

    if (output.decision === 'send') {
      // 显式 blockReason 始终优先：即使 decision 误写成 send，也保持 fail-closed，
      // 由下方统一分支安全跳过，不为纠正格式而冒险发送。
      if (blockReason !== 'none') return null;
      if (!hasMessage) return 'send_without_message';
      if (
        ctx.jobData.escalateToGroupInvite === true &&
        this.hasCompletedGroupInviteClaim(output.message)
      ) {
        return 'group_invite_completed_claim';
      }
      return null;
    }

    if (output.decision === 'skip') {
      if (!this.isPostBookingScenario(ctx)) return 'pre_booking_skip_not_allowed';
      if (blockReason === 'none') return 'skip_without_block_reason';
      return null;
    }

    return 'missing_decision';
  }

  private buildSystemPrompt(
    ctx: ReengagementComposeContext,
    memory: ReengagementMemorySnapshot,
    now: number,
  ): string {
    const aiReminder = this.isAiInterviewReminder(ctx);
    const remoteReminderClock = aiReminder
      ? 'AI 面试的工单时段只用于调度。提醒按原通知入口完成，只转述本岗位流程或真实通知明确给出的截止时间；没有明确截止就不报钟点。按通知的消息发送时间换算上海日期：昨天说的“明天”是今天。岗位如明确写“报名次日”，以本工单报名完成时间换算。相对时限缺少参照日期时，省略具体时间。'
      : '提醒钟点一律按工单时间。';
    return [
      '你是「独立客」的招募经理，正在企业微信上为大型企业开展招聘，帮候选人对接合适的岗位，覆盖蓝领和白领岗位。候选人看到的这个企微账号就是你本人。此刻候选人已经沉默或到了某个关键节点，你要主动发一条简短、自然的消息，把 TA 往前推进一步。',
      '',
      '# 不可违反的红线',
      '- 绝对禁止用候选人的姓名、昵称、企微显示名或其它个性化称呼来打招呼或称呼候选人；即使上下文里出现，也不要复述。直接说事情，必要时只使用“你”。',
      '- 只使用下方证据。未回复不等于已读，不得声称候选人已读；也不得猜测候选人当前活动、面试进度、岗位意向或其它未提供状态。',
      '- 不催促、不责备、不命令，不追问未回复的原因，不要求立即行动或施压。',
      '- 不编造岗位事实、名额、录用结果、回电安排或任何已完成动作。',
      '- 不能报名、不能自主执行拉群、不能另发消息、不能创建或修改工单；本 Agent 不开放任何工具。只有本次任务明确要求预告拉群时，才可使用将来时态说明稍后会邀请进群，绝不能声称拉群已经完成。',
      '- 不要提及系统、模型、工具、JSON、任务代码、灰度发布、内部观测或隐私占位符。',
      '',
      '# 本次需要完成的任务',
      `任务名称：${ctx.scenario.displayName}`,
      `任务目标：${this.resolveObjective(ctx)}`,
      `本场景生成规范：${this.resolveGenerationPolicy(ctx)}`,
      '本场景生成规范决定本次消息内容，但不能覆盖上面的红线。',
      '',
      '# 已核验的最小上下文',
      '下面是本次复聊唯一可用的上下文。缺失的信息不要补全或猜测。',
      '',
      '## 时间基准',
      `- 当前时间：${formatShanghaiTime(now)}`,
      `- 今天：${formatShanghaiDateWithWeekday(now, 0)}`,
      `- 明天：${formatShanghaiDateWithWeekday(now, 1)}`,
      `- 后天：${formatShanghaiDateWithWeekday(now, 2)}`,
      '- 相对日期必须严格以上述日期映射为基准；状态摘要已经给出相对日期口径时必须原样遵守，不得自行换算。',
      '- 近期对话里的相对日期必须以该条消息标注的发送时间为基准理解，不能按本次触达时间重新解释。',
      '',
      '## 状态摘要',
      this.formatStateSummary(ctx, now),
      '',
      '## 已知事实',
      this.formatFactLines(ctx, memory.factLines),
      ...(memory.warnings?.length
        ? ['', '## 时效提醒', ...memory.warnings.map((warning) => `- ${warning}`)]
        : []),
      '',
      '# 写作要求',
      ...(this.isPostBookingScenario(ctx)
        ? [
            '## 发送前语义停止条件',
            '- 判定步骤：先定位候选人（user）关于本次面试的最新有效表态，再检查招募经理（assistant）是否已取消面试、已询问结果或已另行提醒，最后才得出结论；关键证据写入 reason。',
            '- 下列角色约定必须严格遵守：user 是候选人，assistant 是招募经理。只判断与当前工单、本次面试相关的表达，不要用其他岗位或更早一次面试的历史误判。',
            '- 候选人还在等回复（所有报名后场景都适用，含入职跟进）：近期对话以候选人（user）的消息结尾，且最后这段连发是在提问、做出选择或提出需要答复的要求（如问地址、流程、怎么操作，选定某个时间或选项，请求换人对接）：blockReason=candidate_message_unanswered。主动消息不能压着没回答的问题发。只是礼貌确认、致谢、收尾或发表情（如“好的”“谢谢”“OK”“收到”）不算，继续按下列其他条件判断。',
            ...(ctx.scenario.code === 'post_interview_onboarding'
              ? [
                  '- 本场景是面试通过后的入职跟进；下方取消面试、面试结果、结果询问、面试提醒与面试开始时间等停止条件只适用于面试提醒/面试后即时回访，不得用来跳过本档。',
                  '- 候选人（user）已明确表示不入职、不去报到、放弃这份工作或已决定不去：blockReason=candidate_abandoned_onboarding。模糊的担心、询问手续或尚未确定不算放弃。',
                  '- 候选人（user）已明确表示已经入职、已经上岗或正在该岗位工作：blockReason=candidate_reported_onboarded。不得把将来的入职或报到安排误判成已经入职。',
                ]
              : []),
            ...(ctx.scenario.code === 'post_interview_onboarding'
              ? []
              : [
                  this.isRemoteInterview(ctx)
                    ? `- 时间口径（本次为${this.resolveInterviewMethodLabel(ctx)}，不到店；工单为准）：状态摘要里的面试时间来自工单登记。${remoteReminderClock}AI/线上面试的「X 点前完成」「截止 X 点」「X 点之前做完」是完成时限，不是面试时间：本次不适用时间不一致判定，不得填入 chatAgreedInterviewTime，interviewTimeMismatch 必须为 false，blockReason 不得为 chat_interview_time_mismatch。`
                    : '- 时间口径（工单为准，聊天不一致则不发）：状态摘要里的面试时间来自工单登记。先检查近期对话：若候选人（user）或招募经理（assistant）已明确约定、确认或更正了本次面试（同一岗位、同一工单）的实际时间，且该时间与工单面试时间不同（日期或钟点任一不同），必须把该时间填入 chatAgreedInterviewTime（YYYY-MM-DD HH:mm，相对日期按该条消息的发送时间换算），interviewTimeMismatch=true，blockReason=chat_interview_time_mismatch，decision=skip，message 留空。提醒钟点不得改写成聊天时间——工单需由运营修正后系统再按新时间提醒。对话中没有明确时间约定、约定时间与工单一致、或无法确认该时间属于本工单本次面试时，interviewTimeMismatch=false、chatAgreedInterviewTime 留空，一律按工单时间处理，不得据此 skip。',
                  '- 候选人（user）本人最新明确表示取消面试、去不了/不去了、无法参加，或不再考虑这个岗位：blockReason=candidate_declined_interview。候选人得知岗位要求或条件后表示无法接受，即使语气委婉、未直接声明取消，也属于放弃本岗位；“好的”“谢谢”“先这样”只代表结束对话，不阻止本次提醒。只认候选人本人的明确表态，不能用自动回复替候选人表态。',
                  `- candidate_declined_interview 的另一类证据：带有来源标记 ${HUMAN_AGENT_MESSAGE_MARKER} 的真人招募经理明确将本次面试改推为其他岗位，且此后没有重新确认参加本次面试。没有该标记的 assistant 消息不得当作真人改推证据；仅角色为 assistant 不代表真人。单纯邀请进群、说「群里看新岗位」「稍后邀你进群」属于群收口话术，不是候选人放弃信号；招募经理为本次面试拉群同样不属于放弃信号。既无候选人明确放弃、也无上述真人改推证据时，不得判 candidate_declined_interview。`,
                  '- 招募经理（assistant）明确表示不用参加本次面试，理由包括面试取消、已经招满、不合适等：blockReason=manager_cancelled_interview。**婉拒也算取消**：招募经理在了解候选人条件后给出否定性结论，且此后没有重新确认面试继续的，同样命中本条；候选人接受该否定结论可作为补充证据。不要求出现明确取消措辞，也不得因工单仍显示约面成功而放行发送。',
                  '- 对话已经给出面试通过、未通过、录用或淘汰等结果，或者已有充分证据表明面试流程已经终止：blockReason=interview_result_known。等待通知或尚不知道结果不算已有结果。',
                  '- 招募经理（assistant）在本次面试时间**之后**已经发出询问本次面试结果、是否完成或面试是否顺利的语句：blockReason=result_inquiry_already_sent。只看发送时间晚于状态摘要中面试时间的询问；面试时间之前发出的完成情况或到店情况询问是进程确认，不算已询问结果。候选人自己询问结果不属于此项。',
                ]),
            ...(aiReminder
              ? [
                  `- 本次报名完成之后，候选人或带 ${HUMAN_AGENT_MESSAGE_MARKER} 标记的真人招募经理已明确说本工单的 AI 面试已完成（如“昨天做完 AI 面了”“已面完在等结果”），即使工单仍显示约面成功也要 blockReason=ai_interview_already_completed、decision=skip、message 留空。报名之前、别的工单、单纯发送面试码、询问“做完了吗”、普通 assistant 推测或只说“等通知”均不构成已完成。`,
                ]
              : []),
            ...(ctx.scenario.code === 'interview_reminder'
              ? ctx.jobData.touchVariant === 'd2_confirm'
                ? [
                    '- 本场景是面试前 2 天的意向确认；若报名成功当轮之后，招募经理（assistant）已经另行发出过确认候选人是否还在找工作、是否仍会参加本次面试的同类消息：blockReason=confirmation_already_sent。预约成功当轮的时间地点告知与收尾叮嘱不算另行确认。',
                    this.isRemoteInterview(ctx)
                      ? `- ${remoteReminderClock}AI/线上面试的完成时限或截止时间不是面试时间，不得据此改写钟点或跳过。候选人可能同时有多个面试；只用本次工单的事实。`
                      : '- 本次面试的具体钟点一律按状态摘要里的工单面试时间；聊天约定了不同时间的按上面的时间口径不发。候选人可能同时有多个面试；近期对话中出现的其它岗位、其它工单的面试时间，禁止用来生成本次确认。',
                  ]
                : [
                    '- 本场景是面试提醒；只有招募经理（assistant）在**面试当天**（发送时间与状态摘要中面试时间同一天）另行发出过提醒候选人参加本次面试的语句才算已提醒：blockReason=interview_reminder_already_sent。前一天或更早发出的提醒不算，今天照常提醒。以下都不算已提醒：预约成功当轮的告知与收尾叮嘱（时间地点确认、到场准备要求）、改时间或通知面试时间、询问 AI 面试是否完成、发送面试码/二维码、发送地址、面试前 1–3 天的求职意向确认。可用状态摘要里的报名完成时间区分：与其紧邻的消息属于预约当轮。',
                    this.isRemoteInterview(ctx)
                      ? `- ${remoteReminderClock}AI/线上面试的完成时限或截止时间不是面试时间，不得据此改写钟点或跳过。候选人可能同时有多个面试；只用本次工单的事实。`
                      : '- 本次面试的具体钟点一律按状态摘要里的工单面试时间；聊天约定了不同时间的按上面的时间口径不发。候选人可能同时有多个面试；近期对话中出现的其它岗位、其它工单的面试时间，禁止用来生成本次提醒。',
                  ]
              : ctx.scenario.code === 'post_interview_onboarding'
                ? []
                : [
                    '- 本场景是面试后回访；招募经理此前只发送过面试提醒不构成停止条件，仍可正常回访。',
                    this.isRemoteInterview(ctx)
                      ? '- 候选人（user）或招募经理（assistant）近期明确表示本次面试尚未开始或已推迟：blockReason=interview_not_started_per_chat。单纯告知完成截止时间不等于面试尚未开始；不到店面试不使用 chat_interview_time_mismatch。不要仅因为工单登记时间已过就断定面试已经进行。'
                      : '- 候选人（user）或招募经理（assistant）近期明确表示本次面试尚未开始或已推迟，但没有给出具体新时间的：blockReason=interview_not_started_per_chat（给出了具体不同时间的走上面的时间口径 chat_interview_time_mismatch）。不要仅因为工单登记时间已过就断定面试已经进行。',
                    '- 候选人已经主动告知本次面试已参加/已完成并在等结果，且招募经理（assistant）已对该消息作出过回应：blockReason=interview_done_reported。此时重复询问面试完成情况或是否顺利属于重复打扰；面试是否顺利的结果跟进由招募经理按通知节奏处理。注意与 interview_result_known 的区别：本条不要求已知结果，只要求候选人已报告面试完成且经理已回应过。',
                  ]),
            ...(ctx.scenario.code === 'post_interview_onboarding'
              ? [
                  '- 命中候选人还在等回复、放弃入职或已明确入职任一条件时 decision 必须为 skip 且 message 留空；即使实时工单仍显示“面试成功”也不能发送。未命中时 blockReason=none。',
                  '- 未命中任何停止条件时必须 decision=send：不得因主观认为无需跟进或候选人仅礼貌确认收到而跳过。',
                  '- 候选人仅询问报到时间、入职材料、手续或表达担心，不构成已经放弃或已经入职。',
                ]
              : [
                  '- 命中任一条件时 decision 必须为 skip 且 message 留空；即使实时工单仍显示预约有效也不能发送。未命中时 blockReason=none。',
                  '- 未命中任何停止条件时必须 decision=send：不得因对话流程正常、候选人曾确认安排或主观认为无需跟进而跳过；候选人仅礼貌确认收到，不构成停止条件。',
                  '- 同一意图有前后变化时以最新有效表达为准：取消后又明确重新约好可以恢复；改约后的新面试不被旧时间对应的提醒阻止。',
                  '- 仅仅询问面试时间地点、表达紧张或尚未确认结果，不构成取消或结果类停止条件；这类提问停在对话末尾无人回应时，按候选人还在等回复处理。',
                ]),
            '',
          ]
        : [
            '## 发送决策',
            '- 本任务已通过候选人未回复、场景仍成立等确定性预检；你只负责生成本场景的合规跟进文案，decision 必须为 send。',
            '- 不得因对话流程正常、主观认为无需跟进或上一条已发出询问而跳过；应换一个更轻的角度跟进。',
            '',
          ]),
      '- 优先只写一句，最多两句；像微信里真人顾问随口发的话，不客套、不群发腔、不堆表情。',
      '- 只围绕本次目标提一个问题或一个行动点，不连环追问，不重复上一条消息。',
      '- 近期对话末尾若已经是你（assistant）发出的说明或追问，禁止原样或轻改后重发同样内容；候选人的提问只要历史里已经回答过，也不要再答一遍。换一个更轻的角度围绕本次任务轻推即可。',
      '- 可以在确有助于候选人识别上下文时，简短承接近期对话里已经出现的岗位、门店、薪资、班次或位置；不得新增、改写、拼接或夸大任何细节，也不要整段复制岗位介绍。',
      '',
      '# 输出协议',
      '按字段顺序返回结构化结果：先在 reason 里引用决定发送或跳过的关键对话证据（谁在何时说了什么，仅内部观测），再填 chatAgreedInterviewTime 与 interviewTimeMismatch（仅面试提醒/回访按时间口径判定，其余场景留空/false），再据此给出 blockReason（未命中必须为 none），然后才是 decision。只有明确命中上述语义停止条件时才允许 decision=skip，此时 message 必须为空；否则 decision=send 且 message 必须是候选人可见的最终文案。message 不得包含候选人的姓名或昵称，reason 不得添加输入中没有的状态。不要给多个方案或解释过程。',
    ].join('\n');
  }

  private isPostBookingScenario(ctx: ReengagementComposeContext): boolean {
    return ctx.scenario.phase === 'post_booking';
  }

  /**
   * 面试提醒（含前 2 天确认档）与面试后回访才有「聊天约定时间 vs 工单时间」判定；入职跟进无面试时间。
   *
   * 不到店的面试形式（AI/电话/视频）同样不适用：规则来自线下窗口制 badcase，而 AI 面试里真人说的
   * 「明天下午三点前完成」是完成时限不是面试时间，曾被当成聊天约定时间触发 chat_interview_time_mismatch
   * 跳过当天提醒（BadCase 复核 [16]，reengagement_touch_records#103127）。面试形式未知时维持原判定。
   */
  private isInterviewTimeMismatchScenario(ctx: ReengagementComposeContext): boolean {
    if (this.isRemoteInterview(ctx)) return false;
    return (
      ctx.scenario.code === 'interview_reminder' || ctx.scenario.code === 'post_interview_followup'
    );
  }

  /** 实时工单岗位的面试形式可解析且不需到店（AI/电话/视频）；未知形式按 false，不放宽判定。 */
  private isRemoteInterview(ctx: ReengagementComposeContext): boolean {
    const method = parseInterviewMethod(ctx.bookingContext?.interviewType);
    return method !== null && !requiresStoreVisit(method);
  }

  private isAiInterviewReminder(ctx: ReengagementComposeContext): boolean {
    return (
      ctx.scenario.code === 'interview_reminder' &&
      parseInterviewMethod(ctx.bookingContext?.interviewType) === 'AI面试'
    );
  }

  private resolveInterviewMethodLabel(ctx: ReengagementComposeContext): string {
    return parseInterviewMethod(ctx.bookingContext?.interviewType) ?? '线上面试';
  }

  private isInterviewTimeMismatchFlagged(output: ReengagementOutput): boolean {
    return (
      output.interviewTimeMismatch === true || output.blockReason === 'chat_interview_time_mismatch'
    );
  }

  /**
   * 模型标记的时间不一致经确定性复核后才成立：聊天时间可解析、与实时工单时间确实不同。
   * getOutputContractIssue 已把不满足者拦成协议违规并纠正重试，这里只做投影。
   */
  private resolveChatInterviewTimeMismatch(
    ctx: ReengagementComposeContext,
    output: ReengagementOutput,
  ): ChatInterviewTimeMismatch | undefined {
    if (!this.isInterviewTimeMismatchFlagged(output)) return undefined;
    if (!this.isInterviewTimeMismatchScenario(ctx)) return undefined;
    const workOrderId = ctx.bookingContext?.workOrderId;
    const workOrderInterviewAt = ctx.bookingContext?.interviewAt;
    if (workOrderId == null || workOrderInterviewAt == null) return undefined;
    const chatAgreedInterviewTime = output.chatAgreedInterviewTime?.trim() ?? '';
    const chatAgreedInterviewAt = parseInterviewTimestamp(chatAgreedInterviewTime);
    if (chatAgreedInterviewAt == null) return undefined;
    if (
      Math.abs(chatAgreedInterviewAt - workOrderInterviewAt) < INTERVIEW_TIME_MATCH_TOLERANCE_MS
    ) {
      return undefined;
    }
    return {
      workOrderId,
      workOrderInterviewAt,
      chatAgreedInterviewTime,
      chatAgreedInterviewAt,
      evidence: output.reason,
    };
  }

  private resolveObjective(ctx: ReengagementComposeContext): string {
    if (ctx.scenario.code === 'booking_incomplete' && ctx.jobData.collectionAwaitingConfirmation) {
      return '资料已收齐、复述已发出，只差候选人确认：提醒候选人回一句确认（或指出要改的项），以便提交预约';
    }
    if (ctx.jobData.escalateToGroupInvite === true) {
      return '承接本轮新推荐岗位，确认候选人是否对这些机会不感兴趣，并预告稍后邀请进入兼职岗位信息群继续扩面';
    }
    return ctx.jobData.touchVariant === 'd2_confirm'
      ? '面试前提前确认候选人是否仍在找工作，并顺带提醒已约面试及可调整时间'
      : ctx.scenario.objective;
  }

  private resolveGenerationPolicy(ctx: ReengagementComposeContext): string {
    if (ctx.scenario.code === 'booking_incomplete' && ctx.jobData.collectionAwaitingConfirmation) {
      return '只请候选人确认资料或指出要修改的项目；不得把待确认状态说成资料缺失，不重发资料，不催填，不施压';
    }
    if (ctx.jobData.escalateToGroupInvite === true) {
      return '先简短承接本轮新推荐的岗位或门店，询问候选人是否对这些机会不感兴趣，再预告稍后会邀请进入兼职岗位信息群，方便继续查看更多机会。拉群只能用将来或待执行时态，禁止声称已经完成，也不得承诺具体群名或入群结果';
    }
    if (ctx.jobData.touchVariant !== 'd2_confirm') return ctx.scenario.generationPolicy;
    return '先轻量确认候选人是否还在找工作、求职意向是否仍在，再顺带提醒已约的面试时间；明确给出时间不合适可以提前调整、已经找到合适工作可以告知放弃的出口。线下面试且工单有地址时才提地址；AI 或其他线上面试沿用已核验的面试形式口径；工单未提供的信息只做中性提醒。不施压，不声称已读';
  }

  private hasCompletedGroupInviteClaim(message: string): boolean {
    return /(?:已|已经|刚刚|刚才).{0,12}(?:拉(?:你|进)|邀请.{0,6}(?:进|加入)|加入|进了).{0,8}群|(?:拉进|加入|进了).{0,8}群(?:了|啦|哈)/u.test(
      message,
    );
  }

  /**
   * 显式 blockReason 优先于 decision，确保模型即使误写 decision=send 也不会穿透安全停止条件。
   * 兼容存量模型没有返回 blockReason 的报名后输出：仅当最新候选人消息明确取消时，
   * 才追溯为取消原因；其余不明确的 skip 会在上游触发纠正重试。
   */
  private resolveSkipValidationReason(
    ctx: ReengagementComposeContext,
    memory: ReengagementMemorySnapshot,
    blockReason?: ReengagementBlockReason,
  ): string {
    if (!this.isPostBookingScenario(ctx)) return 'reengagement_agent_skipped';
    if (blockReason && blockReason !== 'none') return blockReason;

    const cancellation =
      /(?:取消(?:面试)?|不(?:去|参加|面试)了?|去不了|无法参加|不再考虑|不想去|找到.{0,8}工作.{0,8}(?:不面试|不用|不考虑))/;
    const rebooked =
      /(?:重新.{0,8}(?:约|面试)|改到|改成|确定.{0,6}(?:去|参加)|还是(?:按|去|参加)|(?:可以|能够|能).{0,6}(?:参加|去面试))/;

    for (let index = memory.recentMessages.length - 1; index >= 0; index -= 1) {
      const message = memory.recentMessages[index];
      if (message.role !== 'user') continue;
      if (rebooked.test(message.content)) return 'reengagement_agent_skipped';
      if (cancellation.test(message.content)) return 'candidate_cancelled_interview_in_chat';
    }
    return 'reengagement_agent_skipped';
  }

  private formatStateSummary(ctx: ReengagementComposeContext, now: number): string {
    const lines: string[] = [];
    if (ctx.scenario.code === 'store_presented_no_reply') {
      lines.push('- 已推荐过岗位或门店：是');
      if (ctx.jobData.escalateToGroupInvite === true) {
        lines.push('- 本次是第二轮及以后扩面收口：文案投递成功后才会尝试拉群，目前尚未执行');
      }
    }
    if (ctx.scenario.code === 'booking_incomplete') {
      const collected = Object.keys(ctx.state.collectedFields)
        .map((key) => COLLECTED_FIELD_LABELS[key as CandidateFieldKey])
        .filter(Boolean);
      if (ctx.jobData.collectionAwaitingConfirmation === true) {
        lines.push(
          '- 收资状态：资料已全部收齐，已把报名信息复述给候选人，只差候选人回一句确认（或选面试时间）',
        );
        lines.push(`- 已收集资料项：${collected.length > 0 ? collected.join('、') : '暂无'}`);
        lines.push(
          '- 提醒原则：只请候选人确认资料或指出要修改的项目；不得把待确认状态说成资料缺失，也不要重发整份资料',
        );
      } else {
        lines.push('- 收资状态：已开始但未完成');
        lines.push(`- 已收集资料项：${collected.length > 0 ? collected.join('、') : '暂无'}`);
        lines.push('- 提醒原则：只提醒继续补充，不猜测具体缺少哪些字段');
      }
    }
    if (ctx.scenario.phase === 'post_booking') {
      const booking = ctx.bookingContext;
      const isOnboarding = ctx.scenario.code === 'post_interview_onboarding';
      lines.push(
        isOnboarding
          ? '- 当前工单：已在本次触达前查询海绵实时工单，面试通过且仍待确认入职进展'
          : '- 当前预约：已在本次触达前查询海绵实时工单并通过状态核验',
      );
      // 报名完成时间是区分“预约当轮告知”与“另行发出的提醒”的客观锚点，
      // 供 interview_reminder_already_sent 口径判定使用。
      if (isOnboarding && Number.isFinite(ctx.jobData.anchorAt)) {
        lines.push(`- 面试通过时间：${formatShanghaiTime(ctx.jobData.anchorAt)}`);
      } else if (Number.isFinite(ctx.jobData.anchorAt)) {
        lines.push(`- 报名完成时间：${formatShanghaiTime(ctx.jobData.anchorAt)}`);
      }
      if (!isOnboarding) {
        lines.push(`- 面试形式：${booking?.interviewType ?? '工单未提供，不得猜测'}`);
      }
      if (booking?.brandName) lines.push(`- 品牌：${booking.brandName}`);
      if (booking?.companyName) lines.push(`- 企业：${booking.companyName}`);
      if (booking?.projectName) lines.push(`- 项目/门店：${booking.projectName}`);
      else if (booking?.storeName) lines.push(`- 门店：${booking.storeName}`);
      if (booking?.jobName) lines.push(`- 岗位：${booking.jobName}`);
      // 工单当前状态不再进 prompt：海绵状态字段滞后不可信（2026-09-16 裁定），停止判定仍由确定性核验做。
      if (!isOnboarding && booking?.interviewAddress) {
        lines.push(`- 面试地址：${booking.interviewAddress}`);
      }
      if (!isOnboarding && booking?.interviewRequirement) {
        lines.push(`- 面试要求：${booking.interviewRequirement}`);
      }
      if (this.isAiInterviewReminder(ctx) && booking?.aiProcessRemark)
        lines.push(`- 本岗位公开面试流程：${booking.aiProcessRemark}`);
      if (!isOnboarding && booking?.interviewAt != null && Number.isFinite(booking.interviewAt)) {
        if (this.isAiInterviewReminder(ctx)) {
          lines.push(
            `- AI 面试工单登记日期（仅作调度）：${formatShanghaiDateWithWeekday(booking.interviewAt, 0)}`,
          );
        } else {
          lines.push(`- 面试时间：${formatShanghaiTime(booking.interviewAt)}`);
          if (ctx.jobData.touchVariant === 'd2_confirm') {
            lines.push(
              `- 面试日期（含星期）：${formatShanghaiDateWithWeekday(booking.interviewAt, 0)}`,
            );
          }
          lines.push(`- 面试日期相对当前：${formatRelativeShanghaiDate(booking.interviewAt, now)}`);
        }
      }
    }
    return lines.length > 0 ? lines.join('\n') : '（无额外状态信息）';
  }

  private buildConversationMessages(
    ctx: ReengagementComposeContext,
    memory: ReengagementMemorySnapshot,
  ): Array<{ role: 'user' | 'assistant'; content: string }> {
    const candidateNames = this.collectCandidateNames(ctx, memory);
    return memory.recentMessages.map((message) => ({
      role: message.role,
      content:
        (isHumanAgentTextMessage(message) ? `${HUMAN_AGENT_MESSAGE_MARKER}\n` : '') +
        this.redactPersonalIdentifiers(message.content, candidateNames),
    }));
  }

  private formatFactLines(
    ctx: ReengagementComposeContext,
    factLines: ReengagementMemorySnapshot['factLines'],
  ): string {
    const relevantLabels = new Set(ctx.scenario.relevantFactLabels);
    const safeLines = factLines
      .filter((line) => {
        const label = this.extractFactLabel(line);
        return (
          label !== undefined &&
          !NEVER_EXPOSED_REENGAGEMENT_FACT_LABELS.has(label) &&
          relevantLabels.has(label)
        );
      })
      .map((line) => line.replace(/（置信度:[^）]*，来源:[^）]*）/g, ''));
    return safeLines.length ? safeLines.join('\n') : '（本场景无需额外结构化事实）';
  }

  private extractFactLabel(line: string): string | undefined {
    return /^-\s*([^:：]+)[:：]/u.exec(line.trim())?.[1]?.trim();
  }

  /**
   * 模型可能把历史里自己已发的回答当成待回答问题原样复读（badcase：booking_incomplete
   * 触达逐字重发了 30 分钟前主链路的 4 段回复，仅分段和标点不同）。prompt 层的
   * “不重复上一条消息”拦不住，这里做确定性兜底：生成文案去掉空白标点后，若完整
   * 落在近期任意一条 assistant 消息、或任意一段连续 assistant 消息的拼接之内，判定为复读。
   */
  private isDuplicateOfRecentAssistantReply(
    text: string,
    memory: ReengagementMemorySnapshot,
  ): boolean {
    const normalized = this.normalizeForDuplicateCheck(text);
    if (Array.from(normalized).length < ReengagementAgent.DUPLICATE_REPLY_MIN_LENGTH) {
      return false;
    }
    const corpus: string[] = [];
    let assistantRun = '';
    for (const message of memory.recentMessages) {
      if (message.role !== 'assistant') {
        if (assistantRun) corpus.push(assistantRun);
        assistantRun = '';
        continue;
      }
      const content = this.normalizeForDuplicateCheck(message.content);
      if (!content) continue;
      corpus.push(content);
      assistantRun += content;
    }
    if (assistantRun) corpus.push(assistantRun);
    return corpus.some((entry) => entry.includes(normalized));
  }

  private normalizeForDuplicateCheck(text: string): string {
    return stripTimeContext(text)
      .replace(/[\p{P}\p{S}\s]+/gu, '')
      .toLowerCase();
  }

  private collectCandidateNames(
    ctx: ReengagementComposeContext,
    memory: ReengagementMemorySnapshot,
  ): string[] {
    const names = new Set<string>();
    const add = (value: unknown) => {
      if (typeof value !== 'string') return;
      const normalized = value.trim();
      if (normalized) names.add(normalized);
    };
    add(ctx.jobData.channelIdentity?.candidateName);
    add(ctx.state.collectedFields.name?.value);
    for (const line of memory.factLines) {
      const matched = /^- 姓名:\s*([^（]+?)(?:（|$)/.exec(line.trim());
      add(matched?.[1]);
    }
    return [...names].sort((a, b) => b.length - a.length);
  }

  private redactPersonalIdentifiers(text: string, candidateNames: string[]): string {
    let redacted = text;
    for (const name of candidateNames) {
      redacted = redacted.split(name).join('（姓名已省略）');
    }
    return redactCandidatePhones(redacted, '（手机号已省略）');
  }

  private correctInterviewTemporalFacts(
    ctx: ReengagementComposeContext,
    output: ReengagementOutput,
    memory: ReengagementMemorySnapshot,
    now: number,
  ): { text: string; reason?: string } {
    const message = output.message;
    if (ctx.scenario.phase !== 'post_booking' || ctx.scenario.code !== 'interview_reminder') {
      return { text: message };
    }
    if (this.isAiInterviewReminder(ctx)) {
      const names = this.collectCandidateNames(ctx, memory);
      const sources = memory.recentMessages
        .filter((entry) => entry.role === 'user' || isHumanAgentTextMessage(entry))
        .map((entry) => ({
          text: this.redactPersonalIdentifiers(stripTimeContext(entry.content), names),
          sentAt: parseTimeContextAt(entry.content),
        }));
      for (const text of [
        ctx.bookingContext?.aiProcessRemark,
        ctx.bookingContext?.interviewRequirement,
      ]) {
        if (text) sources.push({ text, sentAt: null });
      }
      if (
        hasAttestedAiDeadline(
          message,
          output.aiDeadlineQuote ?? '',
          sources,
          now,
          parseInterviewTimestamp(ctx.bookingContext?.signUpTime),
        )
      )
        return { text: message };
      return {
        text:
          ctx.jobData.touchVariant === 'd2_confirm'
            ? '你还打算参加这次 AI 面试吗？安排有变化或者已经找到工作了，都可以告诉我。'
            : '记得按本次面试通知里的入口和要求在线完成 AI 面试。',
        reason: 'ai_deadline_unattested',
      };
    }
    const interviewAt = ctx.bookingContext?.interviewAt;
    if (interviewAt == null || !Number.isFinite(interviewAt)) return { text: message };

    let corrected = message;
    let reason: string | undefined;
    const expectedClock = formatShanghaiClock(interviewAt);
    const clockPattern =
      /(?:(?:上午|下午|晚上|中午|早上|凌晨)\s*)?(?:[01]?\d|2[0-3])(?:(?:[:：][0-5]\d)|(?:点(?:半|[0-5]?\d分)?))/g;
    corrected = corrected.replace(clockPattern, expectedClock);
    if (corrected !== message) reason = 'interview_time_mismatch';

    if (shanghaiDayNumber(interviewAt) !== shanghaiDayNumber(now)) {
      return { text: corrected, ...(reason ? { reason } : {}) };
    }
    // 当天面试却写成“明天”是已知高频错误；确定性纠正，避免错误提醒直接触达候选人。
    const dayCorrected = corrected.replace(/明天/g, '今天');
    if (dayCorrected !== corrected && !reason) reason = 'interview_relative_day_mismatch';
    return { text: dayCorrected, ...(reason ? { reason } : {}) };
  }

  // 以下方法只是把 AI SDK 返回值投影成现有观测字段，不承载复聊业务逻辑。
  private normalizeUsage(usage: unknown): TurnOutcome['usage'] {
    if (!usage || typeof usage !== 'object') return undefined;
    const record = usage as Record<string, unknown>;
    const inputTokens = Number(record.inputTokens ?? record.promptTokens ?? 0);
    const outputTokens = Number(record.outputTokens ?? record.completionTokens ?? 0);
    const totalTokens = Number(record.totalTokens ?? inputTokens + outputTokens);
    return { inputTokens, outputTokens, totalTokens };
  }

  private normalizeResponseMessages(value: unknown): TurnOutcome['responseMessages'] {
    return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : undefined;
  }

  private extractAgentSteps(steps: unknown): AgentStepDetail[] {
    if (!Array.isArray(steps)) return [];
    return (
      steps as Array<{
        text?: string;
        reasoningText?: string;
        finishReason?: string;
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        toolCalls?: Array<{ toolName: string; toolCallId?: string; input?: unknown }>;
        toolResults?: Array<{ toolCallId?: string; output?: unknown }>;
      }>
    ).map((step, stepIndex) => {
      return {
        stepIndex,
        text: step.text || undefined,
        reasoning: step.reasoningText || undefined,
        toolCalls: [],
        usage:
          step.usage && step.usage.totalTokens !== undefined
            ? {
                inputTokens: step.usage.inputTokens ?? 0,
                outputTokens: step.usage.outputTokens ?? 0,
                totalTokens: step.usage.totalTokens,
              }
            : undefined,
        finishReason: step.finishReason,
      };
    });
  }
}
