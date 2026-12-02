// business-rules: IB-10
/** Booking guards that remain outside the live collection-form contract. */
import type { JobDetail } from '@sponge/sponge.types';
import { isStrictRealChineseName } from '@resolution/candidate/name';
import { normalizeBrandNameForComparison } from '@resolution/brand/brand-normalize';
import type { SessionBrandRef } from '@resolution/brand/brand-resolution.types';
import type { InterviewPeriod } from '@resolution/collection/form.types';
import { selectedInterviewPeriodConflicts } from './interview-time-intent.util';
import {
  buildJobPolicyAnalysis,
  isWaitNoticeInterview,
  InterviewWindow,
} from '@tools/job-list/job-policy-parser';
import {
  compareTime,
  findSameDayCutoffViolation,
  getShanghaiWeekday,
  hasInterviewWindowEnded,
  isDateOnlyWindow,
  normalizeHm,
} from '@tools/booking/interview-window.util';
import { buildBookableSlots } from '@tools/booking/bookable-slot.util';
import { formatShanghaiDate, formatShanghaiTime } from '@tools/booking/date.util';
import {
  buildToolError,
  TOOL_ERROR_TYPES,
  type ToolErrorReturn,
} from '@tools/shared/tool-error-types';

/**
 * 标签契约接管后的 booking 兜底：只保留不属于收资判决的两项服务端守卫。
 * 筛选字段已经由实时 label contract 判决，禁止再读岗位自由文本开第二套筛选源。
 */
export function runBookingScheduleAndNameGuards(input: {
  job: JobDetail;
  name: string;
  interviewTime?: string;
  currentCandidateBrand?: SessionBrandRef | string;
  requestedPeriod?: InterviewPeriod;
  timeSelection?: string;
  savedTimeSelection?: string;
  messages?: readonly unknown[];
}): ToolErrorReturn | null {
  const brandInstruction = bookingBrandMismatch(input.job, input.currentCandidateBrand);
  if (brandInstruction)
    return buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
      outcome: '预约未提交（目标岗位品牌与候选人选择不符）',
      replyInstruction: brandInstruction,
    });
  if (
    selectedInterviewPeriodConflicts(
      input.interviewTime,
      input.timeSelection,
      input.savedTimeSelection,
      input.messages,
      undefined,
      input.requestedPeriod,
    )
  )
    return buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
      outcome: '预约未提交（面试时间与候选人所选时段不符）',
      replyInstruction:
        '按候选人选择的上午、下午或晚上重新核实可约时段；该时段没有可约场次时如实告知并征询其他时间。',
    });
  return (
    checkRealName(input.name) ??
    validateInterviewTimeAgainstSchedule(input.interviewTime, input.job)
  );
}

export function bookingBrandMismatch(
  job: JobDetail,
  selected?: SessionBrandRef | string,
): string | undefined {
  if (!selected) return undefined;
  const name = typeof selected === 'string' ? selected : selected.canonicalName;
  const id = typeof selected === 'string' ? null : selected.brandId;
  const target = job.basicInfo?.brandName?.trim();
  const targetId = job.basicInfo?.brandId;
  const mismatch =
    id != null && typeof targetId === 'number'
      ? id !== targetId
      : target && normalizeBrandNameForComparison(name) !== normalizeBrandNameForComparison(target);
  if (mismatch) {
    const targetLabel = target ? '「' + target + '」' : '另一个品牌';
    return `候选人本轮点名「${name}」，当前岗位属于${targetLabel}。先核实其意向门店，查该品牌对应的在招岗位后按正确的 jobId 预检。`;
  }
}

function checkRealName(name: string): ToolErrorReturn | null {
  if (isStrictRealChineseName(name)) return null;
  return buildToolError({
    errorType: TOOL_ERROR_TYPES.BOOKING_MISSING_FIELDS,
    outcome: '预约失败（姓名可疑，疑似昵称/占位串）',
    replyInstruction:
      'booking 入参 name 看起来不像真实姓名（昵称/拼音/占位串等）。回到 duliday_interview_precheck 重新核对——若 nameFieldGuard.suspicious=true 则向候选人补问真名（"门店登记需要本名"）；若 nameFieldGuard.mustHandoff=true 则调 request_handoff(reasonCode="other", reason="疑似少数民族/特殊姓名 booking 校验拒绝") 转人工。严禁在没有合规真名的情况下重试本工具。',
    details: {
      detailedReason: `name="${name}" 未通过 isStrictRealChineseName 校验（2-4 字，或间隔号分段的少数民族全名）`,
    },
  });
}

function validateInterviewTimeAgainstSchedule(
  interviewTime: string | undefined,
  job: JobDetail,
): ToolErrorReturn | null {
  const analysis = buildJobPolicyAnalysis(job);
  const windows = analysis.interviewWindows;
  if (windows.length === 0) {
    if (isWaitNoticeInterview(analysis)) return null;
    return buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
      outcome: '预约未提交（到店面试已无可约时段）',
      replyInstruction: '重新预检核对实时场次，仍无可约时段时转人工协调。',
    });
  }
  // interviewTime 缺省：booking 入口已对有窗口岗位强制必填，这里只是类型防御
  if (!interviewTime) return null;

  const [date, hms] = interviewTime.split(' ');
  if (!date || !hms) return null;

  // 同日报名截止——badcase 簇 booking_same_day_cutoff
  const now = new Date();
  const cutoffViolation = findSameDayCutoffViolation(date, windows, now);
  if (cutoffViolation) {
    return buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
      outcome: '预约失败（已过当日报名截止）',
      replyInstruction:
        '今天的报名时间已经截止。以招募者口吻告知截止事实，并根据 precheck 结果提供未来 1-2 天的可约日期，请候选人重选；严禁再以今日为面试日期提交。先调 duliday_interview_precheck 拿到合法的次日 slot 再重试 booking。',
      details: {
        detailedReason: cutoffViolation.reason,
        registrationDeadline: cutoffViolation.latestDeadline,
      },
    });
  }

  // 日期完全不在窗口里——LLM 可能从历史抓了一个旧日期或者凭印象造日期
  const matchedWindows = matchWindowsForDate(windows, date);
  const today = formatShanghaiDate(now);
  const nowTime = formatShanghaiTime(now);
  const openWindows = matchedWindows.filter(
    (window) => !hasInterviewWindowEnded(date, window, today, nowTime),
  );
  if (openWindows.length === 0) {
    return buildToolError({
      errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
      outcome: '预约失败（该日无可用面试时段）',
      replyInstruction:
        '该日期没有仍可用的面试窗口。先调 duliday_interview_precheck 拿当前岗位的 bookableSlots，只有 bookingAllowed=true 且带 interviewTime 的 slot 才能用于 booking；不要凭历史对话或印象拼日期。',
      details: {
        detailedReason: `${date} 没有可预约的面试时段`,
        availableSlots: buildBookableSlots({ windows, now, maxOptions: Infinity })
          .filter((slot) => slot.bookingAllowed)
          .slice(0, 8)
          .map((slot) => ({
            date: slot.date,
            weekday: slot.weekday,
            startTime: slot.startTime,
            endTime: slot.endTime,
            deadline: slot.registrationDeadline,
          })),
      },
    });
  }

  // 时分必须落在匹配窗口的 [startTime, endTime] 内。窗口制岗位允许提交候选人在
  // 窗口内约定的具体时刻（候选人约 15:00、工单却落窗口起点
  // 10:00，下游按工单时间等人），但窗口外的时刻仍是臆造，照拦。
  // dateOnly / 起止时间不可解析的窗口没有时分校验源，跳过（这类 slot 由
  // bookingAllowed=false 在 prompt 层禁止自动提交）。
  const hm = normalizeHm(hms);
  if (hm) {
    if (date === today && compareTime(hm, nowTime) < 0) {
      return buildToolError({
        errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
        outcome: '预约失败（时刻已过）',
        replyInstruction: '候选人所选时刻已经过去。请按本岗实时可约时段核实新的面试时间。',
        details: { detailedReason: `${date} ${hm} 早于当前时刻 ${nowTime}` },
      });
    }
    const timeWithinSomeWindow = openWindows.some((window) => {
      if (isDateOnlyWindow(window)) return true;
      const start = normalizeHm(window.startTime);
      const end = normalizeHm(window.endTime);
      if (!start || !end) return true;
      return compareTime(hm, start) >= 0 && compareTime(hm, end) <= 0;
    });
    if (!timeWithinSomeWindow) {
      return buildToolError({
        errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
        outcome: '预约失败（时刻不在面试窗口内）',
        replyInstruction:
          '当前 interviewTime 的时刻不在该日面试窗口内。窗口制岗位只能提交窗口起止时间之间的时刻：' +
          '候选人明确约定了窗口内仍可用的时刻就用该时刻，否则用 bookableSlots 里 slot 自带的 interviewTime；不要凭印象拼时间。',
        details: {
          detailedReason: `${hm} 不在 ${date} 的面试窗口内`,
          availableSlots: openWindows.slice(0, 8).map((window) => ({
            date: window.date ?? null,
            weekday: window.weekday ?? null,
            startTime: window.startTime,
            endTime: window.endTime,
          })),
        },
      });
    }
  }

  return null;
}

function matchWindowsForDate(windows: InterviewWindow[], date: string): InterviewWindow[] {
  const weekday = getShanghaiWeekday(date);
  return windows.filter((window) => {
    if (window.date) return window.date === date;
    if (window.weekday) return window.weekday === weekday;
    return false;
  });
}
