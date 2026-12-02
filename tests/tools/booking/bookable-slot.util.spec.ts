import {
  buildBookableSlots,
  buildScheduleRule,
  buildUpcomingTimeOptions,
  evaluateRequestedDate,
  formatWindowTimeText,
  isFixedTimePointWindow,
  resolveBookedInterviewWindow,
} from '@tools/booking/bookable-slot.util';
import type { InterviewWindow } from '@tools/job-list/job-policy-parser';

/** Shanghai 2026-05-19 周二 09:00（早于绝大多数面试窗口，保证 slot 不被报名截止过滤掉）。 */
const FIXED_NOW = new Date('2026-05-19T09:00:00+08:00');

describe('bookable-slot.util', () => {
  beforeAll(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(FIXED_NOW);
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  describe('buildUpcomingTimeOptions', () => {
    it('returns [] for empty windows', () => {
      expect(buildUpcomingTimeOptions([])).toEqual([]);
    });

    it('expands weekday windows over horizonDays and tags 今日', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周二', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
      ];
      const out = buildUpcomingTimeOptions(windows, 7, 10);
      expect(out.length).toBeGreaterThan(0);
      // 2026-05-19 周二 09:00 → 当天 13:30 还没到，应包含今日 label
      expect(out.some((label) => label.includes('2026-05-19') && label.includes('今日'))).toBe(
        true,
      );
      // 2026-05-20 周三 也应该出现
      expect(out.some((label) => label.includes('2026-05-20'))).toBe(true);
    });

    it('respects maxOptions cap', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周一', startTime: '09:00', endTime: '11:00' },
        { weekday: '每周二', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周四', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周五', startTime: '13:30', endTime: '16:30' },
      ];
      const out = buildUpcomingTimeOptions(windows, 7, 3);
      expect(out.length).toBeLessThanOrEqual(3);
    });

    it('filters past-deadline windows', () => {
      const windows: InterviewWindow[] = [
        // fixedDeadline 早于 FIXED_NOW → 不应出现
        {
          weekday: '每周二',
          startTime: '13:30',
          endTime: '16:30',
          fixedDeadline: '2026-05-19 08:00',
        },
      ];
      expect(buildUpcomingTimeOptions(windows)).toEqual([]);
    });

    // 2026-10-19 BadCase [13]（trace batch_6aca144ace406a6aeee2726c_1791629394395）：肯德基幸福里DT 的面试窗口是
    // 「周一至周五 00:00」，slot 全部 bookingAllowed=false，但扁平选项仍把这些日期列给候选人挑，模型据此承诺提交。
    it('只标日期 / 起点解析不出的窗口不进可挑选项（与 bookingAllowed=false 同口径）', () => {
      const dateOnly: InterviewWindow[] = ['每周一', '每周二', '每周三', '每周四', '每周五'].map(
        (weekday) => ({ weekday, startTime: '00:00', endTime: '00:00' }),
      );
      expect(buildUpcomingTimeOptions(dateOnly, 7, 10)).toEqual([]);
      expect(buildBookableSlots({ windows: dateOnly }).every((s) => !s.bookingAllowed)).toBe(true);

      const mixed: InterviewWindow[] = [
        ...dateOnly,
        { weekday: '每周三', startTime: 'unknown', endTime: '16:30' },
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
      ];
      const out = buildUpcomingTimeOptions(mixed, 7, 10);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain('2026-05-20 周三 13:30-16:30');
    });
  });

  // 海绵把「固定时间点」面试录成 startTime === endTime；文案只写一个时刻，不拼成「14:00-14:00」。
  describe('固定时间点窗口（startTime === endTime）', () => {
    it('formatWindowTimeText / isFixedTimePointWindow collapse equal start and end to one time', () => {
      expect(isFixedTimePointWindow('14:00', '14:00')).toBe(true);
      expect(isFixedTimePointWindow('14:00', '14：00')).toBe(true);
      expect(isFixedTimePointWindow('14:00', '16:00')).toBe(false);
      expect(isFixedTimePointWindow('unknown', 'unknown')).toBe(false);
      expect(formatWindowTimeText('14:00', '14:00')).toBe('14:00');
      expect(formatWindowTimeText('14:00', '16:00')).toBe('14:00-16:00');
    });

    it('buildUpcomingTimeOptions labels a fixed time point with a single time', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: '14:00', endTime: '14:00' },
      ];
      const out = buildUpcomingTimeOptions(windows, 7, 10);
      const label = out.find((item) => item.includes('2026-05-20'));
      expect(label).toBeDefined();
      expect(label).toContain('周三 14:00');
      expect(label).not.toContain('14:00-14:00');
    });

    it('buildBookableSlots marks a fixed time point as bookable but not flexible, with a fixed-point hint', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: '14:00', endTime: '14:00' },
      ];
      const slot = buildBookableSlots({ windows }).find((s) => s.date === '2026-05-20');
      expect(slot).toBeDefined();
      expect(slot?.label).toBe('2026-05-20 周三 14:00');
      expect(slot?.label).not.toContain('14:00-14:00');
      expect(slot?.bookingAllowed).toBe(true);
      expect(slot?.dateOnly).toBe(false);
      expect(slot?.interviewTime).toBe('2026-05-20 14:00:00');
      expect(slot?.interviewTimeFlexible).toBe(false);
      expect(slot?.interviewTimeHint).toContain('固定时间点 14:00');
      expect(slot?.interviewTimeHint).not.toContain('14:00-14:00');
      expect(slot?.interviewTimeHint).not.toContain('窗口内任意时刻');
    });

    it('buildBookableSlots keeps the flexible-window hint for a real range', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
      ];
      const slot = buildBookableSlots({ windows }).find((s) => s.date === '2026-05-20');
      expect(slot?.interviewTimeFlexible).toBe(true);
      expect(slot?.interviewTimeHint).toContain('13:30-16:30 的面试窗口');
    });

    it('date-only windows (00:00-00:00) are still date-only, not fixed time points', () => {
      const windows: InterviewWindow[] = [
        { date: '2026-05-22', startTime: '00:00', endTime: '00:00' },
      ];
      const slot = buildBookableSlots({ windows }).find((s) => s.date === '2026-05-22');
      expect(slot?.dateOnly).toBe(true);
      expect(slot?.bookingAllowed).toBe(false);
    });

    it('buildScheduleRule writes a single time for fixed time points', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周一', startTime: '14:00', endTime: '14:00' },
        { weekday: '每周三', startTime: '14:00', endTime: '14:00' },
      ];
      const rule = buildScheduleRule(windows);
      expect(rule).toContain('14:00');
      expect(rule).not.toContain('14:00-14:00');
    });
  });

  describe('buildBookableSlots', () => {
    it('13:00 列出当日10:00至17:00窗口时，默认提交值从13:00开始', () => {
      const slots = buildBookableSlots({
        windows: [{ date: '2026-05-19', startTime: '10:00', endTime: '17:00' }],
        now: new Date('2026-05-19T13:00:00+08:00'),
      });
      expect(slots).toEqual([
        expect.objectContaining({
          startTime: '10:00',
          endTime: '17:00',
          interviewTime: '2026-05-19 13:00:00',
          interviewTimeFlexible: true,
        }),
      ]);
    });
    it('uses the full future deadline date instead of comparing only the clock time', () => {
      const decisionNow = new Date('2026-09-03T19:47:00+08:00');
      const windows: InterviewWindow[] = [
        {
          weekday: '每周五',
          startTime: '13:30',
          endTime: '16:30',
          cycleDeadlineDay: '当天',
          cycleDeadlineEnd: '10:00',
        },
      ];

      const slots = buildBookableSlots({ windows, now: decisionNow });

      expect(slots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            date: '2026-09-04',
            registrationDeadline: '2026-09-04 10:00',
            bookingAllowed: true,
          }),
        ]),
      );
      expect(evaluateRequestedDate({ date: '2026-09-04', windows, now: decisionNow })).toEqual(
        expect.objectContaining({ status: 'available', canSchedule: true }),
      );
    });

    it('marks normal weekday windows as bookingAllowed', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
      ];
      const slots = buildBookableSlots({ windows });
      const tomorrow = slots.find((s) => s.date === '2026-05-20');
      expect(tomorrow).toBeDefined();
      expect(tomorrow?.bookingAllowed).toBe(true);
      expect(typeof tomorrow?.interviewTime).toBe('string');
      expect(tomorrow?.interviewTime as string).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/);
    });

    it('marks date-only windows as requiresManualConfirmation', () => {
      // 业务侧 isDateOnlyWindow 判定：startTime / endTime 都归一为 00:00 视为"只有日期"。
      const windows: InterviewWindow[] = [
        { date: '2026-05-22', startTime: '00:00', endTime: '00:00' },
      ];
      const slots = buildBookableSlots({ windows });
      const target = slots.find((s) => s.date === '2026-05-22');
      expect(target).toBeDefined();
      expect(target?.bookingAllowed).toBe(false);
      expect(target?.requiresManualConfirmation).toBe(true);
      expect(target?.dateOnly).toBe(true);
      expect(target?.reason).toContain('没有明确几点');
    });

    it('marks unparseable startTime windows as requiresManualConfirmation', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: 'unknown', endTime: '16:30' },
      ];
      const slots = buildBookableSlots({ windows });
      const target = slots.find((s) => s.date === '2026-05-20');
      expect(target?.bookingAllowed).toBe(false);
      expect(target?.requiresManualConfirmation).toBe(true);
    });

    it('elevates requestedDate slots to the front of the result list', () => {
      const windows: InterviewWindow[] = [
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周四', startTime: '13:30', endTime: '16:30' },
      ];
      const slots = buildBookableSlots({ windows, requestedDate: '2026-05-21' });
      expect(slots[0]?.date).toBe('2026-05-21');
    });

    it('returns [] for empty windows', () => {
      expect(buildBookableSlots({ windows: [] })).toEqual([]);
    });
  });

  it('keeps both candidate lists aligned after a window ends without a registration deadline', () => {
    const now = new Date('2026-11-05T17:59:00+08:00');
    const windows = [
      { date: '2026-11-05', startTime: '14:00', endTime: '16:30' },
      { date: '2026-11-05', startTime: '17:59', endTime: '17:59' },
      { date: '2026-11-05', startTime: '18:00', endTime: '19:00' },
      { date: '2026-11-05', startTime: '00:00', endTime: '00:00' },
      { date: '2026-11-06', startTime: '14:00', endTime: '16:30' },
    ];
    const slots = buildBookableSlots({ windows, now });
    const allowed = slots.filter((slot) => slot.bookingAllowed);
    expect(allowed.map((slot) => slot.interviewTime)).toEqual([
      '2026-11-05 17:59:00',
      '2026-11-05 18:00:00',
      '2026-11-06 14:00:00',
    ]);
    expect(slots.find((slot) => slot.dateOnly)?.requiresManualConfirmation).toBe(true);
    expect(buildUpcomingTimeOptions(windows, 7, 10, now)).toEqual([
      `${allowed[0].label}（今日）`,
      `${allowed[1].label}（今日）`,
      allowed[2].label,
    ]);
  });

  it('retains a window in progress and checks its registration deadline separately', () => {
    const now = new Date('2026-11-05T15:00:00+08:00');
    const window = { date: '2026-11-05', startTime: '14:00', endTime: '16:30' };
    const slots = buildBookableSlots({ windows: [window], now });
    expect(slots).toHaveLength(1);
    expect(slots[0].bookingAllowed).toBe(true);
    expect(
      buildBookableSlots({ windows: [{ ...window, fixedDeadline: '2026-11-05 13:00' }], now }),
    ).toEqual([]);
  });

  it('候选人指定今天时，保留今天尚未结束的场次，已经结束的场次没有可约入口', () => {
    const date = '2026-11-05';
    const windows = [
      { date, startTime: '10:00', endTime: '11:00' },
      { date, startTime: '14:00', endTime: '15:00' },
    ];
    const slots = buildBookableSlots({
      windows,
      requestedDate: date,
      now: new Date('2026-11-05T13:00:00+08:00'),
    });
    expect(slots.map((slot) => slot.startTime)).toEqual(['14:00']);
    expect(slots[0].bookingAllowed).toBe(true);
  });

  it('does not reintroduce an expired date explicitly requested by the candidate', () => {
    const now = new Date('2026-11-05T17:59:00+08:00');
    const windows = [{ date: '2026-11-04', startTime: '14:00', endTime: '16:30' }];
    expect(buildBookableSlots({ windows, now, requestedDate: '2026-11-04' })).toEqual([]);
    expect(evaluateRequestedDate({ date: '2026-11-04', windows, now }).canSchedule).toBe(false);
  });

  describe('buildScheduleRule', () => {
    it('returns "" when there are no periodic windows', () => {
      expect(buildScheduleRule([])).toBe('');
      expect(
        buildScheduleRule([{ date: '2026-05-22', startTime: '10:00', endTime: '11:00' }]),
      ).toBe('');
    });

    it('compresses 3+ consecutive weekdays as "周X至周Y"', () => {
      const result = buildScheduleRule([
        { weekday: '每周一', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周二', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周三', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周四', startTime: '13:30', endTime: '16:30' },
        { weekday: '每周五', startTime: '13:30', endTime: '16:30' },
      ]);
      expect(result).toContain('周一至周五');
      expect(result).toContain('13:30-16:30');
    });

    it('lists non-consecutive weekdays with、separator', () => {
      const result = buildScheduleRule([
        { weekday: '每周一', startTime: '10:00', endTime: '12:00' },
        { weekday: '每周三', startTime: '10:00', endTime: '12:00' },
        { weekday: '每周五', startTime: '10:00', endTime: '12:00' },
      ]);
      expect(result).toContain('周一、三、五');
    });

    it('groups by (start, end, deadline) — different times stay in different parts', () => {
      const result = buildScheduleRule([
        { weekday: '每周一', startTime: '10:00', endTime: '12:00' },
        { weekday: '每周二', startTime: '14:00', endTime: '16:00' },
      ]);
      expect(result.split('；')).toHaveLength(2);
    });

    it('emits fixedDeadline as 截止 clause', () => {
      const result = buildScheduleRule([
        {
          weekday: '每周三',
          startTime: '13:30',
          endTime: '16:30',
          fixedDeadline: '2026-05-22 12:00',
        },
      ]);
      expect(result).toContain('截止 2026-05-22 12:00');
    });
  });

  describe('evaluateRequestedDate', () => {
    it('reports unavailable when no matching window for the date', () => {
      const result = evaluateRequestedDate({
        date: '2026-05-23', // 周六，没有窗口
        windows: [{ weekday: '每周三', startTime: '13:30', endTime: '16:30' }],
      });
      expect(result.status).toBe('unavailable');
      expect(result.canSchedule).toBe(false);
      expect(result.decisionBasis).toBe('no_matching_schedule');
    });

    it('reports available for a future weekday match', () => {
      const result = evaluateRequestedDate({
        date: '2026-05-20', // 周三
        windows: [{ weekday: '每周三', startTime: '13:30', endTime: '16:30' }],
      });
      expect(result.status).toBe('available');
      expect(result.canSchedule).toBe(true);
      expect(result.decisionBasis).toBe('future_schedule_match');
    });

    it('reports unavailable when deadline already past', () => {
      const result = evaluateRequestedDate({
        date: '2026-05-20',
        windows: [
          {
            weekday: '每周三',
            startTime: '13:30',
            endTime: '16:30',
            fixedDeadline: '2026-05-19 08:00', // < FIXED_NOW
          },
        ],
      });
      expect(result.status).toBe('unavailable');
      expect(result.decisionBasis).toBe('after_booking_deadline');
      expect(result.reason).toContain('报名截止');
    });

    it('reports same_day_before_window when today and windows have not started yet', () => {
      // FIXED_NOW = 09:00；窗口 13:30 → 还没开始
      const result = evaluateRequestedDate({
        date: '2026-05-19',
        windows: [{ weekday: '每周二', startTime: '13:30', endTime: '16:30' }],
      });
      expect(result.status).toBe('available');
      expect(result.decisionBasis).toBe('same_day_before_window');
    });

    it('reports same_day_after_latest_window when today and all windows ended', () => {
      // FIXED_NOW = 09:00；窗口 06:00-08:00 → 已结束
      const result = evaluateRequestedDate({
        date: '2026-05-19',
        windows: [{ weekday: '每周二', startTime: '06:00', endTime: '08:00' }],
      });
      expect(result.status).toBe('unavailable');
      expect(result.decisionBasis).toBe('same_day_after_latest_window');
    });

    it('reports same_day_window_requires_confirmation when window already started but not ended', () => {
      // FIXED_NOW = 09:00；窗口 08:00-12:00 → 进行中
      const result = evaluateRequestedDate({
        date: '2026-05-19',
        windows: [{ weekday: '每周二', startTime: '08:00', endTime: '12:00' }],
      });
      expect(result.status).toBe('needs_confirmation');
      expect(result.canSchedule).toBeNull();
      expect(result.decisionBasis).toBe('same_day_window_requires_confirmation');
    });

    it('forwards basePolicyNotes verbatim', () => {
      const result = evaluateRequestedDate({
        date: '2026-05-20',
        windows: [{ weekday: '每周三', startTime: '13:30', endTime: '16:30' }],
        basePolicyNotes: ['note A', 'note B'],
      });
      expect(result.policyNotes).toEqual(['note A', 'note B']);
    });
  });

  describe('resolveBookedInterviewWindow（已约面试所在窗口）', () => {
    const windows: InterviewWindow[] = [
      { weekday: '每周四', startTime: '09:00', endTime: '11:00' },
      { weekday: '每周四', startTime: '13:30', endTime: '16:30' },
      { weekday: '每周五', startTime: '14:00', endTime: '14:00' },
      { date: '2026-09-26', startTime: '00:00', endTime: '00:00' },
    ];

    it('按工单日期的星期取包含开始时刻的区间窗口（工单时间带不带秒都认）', () => {
      expect(resolveBookedInterviewWindow(windows, '2026-09-24 13:30:00')?.text).toBe(
        '13:30-16:30',
      );
      expect(resolveBookedInterviewWindow(windows, '2026-09-24 13:30')?.text).toBe('13:30-16:30');
    });

    it('固定时间点、只标日期、无匹配或无时间时返回 null', () => {
      expect(resolveBookedInterviewWindow(windows, '2026-09-25 14:00:00')).toBeNull();
      expect(resolveBookedInterviewWindow(windows, '2026-09-26 10:00:00')).toBeNull();
      expect(resolveBookedInterviewWindow(windows, '2026-09-24 12:00:00')).toBeNull();
      expect(resolveBookedInterviewWindow(windows, null)).toBeNull();
    });
  });
});
