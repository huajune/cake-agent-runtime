import { parseDayWorkTime } from '@sponge/work-time.types';
import { fixedSlotsRelation, longSlotArrangement } from '@resolution/schedule/slots';
import { buildShiftTags } from '@resolution/schedule/tags';
import { clockToMinutes, MINUTES_PER_DAY } from '@resolution/schedule/time';
import { ScheduleRotationMode, SHIFT_TAGS, type JobSchedule } from '@resolution/schedule/types';
import { asRecord } from '@infra/utils/object.util';
export interface JobScheduleInput {
  workTime?: unknown;
  basicInfo?: { jobId?: unknown };
}

export function normalizeJobSchedule(workTime: unknown, jobId: number | null = null): JobSchedule {
  const day = parseDayWorkTime(workTime, jobId);
  const remark = asRecord(workTime)?.workTimeRemark;
  const rotationRequired =
    typeof remark === 'string' &&
    remark
      .normalize('NFKC')
      .split(/[,;。!、\n]/u)
      .some(hasRotationRequirement);
  if (day.arrangementType === '灵活排班') {
    const ft = day.fixedTime;
    const window = {
      startMinute: clockToMinutes(ft.goToWorkStartTime),
      endMinute:
        clockToMinutes(ft.goOffWorkEndTime) +
        (ft.goOffWorkTimeType === '次日' ? MINUTES_PER_DAY : 0),
    };
    return {
      arrangementType: day.arrangementType,
      rotationMode: rotationRequired
        ? ScheduleRotationMode.StoreAssigned
        : ScheduleRotationMode.CandidatePick,
      window,
      // 每班时长取整到分钟（如 6.33 小时），避免示例时段出现小数分钟。
      minimumMinutes: Math.round(Number(ft.perDayMinWorkHours) * 60),
      tags: buildShiftTags(window),
    };
  }
  const slots = day.combinedArrangement.map((slot, index) => {
    const startMinute = clockToMinutes(slot.combinedArrangementStartTime);
    const endClock = clockToMinutes(slot.combinedArrangementEndTime);
    const range = {
      startMinute,
      endMinute: endClock + (endClock < startMinute ? MINUTES_PER_DAY : 0),
    };
    const arranged = longSlotArrangement(range);
    return { ...range, index, tags: buildShiftTags(range), ...(arranged ? { arranged } : {}) };
  });
  return {
    arrangementType: day.arrangementType,
    rotationMode:
      rotationRequired ||
      (day.arrangementType === '固定排班' && fixedSlotsRelation(slots) === 'separate_days')
        ? ScheduleRotationMode.StoreAssigned
        : day.arrangementType === '组合排班制'
          ? ScheduleRotationMode.CandidatePick
          : ScheduleRotationMode.Fixed,
    slots,
    tags: SHIFT_TAGS.filter((tag) => slots.some((slot) => slot.tags.includes(tag))),
  };
}

// 只认岗位工时备注中完整的轮班要求，避免“无需服从排班”等否定描述触发。
const ROTATION_REQUIREMENTS = new Set([
  '早中晚轮班',
  '接受早中晚轮班',
  '服从门店排班',
  '服从排班',
  '接受轮班',
  '不能只上早班',
  '不能只上中班',
  '不能只上晚班',
  '全天排班',
  '全天配合排班',
]);

function hasRotationRequirement(label: string): boolean {
  const parts = label
    .trim()
    .replace(/^(?:\(\d+\)|[一二三四五六七八九十\d]+[.、)])\s*/u, '')
    .split(':');
  const value = parts.pop()?.trim() ?? '';
  if (parts.some((part) => /(?:无需|不需(?:要)?|不用|不必|非|不要求)\s*$/u.test(part)))
    return false;
  return ROTATION_REQUIREMENTS.has(
    value
      .replace(/^(?:必须|需要|须|需)\s*/u, '')
      .replace(/\s*\(\s*\d+(?:\.\d+)?\s*小时\s*\)$/u, '')
      .replace(/轮班制$/u, '轮班'),
  );
}

/** 生命周期与本次取回的岗位对象相同；筛选、卡片与摘要复用计算结果。 */
const schedules = new WeakMap<JobScheduleInput, JobSchedule>();
export function getJobSchedule(job: JobScheduleInput): JobSchedule | null {
  if (job.workTime === undefined || job.workTime === null) return null;
  let schedule = schedules.get(job);
  if (!schedule) {
    schedule = normalizeJobSchedule(
      job.workTime,
      typeof job.basicInfo?.jobId === 'number' ? job.basicInfo.jobId : null,
    );
    schedules.set(job, schedule);
  }
  return schedule;
}
