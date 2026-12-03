import type { AgentToolCall } from '../generator/generator.types';
import {
  describeWaitNoticeForCandidate,
  formatInterviewTimeForReply,
} from '@tools/booking/booking-reply-format.util';
import { parseInterviewMethod } from '@sponge/interview-method';
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';

/**
 * 转人工前的「已提交动作回执」（PRD R5.1 第 3 条）。
 *
 * 模型在同一轮里先成功提交了报名/改约/取消，随后又调 request_handoff：工具短路本轮，候选人
 * 什么都收不到，以为没报上/没改成。这里从工具返回的结构化字段拼一段确定性文本，由渠道在
 * 暂停托管之前先投递；不经 LLM、不引用模型文本。
 */
export interface PreHandoffReceipt {
  text: string;
  /** 参与拼接的工具名，观测用。 */
  sources: string[];
}

const BOOKING_TOOL = 'duliday_interview_booking';
const PRECHECK_TOOL = 'duliday_interview_precheck';
const MODIFY_TOOL = 'duliday_modify_interview_time';
const CANCEL_TOOL = 'duliday_cancel_work_order';

export function buildPreHandoffReceipt(toolCalls: AgentToolCall[]): PreHandoffReceipt | undefined {
  const lines: string[] = [];
  const sources: string[] = [];
  for (const call of toolCalls) {
    const result = asRecord(call.result);
    if (!result) continue;
    let line: string | undefined;
    if (call.toolName === PRECHECK_TOOL || call.toolName === BOOKING_TOOL)
      line = describeExistingBooking(call.toolName, result);
    if (!line && result.success === true) {
      if (call.toolName === BOOKING_TOOL) line = describeBookingSuccess(result);
      else if (call.toolName === MODIFY_TOOL) line = describeModifySuccess(result);
      else if (call.toolName === CANCEL_TOOL) line = '这次面试预约已经帮你取消了。';
    }
    if (!line) continue;
    lines.push(line);
    sources.push(call.toolName);
  }
  if (lines.length === 0) return undefined;
  return { text: lines.join('\n\n'), sources };
}

/** An existing booking is also a receipt: handoff must not discard it with model text. */
function describeExistingBooking(
  toolName: string,
  result: Record<string, unknown>,
): string | undefined {
  const guard = asRecord(result.duplicateBookingGuard);
  const unverified = isUnverifiedDuplicate((toolName === PRECHECK_TOOL ? guard : result) ?? null);
  const prechecked =
    toolName === PRECHECK_TOOL &&
    result.success === true &&
    ((result.nextAction === 'handoff' && unverified) ||
      (result.nextAction === 'already_booked' &&
        typeof guard?.workOrderId === 'number' &&
        guard.workOrderId > 0));
  const rejected =
    toolName === BOOKING_TOOL &&
    result.errorType === 'booking.already_booked' &&
    ['sponge_duplicate_signup', 'active_booking_dedup', 'same_turn_submitted_form'].includes(
      String(result.alreadyBookedSource),
    );
  if (!prechecked && !rejected) return undefined;
  const matchedBy = prechecked ? guard?.matchedBy : result.matchedBy;
  const scope =
    matchedBy === 'job' ? '这个岗位' : matchedBy === 'brand' ? '这个品牌' : '这个岗位或品牌';
  if (unverified) {
    return `这个手机号查到${scope}的报名记录，本次没有重复提交。我会请同事核实报名归属和面试安排。`;
  }
  return `系统显示你已报过${scope}，本次没有重复提交。我会请同事核实已有报名和面试安排。`;
}

function describeBookingSuccess(result: Record<string, unknown>): string {
  const requestInfo = asRecord(result.requestInfo);
  const interviewTime =
    typeof requestInfo?.interviewTime === 'string' ? requestInfo.interviewTime : null;
  const human =
    typeof result._confirmedInterviewTimeHuman === 'string' && interviewTime
      ? result._confirmedInterviewTimeHuman
      : interviewTime
        ? formatInterviewTimeForReply(interviewTime)
        : null;
  const jobLabel = describeJob(result);
  if (!human) {
    // 等通知岗按 booking 回执里的面试方式分支：AI 面试是短信发链接，不是面试官来电。
    const waitNotice = describeWaitNoticeForCandidate(
      parseInterviewMethod(result.interviewMethod),
      typeof result.interviewProcessRemark === 'string' ? result.interviewProcessRemark : null,
    );
    return `${jobLabel}报名资料已经提交成功了，这个岗位是等通知的，${waitNotice}`;
  }
  const address =
    typeof result.interviewAddress === 'string' && result.interviewAddress.trim()
      ? `，面试地点：${result.interviewAddress.trim()}`
      : '';
  return `${jobLabel}报名已经提交成功了，面试时间是 ${human}${address}。`;
}

function describeModifySuccess(result: Record<string, unknown>): string | undefined {
  const raw = typeof result.newInterviewTime === 'string' ? result.newInterviewTime.trim() : '';
  if (!raw) return undefined;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(raw) ? `${raw}:00` : raw;
  return `面试时间已经帮你改到 ${formatInterviewTimeForReply(normalized)} 了，记得准时哈。`;
}

function describeJob(result: Record<string, unknown>): string {
  const parts = [result.brandName, result.storeName, result.jobName]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean);
  return parts.length > 0 ? `${parts.join(' ')} 的` : '';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
