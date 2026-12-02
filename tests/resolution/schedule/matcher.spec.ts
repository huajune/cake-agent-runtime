import { matchDailySchedule } from '@resolution/schedule/matcher';
import { ScheduleRotationMode } from '@resolution/schedule/types';
import { WorkTimeContractError } from '@sponge/work-time.types';
import { getJobSchedule } from '@tools/job-list/schedule-normalizer.util';
import { formatJobShiftTimeForCandidate } from '@tools/job-list/format-shift-time.util';
import { scheduledJob, flexibleJob } from '../../helpers/job-schedule.fixture';

const fixed = getJobSchedule(
  scheduledJob(1, '固定排班', [
    ['08:00', '14:00'],
    ['15:00', '20:00'],
  ]),
);
const combo = getJobSchedule(
  scheduledJob(2, '组合排班制', [
    ['08:00', '14:00'],
    ['15:00', '20:00'],
  ]),
);
describe('结构化班次匹配', () => {
  it.each(['必须服从门店排班', '排班方式：早中晚轮班', '早中晚轮班制', '接受早中晚轮班', '早中晚轮班（8小时）', '1、必须服从门店排班！'])('超长固定时段明确标注 %s 时不得选单一早班', (remark) => {
    const job = scheduledJob(10, '固定排班', [['09:30', '22:30']]);
    const schedule = getJobSchedule({ ...job, workTime: { ...job.workTime, workTimeRemark: remark } });
    expect(schedule?.rotationMode).toBe(ScheduleRotationMode.StoreAssigned);
    expect(matchDailySchedule(schedule, {availableWindow: { start: '09:30', end: '16:30' }}).status).toBe('unmatched');
  });
  it.each(['无需服从门店排班', '不需接受轮班', '不用服从排班', '不必服从排班', '非早中晚轮班制', '不要求：早中晚轮班'])('否定备注 %s 不产生门店统筹', (remark) => {
    const job = flexibleJob(11, '09:30', '22:30', '6');
    expect(getJobSchedule({ ...job, workTime: { ...job.workTime, workTimeRemark: remark } })?.rotationMode).toBe(ScheduleRotationMode.CandidatePick);
  });
  it('区别门店轮班与可自选完整班次，保留门店原始工时', () => {
    const input = flexibleJob(1, '09:00', '22:00', '4');
    const rotating = {
      ...input,
      workTime: { ...input.workTime, workTimeRemark: '需服从门店排班' },
    };
    const morning = { availableWindow: { start: '09:00', end: '13:30' } };
    expect(matchDailySchedule(getJobSchedule(input), morning).status).toBe('matched');
    expect(matchDailySchedule(getJobSchedule(rotating), morning).status).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(rotating), { includeAnyTags: ['morning'] }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(rotating), {
        availableWindow: { start: '09:00', end: '22:00' },
        maxShiftHours: 4,
      }).status,
    ).toBe('matched');
    expect(formatJobShiftTimeForCandidate(rotating)).toContain('门店统筹轮班');
    expect(formatJobShiftTimeForCandidate(rotating)).not.toContain('按你的时间排');
    const free = { ...input, workTime: { ...input.workTime, workTimeRemark: '无需服从门店排班' } };
    expect(matchDailySchedule(getJobSchedule(free), morning).status).toBe('matched');
  });
  it('奥乐齐多档固定轮班按每一档核对，哈根达斯超长窗口仍须能上完整一班', () => {
    const aldi = scheduledJob(529569, '固定排班', [
      ['05:00', '14:00'],
      ['14:00', '23:00'],
      ['22:00', '07:00'],
    ]);
    const haagen = scheduledJob(529529, '固定排班', [['09:30', '22:30']]);
    expect(
      matchDailySchedule(getJobSchedule(aldi), { availableWindow: { end: '12:00' } }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(aldi), { includeAnyTags: ['early', 'morning'] }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(haagen), {
        availableWindow: { start: '09:00', end: '13:30' },
      }).status,
    ).toBe('unmatched');
  });
  it('固定全部满足，组合任一整档满足', () => {
    const constraint = { availableWindow: { start: '15:00', end: '21:00' } };
    expect(matchDailySchedule(fixed, constraint).status).toBe('unmatched');
    expect(matchDailySchedule(combo, constraint)).toMatchObject({
      status: 'matched',
      mode: 'time',
      matchedSlotIndexes: [1],
    });
  });
  it('重叠不能代替完整包含', () => {
    expect(
      matchDailySchedule(combo, { availableWindow: { start: '16:00', end: '21:00' } }).status,
    ).toBe('unmatched');
  });
  it('只有起点或终点也能精确过滤', () => {
    expect(
      matchDailySchedule(combo, { availableWindow: { start: '15:00' } }).matchedSlotIndexes,
    ).toEqual([1]);
    expect(
      matchDailySchedule(combo, { availableWindow: { end: '14:00' } }).matchedSlotIndexes,
    ).toEqual([0]);
  });
  it('具体时间优先于正向标签，避免旧早晚班条件二次过滤', () => {
    expect(
      matchDailySchedule(combo, {
        includeAnyTags: ['night'],
        availableWindow: { start: '15:00', end: '21:00' },
      }).status,
    ).toBe('matched');
  });
  it('正向标签取或；排除标签在固定排班检查全部班次，在组合排班按档判定', () => {
    expect(matchDailySchedule(combo, { includeAnyTags: ['early', 'morning'] }).status).toBe(
      'matched',
    );
    expect(matchDailySchedule(fixed, { excludeTags: ['morning'] }).status).toBe('unmatched');
    expect(matchDailySchedule(combo, { excludeTags: ['morning'] })).toMatchObject({
      status: 'matched',
      matchedSlotIndexes: [1],
    });
  });
  it('不可用时间与任何必选班次重叠时排除，端点相接可接受', () => {
    expect(
      matchDailySchedule(fixed, { unavailableWindow: { start: '14:00', end: '15:00' } }).status,
    ).toBe('matched');
    expect(
      matchDailySchedule(fixed, { unavailableWindow: { start: '13:59', end: '15:00' } }).status,
    ).toBe('unmatched');
  });
  it('不把多档时长相加成每日工时', () => {
    expect(matchDailySchedule(fixed, { maxShiftHours: 6 }).status).toBe('matched');
    expect(matchDailySchedule(fixed, { minShiftHours: 6 }).status).toBe('unmatched');
    expect(matchDailySchedule(combo, { minShiftHours: 6 }).matchedSlotIndexes).toEqual([0]);
  });
  it('组合排班的正向标签和时长必须由同一档满足', () => {
    const shifts = getJobSchedule(
      scheduledJob(7, '组合排班制', [
        ['17:00', '01:00'],
        ['08:00', '12:00'],
      ]),
    );
    expect(
      matchDailySchedule(shifts, { includeAnyTags: ['evening'], maxShiftHours: 4 }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(shifts, { includeAnyTags: ['morning'], minShiftHours: 8 }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(shifts, {
        includeAnyTags: ['evening', 'morning'],
        maxShiftHours: 4,
      }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [1] });
    expect(
      matchDailySchedule(shifts, {
        includeAnyTags: ['evening'],
        minShiftHours: 8,
      }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
  });
  it('明确时段和时长共同生效时仍忽略派生的正向标签', () => {
    expect(
      matchDailySchedule(combo, {
        includeAnyTags: ['night'],
        availableWindow: { start: '15:00', end: '21:00' },
        maxShiftHours: 5,
      }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [1] });
  });
  it('固定排班仍按岗位标签粗筛，且全部必选档都满足时长', () => {
    expect(
      matchDailySchedule(fixed, { includeAnyTags: ['morning'], maxShiftHours: 6 }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0, 1] });
    expect(
      matchDailySchedule(fixed, { includeAnyTags: ['morning'], maxShiftHours: 5 }).status,
    ).toBe('unmatched');
  });
  it('跨日窗口可容纳次日凌晨档；跨日班次不可越过结束边界', () => {
    const night = getJobSchedule(scheduledJob(4, '固定排班', [['00:00', '06:00']]));
    expect(
      matchDailySchedule(night, {
        availableWindow: { start: '22:00', end: '06:00', endDayOffset: 1 },
      }).status,
    ).toBe('matched');
    const overnight = getJobSchedule(scheduledJob(5, '固定排班', [['22:00', '07:00']]));
    expect(
      matchDailySchedule(overnight, { availableWindow: { start: '18:30', end: '24:00' } }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(overnight, { unavailableWindow: { start: '06:00', end: '08:00' } }).status,
    ).toBe('unmatched');
  });
  it('灵活排班按候选人可上班时间在区间内排一个完整班次', () => {
    // 05:00-23:00 区间，每班 4 小时
    const flex = getJobSchedule(flexibleJob());
    expect(matchDailySchedule(flex, { availableWindow: { start: '20:00' } }).status).toBe(
      'unmatched',
    );
    expect(matchDailySchedule(flex, { availableWindow: { start: '18:00' } })).toMatchObject({
      status: 'matched',
      mode: 'time',
      matchedSlotIndexes: [],
      reason: '可安排 18:00-22:00 等时段',
    });
    expect(
      matchDailySchedule(flex, { availableWindow: { start: '05:00', end: '22:59' } }).status,
    ).toBe('matched');
    expect(
      matchDailySchedule(flex, { availableWindow: { start: '15:00', end: '18:59' } }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(flex, { unavailableWindow: { start: '07:00', end: '20:00' } }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(flex, { unavailableWindow: { start: '17:00', end: '19:00' } }).status,
    ).toBe('matched');
  });
  it('灵活排班按门店安排的每班时长比较候选人时长要求', () => {
    const flex = getJobSchedule(flexibleJob());
    expect(matchDailySchedule(flex, { minShiftHours: 4, maxShiftHours: 4 })).toMatchObject({
      status: 'matched',
      mode: 'time',
    });
    expect(matchDailySchedule(flex, { minShiftHours: 5 }).status).toBe('unmatched');
    expect(matchDailySchedule(flex, { maxShiftHours: 3 }).status).toBe('unmatched');
  });
  it('灵活排班按可排出的整班判断班次标签，示例取最贴近要求的整班', () => {
    const flex = getJobSchedule(flexibleJob());
    expect(matchDailySchedule(flex, { includeAnyTags: ['evening'] })).toMatchObject({
      status: 'matched',
      mode: 'tag',
      reason: '可安排 16:30-20:30 等时段',
    });
    expect(matchDailySchedule(flex, { includeAnyTags: ['night'] }).status).toBe('unmatched');
    expect(matchDailySchedule(flex, { excludeTags: ['evening'] }).status).toBe('matched');
    expect(
      matchDailySchedule(flex, { availableWindow: { start: '17:00' }, excludeTags: ['evening'] })
        .status,
    ).toBe('unmatched');
  });
  it('24小时排班区间可按候选人任意时段排班', () => {
    const allDay = getJobSchedule(flexibleJob(10, '05:00', '05:00', '8', true));
    expect(matchDailySchedule(allDay, { availableWindow: { start: '17:00' } })).toMatchObject({
      status: 'matched',
      reason: '可安排 17:00-次日01:00 等时段',
    });
    expect(matchDailySchedule(allDay, { excludeTags: ['night'] }).status).toBe('matched');
    expect(
      matchDailySchedule(allDay, { availableWindow: { start: '14:00', end: '18:00' } }).status,
    ).toBe('unmatched');
  });
  it('跨日排班区间里过零点才开始的整班按当天钟点对齐', () => {
    const overnight = getJobSchedule(flexibleJob(6, '22:00', '07:00', '6', true));
    expect(
      matchDailySchedule(overnight, {
        availableWindow: { start: '22:00', end: '07:00', endDayOffset: 1 },
      }).status,
    ).toBe('matched');
    expect(
      matchDailySchedule(overnight, { availableWindow: { start: '00:00', end: '06:00' } }),
    ).toMatchObject({ status: 'matched', reason: '可安排 00:00-06:00 等时段' });
    expect(
      matchDailySchedule(overnight, {
        availableWindow: { start: '22:00', end: '07:00', endDayOffset: 1 },
        unavailableWindow: { start: '02:00', end: '03:00' },
      }).status,
    ).toBe('unmatched');
  });
  it('有日内条件但岗位缺少班次数据时按契约错误抛出，不产出待确认', () => {
    expect(() => matchDailySchedule(null, { includeAnyTags: ['night'] })).toThrow(
      WorkTimeContractError,
    );
    expect(() => matchDailySchedule(null, { minShiftHours: 4 })).toThrow(
      '已有班次条件但岗位缺少班次数据',
    );
    expect(matchDailySchedule(null, {})).toMatchObject({ status: 'matched', mode: 'none' });
    expect(matchDailySchedule(null, { onlyWeekends: true }).status).toBe('matched');
  });
  it('只限时长时按班次时段判定', () => {
    expect(matchDailySchedule(fixed, { maxShiftHours: 6 })).toMatchObject({
      status: 'matched',
      mode: 'time',
    });
    expect(matchDailySchedule(combo, { minShiftHours: 6 }).mode).toBe('time');
    expect(matchDailySchedule(combo, {}).mode).toBe('none');
  });
  it('组合排班按正向标签匹配时只返回带该标签的档', () => {
    expect(matchDailySchedule(combo, { includeAnyTags: ['early', 'morning'] })).toMatchObject({
      status: 'matched',
      mode: 'tag',
      matchedSlotIndexes: [0],
    });
  });
});

describe('刚好24:00结束的班次', () => {
  const midnight = getJobSchedule(scheduledJob(8, '固定排班', [['16:00', '00:00']]));

  it('不算跨零点，完全按已有标签判定', () => {
    expect(matchDailySchedule(midnight, { includeAnyTags: ['evening', 'night'] })).toMatchObject({
      status: 'matched',
      mode: 'tag',
      matchedSlotIndexes: [0],
    });
    expect(
      matchDailySchedule(midnight, {
        includeAnyTags: ['early', 'morning', 'midday', 'afternoon', 'evening', 'night'],
      }).status,
    ).toBe('matched');
    expect(matchDailySchedule(midnight, { excludeTags: ['night'] }).status).toBe('matched');
    expect(matchDailySchedule(midnight, { includeAnyTags: ['night'] }).status).toBe('unmatched');
    expect(matchDailySchedule(midnight, { excludeTags: ['evening', 'night'] }).status).toBe(
      'unmatched',
    );
  });

  it('固定排班另有跨零点班次时仍因夜班被排除', () => {
    const withOvernight = getJobSchedule(
      scheduledJob(9, '固定排班', [
        ['16:00', '00:00'],
        ['22:00', '02:00'],
      ]),
    );
    expect(matchDailySchedule(withOvernight, { excludeTags: ['night'] })).toMatchObject({
      status: 'unmatched',
      reason: '岗位包含候选人排除的班次标签',
    });
  });
});

describe('具体可上班时段与排除标签同时生效', () => {
  const window = { start: '15:00', end: '21:00' };

  it('时间符合且岗位不含排除标签才匹配，时间不符直接排除', () => {
    const afternoon = getJobSchedule(scheduledJob(10, '固定排班', [['15:00', '21:00']]));
    const morning = getJobSchedule(scheduledJob(11, '固定排班', [['08:00', '12:00']]));
    expect(
      matchDailySchedule(afternoon, { availableWindow: window, excludeTags: ['night'] }),
    ).toMatchObject({ status: 'matched', mode: 'time', matchedSlotIndexes: [0] });
    expect(
      matchDailySchedule(morning, { availableWindow: window, excludeTags: ['night'] }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(combo, { excludeTags: ['night'], availableWindow: { start: '15:00' } }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [1] });
  });

  it('时间符合但岗位含排除标签时排除', () => {
    const late = getJobSchedule(scheduledJob(12, '固定排班', [['21:00', '23:00']]));
    expect(
      matchDailySchedule(late, {
        availableWindow: { start: '15:00', end: '24:00' },
        excludeTags: ['night'],
      }),
    ).toMatchObject({ status: 'unmatched', reason: '岗位包含候选人排除的班次标签' });
  });

  it('组合排班的排除标签按档判定：另有一档不含排除标签且符合时间即可', () => {
    const mixed = getJobSchedule(
      scheduledJob(13, '组合排班制', [
        ['15:00', '20:00'],
        ['21:00', '02:00'],
      ]),
    );
    expect(
      matchDailySchedule(mixed, { availableWindow: { start: '15:00' }, excludeTags: ['night'] }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
    const allNight = getJobSchedule(
      scheduledJob(15, '组合排班制', [
        ['21:00', '02:00'],
        ['22:00', '06:00'],
      ]),
    );
    expect(matchDailySchedule(allNight, { excludeTags: ['night'] })).toMatchObject({
      status: 'unmatched',
      reason: '岗位包含候选人排除的班次标签',
    });
    const day = getJobSchedule(
      scheduledJob(14, '组合排班制', [
        ['08:00', '12:00'],
        ['15:00', '20:00'],
      ]),
    );
    expect(
      matchDailySchedule(day, { availableWindow: window, excludeTags: ['night'] }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [1] });
  });

  it('固定排班须全部班次符合时间', () => {
    const split = getJobSchedule(
      scheduledJob(15, '固定排班', [
        ['15:00', '20:00'],
        ['08:00', '12:00'],
      ]),
    );
    expect(
      matchDailySchedule(split, { availableWindow: window, excludeTags: ['night'] }).status,
    ).toBe('unmatched');
  });
});

describe('仅给不可用时段时正向标签照常生效', () => {
  const unavailableNoon = { start: '12:00', end: '14:00' };

  it('不可用时段只作额外排除，不替代正向标签', () => {
    const early = getJobSchedule(scheduledJob(16, '固定排班', [['08:00', '11:00']]));
    const evening = getJobSchedule(scheduledJob(17, '固定排班', [['17:00', '21:00']]));
    expect(
      matchDailySchedule(early, {
        includeAnyTags: ['evening'],
        unavailableWindow: unavailableNoon,
      }),
    ).toMatchObject({ status: 'unmatched', mode: 'tag' });
    expect(
      matchDailySchedule(evening, {
        includeAnyTags: ['evening'],
        unavailableWindow: unavailableNoon,
      }),
    ).toMatchObject({ status: 'matched', mode: 'tag', matchedSlotIndexes: [0] });
    expect(
      matchDailySchedule(evening, {
        includeAnyTags: ['evening'],
        unavailableWindow: { start: '18:00', end: '19:00' },
      }).status,
    ).toBe('unmatched');
  });

  it('组合排班须由同一档同时满足正向标签与不可用时段', () => {
    const shifts = getJobSchedule(
      scheduledJob(18, '组合排班制', [
        ['11:00', '14:00'],
        ['17:00', '21:00'],
      ]),
    );
    expect(
      matchDailySchedule(shifts, {
        includeAnyTags: ['midday'],
        unavailableWindow: { start: '11:00', end: '14:00' },
      }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(shifts, {
        includeAnyTags: ['midday'],
        unavailableWindow: { start: '18:00', end: '19:00' },
      }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
  });

  it('固定排班按岗位标签并集命中正向标签，且全部班次避开不可用时段', () => {
    expect(
      matchDailySchedule(fixed, {
        includeAnyTags: ['evening'],
        unavailableWindow: unavailableNoon,
      }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(fixed, {
        includeAnyTags: ['evening'],
        unavailableWindow: { start: '14:00', end: '15:00' },
      }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0, 1] });
    expect(
      matchDailySchedule(fixed, {
        includeAnyTags: ['early'],
        unavailableWindow: { start: '14:00', end: '15:00' },
      }).status,
    ).toBe('unmatched');
  });
  it('现存单档组合排班按该档完整匹配，与固定单档结论一致', () => {
    const single = getJobSchedule(scheduledJob(9, '组合排班制', [['09:00', '13:00']]));
    expect(
      matchDailySchedule(single, { availableWindow: { start: '09:00', end: '14:00' } }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
    expect(
      matchDailySchedule(single, { availableWindow: { start: '10:00', end: '14:00' } }).status,
    ).toBe('unmatched');
    expect(matchDailySchedule(single, { includeAnyTags: ['morning'] }).status).toBe('matched');
  });
});

describe('原始需求《班次匹配机制说明》示例', () => {
  const tagsOf = (start: string, end: string) =>
    getJobSchedule(scheduledJob(1, '固定排班', [[start, end]]))!.tags;
  it.each([
    ['early', '05:00', '14:00'],
    ['early', '06:00', '10:00'],
    ['early', '07:00', '15:00'],
    ['morning', '08:00', '12:00'],
    ['morning', '09:00', '13:00'],
    ['morning', '10:00', '14:00'],
    ['midday', '11:00', '14:00'],
    ['midday', '11:00', '20:00'],
    ['midday', '12:00', '21:00'],
    ['afternoon', '14:00', '23:00'],
    ['afternoon', '15:00', '23:00'],
    ['afternoon', '16:00', '22:00'],
    ['evening', '17:00', '23:00'],
    ['evening', '18:00', '22:00'],
    ['evening', '16:00', '00:00'],
    ['night', '22:00', '07:00'],
    ['night', '21:30', '00:30'],
    ['night', '18:00', '02:00'],
    ['night', '23:00', '01:00'],
  ] as const)('典型时段示例打标：%s %s-%s', (tag, start, end) => {
    expect(tagsOf(start, end)).toContain(tag);
  });

  const jobs = {
    fixedEvening: scheduledJob(1, '固定排班', [['17:00', '23:00']]),
    fixedAfternoon: scheduledJob(2, '固定排班', [['16:00', '22:00']]),
    comboDayEvening: scheduledJob(3, '组合排班制', [
      ['09:00', '14:00'],
      ['17:00', '21:00'],
    ]),
    fixedDayAndEvening: scheduledJob(4, '固定排班', [
      ['08:00', '14:00'],
      ['17:00', '22:00'],
    ]),
    overnight: scheduledJob(5, '固定排班', [['22:00', '07:00']]),
    lateNight: scheduledJob(6, '固定排班', [['23:00', '01:00']]),
    comboEveningNight: scheduledJob(7, '组合排班制', [
      ['15:00', '21:00'],
      ['18:00', '02:00'],
    ]),
    flexibleDay: flexibleJob(8, '05:00', '23:00', '8'),
    flexibleEvening: flexibleJob(9, '17:00', '23:00', '4'),
  };
  it.each([
    [
      '早班有吗：含早班或上午班',
      { includeAnyTags: ['early', 'morning'] },
      ['comboDayEvening', 'fixedDayAndEvening', 'flexibleDay'],
    ],
    [
      '只做晚班：含晚班',
      { includeAnyTags: ['evening'] },
      [
        'fixedEvening',
        'fixedAfternoon',
        'comboDayEvening',
        'fixedDayAndEvening',
        'comboEveningNight',
        'flexibleDay',
        'flexibleEvening',
      ],
    ],
    [
      '有没有不上夜班的：不含夜班（组合排班有一档不含夜班即可）',
      { excludeTags: ['night'] },
      [
        'fixedEvening',
        'fixedAfternoon',
        'comboDayEvening',
        'fixedDayAndEvening',
        'comboEveningNight',
        'flexibleDay',
        'flexibleEvening',
      ],
    ],
    [
      '17点后有空：班次开始不早于17点，组合任一档',
      { availableWindow: { start: '17:00' } },
      [
        'fixedEvening',
        'comboDayEvening',
        'overnight',
        'lateNight',
        'comboEveningNight',
        'flexibleEvening',
      ],
    ],
    [
      '下午三点到晚上九点：班次完整落在15-21点内',
      { availableWindow: { start: '15:00', end: '21:00' } },
      // 灵活排班 17:00-23:00 每班 4 小时，可在 17:00-21:00 排一个完整班次。
      ['comboDayEvening', 'comboEveningNight', 'flexibleEvening'],
    ],
    [
      '夜班，晚上十点到凌晨：忽略夜班标签，班次开始不早于22点',
      { includeAnyTags: ['night'], availableWindow: { start: '22:00' } },
      ['overnight', 'lateNight'],
    ],
  ] as const)('匹配示例 %s', (_name, conditions, expected) => {
    const matched = Object.entries(jobs)
      .filter(
        ([, job]) =>
          matchDailySchedule(
            getJobSchedule(job),
            conditions as Parameters<typeof matchDailySchedule>[1],
          ).status === 'matched',
      )
      .map(([name]) => name);
    expect(matched).toEqual(expected);
  });
});

describe('灵活排班设计核对示例（2026-10-13 与用户确认）', () => {
  // 两类真实灵活岗位：奥乐齐 05:00-23:00、24 小时门店 05:00-次日05:00，均每班 8 小时。
  const day = getJobSchedule(flexibleJob(1, '05:00', '23:00', '8'));
  const allDay = getJobSchedule(flexibleJob(2, '05:00', '05:00', '8', true));
  it.each([
    ['早班有吗', { includeAnyTags: ['early', 'morning'] }, '可安排 05:00-13:00 等时段', 'matched'],
    ['只做晚班', { includeAnyTags: ['evening'] }, 'matched', 'matched'],
    ['只做夜班', { includeAnyTags: ['night'] }, null, '可安排 20:30-次日04:30 等时段'],
    ['夜班不做', { excludeTags: ['night'] }, 'matched', '可安排 05:00-13:00 等时段'],
    [
      '白天9点到6点有空',
      { availableWindow: { start: '09:00', end: '18:00' } },
      '可安排 09:00-17:00 等时段',
      'matched',
    ],
    ['17点后有空', { availableWindow: { start: '17:00' } }, null, '可安排 17:00-次日01:00 等时段'],
    ['下午3点到晚上9点', { availableWindow: { start: '15:00', end: '21:00' } }, null, null],
    ['晚上十点后有空', { availableWindow: { start: '22:00' } }, null, null],
    [
      '17点后有空，夜班不做',
      { availableWindow: { start: '17:00' }, excludeTags: ['night'] },
      null,
      null,
    ],
    ['每班最多4小时', { maxShiftHours: 4 }, null, null],
  ] as const)('%s', (_, constraint, dayExpected, allDayExpected) => {
    for (const [schedule, expected] of [
      [day, dayExpected],
      [allDay, allDayExpected],
    ] as const) {
      const outcome = matchDailySchedule(schedule, constraint as never);
      if (expected === null) expect(outcome.status).toBe('unmatched');
      else if (expected === 'matched') expect(outcome.status).toBe('matched');
      else expect(outcome).toMatchObject({ status: 'matched', reason: expected });
    }
  });
});

describe('灵活排班边界（2026-10-13 评审）', () => {
  it('整班标签按区间坐标计算，过零点后的部分只计夜班，与卡片区间标签一致', () => {
    const cases = [
      [flexibleJob(20, '22:00', '07:00', '6', true), ['early', 'morning']],
      [flexibleJob(21, '08:00', '08:00', '8', true), ['early']],
      [flexibleJob(22, '23:00', '23:00', '8', true), ['midday']],
    ] as const;
    for (const [job, includeAnyTags] of cases) {
      const schedule = getJobSchedule(job)!;
      expect(includeAnyTags.some((tag) => schedule.tags.includes(tag))).toBe(false);
      expect(matchDailySchedule(schedule, { includeAnyTags: [...includeAnyTags] }).status).toBe(
        'unmatched',
      );
    }
  });

  it('未要夜班时示例优先非夜班整班；要了夜班才可用夜班整班举例', () => {
    const allDay = getJobSchedule(flexibleJob(23, '00:00', '24:00', '8'));
    expect(matchDailySchedule(allDay, { includeAnyTags: ['early', 'morning'] })).toMatchObject({
      status: 'matched',
      reason: '可安排 04:00-12:00 等时段',
    });
    expect(matchDailySchedule(allDay, { availableWindow: { end: '12:00' } })).toMatchObject({
      status: 'matched',
      reason: '可安排 04:00-12:00 等时段',
    });
    expect(matchDailySchedule(allDay, { includeAnyTags: ['night'] })).toMatchObject({
      status: 'matched',
      reason: '可安排 00:00-08:00 等时段',
    });
  });

  it('示例先从区间内首个整点或半点试排，排不出再逐分钟兜底', () => {
    const offset = getJobSchedule(flexibleJob(24, '05:10', '01:10', '8', true));
    expect(matchDailySchedule(offset, { availableWindow: { start: '17:00' } })).toMatchObject({
      status: 'matched',
      reason: '可安排 17:00-次日01:00 等时段',
    });
    const exact = getJobSchedule(flexibleJob(25, '05:10', '13:10', '8'));
    expect(matchDailySchedule(exact, { maxShiftHours: 8 })).toMatchObject({
      status: 'matched',
      reason: '可安排 05:10-13:10 等时段',
    });
  });

  it('示例整班刚好24:00结束时展示为次日00:00', () => {
    const late = getJobSchedule(flexibleJob(26, '16:00', '24:00', '8'));
    expect(matchDailySchedule(late, { availableWindow: { start: '16:00' } })).toMatchObject({
      status: 'matched',
      reason: '可安排 16:00-次日00:00 等时段',
    });
  });

  it('非整数小时的每班时长取整到分钟', () => {
    const odd = getJobSchedule(flexibleJob(27, '05:00', '23:00', '6.33'));
    expect(matchDailySchedule(odd, { availableWindow: { start: '05:00' } })).toMatchObject({
      status: 'matched',
      reason: '可安排 05:00-11:20 等时段',
    });
  });

  it('只给04:00前的开始边界按业务日判定，前一晚开始的班次不算', () => {
    expect(
      matchDailySchedule(getJobSchedule(flexibleJob(28, '21:00', '07:00', '8', true)), {
        availableWindow: { start: '00:00' },
      }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(flexibleJob(29, '20:00', '10:00', '8', true)), {
        availableWindow: { start: '01:00' },
      }),
    ).toMatchObject({ status: 'matched', reason: '可安排 01:00-09:00 等时段' });
    expect(
      matchDailySchedule(getJobSchedule(scheduledJob(30, '固定排班', [['21:00', '05:00']])), {
        availableWindow: { start: '00:00' },
      }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(scheduledJob(31, '固定排班', [['01:00', '05:00']])), {
        availableWindow: { start: '01:00' },
      }).status,
    ).toBe('matched');
  });

  it('只给结束边界时，仅早上的下班上限按夜班结束日对齐', () => {
    expect(
      matchDailySchedule(getJobSchedule(scheduledJob(32, '固定排班', [['22:00', '06:00']])), {
        availableWindow: { end: '07:00' },
      }).status,
    ).toBe('matched');
    expect(
      matchDailySchedule(getJobSchedule(scheduledJob(33, '固定排班', [['21:00', '05:00']])), {
        availableWindow: { end: '21:00' },
      }).status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(getJobSchedule(flexibleJob(34, '18:00', '06:00', '8', true)), {
        availableWindow: { end: '21:00' },
      }).status,
    ).toBe('unmatched');
  });
});

describe('超过12小时的班次按灵活排班兜底，在时段内排6-8小时（运营 2026-10-14 口径）', () => {
  const fixedLong = getJobSchedule(scheduledJob(1, '固定排班', [['09:30', '22:30']]));
  const fixedAllDay = getJobSchedule(scheduledJob(2, '固定排班', [['05:00', '01:00']]));
  const comboLong = getJobSchedule(
    scheduledJob(3, '组合排班制', [
      ['08:00', '24:00'],
      ['16:00', '24:00'],
    ]),
  );
  it('在该时段内排出6-8小时的班才算满足，优先排满8小时并给出可安排时段', () => {
    expect(matchDailySchedule(fixedLong, { availableWindow: { start: '17:00' } }).status).toBe(
      'unmatched',
    );
    expect(
      matchDailySchedule(fixedLong, { availableWindow: { start: '09:00', end: '18:00' } }),
    ).toMatchObject({
      status: 'matched',
      reason: '09:30-22:30 时段内可安排 09:30-17:30 等 6-8 小时班次',
    });
    expect(matchDailySchedule(fixedLong, { includeAnyTags: ['evening'] }).status).toBe('matched');
    expect(matchDailySchedule(fixedLong, { maxShiftHours: 4 }).status).toBe('unmatched');
  });
  it('排除标签按排出的整班判定，不按整个时段的标签排除', () => {
    expect(matchDailySchedule(fixedAllDay, { excludeTags: ['night'] }).status).toBe('matched');
    // 18:00-24:00 可排 6 小时且不过零点；19 点以后不过零点只剩 5 小时，排不满 6 小时。
    expect(
      matchDailySchedule(fixedAllDay, {
        availableWindow: { start: '18:00' },
        excludeTags: ['night'],
      }),
    ).toMatchObject({
      status: 'matched',
      reason: '05:00-次日01:00 时段内可安排 18:00-次日00:00 等 6-8 小时班次',
    });
    expect(
      matchDailySchedule(fixedAllDay, {
        availableWindow: { start: '19:00' },
        excludeTags: ['night'],
      }).status,
    ).toBe('unmatched');
  });
  it('组合排班中超长档按兜底判定，任选一档满足即可', () => {
    expect(
      matchDailySchedule(comboLong, { availableWindow: { start: '15:00', end: '23:00' } }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
    // 15-21 点正好 6 小时可排；15-20:30 只剩 5.5 小时，16:00-24:00 档也不在时间内。
    expect(
      matchDailySchedule(comboLong, { availableWindow: { start: '15:00', end: '21:00' } }),
    ).toMatchObject({ status: 'matched', matchedSlotIndexes: [0] });
    expect(
      matchDailySchedule(comboLong, { availableWindow: { start: '15:00', end: '20:30' } }).status,
    ).toBe('unmatched');
  });
  it('组合排班的普通档含排除标签时，可选的超长档在时段内排出不含该标签的班', () => {
    const combo = getJobSchedule(
      scheduledJob(4, '组合排班制', [
        ['09:00', '23:00'],
        ['16:00', '01:00'],
      ]),
    );
    expect(matchDailySchedule(combo, { excludeTags: ['night'] })).toMatchObject({
      status: 'matched',
      matchedSlotIndexes: [0],
    });
  });
  it('分天统筹的多个固定超长档需要配合各档，不按可自选窗口安排', () => {
    const fixedTwoLong = getJobSchedule(
      scheduledJob(5, '固定排班', [
        ['08:00', '22:00'],
        ['09:00', '22:00'],
      ]),
    );
    expect(
      matchDailySchedule(fixedTwoLong, { availableWindow: { start: '09:00', end: '18:00' } })
        .status,
    ).toBe('unmatched');
    expect(
      matchDailySchedule(fixedTwoLong, { availableWindow: { start: '08:00', end: '22:00' } })
        .status,
    ).toBe('matched');
    expect(
      matchDailySchedule(fixedTwoLong, { availableWindow: { start: '08:00', end: '14:30' } })
        .status,
    ).toBe('unmatched');
  });
  it('固定排班超长档的示例时段优先命中候选人要的班次类型', () => {
    expect(matchDailySchedule(fixedLong, { includeAnyTags: ['evening'] })).toMatchObject({
      status: 'matched',
      reason: '09:30-22:30 时段内可安排 13:30-21:30 等 6-8 小时班次',
    });
  });
  it('组合排班各档都没有要求的标签时仍按岗位标签给出原因', () => {
    const combo = getJobSchedule(
      scheduledJob(7, '组合排班制', [
        ['07:00', '11:00'],
        ['13:00', '16:00'],
      ]),
    );
    expect(matchDailySchedule(combo, { includeAnyTags: ['evening'] })).toMatchObject({
      status: 'unmatched',
      reason: '岗位没有候选人要求的班次标签',
    });
  });
  it('正好12小时的班次不兜底，仍按完整班次判定', () => {
    const twelve = getJobSchedule(scheduledJob(6, '固定排班', [['10:00', '22:00']]));
    expect(
      matchDailySchedule(twelve, { availableWindow: { start: '09:00', end: '18:00' } }).status,
    ).toBe('unmatched');
  });

  it('门店统筹灵活轮班检查区间内所有可排班次的排除与允许标签', () => {
    const nightInput = flexibleJob(21, '08:00', '23:00', '2');
    const nightRotation = getJobSchedule({
      ...nightInput,
      workTime: { ...nightInput.workTime, workTimeRemark: '需服从门店排班' },
    });
    expect(nightRotation?.rotationMode).toBe(ScheduleRotationMode.StoreAssigned);
    expect(matchDailySchedule(nightRotation, { excludeTags: ['night'] }).status).toBe('unmatched');

    const disjointInput = flexibleJob(22, '09:00', '22:00', '4');
    const disjointRotation = getJobSchedule({
      ...disjointInput,
      workTime: { ...disjointInput.workTime, workTimeRemark: '需服从门店排班' },
    });
    expect(disjointRotation?.rotationMode).toBe(ScheduleRotationMode.StoreAssigned);
    expect(
      matchDailySchedule(disjointRotation, { includeAnyTags: ['morning', 'evening'] }).status,
    ).toBe('unmatched');
  });
});
