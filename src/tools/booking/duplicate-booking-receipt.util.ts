import type { ToolBuildContext } from '@shared-types/tool.types';
import { HANDOFF_REASON_LABELS } from '@enums/handoff-reason.enum';
import { buildToolError, TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import { formatInterviewTimeForReply } from './booking-reply-format.util';
import type { BookingDuplicateMatch } from '@shared-types/candidate-progress.types';
import { BOOKING_DUPLICATE_MATCH } from '@shared-types/candidate-progress.types';

export const UNVERIFIED_DUPLICATE_OUTCOME =
  '同一手机号已有该岗位或品牌的报名记录，本次未重复提交，工单归属和面试安排待人工核实';

/** 海绵旧回执可能没有 crossAccount，只有显式核名的旧单可以确认本人预约。 */
export function isUnverifiedDuplicate(result: Record<string, unknown> | null): boolean {
  return (
    result?.crossAccount === true ||
    (result?.alreadyBookedSource === 'sponge_duplicate_signup' && result.crossAccount !== false)
  );
}

export const CROSS_ACCOUNT_DUPLICATE_INSTRUCTION =
  '同一手机号在其他账号有该岗位或品牌的报名记录。告诉候选人将由同事核实归属与面试安排，随后调用 request_handoff(reasonCode="duplicate_signup")。本次不再提交或收资。';

export interface DuplicateBookingReceiptParams {
  workOrderId?: number;
  interviewTime?: string | null;
  matchedBy?: BookingDuplicateMatch;
  crossAccount: boolean;
  /** 海绵拒绝后的工单查询结果，未必能核实工单归属或当前面试安排。 */
  spongeRejection?: { context: ToolBuildContext; jobId: number; message: string };
}

/** 本地查重与海绵重复拦截共用回执；已有报名不进入预约失败路径。 */
export function buildDuplicateBookingReceipt(
  params: DuplicateBookingReceiptParams,
): Record<string, unknown> {
  const { workOrderId, interviewTime, matchedBy, crossAccount, spongeRejection } = params;
  const existingInterviewTimeHuman =
    !crossAccount && interviewTime ? formatInterviewTimeForReply(interviewTime) : undefined;
  const scopeText = matchedBy === BOOKING_DUPLICATE_MATCH.BRAND ? '同品牌' : '该岗位';
  const needsReview = Boolean(spongeRejection && crossAccount);
  return {
    ...buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_ALREADY_BOOKED,
      outcome: crossAccount
        ? UNVERIFIED_DUPLICATE_OUTCOME
        : `${scopeText}已有在途预约工单，本次未重复提交；预约已存在，不是失败`,
      replyInstruction: needsReview
        ? '告诉候选人「这个手机号查到同岗位或品牌的报名，我让同事核实归属和面试安排」。' +
          '本轮已携带 duplicate_signup 转人工意图，回复后由系统处理；不要再调用 request_handoff。' +
          '不要把这次申请的面试时间说成已确认，不要重试报名、补收资料或称报名失败。'
        : crossAccount
          ? CROSS_ACCOUNT_DUPLICATE_INSTRUCTION
          : `${scopeText}的面试预约已经存在，如实告诉候选人已经约上、不用再提交；` +
            (existingInterviewTimeHuman
              ? `工单上的面试时间是 ${existingInterviewTimeHuman}，按此播报。`
              : spongeRejection
                ? '工单未记录面试时间，不要把这次申请的时间说成已确认，告诉候选人后续安排待通知。'
                : '工单未记录面试时间时不要编造时间，按 [当前预约信息] 或本轮已确认的时间播报。') +
            '禁止把已有预约描述为系统故障、提交失败或尚待再次提交。' +
            '改时间用 duliday_modify_interview_time，取消用 duliday_cancel_work_order。',
      details: {
        ...(workOrderId != null ? { existingWorkOrderId: workOrderId } : {}),
        alreadyBookedSource: spongeRejection ? 'sponge_duplicate_signup' : 'active_booking_dedup',
        matchedBy,
        crossAccount,
        ...(!crossAccount && interviewTime ? { existingInterviewTime: interviewTime } : {}),
        ...(existingInterviewTimeHuman
          ? { _existingInterviewTimeHuman: existingInterviewTimeHuman }
          : {}),
      },
    }),
    ...(needsReview && spongeRejection
      ? {
          sideEffect: {
            kind: 'general_handoff',
            source: 'agent_tool',
            origin: 'agent_tool',
            alertLabel: HANDOFF_REASON_LABELS.duplicate_signup,
            reasonCode: 'duplicate_signup',
            reason: `海绵提示已报名，需核实已有工单归属与面试安排：${spongeRejection.message}`,
            actionAdvice:
              '请核实候选人已有报名的账号归属和面试安排，再联系候选人；不要重复提交报名。',
            workOrderId: workOrderId ?? null,
            jobId: spongeRejection.jobId,
            stage: spongeRejection.context.archive.currentStage ?? null,
            botImId: spongeRejection.context.session.botImId,
            recordHandoff: true,
          },
        }
      : {}),
  };
}
