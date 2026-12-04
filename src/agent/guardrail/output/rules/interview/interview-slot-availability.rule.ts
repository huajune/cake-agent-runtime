// business-rules: IB-10
import { createOutputRuleFinding } from '../../output-rule-catalog';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { asRecord, type RuleContradiction } from '../../output-rule.types';
import { isToolSuccess } from '@agent/generator/tool-call-analysis';

type AuthoritativeSlot = {
  date: string;
  registrationDeadline: string | null;
};

const EXPIRED_CLAIM_PATTERN =
  /(?:已经|已)?(?:过了|超过|错过)[^，。！？!？\n]{0,8}(?:截止|报名)|(?:截止|报名)[^，。！？!？\n]{0,8}(?:过了|已过|超时)|(?:报名|预约)[^，。！？!？\n]{0,6}(?:(?:已经|已)截止|截止了)|(?:不能|不可|没法|无法|来不及)[^，。！？!？\n]{0,5}(?:报名|预约|约)/u;
const PREVIOUS_DAY_DEADLINE_PATTERN =
  /(?:需要|得|要)?(?:提前一天|前一天)(?:前)?[^，。！？!？\n]{0,8}(?:报名|登记|截止)/u;

function readLatestAuthoritativeSlots(toolCalls: readonly AgentToolCall[]): {
  slots: AuthoritativeSlot[];
  hasRequestedDate: boolean;
} | null {
  for (const call of [...toolCalls].reverse()) {
    if (
      (call.toolName === 'duliday_interview_booking' ||
        call.toolName === 'duliday_modify_interview_time') &&
      call.status !== 'error' &&
      isToolSuccess(call.result)
    )
      return null;
    if (call.toolName !== 'duliday_interview_precheck') continue;
    const result = asRecord(call.result);
    if (
      call.status === 'error' ||
      result?.success !== true ||
      result.nextAction !== 'select_interview_time'
    )
      return null;

    const interview = asRecord(result.interview);
    if (!interview || !Array.isArray(interview.bookableSlots)) return null;
    const slots = interview.bookableSlots
      .map((value) => asRecord(value))
      .filter((value): value is Record<string, unknown> => Boolean(value))
      .filter((value) => value.bookingAllowed === true && typeof value.date === 'string')
      .map((value) => ({
        date: value.date as string,
        registrationDeadline:
          typeof value.registrationDeadline === 'string' ? value.registrationDeadline : null,
      }))
      .sort((left, right) => left.date.localeCompare(right.date));

    return {
      slots,
      hasRequestedDate: Boolean(asRecord(interview.requestedDate)?.value),
    };
  }
  return null;
}

function dateVariants(date: string): string[] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) return [date];
  const [, year, month, day] = match;
  const numericMonth = String(Number(month));
  const numericDay = String(Number(day));
  return [
    date,
    `${year}/${month}/${day}`,
    `${Number(year)}年${numericMonth}月${numericDay}日`,
    `${numericMonth}月${numericDay}日`,
    `${numericMonth}月${numericDay}号`,
    `${numericMonth}/${numericDay}`,
  ];
}

function mentionsDate(text: string, date: string): boolean {
  return dateVariants(date).some((variant) => text.includes(variant));
}

function clauseContainingDate(text: string, date: string): string | null {
  return text.split(/[，,。！？!？\n；;]/u).find((clause) => mentionsDate(clause, date)) ?? null;
}

function isSameDayDeadline(slot: AuthoritativeSlot): boolean {
  return slot.registrationDeadline?.slice(0, 10) === slot.date;
}

function expiredAvailableSlot(text: string, slots: AuthoritativeSlot[]): string | undefined {
  const slot = slots.find(({ date }) => {
    const clause = clauseContainingDate(text, date);
    return clause !== null && EXPIRED_CLAIM_PATTERN.test(clause);
  });
  if (slot) return `precheck 判定 ${slot.date} 可约，回复却在同一分句声称已过截止或不可约`;
}

function wrongRegistrationDeadline(text: string, slots: AuthoritativeSlot[]): string | undefined {
  if (
    PREVIOUS_DAY_DEADLINE_PATTERN.test(text) &&
    slots.some((slot) => isSameDayDeadline(slot) && mentionsDate(text, slot.date))
  ) {
    return 'precheck 返回的报名截止日在面试当天，回复却改写为“提前一天报名”';
  }
}

function missingEarliestSlot(
  text: string,
  slots: AuthoritativeSlot[],
  hasRequestedDate: boolean,
): string | undefined {
  const [earliest, ...later] = slots;
  if (
    !hasRequestedDate &&
    earliest &&
    !mentionsDate(text, earliest.date) &&
    later.some((slot) => mentionsDate(text, slot.date))
  ) {
    return `候选人未指定日期，回复展示了后续时段却漏掉 precheck 返回的最早可约日期 ${earliest.date}`;
  }
}

export function detectInterviewSlotAvailabilityMismatch(
  replyText: string,
  toolCalls: readonly AgentToolCall[],
): RuleContradiction | null {
  const authority = readLatestAuthoritativeSlots(toolCalls);
  if (!authority?.slots.length) return null;
  const { slots, hasRequestedDate } = authority;
  const reason =
    expiredAvailableSlot(replyText, slots) ??
    wrongRegistrationDeadline(replyText, slots) ??
    missingEarliestSlot(replyText, slots, hasRequestedDate);
  return reason ? createOutputRuleFinding('interview_slot_availability_mismatch', reason) : null;
}
